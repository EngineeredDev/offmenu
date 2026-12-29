// The capability probe:
// proves, bucket by bucket, that an S3 server keeps the guarantees the
// records depend on, and records the result. The S3 store refuses every write to a bucket without a passing record
// (s3.ts gate); reads need none. Cloud Storage documents these guarantees, so the `gcs` stores skip the probe.
//
// Everything the probe writes is under storage-probe/: its test objects (storage-probe/objects/<32 hex>.txt in the
// bucket probed, deleted at the end, except in the deploy log bucket, whose Object Lock keeps one for the retention
// period) and the records (storage-probe/<bucket>.json in the manifests bucket). It fails closed: an error, a missing
// answer or a 409 is never read as a guarantee kept.
//
// node: modules and this folder only.
import { createHash, randomBytes } from "node:crypto";

import { PreconditionFailed } from "./types.ts";
import type { ObjectStore, Revision } from "./types.ts";
import type { S3Store } from "./s3.ts";

export const PROBE = {
  /** Every object the probe writes is under this prefix, and no other writer may write there. */
  prefix: "storage-probe/",
  /** A record older than this, by its object's creation time against the server's time, does not count. */
  maxAgeDays: 30,
  /** The probe that wrote a record: a record of another version does not count. */
  tool: "offmenu-probe/1",
  /** The deploy log's retention: Object Lock must keep every object at least this long. */
  retentionDays: 400,
  /** The largest difference between the server's Date header and an object's creation time. */
  clockMinutes: 15,
} as const;

/** The installation's buckets, each probed on its own (encryption, versioning and Object Lock are set per bucket). */
export type BucketPurpose = "manifests" | "static" | "deployLog" | "sqliteBackups" | "accessLog";

/** One run of the probe on one bucket: one line per guarantee ("<guarantee>: ok" or "<guarantee>: FAILED (…)"). */
export interface ProbeResult {
  v: 1;
  tool: typeof PROBE.tool;
  bucket: string;
  purpose: BucketPurpose;
  profile: "cloud" | "local";
  endpoint: string;
  server: string | null;
  at: string;
  ok: boolean;
  lines: string[];
}

/** The record of a bucket, in the manifests bucket. */
export const probeRecordKey = (bucket: string): string => `${PROBE.prefix}${bucket}.json`;

const DAY = 24 * 60 * 60 * 1000;

/**
 * The guarantees a bucket of `purpose` must pass in `profile`, in the order the probe writes them. The deploy log skips
 * the replace, delete and MD5 tests and checks Object Lock; the local profile skips the public-read test.
 */
export function requiredLines(purpose: BucketPurpose, profile: "cloud" | "local"): string[] {
  const lines = ["create-only", "strong listing", "server time"];
  if (purpose !== "deployLog") lines.push("etag is md5", "conditional replace", "conditional delete");
  if (profile === "cloud") lines.push("no public read");
  if (purpose === "deployLog") lines.push("object lock");
  return lines;
}

/**
 * Why a probe record does not let a writer write to `bucket` on `endpoint`, or null when it does: it must be this
 * version's, for this bucket, its purpose, the profile and the endpoint, with exactly the lines that purpose and profile
 * need, each "ok", and at most PROBE.maxAgeDays old by its object's creation time (`created`) against the server's time
 * (`serverNow`), both in milliseconds.
 */
export function probeRecordProblem(
  record: unknown,
  {
    bucket,
    purpose,
    profile,
    endpoint,
    created,
    serverNow,
  }: { bucket: string; purpose: BucketPurpose; profile: "cloud" | "local"; endpoint: string; created: number; serverNow: number },
): string | null {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "not a probe record";
  const r = record as Partial<ProbeResult>;
  if (r.v !== 1 || r.tool !== PROBE.tool) return `written by another version of the probe (${String(r.tool)}), not ${PROBE.tool}`;
  if (r.bucket !== bucket) return `it is for bucket ${String(r.bucket)}, not ${bucket}`;
  if (r.purpose !== purpose) return `it is a probe of a ${String(r.purpose)} bucket, not of the ${purpose} bucket`;
  if (r.profile !== profile) return `it was run for the ${String(r.profile)} profile, not ${profile}`;
  if (r.endpoint !== endpoint) return `it is for endpoint ${String(r.endpoint)}, not ${endpoint}`;
  if (!Array.isArray(r.lines) || r.lines.some((line) => typeof line !== "string" || / FAILED/.test(line))) return "a guarantee failed";
  const want = requiredLines(purpose, profile).map((name) => `${name}: ok`);
  if (r.lines.length !== want.length || want.some((line) => !r.lines!.includes(line)))
    return `its lines are not those of a ${purpose} bucket in the ${profile} profile (${want.map((l) => l.split(":")[0]).join(", ")})`;
  if (r.ok !== true) return "it says ok: false";
  if (!Number.isFinite(created) || !Number.isFinite(serverNow)) return "its age is unknown (no creation time or no server time)";
  if (serverNow - created > PROBE.maxAgeDays * DAY) return `older than ${PROBE.maxAgeDays} days`;
  return null;
}

/** What probe() needs of a store: the contract, plus the S3 additions when the store has them. */
export type ProbeStore = ObjectStore & Partial<Pick<S3Store, "endpoint" | "unsignedStatus" | "objectLock" | "serverName">>;

const md5 = (bytes: Buffer) => createHash("md5").update(bytes).digest("hex");
const short = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 200);

/**
 * Probes one bucket (see the header): a second create-only write is refused; a write with a wrong ETag is refused and
 * one with the right ETag succeeds; a delete with a wrong ETag is refused and one with the right ETag deletes; the
 * ETag of a single PUT is the MD5 of its bytes; a write is listed at once; the server sends its time; in the cloud
 * profile an unsigned read is refused. The deploy log bucket: create-only, listing, server time, and Object Lock with
 * at least PROBE.retentionDays (its writers never overwrite or delete, and Object Lock refuses both).
 */
export async function probe(store: ProbeStore, bucket: string, purpose: BucketPurpose, { profile }: { profile: "cloud" | "local" }): Promise<ProbeResult> {
  const lines: string[] = [];
  const ok = (name: string) => lines.push(`${name}: ok`);
  const failed = (name: string, why: string) => lines.push(`${name}: FAILED (${why})`);
  const at = await store.serverTime(bucket, `${PROBE.prefix}objects/`).catch(() => null);
  const created: string[] = [];
  const key = `${PROBE.prefix}objects/${randomBytes(16).toString("hex")}.txt`;
  const first = Buffer.from(`offmenu capability probe ${key}\n`);
  const deployLog = purpose === "deployLog";
  let current: Revision | null = null;
  try {
    // Create-only.
    let wrote = false;
    try {
      current = await store.put(bucket, key, first, { ifAbsent: true, contentType: "text/plain" });
      created.push(key);
      wrote = true;
    } catch (error) {
      failed("create-only", `the first create-only write was refused: ${short(error)}`);
    }
    if (wrote) {
      try {
        await store.put(bucket, key, first, { ifAbsent: true, contentType: "text/plain" });
        failed("create-only", "a second create-only write of one key was accepted");
      } catch (error) {
        if (error instanceof PreconditionFailed) ok("create-only");
        else failed("create-only", short(error));
      }
    }

    // Strong listing and the server's time.
    let listedAt: string | undefined;
    try {
      const listed = (await store.list(bucket, `${PROBE.prefix}objects/`, { recursive: true, fields: ["revision", "created"] })).find((o) => o.key === key);
      listedAt = listed?.created;
      if (listed) ok("strong listing");
      else failed("strong listing", "a write was not listed at once");
    } catch (error) {
      failed("strong listing", short(error));
    }
    if (at === null) failed("server time", "the server sends no Date header");
    else if (listedAt !== undefined && Math.abs(Date.parse(at) - Date.parse(listedAt)) > PROBE.clockMinutes * 60_000)
      failed("server time", `the Date header and the object's creation time differ by more than ${PROBE.clockMinutes} minutes`);
    else ok("server time");

    if (!deployLog) {
      // The ETag of a single PUT is the MD5 of its bytes.
      if (current !== null && current === `"${md5(first)}"`) ok("etag is md5");
      else failed("etag is md5", "the ETag of a single PUT is not the MD5 of its bytes (KMS encryption, or the server's own rule)");

      // Conditional replace.
      const second = Buffer.from(`${first.toString()}second\n`);
      const wrong = `"${md5(Buffer.from(`not ${key}`))}"` as Revision;
      try {
        await store.put(bucket, key, second, { ifRevision: wrong, contentType: "text/plain" });
        failed("conditional replace", "a write with a wrong ETag was accepted");
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) failed("conditional replace", short(error));
        else if (current === null) failed("conditional replace", "not tested: the first write failed");
        else {
          try {
            await store.put(bucket, key, second, { ifRevision: current, contentType: "text/plain" });
            ok("conditional replace");
          } catch (inner) {
            failed("conditional replace", `a write with the right ETag was refused: ${short(inner)}`);
          }
        }
      }

      // Conditional delete, from the object as it is now.
      try {
        const now = await store.head(bucket, key, { fields: ["revision"] });
        if (!now?.revision) throw new Error("not tested: the probe object is gone");
        try {
          await store.delete(bucket, key, { ifRevision: wrong });
          failed("conditional delete", "a delete with a wrong ETag was accepted");
        } catch (error) {
          if (!(error instanceof PreconditionFailed)) throw error;
          try {
            await store.delete(bucket, key, { ifRevision: now.revision });
          } catch (inner) {
            throw new Error(`a delete with the right ETag was refused: ${short(inner)}`, { cause: inner });
          }
          if ((await store.head(bucket, key, { fields: ["revision"] })) === null) ok("conditional delete");
          else failed("conditional delete", "the object is still there after its delete");
        }
      } catch (error) {
        failed("conditional delete", short(error));
      }
    }

    // No public read (the cloud profile).
    if (profile === "cloud") {
      const target = `${PROBE.prefix}objects/${randomBytes(16).toString("hex")}.txt`;
      try {
        await store.put(bucket, target, Buffer.from("offmenu capability probe: public read\n"), { ifAbsent: true, contentType: "text/plain" });
        created.push(target);
        const status = store.unsignedStatus ? await store.unsignedStatus(bucket, target) : null;
        if (status === 401 || status === 403) ok("no public read");
        else failed("no public read", status === null ? "this store cannot make an unsigned read" : `an unsigned read was answered ${status}`);
      } catch (error) {
        failed("no public read", short(error));
      }
    }

    if (deployLog) {
      try {
        const lock = store.objectLock ? await store.objectLock(bucket) : null;
        if (!lock) failed("object lock", "this store cannot read the bucket's Object Lock");
        else if (!lock.versioning) failed("object lock", "versioning is off");
        else if (lock.days === null) failed("object lock", "no default Object Lock retention");
        else if (lock.days < PROBE.retentionDays) failed("object lock", `the retention is ${lock.days} days, at least ${PROBE.retentionDays} needed`);
        else ok("object lock");
      } catch (error) {
        failed("object lock", short(error));
      }
    }
  } finally {
    // The deploy log keeps its probe objects (Object Lock); every other bucket is left as it was.
    if (!deployLog) for (const name of created) await store.delete(bucket, name).catch(() => "left behind");
  }
  return {
    v: 1,
    tool: PROBE.tool,
    bucket,
    purpose,
    profile,
    endpoint: store.endpoint ?? "",
    server: store.serverName?.() ?? null,
    at: at ?? new Date(0).toISOString(),
    ok: lines.every((line) => line.endsWith(": ok")),
    lines,
  };
}

/** Writes the record of one probe run to storage-probe/<bucket>.json in the manifests bucket (replacing an older one). */
export async function writeProbeRecord(store: ObjectStore, manifestsBucket: string, result: ProbeResult): Promise<void> {
  await store.put(manifestsBucket, probeRecordKey(result.bucket), Buffer.from(`${JSON.stringify(result, null, 2)}\n`), {
    contentType: "application/json",
    cacheControl: "no-store",
  });
}
