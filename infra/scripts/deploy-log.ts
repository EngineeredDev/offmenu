// The deploy log: one small JSON record per deploy, from every deploy path, in a bucket
// with a retention policy (infra/terraform/main/deploy-log.tf).
//
//   gs://<log bucket>/<app>/<UTC time, seconds>-<digest 12>.json      create-only
//
//   {"v":1,"app":"manuals","kind":"static","digest":"sha256:<64 hex>","revision":"<git sha or null>",
//    "time":"2026-11-12T10:00:00Z","deployer":"<gcloud account | github:<owner/repo>/actions/runs/<id>>",
//    "source":"laptop"|"github"|"recipe"|"preview", "preview": <n> (with source "preview" only)}
//
// `digest` is the image digest of a container app, or the sha256 of a static app's tarball (what
// its pointer names). `source: "recipe"` is a laptop deploy of a recipe's upstream image (`offmenu install`):
// `digest` is what runs, `revision` the 64 hex of the upstream digest. `source: "preview"`
// is a laptop deploy of a preview, `offmenu deploy --preview <n>`, recorded in the parent's folder with the
// preview's number in `preview`; the preview step writes the same for a preview from a pull request,
// deployer github:repository/<id>/pull/<n>/run/<run id>. The GitHub workflow of a static app writes the same document with printf
// (cli/lib/static.ts `workflow`); cli/static.test.ts runs that printf and parses the result here.
//
// What is proven and what is self-reported: Cloud Storage sets an object's creation time and
// generation, and only the app's registered repository (or a project editor) can create objects
// in the app's folder, and nobody can replace or delete one during the retention period. Every
// field inside the record is written by the deployer. `offmenu log` shows the creation time beside
// the recorded time and flags a record whose fields do not fit the object it is in.
import { BucketMissing, PreconditionFailed, StoreError, asRevision } from "../../providers/storage/types.ts";
import { APP_NAME as APP, notFound, gcloud as realGcloud } from "./lib.ts";
import type { Manifest } from "../../manifest/manifest-types.ts";
import type { Gcloud } from "./lib.ts";
import { gcloudStore, storeOf } from "./storage-gcloud.ts";
import type { GcloudObject, GcloudOption } from "./releases.ts";

/** A version-1 deploy record, as checkLogRecord admits it. */
export interface LogRecord {
  v: typeof LOG_VERSION;
  app: string;
  kind: "container" | "static";
  digest: string;
  revision: string | null;
  time: string;
  deployer: string;
  source: "laptop" | "github" | "recipe" | "preview";
  /** The preview's number, with source "preview" only. */
  preview?: number;
}

/** makeLogRecord()'s fields, before the check. */
export interface LogRecordFields {
  app: string;
  kind: string;
  digest: string;
  revision?: string | null;
  time: string;
  deployer: string;
  source: string;
  preview?: number;
}

/** The fields of a manifest judgeEntry compares a record with. */
export type LogManifest = Pick<Manifest, "type" | "source">;

/** One listed record object (listLog). */
export interface LogObject {
  name: string;
  generation: string;
  created: string | null;
}

/** judgeEntry()'s verdict: the record (null when it is not one) and what is wrong with it. */
export interface Judged {
  record: LogRecord | null;
  problems: string[];
}

/** One entry of readLog(): the object and its verdict. */
export type LogEntry = LogObject & Judged;

export const LOG_VERSION = 1;
const FIELDS = ["v", "app", "kind", "digest", "revision", "time", "deployer", "source"];
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REVISION = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;
const KINDS = new Set<unknown>(["container", "static"]);
const SOURCES = new Set<unknown>(["laptop", "github", "recipe", "preview"]);
// A recorded time this far from the object's creation time is flagged as not credible.
export const MAX_SKEW_SECONDS = 600;

/** Throws unless `record` is exactly a version-1 deploy record. Returns it. */
export function checkLogRecord(record: unknown): LogRecord;
// any: the checks below read the fields of a value known only to be an object; narrowing each would change the code.
export function checkLogRecord(record: any): LogRecord {
  const problems: string[] = [];
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("a deploy record is a JSON object");
  const keys = Object.keys(record);
  for (const key of keys) if (!FIELDS.includes(key) && !(key === "preview" && record.source === "preview")) problems.push(`${key}: not a field of the record`);
  if (record.source === "preview" && !(Number.isSafeInteger(record.preview) && record.preview >= 1 && record.preview <= 999999))
    problems.push("preview: the preview's number, 1 to 999999, with source preview");
  for (const key of FIELDS) if (!keys.includes(key)) problems.push(`${key}: missing`);
  if (record.v !== LOG_VERSION) problems.push(`v: must be ${LOG_VERSION}`);
  if (typeof record.app !== "string" || !APP.test(record.app) || record.app.length > 20) problems.push("app: not an app name");
  if (!KINDS.has(record.kind)) problems.push("kind: container or static");
  if (typeof record.digest !== "string" || !DIGEST.test(record.digest)) problems.push("digest: sha256:<64 hex>");
  if (record.revision !== null && (typeof record.revision !== "string" || !REVISION.test(record.revision)))
    problems.push("revision: a git commit (40 or 64 hex) or null");
  if (typeof record.time !== "string" || !TIME.test(record.time) || Number.isNaN(Date.parse(record.time))) problems.push("time: a UTC time ending in Z");
  if (typeof record.deployer !== "string" || !record.deployer || record.deployer.length > 200 || /[\0-\x1f]/.test(record.deployer)) {
    problems.push("deployer: a single line of at most 200 characters");
  }
  if (!SOURCES.has(record.source)) problems.push("source: laptop, github or recipe (or preview, with the preview's number in preview)");
  if (record.source === "github" && !/^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+$/.test(record.deployer ?? "")) {
    problems.push("deployer: github:<owner>/<repository>/actions/runs/<run id> for a github record");
  }
  if (problems.length) throw new Error(`not a deploy record: ${problems.join("; ")}`);
  return record;
}

/** A record in field order, checked. */
export function makeLogRecord({ app, kind, digest, revision = null, time, deployer, source, preview }: LogRecordFields): LogRecord {
  return checkLogRecord({
    v: LOG_VERSION,
    app,
    kind,
    digest,
    revision: revision ?? null,
    time,
    deployer,
    source,
    ...(preview === undefined ? {} : { preview }),
  });
}

/** One line of JSON, as the workflow's printf writes it. */
export const formatLogRecord = (record: LogRecord): string => `${JSON.stringify(record)}\n`;

/** <app>/<YYYYMMDDTHHMMSSZ>-<12 hex>.json: sorts by time, and the same name the workflow computes. */
export function logObjectName(record: Pick<LogRecord, "app" | "time" | "digest">): string {
  const time = record.time.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${record.app}/${time}-${record.digest.slice("sha256:".length, "sha256:".length + 12)}.json`;
}

/** The record already exists (same app, second and content): create-only refused it. */
export class LogConflict extends Error {}

/**
 * CHANGES STATE. Creates the record's object, only if it does not exist (`--if-generation-match=0`).
 * Needs only storage.objects.create. Returns the gs:// URL.
 */
export async function writeLogRecord(bucket: string, record: unknown, { gcloud = realGcloud }: GcloudOption = {}): Promise<string> {
  checkLogRecord(record);
  // checkLogRecord threw unless `record` is a LogRecord.
  const name = logObjectName(record as LogRecord);
  const url = `gs://${bucket}/${name}`;
  try {
    await gcloudStore(gcloud).put(bucket, name, Buffer.from(formatLogRecord(record as LogRecord)), { ifAbsent: true, contentType: "application/json" });
  } catch (error) {
    if (error instanceof PreconditionFailed)
      throw new LogConflict(`${url} already exists (a deploy of the same content in the same second); not overwritten`, { cause: error });
    if (error instanceof StoreError) throw new Error(`writing the deploy record ${url} failed: ${error.detail.trim()}`, { cause: error });
    throw error;
  }
  return url;
}

/** Lists an app's record objects, oldest first: [{ name, generation, created }]. Read-only. */
export async function listLog(bucket: string, app: string, { gcloud = realGcloud }: GcloudOption = {}): Promise<LogObject[]> {
  if (!APP.test(app)) throw new Error(`not an app name: ${app}`);
  // With S3 the runner carries the store; `generation` holds the store's revision (an ETag).
  const store = storeOf(gcloud);
  if (store) {
    try {
      return (await store.list(bucket, `${app}/`, { recursive: false, fields: ["revision", "created"] }))
        .map(({ key, revision, created }) => ({ name: key, generation: String(revision), created: created ?? null }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (error) {
      if (error instanceof BucketMissing) throw new Error(`the deploy log bucket ${store.url(bucket, "")} does not exist`, { cause: error });
      if (error instanceof StoreError) throw new Error(`listing ${store.url(bucket, `${app}/`)} failed: ${error.message}`, { cause: error });
      throw error;
    }
  }
  const result = await gcloud(["storage", "objects", "list", `gs://${bucket}/${app}/*`, "--format=json(name,generation,creation_time)"], {
    allowFailure: true,
  });
  if (result.code !== 0) {
    if (new RegExp(`gs://${bucket} not found`).test(result.stderr))
      throw new Error(`the deploy log bucket gs://${bucket} does not exist (infra/terraform/main/deploy-log.tf not applied)`);
    if (notFound(result.stderr)) return [];
    throw new Error(`listing gs://${bucket}/${app}/ failed: ${result.stderr.trim()}`);
  }
  return (JSON.parse(result.stdout || "[]") as GcloudObject[])
    .map(({ name, generation, creation_time: created }) => ({ name, generation: String(generation), created: created ?? null }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Pure: what is wrong with one listed record. `object` is { name, created }, `text` the object's
 * content, `app` the folder, `manifest` the app's current manifest or null.
 */
export function judgeEntry({
  object,
  text,
  app,
  manifest = null,
}: {
  object: Pick<LogObject, "name" | "created">;
  text: string;
  app: string;
  manifest?: LogManifest | null;
}): Judged {
  const problems: string[] = [];
  let record: LogRecord | null = null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { record: null, problems: ["not JSON"] };
  }
  try {
    record = checkLogRecord(parsed);
  } catch (error) {
    return { record: null, problems: [error.message] };
  }
  if (record.app !== app) problems.push(`names app ${record.app} but sits in ${app}/`);
  if (logObjectName(record) !== object.name) problems.push(`object name does not match the record (expected ${logObjectName(record)})`);
  const created = object.created ? Date.parse(object.created.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")) : NaN;
  if (!Number.isNaN(created) && Math.abs(created - Date.parse(record.time)) > MAX_SKEW_SECONDS * 1000) {
    problems.push(`recorded time is ${Math.round((created - Date.parse(record.time)) / 1000)} s from the object's creation time`);
  }
  if (manifest) {
    // A recipe install is a laptop deploy: it pushes from the laptop like any other. A preview fits either source: from
    // a laptop (offmenu deploy --preview) or, from a pull request (the preview step's record).
    const expected = manifest.source?.laptop ? "laptop" : "github";
    const fits = record.source === expected || record.source === "preview" || (expected === "laptop" && record.source === "recipe");
    if (!fits) problems.push(`source ${record.source}, but the manifest deploys ${app} from ${expected}`);
    if (record.kind !== manifest.type) problems.push(`kind ${record.kind}, but ${app} is type ${manifest.type}`);
  }
  return { record, problems };
}

/** Reads the newest `limit` records of an app (oldest of them first). Read-only. */
export async function readLog(
  bucket: string,
  app: string,
  { limit = 20, manifest = null, gcloud = realGcloud }: { limit?: number; manifest?: LogManifest | null; gcloud?: Gcloud } = {},
): Promise<{ total: number; entries: LogEntry[] }> {
  const objects = await listLog(bucket, app, { gcloud });
  const shown = objects.slice(-limit);
  const store = gcloudStore(gcloud);
  const entries: LogEntry[] = [];
  for (const object of shown) {
    let judged: Judged;
    try {
      const read = await store.get(bucket, object.name, { revision: asRevision(object.generation) });
      judged = judgeEntry({ object, text: read!.body.toString("utf8"), app, manifest });
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      judged = { record: null, problems: [`unreadable: ${error.detail.trim()}`] };
    }
    entries.push({ ...object, ...judged });
  }
  return { total: objects.length, entries };
}

/** Pure: the lines `offmenu log` prints. `who`: print deployers as recorded; else "you" or a kind. */
export function formatLog({
  bucket,
  app,
  total,
  entries,
  me = null,
  who = false,
  storeName = "Cloud Storage",
}: {
  bucket: string;
  app: string;
  total: number;
  entries: LogEntry[];
  me?: string | null;
  who?: boolean;
  /** What the text calls the store that sets the creation time; the local profile's is not Cloud Storage. */
  storeName?: string;
}): string[] {
  const lines = [
    `deploy log of ${app}: gs://${bucket}/${app}/ (${total} record${total === 1 ? "" : "s"}${total > entries.length ? `, newest ${entries.length} shown` : ""})`,
  ];
  if (!entries.length) return [...lines, "  no records"];
  lines.push(`  ${`created (by ${storeName})`.padEnd(26)}  kind       digest        revision      source  deployer`);
  for (const e of entries) {
    const created = e.created ? e.created.replace(/\+0000$/, "Z") : "?";
    if (!e.record) {
      lines.push(`  ${created.padEnd(26)}  ${e.name}: ${e.problems.join("; ")}`);
      continue;
    }
    const r = e.record;
    const deployer = who
      ? r.deployer
      : r.source === "github"
        ? "a GitHub run (--who)"
        : me && r.deployer.toLowerCase() === me
          ? "you"
          : "another account (--who)";
    lines.push(
      `  ${created.padEnd(26)}  ${r.kind.padEnd(9)}  ${r.digest.slice(7, 19)}  ${(r.revision ?? "none").slice(0, 12).padEnd(12)}  ${r.source.padEnd(6)}  ${deployer}${r.preview === undefined ? "" : `  (preview ${r.preview})`}`,
    );
    for (const problem of e.problems) lines.push(`    WARNING: ${problem}`);
  }
  return lines;
}
