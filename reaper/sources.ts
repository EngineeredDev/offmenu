// Where the reaper's data comes from. Read-only; every call goes through an injectable
// `gcloud` (infra/scripts/lib.ts: the project is always explicit). Results use the shapes
// decide.ts takes: { ok: true, ... } or { ok: false, error }. A failure is never turned into
// "no data for this app": that would read as "idle". The buckets are the platform configuration's
// (bucketsOf); each reader takes them as an argument.
import { readFileSync } from "node:fs";

import { checkArchiveRecord, checkPreviewRecord, checkSleepRecord } from "../generator/records.ts";
import { gcloudStore } from "../infra/scripts/storage-gcloud.ts";
import { jsonApiStore } from "../providers/storage/gcs.ts";
import { BucketMissing, StoreError, asRevision } from "../providers/storage/types.ts";
import type { ObjectStore } from "../providers/storage/types.ts";
import { NO_CLAIMS, previewsOn } from "../generator/slots.ts";
import type { ClaimsRead } from "../generator/slots.ts";
import { readClaims } from "../infra/scripts/slot-claims.ts";
import { formatError, validateAll } from "../manifest/validate.ts";
import type { ManifestRules } from "../manifest/settings.ts";
import { checkWarningRecord } from "./records.ts";
import type { ArchiveRecord, PlatformConfig, PreviewRecord, SleepRecord } from "../generator/records.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import type { StorageObject as ListedObject, StorageRequestInit, StorageResponse } from "../providers/storage/gcs.ts";
import type { AppKind } from "./decide.ts";
import type { WarningRecord } from "./records.ts";

/** A source that could not be read. It holds no records, so `records?.[app]` reads either shape. */
export interface Failed {
  ok: false;
  error: string;
  records?: undefined;
  generations?: undefined;
}
/** state/summary.json as readSummary keeps it: the fields the reaper reads, not yet checked (decide.ts summaryProblems). */
export interface SummaryData {
  v: unknown;
  readThrough: unknown;
  historySince: unknown;
  gaps: unknown;
  lastVisit: unknown;
}
export type AccessResult = { ok: true; summary: SummaryData } | Failed;
/** The newest deploy time per app. */
export interface DeploysOk {
  ok: true;
  lastDeploy: Record<string, string>;
}
export type DeploysResult = DeploysOk | Failed;
/** Checked records by app name, and the generation each was read at (none when read from a file). */
export interface RecordsOk<R> {
  ok: true;
  records: Record<string, R>;
  generations?: Record<string, string>;
}
export type RecordsResult<R> = RecordsOk<R> | Failed;
/** readAll's result: the five sources decide.ts judges. */
export interface ReadAllResult {
  access: AccessResult;
  deploys: DeploysResult;
  sleeping: RecordsResult<SleepRecord>;
  warnings: RecordsResult<WarningRecord>;
  archives: RecordsResult<ArchiveRecord>;
}
/** The buckets the reaper reads and writes: the platform configuration's (bucketsOf). */
export interface Buckets {
  accessLog: string;
  deployLog: string;
  manifests: string;
  static: string;
  sqliteBackup: string;
}
/** Where a source is read from: the file when given, else the JSON API when given, else gcloud. */
export interface SourceOptions {
  gcloud: Gcloud;
  buckets: Buckets;
  file?: string | null;
  api?: StorageApi | null;
}
/** One app to judge, as loadApps returns it. */
export interface ReaperApp {
  name: string;
  kind: AppKind;
  type: NormalizedManifest["type"];
  database: NormalizedManifest["database"];
  owner: string;
  coOwner: string | null;
  description: string;
  renewedOn: string | null;
  file: string;
  manifest: NormalizedManifest;
}
/** One object of a JSON API listing: the fields storageApi asks for. */
export type StorageObject = Pick<ListedObject, "name" | "timeCreated" | "updated" | "generation">;
/** storageApi's result: objects.list (every page) and objects.get. */
export interface StorageApi {
  list(bucket: string, prefix: string): Promise<StorageObject[]>;
  get(bucket: string, name: string, generation?: string | null): Promise<string>;
  /** The store under this view, for the slot claims. */
  store?: ObjectStore;
}
/** What storageApi reads of a response. */
export type FetchResponse = Pick<StorageResponse, "ok" | "status" | "text" | "json">;
export type FetchLike = (url: string, init: Pick<StorageRequestInit, "headers">) => Promise<FetchResponse>;

/** The buckets of a platform configuration (accessLog.bucket, deployLog.bucket, manifests.bucket, static.bucket, sqlite.backupBucket). */
export const bucketsOf = (config: PlatformConfig): Buckets => ({
  accessLog: config.accessLog.bucket,
  deployLog: config.deployLog.bucket,
  manifests: config.manifests.bucket,
  static: config.static.bucket,
  sqliteBackup: config.sqlite.backupBucket,
});
// Laptop container deploys write a release record into the manifests bucket (releases/<app>.json)
// as well as the deploy record; deploys made before the deploy log existed are only there.
// sleep/<app>.json, written by reaper/act.ts (infra/scripts/reaper-records.ts).
// archive/<app>.json and warnings/<app>.json, written by reaper/act.ts.
/** gs://<access log>/state/summary.json */
export const summaryUrl = (buckets: Buckets): string => `gs://${buckets.accessLog}/state/summary.json`;
/** gs://<manifests>/releases/ */
export const releasesPrefix = (buckets: Buckets): string => `gs://${buckets.manifests}/releases/`;

const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
// gcloud prints "2026-11-12T13:00:07+0000"; Date.parse needs the colon in the offset.
const gcsTime = (t: unknown) => (typeof t === "string" ? new Date(Date.parse(t.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"))).toISOString() : null);
const noMatch = (stderr: string) => /matched no objects|No URLs matched/i.test(stderr);

/** The apps to judge, from a folder of manifests. Throws when any manifest is invalid. */
export function loadApps(dir: string, { settings }: { settings?: ManifestRules } = {}): ReaperApp[] {
  const { apps, errors } = validateAll(dir, { settings });
  if (errors.length) throw new Error(`the manifests in ${dir} are not all valid:\n  ${errors.map(formatError).join("\n  ")}`);
  return apps.map(({ file, manifest: m }) => ({
    name: m.name,
    kind: m.kind ?? "web",
    type: m.type,
    database: m.database ?? "none",
    owner: m.owner,
    coOwner: m.coOwner ?? null,
    description: m.description,
    renewedOn: m.renewedOn ?? null,
    file,
    manifest: m,
  }));
}

/** state/summary.json of the access log. Only the fields the reaper reads are kept (no cursors). */
export async function readSummary({ gcloud, buckets, file = null, api = null }: SourceOptions): Promise<AccessResult> {
  const url = summaryUrl(buckets);
  let text: string;
  try {
    if (file) text = readFileSync(file, "utf8");
    else if (api) text = await api.get(buckets.accessLog, "state/summary.json");
    else {
      let read;
      try {
        read = await gcloudStore(gcloud).get(buckets.accessLog, "state/summary.json");
      } catch (error) {
        if (error instanceof StoreError) return { ok: false, error: `${url}: ${error.detail.trim().split("\n").pop()}` };
        throw error;
      }
      if (!read) return { ok: false, error: `${url}: not found` };
      text = read.body.toString("utf8");
    }
    const { v, readThrough, historySince, gaps, lastVisit } = JSON.parse(text);
    return { ok: true, summary: { v, readThrough, historySince, gaps, lastVisit } };
  } catch (error) {
    return { ok: false, error: `${file ?? url}: ${error.message}` };
  }
}

async function list(gcloud: Gcloud, url: string, field: string): Promise<Record<string, unknown>[]> {
  const result = await gcloud(["storage", "objects", "list", url, `--format=json(name,${field})`], { allowFailure: true });
  if (result.code !== 0) {
    if (noMatch(result.stderr)) return [];
    throw new Error(`${url}: ${result.stderr.trim().split("\n").pop()}`);
  }
  return JSON.parse(result.stdout || "[]");
}

/**
 * The newest deploy per app: the latest Cloud Storage creation time in the deploy log
 * (`<app>/<time>-<digest>.json`), and the latest update time of `releases/<app>.json` (laptop
 * container deploys). Times are the storage service's, not what the deployer wrote, and no object
 * is read, so no deployer address passes through the reaper.
 */
export async function readDeploys({ gcloud, buckets, file = null, api = null }: SourceOptions): Promise<DeploysResult> {
  try {
    if (file) {
      const { lastDeploy } = JSON.parse(readFileSync(file, "utf8"));
      return { ok: true, lastDeploy: lastDeploy ?? {} };
    }
    const lastDeploy: Record<string, string> = {};
    const keep = (app: string, time: string | null) => {
      if (!APP.test(app) || !time) return;
      if (!lastDeploy[app] || time > lastDeploy[app]) lastDeploy[app] = time;
    };
    if (api) {
      // The JSON API's own times: timeCreated (deploy log), updated (release records).
      for (const o of await api.list(buckets.deployLog, "")) keep(String(o.name).split("/")[0], o.timeCreated ? new Date(o.timeCreated).toISOString() : null);
      for (const o of await api.list(buckets.manifests, "releases/")) {
        const m = /^releases\/([^/]+)\.json$/.exec(String(o.name));
        if (m) keep(m[1], o.updated ? new Date(o.updated).toISOString() : null);
      }
      return { ok: true, lastDeploy };
    }
    for (const o of await list(gcloud, `gs://${buckets.deployLog}/**`, "creation_time")) {
      keep(String(o.name).split("/")[0], gcsTime(o.creation_time));
    }
    for (const o of await list(gcloud, `${releasesPrefix(buckets)}*.json`, "update_time")) {
      const m = /^releases\/([^/]+)\.json$/.exec(String(o.name));
      if (m) keep(m[1], gcsTime(o.update_time));
    }
    return { ok: true, lastDeploy };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/**
 * Records named <prefix>/<app>.json in the manifests bucket, each read at its listed generation and
 * checked: { ok: true, records: { <app>: record }, generations } or { ok: false, error }.
 * Unreadable is never "none" (decide.ts stops the run).
 */
async function readRecordFolder<R>({
  gcloud,
  buckets,
  file,
  api,
  folder,
  check,
}: {
  gcloud: Gcloud;
  buckets: Buckets;
  file: string | null;
  api: StorageApi | null;
  folder: string;
  check: (app: string, record: unknown) => void;
}): Promise<RecordsResult<R>> {
  const url = `gs://${buckets.manifests}/${folder}/`;
  const named = new RegExp(`^${folder}/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\\.json$`);
  try {
    if (file) {
      const { records = {} } = JSON.parse(readFileSync(file, "utf8"));
      for (const [app, record] of Object.entries(records)) check(app, record);
      return { ok: true, records, generations: {} };
    }
    const records: Record<string, R> = {};
    const generations: Record<string, string> = {};
    let listed: { name: string; generation?: unknown }[];
    const store = gcloudStore(gcloud);
    if (api) listed = await api.list(buckets.manifests, `${folder}/`);
    else {
      try {
        listed = (await store.list(buckets.manifests, `${folder}/`, { recursive: false, fields: ["revision"] })).map((o) => ({
          name: o.key,
          generation: o.revision,
        }));
      } catch (error) {
        if (error instanceof StoreError) throw new Error(`${url}*: ${error.detail.trim().split("\n").pop()}`, { cause: error });
        throw error;
      }
    }
    for (const o of listed) {
      const m = named.exec(String(o.name));
      if (!m) throw new Error(`gs://${buckets.manifests}/${o.name}: records here are named ${folder}/<app name>.json`);
      const generation = String(o.generation);
      let text: string;
      if (api) text = await api.get(buckets.manifests, o.name, generation);
      else {
        try {
          text = (await store.get(buckets.manifests, `${folder}/${m[1]}.json`, { revision: asRevision(generation) }))!.body.toString("utf8");
        } catch (error) {
          if (error instanceof StoreError) throw new Error(`${url}${m[1]}.json: ${error.detail.trim().split("\n").pop()}`, { cause: error });
          throw error;
        }
      }
      const record = JSON.parse(text);
      check(m[1], record);
      records[m[1]] = record;
      generations[m[1]] = generation;
    }
    return { ok: true, records, generations };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** The five sources decide.ts judges, read together: from the file named in `files` when given. */
export async function readAll({
  gcloud,
  buckets,
  api = null,
  files,
}: {
  gcloud: Gcloud;
  buckets: Buckets;
  api?: StorageApi | null;
  files: { summary?: string; deploys?: string; sleeping?: string; warnings?: string; archives?: string };
}): Promise<ReadAllResult> {
  const [access, deploys, sleeping, warnings, archives] = await Promise.all([
    readSummary({ gcloud, buckets, api, file: files.summary ?? null }),
    readDeploys({ gcloud, buckets, api, file: files.deploys ?? null }),
    readSleeping({ gcloud, buckets, api, file: files.sleeping ?? null }),
    readWarnings({ gcloud, buckets, api, file: files.warnings ?? null }),
    readArchives({ gcloud, buckets, api, file: files.archives ?? null }),
  ]);
  return { access, deploys, sleeping, warnings, archives };
}

/** The sleep records (sleep/<app>.json). */
export const readSleeping = ({ gcloud, buckets, file = null, api = null }: SourceOptions): Promise<RecordsResult<SleepRecord>> =>
  readRecordFolder({ gcloud, buckets, file, api, folder: "sleep", check: checkSleepRecord });
/** The warning records (warnings/<app>.json, reaper/records.ts). */
export const readWarnings = ({ gcloud, buckets, file = null, api = null }: SourceOptions): Promise<RecordsResult<WarningRecord>> =>
  readRecordFolder({ gcloud, buckets, file, api, folder: "warnings", check: checkWarningRecord });
/** The archive records (archive/<app>.json, generator/generate.ts checkArchiveRecord). */
export const readArchives = ({ gcloud, buckets, file = null, api = null }: SourceOptions): Promise<RecordsResult<ArchiveRecord>> =>
  readRecordFolder({ gcloud, buckets, file, api, folder: "archive", check: checkArchiveRecord });

/**
 * The preview records (previews/<app>/<n>.json) for the report, tolerant: { records, problems }, an
 * unreadable record one problem line. Throws when previews/ cannot be listed. Through the JSON API in the scheduled
 * report, through gcloud on a laptop.
 * With previews on (generator/slots.ts previewsOn), first the slot claims (`claims`), then the
 * records with their creation times (`created`), for slotHolders; the report never writes a claim. With previews off
 * the calls are those of before.
 */
export async function readPreviews({
  gcloud,
  buckets,
  api = null,
  config,
}: SourceOptions & { config: Pick<PlatformConfig, "registry"> & Partial<Pick<PlatformConfig, "profile" | "previews">> }): Promise<{
  records: Record<string, PreviewRecord>;
  problems: string[];
  created?: Record<string, string>;
  claims?: ClaimsRead;
}> {
  const named = /^previews\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/([1-9][0-9]{0,5})\.json$/;
  const on = previewsOn(config);
  let listed: { name: string; generation?: unknown; timeCreated?: string }[];
  const store = gcloudStore(gcloud);
  let claims: ClaimsRead | undefined;
  if (api) {
    if (on) {
      if (!api.store) throw new Error("this storage view cannot read the slot claims");
      claims = await readClaims(api.store, buckets.manifests);
    }
    listed = await api.list(buckets.manifests, "previews/");
  } else {
    try {
      if (on) claims = await readClaims(store, buckets.manifests);
      listed = (await store.list(buckets.manifests, "previews/", { recursive: true, fields: on ? ["revision", "created"] : ["revision"] })).map((o) => ({
        name: o.key,
        generation: o.revision,
        timeCreated: (o as { created?: string }).created,
      }));
    } catch (error) {
      if (error instanceof BucketMissing) listed = [];
      else if (error instanceof StoreError)
        throw new Error(`listing gs://${buckets.manifests}/${on ? "preview-slots/ or previews/" : "previews/"}: ${error.detail.trim().split("\n").pop()}`, {
          cause: error,
        });
      else throw error;
    }
  }
  const records: Record<string, PreviewRecord> = {};
  const created: Record<string, string> = {};
  const problems: string[] = [];
  for (const o of listed) {
    const m = named.exec(String(o.name));
    if (!m) {
      problems.push("an object under previews/ not named previews/<app>/<number>.json");
      continue;
    }
    try {
      const generation = String(o.generation);
      let text: string;
      if (api) text = await api.get(buckets.manifests, String(o.name), generation);
      else {
        try {
          text = (await store.get(buckets.manifests, String(o.name), { revision: asRevision(generation) }))!.body.toString("utf8");
        } catch (error) {
          if (error instanceof StoreError) throw new Error(error.detail.trim().split("\n").pop(), { cause: error });
          throw error;
        }
      }
      const record: unknown = JSON.parse(text);
      checkPreviewRecord(m[1], Number(m[2]), record, config);
      records[`${m[1]}/${m[2]}`] = record;
      if (o.timeCreated) created[`${m[1]}/${m[2]}`] = o.timeCreated;
    } catch (error) {
      problems.push(`preview record ${m[1]}/${m[2]}: ${String(error.message).slice(0, 200)}`);
    }
  }
  return on ? { records, problems, created, claims: claims ?? NO_CLAIMS } : { records, problems };
}

/**
 * The Cloud Storage JSON API with a bearer token (the scheduled report in the manifest
 * repository: no gcloud wildcard semantics, and exactly objects.list and objects.get per call).
 */
export function storageApi({
  token,
  fetchImpl = fetch,
  base = "https://storage.googleapis.com",
}: {
  token: string;
  fetchImpl?: FetchLike;
  base?: string;
}): StorageApi {
  const store = jsonApiStore({ base, token: () => token, fetchImpl, errorTextLength: 200 });
  return {
    store,
    list: async (bucket, prefix) =>
      (await store.list(bucket, prefix, { recursive: true, fields: ["created", "updated", "revision"] })).map((o) => ({
        name: o.key,
        timeCreated: o.created,
        updated: o.updated,
        generation: o.revision,
      })),
    async get(bucket, name, generation = null) {
      const read = await store.get(bucket, name, generation ? { revision: asRevision(generation) } : {});
      if (!read) throw new Error(`read gs://${bucket}/${name}: 404`);
      return read.body.toString("utf8");
    },
  };
}

/** The active gcloud account, lower case, or null (then every owner shows as "another owner"). */
export async function activeAccount({ gcloud }: { gcloud: Gcloud }): Promise<string | null> {
  try {
    const result = await gcloud(["config", "get-value", "account"], { allowFailure: true });
    const account = result.stdout.trim().toLowerCase();
    return result.code === 0 && account && account !== "(unset)" ? account : null;
  } catch {
    return null;
  }
}

// The command line of report.ts and act.ts.
export class UsageError extends Error {}

/** --now: a UTC time, or absent. Throws UsageError. */
export function checkNow(now: string | undefined): void {
  if (now !== undefined && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,9})?)?Z$/.test(now) || Number.isNaN(Date.parse(now)))) {
    throw new UsageError(`--now must be a UTC time such as 2027-03-01T12:00:00Z, not ${now}`);
  }
}

/** Runs main(argv) when `script` is the file node was started with; exit code 2 on a crash. */
export function runAsCli(script: string, main: (argv: string[]) => Promise<number>): void {
  if (!process.argv[1]?.endsWith(script)) return;
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error) => {
      console.error(`ERROR: ${error.message}`);
      process.exitCode = 2;
    },
  );
}
