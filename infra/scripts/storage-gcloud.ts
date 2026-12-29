// The laptop's route of the Cloud Storage provider:
// ObjectStore over `gcloud storage`. Each method issues one argument list
// of the forms the callers used before the store existed, and reads the output those callers read:
//
//   list   storage objects list gs://<bucket>/<prefix>{*|**} --format=json(name,<fields>,noncurrent_time,time_deleted,soft_delete_time)
//   get    storage cat gs://<bucket>/<key>[#<generation>]
//   head   storage objects describe gs://<bucket>/<key> --format=json(<fields>)
//   put    storage cp <temporary file> gs://<bucket>/<key> [--if-generation-match=<g> [--print-created-message]] [--content-type=<t>]
//          [--cache-control=<c>]
//   delete storage rm gs://<bucket>/<key> [--if-generation-match=<g>]
//
// The runner is a Gcloud (lib.ts): gcloudFor(config) with Cloud Storage. With S3 the runner is a
// store runner (storeRunner below), which carries its ObjectStore: gcloudStore() returns that store, and the callers
// that still issue a `gcloud storage` list themselves take the store's path when storeOf() finds one. A store runner
// runs no `gcloud storage` list. This file loads lib.ts, so it stays outside providers/: the CI publisher must not load
// lib.ts.
import { randomBytes } from "node:crypto";
import { basename } from "node:path";

import { CLOUD_STORAGE_GUARANTEES, generationMatch, gsUrl, md5Hex } from "../../providers/storage/gcs.ts";
import { BucketMissing, PreconditionFailed, RevisionGone, StoreError, asRevision } from "../../providers/storage/types.ts";
import type { Listed, ListOptions, ObjectField, ObjectStore, Precondition, PutOptions, Revision } from "../../providers/storage/types.ts";
import { notFound, withTempFile } from "./lib.ts";
import type { Gcloud, RunResult } from "./lib.ts";

/** gcloud's name for each field, in the order a request without `fields` asks for them. */
const GCLOUD_FIELD: Record<ObjectField, string> = { revision: "generation", md5: "md5_hash", created: "creation_time", updated: "update_time", size: "size" };
const ALL_FIELDS = Object.keys(GCLOUD_FIELD) as ObjectField[];
/** Asked for on every listing, and every entry that has one is dropped: live objects only (releases.ts liveObjects says why). */
const NOT_LIVE = ["noncurrent_time", "time_deleted", "soft_delete_time"];

/** gcloud's stderr when the precondition of a write or delete did not hold: the pattern the callers used before the store. */
export const preconditionFailed = (stderr: string): boolean => /412|precondition/i.test(stderr);

/** No absent object or prefix (an empty listing): what gcloud says when a pattern matches nothing. */
const matchedNothing = (stderr: string): boolean => /matched no objects|No URLs matched/i.test(stderr);

/**
 * Whether a conditional call failed on its precondition. The object's address, the bucket's and the local file's path
 * are each replaced by a space first, so a "412" in a key, a digest or a bucket name is never read as the status, and
 * the text on either side of a removed name never joins into one.
 */
const refusedPrecondition = (stderr: string, names: string[]): boolean =>
  preconditionFailed(names.filter(Boolean).reduce((text, name) => text.split(name).join(" "), stderr));

/**
 * The generation a conditional `storage cp --print-created-message` wrote, from gcloud's own line "Created:
 * gs://<bucket>/<key>#<generation>" (on stderr): the write's own answer, so no later write can stand in for it. Release
 * A writer that backs out turns exactly the record it wrote into a tombstone.
 */
export function createdGeneration(stderr: string, url: string): Revision | null {
  for (const line of stderr.split("\n")) {
    const text = line.trim();
    if (!text.startsWith(`Created: ${url}#`)) continue;
    const generation = text.slice(`Created: ${url}#`.length);
    if (/^[0-9]{1,20}$/.test(generation)) return asRevision(generation);
  }
  return null;
}

/** One object as `gcloud storage objects list|describe --format=json(...)` prints it. */
type Printed = Record<string, unknown>;

function toListed<F extends ObjectField>(bucket: string, item: Printed, fields: readonly F[]): Listed<F> {
  const out: Record<string, unknown> = { key: String(item.name ?? "").replace(`gs://${bucket}/`, "") };
  for (const field of fields) {
    const value = item[GCLOUD_FIELD[field]];
    // An empty generation is left out, so the caller reports that one object ("no generation"), as before the store.
    if (value === undefined || value === null || (field === "revision" && value === "")) continue;
    if (field === "revision") out.revision = asRevision(String(value));
    else if (field === "md5") out.md5 = md5Hex(String(value));
    else if (field === "size") out.size = Number(value);
    else out[field] = String(value);
  }
  return out as Listed<F>;
}

export interface GcloudStoreOptions {
  /** Milliseconds each gcloud call may take; absent: the runner's default. */
  timeout?: number;
}

/**
 * ObjectStore over a Gcloud runner. A failed call throws StoreError (PreconditionFailed, RevisionGone, BucketMissing)
 * whose `detail` is gcloud's stderr and whose message is the runner's own (`gcloud failed (<code>): <stderr>`).
 */
export function gcloudStore(gcloud: Gcloud, { timeout }: GcloudStoreOptions = {}): ObjectStore {
  const attached = storeOf(gcloud);
  if (attached) return attached;
  const run = (args: string[]) => gcloud(["storage", ...args], { allowFailure: true, ...(timeout ? { timeout } : {}) });
  const fail = (result: RunResult, kind: typeof StoreError = StoreError) =>
    new kind(`gcloud failed (${result.code}): ${result.stderr.trim()}`, result.stderr, undefined);
  const parse = (result: RunResult): unknown => JSON.parse(result.stdout || "[]");

  const store: ObjectStore = {
    guarantees: CLOUD_STORAGE_GUARANTEES,
    url: gsUrl,
    async serverTime(bucket, scratch) {
      // A new name each call, so two runs never meet on one key; a run that stops before the delete leaves it behind
      // for the caller's clean-up of `scratch`.
      const key = `${scratch}${randomBytes(16).toString("hex")}.json`;
      await store.put(bucket, key, Buffer.from('{"v":1}\n'), { ifAbsent: true, contentType: "application/json" });
      const written = await store.head(bucket, key, { fields: ["revision", "created"] });
      if (written?.created === undefined || !Number.isFinite(Date.parse(written.created)))
        throw new StoreError(`server time of ${gsUrl(bucket, key)}: no creation time`, "");
      await store.delete(bucket, key, written.revision ? { ifRevision: written.revision } : {}).catch(() => "left behind");
      return new Date(Date.parse(written.created)).toISOString();
    },
    async list<F extends ObjectField = ObjectField>(bucket: string, prefix: string, options: ListOptions<F>): Promise<Listed<F>[]> {
      const fields = (options.fields ?? ALL_FIELDS) as readonly F[];
      const format = ["name", ...fields.map((f) => GCLOUD_FIELD[f]), ...NOT_LIVE].join(",");
      const result = await run(["objects", "list", `${gsUrl(bucket, prefix)}${options.recursive ? "**" : "*"}`, `--format=json(${format})`]);
      if (result.code !== 0) {
        // Only "matched nothing" is an empty prefix; any other 404 (a missing bucket, in gcloud's words or not) is the
        // missing-bucket case every caller had a branch for.
        if (matchedNothing(result.stderr)) return [];
        if (notFound(result.stderr)) throw fail(result, BucketMissing);
        throw fail(result);
      }
      return (parse(result) as Printed[]).filter((o) => NOT_LIVE.every((field) => !o[field])).map((o) => toListed(bucket, o, fields));
    },
    async get(bucket, key, { revision }: { revision?: Revision } = {}) {
      const result = await run(["cat", `${gsUrl(bucket, key)}${revision === undefined ? "" : `#${revision}`}`]);
      if (result.code !== 0) {
        if (!notFound(result.stderr)) throw fail(result);
        if (revision === undefined) return null;
        throw fail(result, RevisionGone);
      }
      const body = Buffer.from(result.stdout, "utf8");
      return revision === undefined ? { body } : { body, revision };
    },
    async head<F extends ObjectField = ObjectField>(bucket: string, key: string, options: { fields?: readonly F[] } = {}): Promise<Listed<F> | null> {
      const fields = (options.fields ?? ALL_FIELDS) as readonly F[];
      const result = await run(["objects", "describe", gsUrl(bucket, key), `--format=json(${fields.map((f) => GCLOUD_FIELD[f]).join(",")})`]);
      if (result.code !== 0) {
        if (notFound(result.stderr)) return null;
        throw fail(result);
      }
      return toListed(bucket, { name: key, ...(parse(result) as Printed) }, fields);
    },
    async put(bucket, key, body, options: PutOptions & Precondition = {}) {
      const condition = generationMatch(options);
      const flags: string[] = [];
      if (condition !== undefined) flags.push(`--if-generation-match=${condition}`);
      // A conditional write that must know the generation it wrote (a new preview record) asks gcloud for it.
      const answer = condition !== undefined && options.answerRevision === true;
      if (answer) flags.push("--print-created-message");
      if (options.contentType) flags.push(`--content-type=${options.contentType}`);
      if (options.cacheControl) flags.push(`--cache-control=${options.cacheControl}`);
      let path = "";
      // The file keeps the key's name: with no --content-type, gcloud guesses the type from it.
      const result = await withTempFile("offmenu-store-", basename(key), body, (file) => {
        path = file;
        return run(["cp", file, gsUrl(bucket, key), ...flags]);
      });
      if (result.code === 0) return answer ? createdGeneration(result.stderr, gsUrl(bucket, key)) : null;
      const refused = condition !== undefined && refusedPrecondition(result.stderr, [gsUrl(bucket, key), `gs://${bucket}`, path]);
      throw fail(result, refused ? PreconditionFailed : StoreError);
    },
    async delete(bucket, key, options: Precondition = {}) {
      const condition = generationMatch(options);
      const result = await run(["rm", gsUrl(bucket, key), ...(condition === undefined ? [] : [`--if-generation-match=${condition}`])]);
      if (result.code === 0) return "deleted";
      if (condition === undefined) {
        if (notFound(result.stderr)) return "absent";
        throw fail(result);
      }
      if (refusedPrecondition(result.stderr, [gsUrl(bucket, key), `gs://${bucket}`])) throw fail(result, PreconditionFailed);
      throw fail(result);
    },
  };
  return store;
}

const STORE = Symbol("offmenu.storage.store");

/**
 * A Gcloud that carries `store` for the callers that take a runner. A `gcloud storage` list is
 * refused (a caller must use the store); any other list goes to `rest` (gcloud for a Google provider beside S3), else is
 * refused with one line.
 */
export function storeRunner(store: ObjectStore, rest?: Gcloud): Gcloud {
  const runner: Gcloud = async (args, options) => {
    if (args[0] === "storage")
      throw new Error(`gcloud storage ${args.slice(1, 3).join(" ")}: this installation's storage is not Cloud Storage; the caller must use its store`);
    if (rest) return rest(args, options);
    throw new Error(`gcloud ${args.slice(0, 2).join(" ")}: this installation has no Google provider, so it runs no gcloud`);
  };
  Object.defineProperty(runner, STORE, { value: store });
  return runner;
}

/** The store a store runner carries, or null for gcloud itself. */
export const storeOf = (gcloud: Gcloud): ObjectStore | null => (gcloud as Gcloud & { [STORE]?: ObjectStore })[STORE] ?? null;
