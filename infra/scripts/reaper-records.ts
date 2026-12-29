// The reaper's records in the manifests bucket:
//
//   gs://<bucket>/sleep/<app>.json      sleep record
//                                       { "v": 1, "asleepSince", "reason", "idleDays" }
//                                       (generator/generate.ts checkSleepRecord)
//   gs://<bucket>/archive/<app>.json    archive record (generator/generate.ts checkArchiveRecord)
//   gs://<bucket>/warnings/<app>.json   warning record (reaper/records.ts checkWarningRecord):
//                                       read by the reaper, later by the portal
//   gs://<bucket>/previews/<app>/<n>.json   preview record (generator/records.ts
//                                       checkPreviewRecord): written by offmenu deploy --preview, offmenu preview
//                                       delete and reaper/act.ts --previews; read by every publisher
//
// Sleep and archive records are read by every publish (infra/scripts/publish.ts, cli/offmenu.ts,
// and with its own reader infra/scripts/publish-ci.ts) and by the reaper. Flux reads only
// offmenu/, so a record reaches the cluster only through the next publish.
//
// Written by reaper/act.ts with a person's login. Laptop access through gcloud, as releases.ts:
// every write has a generation precondition (create only if absent, replace or delete only the
// generation that was read), so two runs cannot both write.
import { checkArchiveRecord, checkPreviewRecord, checkSleepRecord } from "../../generator/generate.ts";
import { previewKey, previewObject, PREVIEWS_PREFIX } from "../../generator/records.ts";
import { previewsOn } from "../../generator/slots.ts";
import { readClaims } from "./slot-claims.ts";
import { previewObjectName } from "./publish-plan.ts";
import type { PreviewsRead } from "./publish-plan.ts";
import { checkWarningRecord } from "../../reaper/records.ts";
import { BucketMissing, StoreError, asRevision } from "../../providers/storage/types.ts";
import type { Listed } from "../../providers/storage/types.ts";
import { APP_NAME as APP, gcloud as realGcloud } from "./lib.ts";
import { gcloudStore } from "./storage-gcloud.ts";
import type { ArchiveRecord, PlatformConfig, PreviewRecord, SleepRecord } from "../../generator/records.ts";
import type { Gcloud } from "./lib.ts";
import type { GcloudObject, GcloudOption } from "./releases.ts";

/** Throws unless `record` is a valid record of its prefix for app `name`. */
export type RecordCheck = (name: string, record: unknown) => void;

/** What the readers return: the valid records and their generations, by app, and every problem. */
export interface BucketRecords<T> {
  records: Record<string, T>;
  generations: Record<string, string>;
  errors: string[];
}

export const SLEEP_PREFIX = "sleep";
export const ARCHIVE_PREFIX = "archive";
export const WARNINGS_PREFIX = "warnings";
export const CHECKS: Record<string, RecordCheck> = { [ARCHIVE_PREFIX]: checkArchiveRecord, [WARNINGS_PREFIX]: checkWarningRecord };
// A store's revision as a listing gives it: a Cloud Storage generation, or an S3 ETag (quoted MD5).
// "0" stays the create-only sentinel: no ETag is "0".
const GENERATION = /^([0-9]{1,20}|"[0-9a-f]{32}")$/;
const lastLine = (stderr: string) => stderr.trim().split("\n").pop();

const checkFor = (prefix: string): RecordCheck => {
  if (!Object.hasOwn(CHECKS, prefix)) throw new Error(`unknown record prefix ${prefix}`);
  return CHECKS[prefix];
};
export const recordUrl = (bucket: string, prefix: string, app: string): string => `gs://${bucket}/${prefix}/${app}.json`;
export const sleepUrl = (bucket: string, app: string): string => recordUrl(bucket, SLEEP_PREFIX, app);

/** Live objects under prefix/, or `failed`: what a reader returns when there is no listing. */
async function listLive(
  bucket: string,
  prefix: string,
  gcloud: Gcloud,
): Promise<{ objects: Pick<GcloudObject, "name" | "generation">[]; failed?: undefined } | { failed: BucketRecords<never>; objects?: undefined }> {
  try {
    const listed = await gcloudStore(gcloud).list(bucket, `${prefix}/`, { recursive: false, fields: ["revision"] });
    return { objects: listed.map(asGcloudObject) };
  } catch (error) {
    if (error instanceof BucketMissing) return { failed: { records: {}, generations: {}, errors: [] } };
    if (error instanceof StoreError)
      return { failed: { records: {}, generations: {}, errors: [`listing gs://${bucket}/${prefix}/ failed: ${lastLine(error.detail)}`] } };
    throw error;
  }
}

/** A listed object in the shape the parsers below take. */
const asGcloudObject = (o: Listed<"revision">): Pick<GcloudObject, "name" | "generation"> => ({ name: o.key, generation: o.revision });

/** The key of a gs://<bucket>/<key> URL built here. */
const keyOf = (url: string): { bucket: string; key: string } => {
  const [, bucket, key] = /^gs:\/\/([^/]+)\/(.+)$/.exec(url)!;
  return { bucket, key };
};

/** One record at its generation, checked: { record } or { error }. */
async function readOne(
  url: string,
  generation: string | number,
  app: string,
  check: RecordCheck,
  gcloud: Gcloud,
): Promise<{ record: unknown } | { error: string }> {
  const { bucket, key } = keyOf(url);
  let text: string;
  try {
    text = (await gcloudStore(gcloud).get(bucket, key, { revision: asRevision(String(generation)) }))!.body.toString("utf8");
  } catch (error) {
    if (error instanceof StoreError) return { error: `${url}#${generation}: ${lastLine(error.detail)}` };
    throw error;
  }
  try {
    const record = JSON.parse(text);
    check(app, record);
    return { record };
  } catch (error) {
    return { error: `${url}#${generation}: ${error.message}` };
  }
}

/** The bytes a record object holds, as every writer here writes them. */
export const recordBytes = (record: unknown): Buffer => Buffer.from(`${JSON.stringify(record, null, 2)}\n`);

/**
 * Writes `record` to `url` at `generation` ("0": create-only). With `answerRevision`, the generation written as the write
 * answered it (or null when gcloud printed none); otherwise null.
 */
async function upload(url: string, record: unknown, generation: string, gcloud: Gcloud, answerRevision = false): Promise<string | null> {
  const { bucket, key } = keyOf(url);
  const precondition = generation === "0" ? { ifAbsent: true as const } : { ifRevision: asRevision(generation) };
  try {
    return await gcloudStore(gcloud).put(bucket, key, recordBytes(record), {
      ...precondition,
      contentType: "application/json",
      cacheControl: "no-store",
      ...(answerRevision ? { answerRevision } : {}),
    });
  } catch (error) {
    if (error instanceof StoreError) throw new Error(`writing ${url} failed: ${lastLine(error.detail)}`, { cause: error });
    throw error;
  }
}

/** Deletes `url`, only at `generation`. */
async function remove(url: string, generation: string, gcloud: Gcloud): Promise<void> {
  const { bucket, key } = keyOf(url);
  try {
    await gcloudStore(gcloud).delete(bucket, key, { ifRevision: asRevision(String(generation)) });
  } catch (error) {
    if (error instanceof StoreError) throw new Error(`deleting ${url} failed: ${lastLine(error.detail)}`, { cause: error });
    throw error;
  }
}

const checkWrite = (app: string, generation: string) => {
  if (!APP.test(app)) throw new Error(`not an app name: ${app}`);
  if (!GENERATION.test(String(generation))) throw new Error(`bad generation ${generation}`);
};

/** Pure: listing -> { <app>: generation } plus an error per object not named sleep/<app>.json. */
export function parseSleepListing(objects: Pick<GcloudObject, "name" | "generation">[]): { generations: Record<string, string>; errors: string[] } {
  const generations: Record<string, string> = {};
  const errors: string[] = [];
  for (const { name, generation } of objects) {
    const file = String(name).startsWith(`${SLEEP_PREFIX}/`) ? String(name).slice(SLEEP_PREFIX.length + 1) : null;
    const match = file?.match(/^(.+)\.json$/);
    if (!match || !APP.test(match[1])) {
      errors.push(`gs://…/${name}: sleep records are named ${SLEEP_PREFIX}/<app name>.json`);
    } else if (!GENERATION.test(String(generation))) {
      errors.push(`gs://…/${name}: no generation in the listing`);
    } else {
      generations[match[1]] = String(generation);
    }
  }
  return { generations, errors };
}

/**
 * Every current sleep record: { records: { <app>: record }, generations, errors }. Read-only. An
 * unreadable or invalid record is an error, never "not asleep": callers refuse to publish or act.
 * Unlike readRecords, every listing error comes before any read error, and `generations` also
 * names the records that could not be read.
 */
export async function readSleepRecords(bucket: string, { gcloud = realGcloud }: GcloudOption = {}): Promise<BucketRecords<SleepRecord>> {
  const listed = await listLive(bucket, SLEEP_PREFIX, gcloud);
  if (listed.failed) return listed.failed;
  const { generations, errors } = parseSleepListing(listed.objects);
  const records: Record<string, SleepRecord> = {};
  for (const [app, generation] of Object.entries(generations)) {
    const read = await readOne(sleepUrl(bucket, app), generation, app, checkSleepRecord, gcloud);
    if ("error" in read) errors.push(read.error);
    else records[app] = read.record as SleepRecord;
  }
  return { records, generations, errors };
}

/**
 * Writes sleep/<app>.json: created if `generation` is "0", else replaced only if still that
 * generation. Throws on any failure (a precondition failure means someone else wrote it).
 */
export async function writeSleepRecord(
  bucket: string,
  app: string,
  record: unknown,
  generation: string,
  { gcloud = realGcloud }: GcloudOption = {},
): Promise<void> {
  checkWrite(app, generation);
  checkSleepRecord(app, record);
  await upload(sleepUrl(bucket, app), record, generation, gcloud);
}

/**
 * Every current record under prefix/ (archive or warnings): { records: { <app>: record },
 * generations, errors }. Read-only. An unreadable or invalid record is an error, never "none":
 * callers refuse to publish or act.
 */
export function readRecords(bucket: string, prefix: typeof ARCHIVE_PREFIX, options?: GcloudOption): Promise<BucketRecords<ArchiveRecord>>;
export function readRecords(bucket: string, prefix: string, options?: GcloudOption): Promise<BucketRecords<unknown>>;
export async function readRecords(bucket: string, prefix: string, { gcloud = realGcloud }: GcloudOption = {}): Promise<BucketRecords<unknown>> {
  const check = checkFor(prefix);
  const listed = await listLive(bucket, prefix, gcloud);
  if (listed.failed) return listed.failed;
  const records: Record<string, unknown> = {};
  const generations: Record<string, string> = {};
  const errors: string[] = [];
  for (const { name: listedName, generation } of listed.objects) {
    const name = String(listedName).replace(/^gs:\/\/[^/]+\//, "");
    const match = String(name).startsWith(`${prefix}/`)
      ? String(name)
          .slice(prefix.length + 1)
          .match(/^(.+)\.json$/)
      : null;
    if (!match || !APP.test(match[1])) {
      errors.push(`gs://…/${name}: records are named ${prefix}/<app name>.json`);
      continue;
    }
    if (!GENERATION.test(String(generation))) {
      errors.push(`gs://…/${name}: no generation in the listing`);
      continue;
    }
    const app = match[1];
    const read = await readOne(recordUrl(bucket, prefix, app), generation!, app, check, gcloud);
    if ("error" in read) {
      errors.push(read.error);
    } else {
      records[app] = read.record;
      generations[app] = String(generation);
    }
  }
  return { records, generations, errors };
}

/** Writes prefix/<app>.json: created if `generation` is "0", else replaced only at that generation. */
export async function writeRecord(
  bucket: string,
  prefix: string,
  app: string,
  record: unknown,
  generation: string,
  { gcloud = realGcloud }: GcloudOption = {},
): Promise<void> {
  checkWrite(app, generation);
  checkFor(prefix)(app, record);
  await upload(recordUrl(bucket, prefix, app), record, generation, gcloud);
}

/** Deletes prefix/<app>.json (or sleep/), only at the generation that was read. */
export async function deleteRecord(bucket: string, prefix: string, app: string, generation: string, { gcloud = realGcloud }: GcloudOption = {}): Promise<void> {
  if (!APP.test(app)) throw new Error(`not an app name: ${app}`);
  if (!GENERATION.test(String(generation)) || String(generation) === "0") throw new Error(`bad generation ${generation}`);
  if (![ARCHIVE_PREFIX, WARNINGS_PREFIX, SLEEP_PREFIX].includes(prefix)) throw new Error(`unknown record prefix ${prefix}`);
  await remove(recordUrl(bucket, prefix, app), generation, gcloud);
}

// ---------------------------------------------------------------------------------------------
// Preview records, previews/<app>/<n>.json. A
// two-level folder, so not the readers above, which accept only <prefix>/<app>.json.

/**
 * Every preview record: read-only and tolerant. Each object named previews/<app>/<n>.json is read at
 * the generation listed; a valid record (live or tombstone) lands in `records`, anything else is one line in
 * `problems` and left out, never fatal: one bad record must not stop every app's publish. Every such object, readable
 * or not, is in `objects` (it counts for the pruning rule). Throws only when previews/ cannot be listed at all:
 * publishing without the records would remove every preview.
 * With previews on (generator/slots.ts previewsOn), first the slot claims under preview-slots/
 * (`claims`; a failure to read them throws, as for previews/), then the records with their creation times
 * (`created`). With previews off the calls are exactly those of before, and preview-slots/ is never read.
 */
export async function readPreviewRecords(
  bucket: string,
  { gcloud = realGcloud, config }: GcloudOption & { config: Pick<PlatformConfig, "registry"> & Partial<Pick<PlatformConfig, "profile" | "previews">> },
): Promise<PreviewsRead> {
  const on = previewsOn(config);
  const out: PreviewsRead = on
    ? { records: {}, generations: {}, objects: [], problems: [], created: {} }
    : { records: {}, generations: {}, objects: [], problems: [] };
  let listed: Listed<"revision" | "created">[];
  try {
    if (on) out.claims = await readClaims(gcloudStore(gcloud), bucket);
    listed = await gcloudStore(gcloud).list(bucket, `${PREVIEWS_PREFIX}/`, { recursive: true, fields: on ? ["revision", "created"] : ["revision"] });
  } catch (error) {
    if (error instanceof BucketMissing) return out;
    if (error instanceof StoreError)
      throw new Error(`listing gs://${bucket}/${on ? "preview-slots/ or previews/" : `${PREVIEWS_PREFIX}/`} failed: ${lastLine(error.detail)}`, {
        cause: error,
      });
    throw error;
  }
  for (const { name: listedName, generation, created } of listed.map((o) => ({ ...asGcloudObject(o), created: o.created }))) {
    const name = String(listedName).replace(/^gs:\/\/[^/]+\//, "");
    const parsed = previewObjectName(name);
    if (!parsed) {
      out.problems.push(`gs://…/${PREVIEWS_PREFIX}/…: an object not named ${PREVIEWS_PREFIX}/<app>/<number>.json, left out`);
      continue;
    }
    const key = previewKey(parsed.app, parsed.number);
    const read = GENERATION.test(String(generation))
      ? await readOne(`gs://${bucket}/${name}`, generation!, parsed.app, (app, record) => checkPreviewRecord(app, parsed.number, record, config), gcloud)
      : { error: `${key}: no generation in the listing` };
    if ("error" in read) {
      out.objects.push({ ...parsed, slot: null });
      out.problems.push(`preview record ${key} left out: ${read.error.split(": ").slice(1).join(": ") || read.error}`);
      continue;
    }
    const record = read.record as PreviewRecord;
    out.records[key] = record;
    out.generations[key] = String(generation);
    if (on && created !== undefined) out.created![key] = created;
    out.objects.push({ ...parsed, slot: record.slot });
  }
  return out;
}

/** Writes previews/<app>/<n>.json: created if `generation` is "0", else replaced only at that generation. */
export async function writePreviewRecord(
  bucket: string,
  record: PreviewRecord,
  generation: string,
  { gcloud = realGcloud, config, answerRevision = false }: GcloudOption & { config: Pick<PlatformConfig, "registry">; answerRevision?: boolean },
): Promise<string | null> {
  checkWrite(record.app, generation);
  checkPreviewRecord(record.app, record.number, record, config);
  return upload(`gs://${bucket}/${previewObject(record.app, record.number)}`, record, generation, gcloud, answerRevision);
}

/** Deletes previews/<app>/<n>.json, only at the generation that was read. */
export async function deletePreviewRecord(
  bucket: string,
  app: string,
  number: number,
  generation: string,
  { gcloud = realGcloud }: GcloudOption = {},
): Promise<void> {
  if (!APP.test(app) || !Number.isSafeInteger(number) || number < 1) throw new Error(`not a preview: ${app}/${number}`);
  if (!GENERATION.test(String(generation)) || String(generation) === "0") throw new Error(`bad generation ${generation}`);
  await remove(`gs://${bucket}/${previewObject(app, number)}`, generation, gcloud);
}
