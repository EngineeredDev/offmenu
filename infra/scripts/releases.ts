// Release records in the manifests bucket.
//
//   gs://<bucket>/releases/<app>.json            the current release of each app: what publish
//                                                generates the app's Deployment from
//
// The history of deploys is the deploy log (infra/scripts/deploy-log.ts, its own bucket with a retention policy).
//
// Flux reads only gs://<bucket>/offmenu/ (platform/flux/sync.yaml `prefix: offmenu/`), so nothing
// here reaches the cluster until publish.ts regenerates offmenu/ from it. The bucket is
// versioned; overwritten releases stay readable as noncurrent versions until the bucket's
// lifecycle deletes them (30 days, or 20 newer versions).
//
// Writes use Cloud Storage generation preconditions, so two deploys of one app cannot both
// believe they won: the record is written only if it is still the generation the deploy read.
import { BucketMissing, PreconditionFailed, StoreError, asRevision } from "../../providers/storage/types.ts";
import type { ObjectStore } from "../../providers/storage/types.ts";
import { APP_NAME as APP, gcloud as realGcloud } from "./lib.ts";
import type { Gcloud } from "./lib.ts";
import { gcloudStore } from "./storage-gcloud.ts";

/**
 * One object as `gcloud storage objects list --format=json(...)` prints it: only the fields asked
 * for are present.
 */
export interface GcloudObject {
  name: string;
  generation?: string | number;
  md5_hash?: string;
  creation_time?: string;
  noncurrent_time?: string;
  time_deleted?: string;
  soft_delete_time?: string;
}

/** The injected gcloud of the readers and writers here; the real one by default. */
export interface GcloudOption {
  gcloud?: Gcloud;
}

/** readReleases()'s result. Each record is as the bucket holds it, not checked here. */
export interface ReleasesRead {
  releases: Record<string, unknown>;
  generations: Record<string, string>;
  errors: string[];
}

export const RELEASES_PREFIX = "releases";
// A store's revision as a listing gives it: a Cloud Storage generation, or an S3 ETag (quoted MD5).
// "0" stays the create-only sentinel: no ETag is "0".
const GENERATION = /^([0-9]{1,20}|"[0-9a-f]{32}")$/;

/**
 * Live objects only. On this versioned bucket `gcloud storage objects list` (SDK 587) also
 * returned a noncurrent version of a deleted file, marked only by `noncurrent_time`; `gcloud storage ls` did not. Counting it
 * as live would report an app that no longer exists.
 */
export const liveObjects = <T extends Pick<GcloudObject, "noncurrent_time" | "time_deleted" | "soft_delete_time">>(objects: T[]): T[] =>
  objects.filter((o) => !o.noncurrent_time && !o.time_deleted && !o.soft_delete_time);

export const releaseUrl = (bucket: string, app: string): string => `gs://${bucket}/${RELEASES_PREFIX}/${app}.json`;
const releaseKey = (app: string): string => `${RELEASES_PREFIX}/${app}.json`;

/** A conflicting concurrent write: someone changed the record since it was read. */
export class ReleaseConflict extends Error {}

/**
 * Pure: turns `gcloud storage objects list --format=json(name,generation)` output for
 * releases/* into { <app>: generation }, with an error per object that is not <app>.json, so a
 * mistyped object cannot silently hide a release.
 */
export function parseReleaseListing(objects: Pick<GcloudObject, "name" | "generation">[]): { generations: Record<string, string>; errors: string[] } {
  const generations: Record<string, string> = {};
  const errors: string[] = [];
  for (const { name, generation } of objects) {
    const file = name.startsWith(`${RELEASES_PREFIX}/`) ? name.slice(RELEASES_PREFIX.length + 1) : null;
    const match = file?.match(/^(.+)\.json$/);
    if (!match || !APP.test(match[1])) {
      errors.push(`gs://…/${name}: release objects are named ${RELEASES_PREFIX}/<app name>.json`);
      continue;
    }
    if (!GENERATION.test(String(generation))) {
      errors.push(`gs://…/${name}: no generation in the listing`);
      continue;
    }
    generations[match[1]] = String(generation);
  }
  return { generations, errors };
}

/** Lists releases/* and returns { <app>: generation } plus listing errors. Read-only. */
export async function listReleases(
  bucket: string,
  { gcloud = realGcloud }: GcloudOption = {},
): Promise<{ generations: Record<string, string>; errors: string[] }> {
  let listed;
  try {
    listed = await gcloudStore(gcloud).list(bucket, `${RELEASES_PREFIX}/`, { recursive: false, fields: ["revision"] });
  } catch (error) {
    if (error instanceof BucketMissing) return { generations: {}, errors: [] };
    if (error instanceof StoreError) throw new Error(`listing gs://${bucket}/${RELEASES_PREFIX}/ failed: ${error.detail.trim()}`, { cause: error });
    throw error;
  }
  return parseReleaseListing(listed.map((o) => ({ name: o.key, generation: o.revision })));
}

/** Reads one exact generation of a release object. Read-only. */
async function catGeneration(bucket: string, app: string, generation: string, store: ObjectStore): Promise<unknown> {
  const read = await store.get(bucket, releaseKey(app), { revision: asRevision(generation) });
  try {
    return JSON.parse(read!.body.toString("utf8"));
  } catch (error) {
    throw new Error(`${releaseUrl(bucket, app)}#${generation}: not valid JSON: ${error.message}`);
  }
}

/**
 * Reads every current release. Returns { releases: { <app>: record }, generations, errors }.
 * Each record is read at the generation the listing returned, so records and generations match.
 */
export async function readReleases(bucket: string, { gcloud = realGcloud }: GcloudOption = {}): Promise<ReleasesRead> {
  const { generations, errors } = await listReleases(bucket, { gcloud });
  const store = gcloudStore(gcloud);
  const releases: Record<string, unknown> = {};
  for (const [app, generation] of Object.entries(generations)) {
    try {
      releases[app] = await catGeneration(bucket, app, generation, store);
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { releases, generations, errors };
}

/**
 * Reads one app's current release: { record, generation }; record null and generation "0" when
 * there is none ("0" is what a create-only precondition expects). Read-only.
 */
export async function readRelease(bucket: string, app: string, { gcloud = realGcloud }: GcloudOption = {}): Promise<{ record: unknown; generation: string }> {
  if (!APP.test(app)) throw new Error(`not an app name: ${app}`);
  const store = gcloudStore(gcloud);
  let head;
  try {
    head = await store.head(bucket, releaseKey(app), { fields: ["revision"] });
  } catch (error) {
    if (error instanceof StoreError) throw new Error(`reading ${releaseUrl(bucket, app)} failed: ${error.detail.trim()}`, { cause: error });
    throw error;
  }
  if (!head) return { record: null, generation: "0" };
  const generation = String(head.revision);
  if (!GENERATION.test(generation)) throw new Error(`${releaseUrl(bucket, app)}: no generation`);
  return { record: await catGeneration(bucket, app, generation, store), generation };
}

/** Writes the record created only if absent ("0"), else only at that generation. */
async function upload(bucket: string, app: string, content: string, ifGenerationMatch: string, gcloud: Gcloud): Promise<void> {
  const url = releaseUrl(bucket, app);
  const precondition = ifGenerationMatch === "0" ? { ifAbsent: true as const } : { ifRevision: asRevision(ifGenerationMatch) };
  try {
    await gcloudStore(gcloud).put(bucket, releaseKey(app), Buffer.from(content), {
      ...precondition,
      contentType: "application/json",
      cacheControl: "no-store",
    });
  } catch (error) {
    if (error instanceof PreconditionFailed)
      throw new ReleaseConflict(`${url} changed since it was read (generation is no longer ${ifGenerationMatch})`, { cause: error });
    if (error instanceof StoreError) throw new Error(`writing ${url} failed: ${error.detail.trim()}`, { cause: error });
    throw error;
  }
}

export const formatRecord = (record: unknown): string => `${JSON.stringify(record, null, 2)}\n`;

/**
 * CHANGES STATE. Writes releases/<app>.json only if its generation is still `ifGenerationMatch`
 * ("0": only if there is none). Throws ReleaseConflict when another write got there first.
 * Returns the new generation.
 */
export async function writeRelease(
  bucket: string,
  app: string,
  record: unknown,
  ifGenerationMatch: string,
  { gcloud = realGcloud }: GcloudOption = {},
): Promise<string> {
  if (!APP.test(app) || !GENERATION.test(ifGenerationMatch)) throw new Error("bad release write arguments");
  await upload(bucket, app, formatRecord(record), ifGenerationMatch, gcloud);
  const { generation } = await readRelease(bucket, app, { gcloud });
  return generation;
}

/**
 * CHANGES STATE. Puts the record back to what it was before this deploy wrote `ourGeneration`:
 * the previous record, or no object when there was none. Used only when the publish that should
 * have followed the write was refused before uploading anything.
 */
export async function restoreRelease(
  bucket: string,
  app: string,
  previous: unknown,
  ourGeneration: string,
  { gcloud = realGcloud }: GcloudOption = {},
): Promise<void> {
  if (previous) {
    await upload(bucket, app, formatRecord(previous), ourGeneration, gcloud);
    return;
  }
  try {
    await gcloudStore(gcloud).delete(bucket, releaseKey(app), { ifRevision: asRevision(ourGeneration) });
  } catch (error) {
    if (error instanceof PreconditionFailed) throw new ReleaseConflict(`${releaseUrl(bucket, app)} changed again; not removed`, { cause: error });
    if (error instanceof StoreError) throw new Error(`removing ${releaseUrl(bucket, app)} failed: ${error.detail.trim()}`, { cause: error });
    throw error;
  }
}
