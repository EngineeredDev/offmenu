// The
// reads and writes of preview slot claims, over any ObjectStore, for every writer of previews: `offmenu deploy
// --preview`, `offmenu preview list|delete`, reaper/act.ts --previews and the preview step (infra/scripts/previews-ci.ts).
// Who holds a slot is generator/slots.ts slotHolders; this file only reads, creates and releases claims:
//
//   readClaims   every claim and clock object under preview-slots/, each claim read at the revision listed
//   cleanStale   removes, at the revision read, a claim that names no existing record and is older than
//                PREVIEW.claimStaleMinutes by the server's clock, and a left-over clock object as old
//   adopt        gives each slot whose holder is a live record with no claim a claim naming that holder (create-only)
//   claimNew     steps 2 to 6 of a new preview: create the claim, check that no other record is on the slot, put the
//                content, read the claim, write the record while the claim is younger than the writer deadline (steps 4
//                and 5, by the store's clock), confirm, or back out (a written record becomes a tombstone)
//   retireOwnRecord  turns the record a writer wrote into a tombstone, at the revision it wrote (a back-out)
//   holdForUpdate  an update of an existing preview: goes on when the claim names its record, adopts when the slot has
//                no claim and its record holds it, refuses otherwise
//   releaseClaim deletes a claim at the revision read, only when its body names the releaser's record (and, for a
//                writer's own clean-up, carries its nonce)
//   slotContentClear  the check just before a slot's static content or image is deleted: the claim names nothing else
//                and no other record object is on the slot
//
// node: modules, the storage contract and generator/slots.ts only: the preview step is exported to the manifest
// repository.
import { randomBytes } from "node:crypto";

import { PREVIEW, PREVIEW_CLAIM_MARGIN_MINUTES, PREVIEWS_PREFIX } from "../../generator/records.ts";
import { adoptions, checkSlotClaim, claimObject, claimObjectName, CLOCK_PREFIX, isClockObject, newClaim, SLOTS_PREFIX } from "../../generator/slots.ts";
import type { ClaimsRead, HolderRecord, ListedClaim, SlotClaim } from "../../generator/slots.ts";
import { PreconditionFailed, RevisionGone, StoreError, asRevision } from "../../providers/storage/types.ts";
import type { ObjectStore } from "../../providers/storage/types.ts";

const json = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
/** A claim is about 150 bytes; a larger object is not a claim and is never read whole. */
export const CLAIM_MAX_BYTES = 1024;
/** A record is a few KiB; a larger one is not read whole (it counts as on every slot). */
const RECORD_MAX_BYTES = 64 * 1024;
const short = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 200);

/** Every claim under preview-slots/ at the revision listed, the clock objects, and one line per object left out. */
export async function readClaims(store: ObjectStore, bucket: string): Promise<ClaimsRead> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readOnce(store, bucket);
    } catch (error) {
      // A claim that changed between the listing and the read: list again (twice at most).
      if (!(error instanceof RevisionGone) || attempt >= 3) throw error;
    }
  }
}

async function readOnce(store: ObjectStore, bucket: string): Promise<ClaimsRead> {
  const out: ClaimsRead = { claims: [], clocks: [], problems: [] };
  for (const object of await store.list(bucket, `${SLOTS_PREFIX}/`, { recursive: true, fields: ["revision", "created", "size"] })) {
    if (object.key.startsWith(CLOCK_PREFIX)) {
      if (isClockObject(object.key) && object.revision) out.clocks.push({ key: object.key, revision: object.revision, created: object.created ?? "" });
      else out.problems.push(`${object.key}: not a clock object ${CLOCK_PREFIX}<32 hex>.json, left as it is`);
      continue;
    }
    const named = claimObjectName(object.key);
    if (!named) {
      out.problems.push(`${SLOTS_PREFIX}/…: an object not named ${SLOTS_PREFIX}/<app>/<slot>.json, left out`);
      continue;
    }
    // An object that cannot be read as a claim still counts: its slot is not free, it holds the slot for nobody, and
    // stale clean-up removes it. Only a failure to reach the store stops the whole read.
    const listed: ListedClaim = { ...named, key: object.key, revision: object.revision ?? "", created: object.created ?? "", record: null };
    const odd = (why: string) => out.problems.push(`${object.key}: ${why} (the slot is held for nobody until it is removed as stale)`);
    out.claims.push(listed);
    if (!object.revision) {
      odd("no revision in the listing");
      continue;
    }
    if (object.size !== undefined && object.size > CLAIM_MAX_BYTES) {
      odd(`larger than ${CLAIM_MAX_BYTES} bytes`);
      continue;
    }
    let read: { body: Buffer } | null;
    try {
      read = await store.get(bucket, object.key, { revision: asRevision(object.revision) });
    } catch (error) {
      if (error instanceof RevisionGone) throw error;
      if (error instanceof StoreError && !(error instanceof PreconditionFailed)) throw error;
      // A revision the store cannot use for a read (an S3 ETag that is not a single PUT's): not a claim of ours.
      odd(short(error));
      continue;
    }
    if (read === null) throw new RevisionGone(`read ${store.url(bucket, object.key)}: gone`, "");
    if (read.body.length > CLAIM_MAX_BYTES) {
      odd(`larger than ${CLAIM_MAX_BYTES} bytes`);
      continue;
    }
    try {
      const body: unknown = JSON.parse(read.body.toString("utf8"));
      checkSlotClaim(named.app, named.slot, body);
      listed.record = body.record;
    } catch (error) {
      odd(short(error));
    }
  }
  return out;
}

/** The server's time in milliseconds (never this machine's clock). */
export async function serverNow(store: ObjectStore, bucket: string): Promise<number> {
  return Date.parse(await store.serverTime(bucket, CLOCK_PREFIX));
}

const STALE_MS = PREVIEW.claimStaleMinutes * 60_000;
const WRITER_MS = PREVIEW.claimWriterMinutes * 60_000;
/** Older than the stale limit by `now`; a time the listing did not give counts as old (no claim is kept for ever). */
const older = (created: string, now: number) => !Number.isFinite(Date.parse(created)) || now - Date.parse(created) > STALE_MS;

/**
 * Removes each claim that names no existing record (or none at all) and is older than PREVIEW.claimStaleMinutes by
 * `now` (the server's time), at the revision read, and each clock object as old. The record objects are listed here,
 * after the caller read `now`: a writer whose claim was younger than the writer
 * deadline at its last check wrote its record before the claim reached the stale limit, so this listing shows that
 * record and its claim stays, however long this clean-up took since it read the claims. `existing` (the caller's own
 * earlier listing, by "<app>/<n>", keys or a map keyed so) only adds to that listing. An object counts whether or not
 * it could be read, so an update that rewrote a record between the listing and the read never costs that preview its
 * claim. A claim listed with no creation time counts as old. A refused delete means the claim changed: it is left.
 * Returns the claims kept and one line per removal.
 */
export async function cleanStale(
  store: ObjectStore,
  bucket: string,
  read: ClaimsRead,
  existing: Iterable<string> | Record<string, unknown>,
  now: number,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<{ read: ClaimsRead; lines: string[] }> {
  const records = new Set(Symbol.iterator in existing ? (existing as Iterable<string>) : Object.keys(existing));
  if (read.claims.some((claim) => (claim.record === null || !records.has(claim.record) ? older(claim.created, now) : false))) {
    for (const object of await store.list(bucket, `${PREVIEWS_PREFIX}/`, { recursive: true, fields: [] }))
      records.add(object.key.slice(PREVIEWS_PREFIX.length + 1).replace(/\.json$/, ""));
  }
  const lines: string[] = [];
  const kept: ListedClaim[] = [];
  for (const claim of read.claims) {
    if ((claim.record !== null && records.has(claim.record)) || !older(claim.created, now)) {
      kept.push(claim);
      continue;
    }
    const age = Number.isFinite(Date.parse(claim.created)) ? `older than ${PREVIEW.claimStaleMinutes} minutes` : "listed with no creation time";
    const what = `${claim.key}: a claim of ${claim.record ?? "no record"} with no such record, ${age}`;
    if (dryRun) {
      lines.push(`would remove ${what}`);
      kept.push(claim);
      continue;
    }
    try {
      await store.delete(bucket, claim.key, { ifRevision: asRevision(claim.revision) });
      lines.push(`removed ${what}`);
    } catch (error) {
      kept.push(claim);
      lines.push(
        error instanceof PreconditionFailed
          ? `${claim.key}: changed since it was read; left`
          : error instanceof StoreError && error.status === 404
            ? `${claim.key}: already gone`
            : `${claim.key}: not removed: ${short(error)}`,
      );
    }
  }
  const clocks = [];
  for (const clock of read.clocks) {
    if (!older(clock.created, now) || dryRun) {
      clocks.push(clock);
      continue;
    }
    await store.delete(bucket, clock.key, { ifRevision: asRevision(clock.revision) }).catch(() => clocks.push(clock));
  }
  return { read: { ...read, claims: kept, clocks }, lines };
}

/**
 * Adoption (a standing rule of every run that writes claims): each slot whose holder (slotHolders) is a live record with
 * no claim gets a claim naming that holder, create-only. `refused` is true when a create was refused (another run just
 * adopted, or a writer claimed the slot): the caller reads again. Several live records on one slot: the holder is
 * adopted and the others are reported for `offmenu preview delete`.
 */
export async function adopt(
  store: ObjectStore,
  bucket: string,
  records: Record<string, HolderRecord>,
  created: Record<string, string>,
  read: ClaimsRead,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<{ lines: string[]; adopted: string[]; refused: boolean }> {
  const lines: string[] = [];
  const adopted: string[] = [];
  let refused = false;
  for (const app of [...new Set(Object.values(records).map((r) => r.app))].sort()) {
    for (const { slot, record, others } of adoptions(app, records, read.claims, created)) {
      for (const other of others)
        lines.push(
          `${other} shares slot ${app}-pv${slot} with ${record}, which holds it (written first); ${other} is not published: offmenu preview delete ${app} ${other.split("/")[1]}`,
        );
      if (dryRun) {
        lines.push(`would adopt ${record}: a claim for slot ${app}-pv${slot}`);
        continue;
      }
      const number = Number(record.split("/")[1]);
      try {
        await store.put(bucket, claimObject(app, slot), json(newClaim(app, slot, number, randomBytes(16).toString("hex"))), {
          ifAbsent: true,
          contentType: "application/json",
          cacheControl: "no-store",
        });
        adopted.push(record);
        lines.push(`adopted ${record}: slot ${app}-pv${slot} now has its claim`);
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) throw error;
        refused = true;
      }
    }
  }
  return { lines, adopted, refused };
}

/**
 * The claim of a slot now: its body (null when it cannot be checked), revision and the store's creation time of that
 * revision ("" when the store gave none), or null when there is none.
 */
export async function readClaim(
  store: ObjectStore,
  bucket: string,
  app: string,
  slot: number,
): Promise<{ claim: SlotClaim | null; revision: string; created: string } | null> {
  for (let attempt = 1; ; attempt += 1) {
    const head = await store.head(bucket, claimObject(app, slot), { fields: ["revision", "size", "created"] });
    if (head === null) return null;
    const created = head.created ?? "";
    if (!head.revision || (head.size !== undefined && head.size > CLAIM_MAX_BYTES)) return { claim: null, revision: head.revision ?? "", created };
    let read: { body: Buffer } | null;
    try {
      read = await store.get(bucket, claimObject(app, slot), { revision: head.revision });
    } catch (error) {
      if (error instanceof RevisionGone && attempt < 3) continue;
      if (error instanceof StoreError) throw error;
      // A revision the store cannot use for a read: not a claim of ours, held for nobody.
      return { claim: null, revision: head.revision, created };
    }
    if (read === null) continue;
    try {
      if (read.body.length > CLAIM_MAX_BYTES) throw new Error("too large");
      const body: unknown = JSON.parse(read.body.toString("utf8"));
      checkSlotClaim(app, slot, body);
      return { claim: body, revision: head.revision, created };
    } catch {
      return { claim: null, revision: head.revision, created };
    }
  }
}

/** Creates the claim of `slot` for record <app>/<number>, create-only. Its nonce, or null when it was refused (412, or 409). */
export async function createClaim(store: ObjectStore, bucket: string, app: string, slot: number, number: number): Promise<string | null> {
  const nonce = randomBytes(16).toString("hex");
  try {
    await store.put(bucket, claimObject(app, slot), json(newClaim(app, slot, number, nonce)), {
      ifAbsent: true,
      contentType: "application/json",
      cacheControl: "no-store",
    });
    return nonce;
  } catch (error) {
    if (error instanceof PreconditionFailed) return null;
    throw error;
  }
}

/**
 * Release, always by the body: reads the claim and deletes it at that revision only when it names `record` and, when a
 * writer releases its own claim, carries that writer's `nonce` (two runs of one record, a retry or a second attempt of
 * one pull request, never release each other's claim). "released", "not-ours" (another record, another nonce, or a body
 * that cannot be read), "absent", or "changed" (a refused delete).
 */
export async function releaseClaim(
  store: ObjectStore,
  bucket: string,
  app: string,
  slot: number,
  record: string,
  { nonce }: { nonce?: string } = {},
): Promise<"released" | "not-ours" | "absent" | "changed"> {
  const now = await readClaim(store, bucket, app, slot);
  if (now === null) return "absent";
  if (now.claim?.record !== record || (nonce !== undefined && now.claim.nonce !== nonce)) return "not-ours";
  try {
    await store.delete(bucket, claimObject(app, slot), { ifRevision: asRevision(now.revision) });
    return "released";
  } catch (error) {
    if (error instanceof PreconditionFailed) return "changed";
    throw error;
  }
}

/**
 * Another record object on `slot` of `app`, read after this writer's claim: "<app>/<n>" of a record on the slot (live,
 * a tombstone, pruned or not), or the key of a record object whose slot cannot be read (it counts as on every slot), or
 * null. A writer that chose its slot before another writer's record existed, and
 * claimed after a stale clean-up took that writer's claim, is stopped here.
 */
export async function otherRecordOnSlot(store: ObjectStore, bucket: string, app: string, slot: number, number: number): Promise<string | null> {
  const prefix = `${PREVIEWS_PREFIX}/${app}/`;
  for (const object of await store.list(bucket, prefix, { recursive: false, fields: ["revision", "size"] })) {
    const name = /^[1-9][0-9]{0,5}\.json$/.test(object.key.slice(prefix.length)) ? Number(object.key.slice(prefix.length, -5)) : null;
    if (name === number) continue;
    if (name === null) continue;
    const unreadable = `${object.key} (a record whose slot cannot be read)`;
    if (!object.revision || (object.size !== undefined && object.size > RECORD_MAX_BYTES)) return unreadable;
    let body: unknown;
    try {
      const read = await store.get(bucket, object.key, { revision: asRevision(object.revision) });
      if (read === null || read.body.length > RECORD_MAX_BYTES) return unreadable;
      body = JSON.parse(read.body.toString("utf8"));
    } catch (error) {
      if (error instanceof StoreError && !(error instanceof RevisionGone) && !(error instanceof PreconditionFailed)) throw error;
      return unreadable;
    }
    const recordSlot = (body as { slot?: unknown } | null)?.slot;
    if (!Number.isInteger(recordSlot)) return unreadable;
    if (recordSlot === slot) return `${app}/${name}`;
  }
  return null;
}

/** The reason a backed-out record's tombstone carries: an existing one (generator/records.ts PREVIEW_REASONS), so every
 * reader, an older one included, reads it as an ordinary tombstone of a preview that lost its slot. */
export const BACKED_OUT_REASON = "over-limit";

/**
 * A back-out of a writer that already wrote its record (tombstone on
 * back-out): turns that record into a tombstone (deletedAt, prunedAt null, meta.reason over-limit) at the
 * revision the writer wrote. Another writer's step 2b then finds a record on the slot and backs out, and the usual
 * tombstone clean-up frees the slot. When the record changed since it was written (another run of the same number
 * updated it) or is gone, nothing is written: a writer never deletes or overwrites a record it did not write.
 * "tombstoned", "changed" (left as it is) or "absent".
 */
export async function retireOwnRecord(
  store: ObjectStore,
  bucket: string,
  app: string,
  number: number,
  written: string,
  now: number = Date.now(),
): Promise<"tombstoned" | "changed" | "absent"> {
  const key = `${PREVIEWS_PREFIX}/${app}/${number}.json`;
  let body: Record<string, unknown>;
  try {
    const read = await store.get(bucket, key, { revision: asRevision(written) });
    if (read === null) return "absent";
    body = JSON.parse(read.body.toString("utf8"));
  } catch (error) {
    if (!(error instanceof RevisionGone)) throw error;
    return (await store.head(bucket, key, { fields: ["revision"] })) === null ? "absent" : "changed";
  }
  if (body.deletedAt !== null && body.deletedAt !== undefined) return "changed";
  const meta = (body.meta ?? {}) as Record<string, unknown>;
  const at = new Date(Math.max(now, Date.parse(String(body.updatedAt)) || 0)).toISOString();
  const tombstone = { ...body, deletedAt: at, prunedAt: null, meta: { ...meta, reason: BACKED_OUT_REASON } };
  try {
    await store.put(bucket, key, Buffer.from(`${JSON.stringify(tombstone, null, 2)}\n`), {
      ifRevision: asRevision(written),
      contentType: "application/json",
      cacheControl: "no-store",
    });
    return "tombstoned";
  } catch (error) {
    if (!(error instanceof PreconditionFailed)) throw error;
    // Changed since it was written: read again; whatever is there now is not this writer's to overwrite.
    return (await store.head(bucket, key, { fields: ["revision"] })) === null ? "absent" : "changed";
  }
}

/**
 * claimNew()'s outcome: the slot is held for good (with the nonce of the claim that names this record, and the revision
 * of the record this writer wrote, null when it no longer holds this writer's bytes), or the writer
 * backed out: `code` "taken" (another deploy has the slot) or "deadline" (the writer deadline passed, or the store's
 * time or the claim's creation time could not be read: nothing was written).
 */
export type ClaimOutcome =
  | { held: true; nonce: string; written: string | null }
  | { held: false; code: "taken" | "deadline"; why: string; record?: "tombstoned" | "changed" | "absent" };

/** The steps claimNew pauses before (the tests interleave writers and a clean-up step by step). "6b": before a back-out's tombstone write. */
export type ClaimStep = 2 | "2b" | 3 | 4 | 5 | 6 | "6b";

type Check = { ok: true; created: number } | { ok: false; code: "taken" | "deadline"; why: string };

/**
 * The check of steps 4 and 5: the slot's claim is still this writer's (its nonce) and younger than
 * PREVIEW.claimWriterMinutes, its creation time and the time now both the store's (never this machine's clock). A claim
 * or a time that cannot be read fails the check (fail closed).
 */
async function ownClaimInTime(store: ObjectStore, bucket: string, app: string, slot: number, nonce: string): Promise<Check> {
  const folder = `${app}-pv${slot}`;
  const late = (why: string): Check => ({ ok: false, code: "deadline", why });
  let now: Awaited<ReturnType<typeof readClaim>>;
  try {
    now = await readClaim(store, bucket, app, slot);
  } catch (error) {
    return late(`the claim of slot ${folder} could not be read (${short(error)}), so its age is not known`);
  }
  if (now?.claim?.nonce !== nonce)
    return { ok: false, code: "taken", why: `slot ${folder} was taken while its content was being pushed (${now?.claim?.record ?? "its claim was removed"})` };
  let server: number;
  try {
    server = await serverNow(store, bucket);
  } catch (error) {
    return late(`the store's time could not be read (${short(error)}), so the age of the claim of slot ${folder} is not known`);
  }
  const created = Date.parse(now.created);
  if (!Number.isFinite(created) || !Number.isFinite(server)) return late(`the store gave no creation time for the claim of slot ${folder}`);
  if (server - created > WRITER_MS)
    return late(
      `the claim of slot ${folder} is ${Math.floor((server - created) / 60_000)} minutes old: the push took longer than the ${PREVIEW.claimWriterMinutes}-minute deadline, so no record was written`,
    );
  return { ok: true, created };
}

/**
 * The revision of the record this writer just wrote, when the store did not answer it (the gcloud route without its
 * "Created:" line): read at once, and taken only when the object at that revision holds exactly the bytes this writer
 * wrote. null when it is gone or holds other bytes (another run of the same number wrote it since): not this
 * writer's to tombstone.
 */
async function ownRevision(store: ObjectStore, bucket: string, key: string, wrote: Buffer): Promise<string | null> {
  const head = await store.head(bucket, key, { fields: ["revision"] });
  if (!head?.revision) return null;
  try {
    const read = await store.get(bucket, key, { revision: asRevision(head.revision) });
    return read !== null && read.body.equals(wrote) ? head.revision : null;
  } catch (error) {
    if (error instanceof RevisionGone) return null;
    throw error;
  }
}

/**
 * The time a back-out writes as its tombstone's deletedAt (R2 compares it with the store's creation times of live
 * records): the store's time, read up to three times. When it cannot be read, the store's creation time of this
 * writer's claim, read at step 5: earlier than the true time, which is safe for R2, because every live record created
 * after this claim was written by a writer whose step 2b came before this record existed (any later writer finds this
 * record at step 2b and writes none); its claim is the one this writer found at step 6, so that record is the one that
 * should hold the slot. A later time (this machine's clock running ahead) could keep a back-out tombstone in front of
 * that holder, so this machine's clock is never used.
 */
async function backOutTime(store: ObjectStore, bucket: string, claimCreated: number): Promise<number> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const now = await serverNow(store, bucket);
      if (Number.isFinite(now)) return now;
    } catch {
      // read again
    }
  }
  return claimCreated;
}

/**
 * Steps 2 to 6 of a new preview, for record <app>/<number> in `slot`:
 *   2.  create the claim (create-only); refused: the slot is taken, nothing went into any slot;
 *   2b. read the parent's record objects (after the claim): another record on the slot, live or a tombstone, or one
 *       whose slot cannot be read, and this writer releases its claim (by its nonce) and backs out;
 *   3.  `push`: the content that goes into the slot before the record (a container image; nothing for a static site);
 *       every slow step of the caller comes before step 4;
 *   4.  read the claim: absent or naming another record, back out; this writer's but older than the writer deadline
 *       (PREVIEW.claimWriterMinutes, by the store's clock), or its age unknown: back out;
 *       either way no record is written and the writer releases its own claim (by its nonce);
 *   5.  the check of step 4 again, then at once `writeRecord` (create-only), which returns the revision its own write
 *       answered (never one read afterwards), or { unanswered: <the bytes written> } when the write succeeded and the
 *       store answered no revision (the gcloud route without its "Created:" line): the revision is then read at once
 *       and kept only when it holds exactly those bytes (ownRevision). From a successful write on, the writer never
 *       releases its claim: it would leave its live record with no claim;
 *   6.  read the claim again: naming this record (whatever its nonce: an adoption may have written it), the slot is held
 *       for good; naming another record, or absent (only stale clean-up removes the claim of a record being made, so
 *       this writer overran its deadline and the margin: code "deadline"): this record becomes a tombstone at the
 *       revision written, with deletedAt the store's time (retireOwnRecord), and the
 *       writer reports failure.
 * A claim that the stale clean-up may remove (older than PREVIEW.claimStaleMinutes) belongs to a writer past its
 * deadline, which writes nothing more, as long as a writer's steps from its last check to step 6 take less than
 * PREVIEW_CLAIM_MARGIN_MINUTES. Step 7 (a static site's upload, the deploy record, the publish) is the caller's, after
 * { held: true } only. A failure up to step 5 releases the writer's own claim (by its nonce) and throws; a failed record
 * write releases it only when no record object of this number is there.
 */
export async function claimNew({
  store,
  bucket,
  app,
  slot,
  number,
  push = async () => {},
  writeRecord,
  pause = async () => {},
}: {
  store: ObjectStore;
  bucket: string;
  app: string;
  slot: number;
  number: number;
  push?: () => Promise<void>;
  writeRecord: () => Promise<string | { unanswered: Buffer }>;
  pause?: (step: ClaimStep) => Promise<void>;
}): Promise<ClaimOutcome> {
  const record = `${app}/${number}`;
  const folder = `${app}-pv${slot}`;
  await pause(2);
  const nonce = await createClaim(store, bucket, app, slot, number);
  if (nonce === null) return { held: false, code: "taken", why: `another deploy took slot ${folder} first` };
  const release = () => releaseClaim(store, bucket, app, slot, record, { nonce }).catch(() => "left for stale clean-up");
  try {
    await pause("2b");
    const other = await otherRecordOnSlot(store, bucket, app, slot, number);
    if (other !== null) {
      await release();
      return { held: false, code: "taken", why: `slot ${folder} is not free: ${other} is on it` };
    }
    await pause(3);
    await push();
    await pause(4);
    const before = await ownClaimInTime(store, bucket, app, slot, nonce);
    if (!before.ok) {
      await release();
      return { held: false, code: before.code, why: before.why };
    }
  } catch (error) {
    await release();
    throw error;
  }
  const key = `${PREVIEWS_PREFIX}/${app}/${number}.json`;
  let answer: string | { unanswered: Buffer };
  let claimCreated: number;
  try {
    await pause(5);
    const again = await ownClaimInTime(store, bucket, app, slot, nonce);
    if (!again.ok) {
      await release();
      return { held: false, code: again.code, why: again.why };
    }
    claimCreated = again.created;
    answer = await writeRecord();
  } catch (error) {
    // The write may have landed (a timeout after it, say): the claim stays with a record object of this number.
    if ((await store.head(bucket, key, { fields: ["revision"] }).catch(() => "unknown")) === null) await release();
    throw error;
  }
  // null: the record is no longer the bytes this writer wrote, so a back-out leaves it alone.
  const written = typeof answer === "string" ? answer : await ownRevision(store, bucket, key, answer.unanswered);
  await pause(6);
  const after = await readClaim(store, bucket, app, slot);
  if (after?.claim?.record === record) return { held: true, nonce: after.claim.nonce, written };
  // Absent: only stale clean-up removes the claim of a record being made, so this writer's steps since its last check
  // took longer than the margin, and the slot's package or folder may have been cleaned meanwhile. It backs out.
  await pause("6b");
  const retired =
    written === null
      ? (await store.head(bucket, key, { fields: ["revision"] })) === null
        ? "absent"
        : "changed"
      : await retireOwnRecord(store, bucket, app, number, written, await backOutTime(store, bucket, claimCreated));
  return {
    held: false,
    code: after === null ? "deadline" : "taken",
    why:
      (after === null
        ? `the claim of slot ${folder} was removed as stale before this record was confirmed: the steps after the deadline check took longer than the ${PREVIEW_CLAIM_MARGIN_MINUTES}-minute margin; `
        : `slot ${folder} was taken by ${after.claim?.record ?? "another deploy"} before this record was confirmed; `) +
      (retired === "tombstoned"
        ? `this record is now a tombstone (${BACKED_OUT_REASON}) that the usual clean-up removes`
        : retired === "changed"
          ? "this record was changed by another run since it was written and is left as it is"
          : "this record is gone"),
    record: retired,
  };
}

/**
 * The check just before a slot's static content or image package is deleted for
 * tombstone <app>/<number>: null when it may go; otherwise why not. It may not while the slot's claim names another
 * record (whether that record exists yet or not: a writer in progress pushes into the slot's package before its
 * record), or cannot be read, or while any other record object (live, a tombstone, or one whose slot cannot be read)
 * is on the slot. `claims` false: previews are off, so preview-slots/ is not read.
 */
export async function slotContentClear(
  store: ObjectStore,
  bucket: string,
  app: string,
  slot: number,
  number: number,
  { claims }: { claims: boolean },
): Promise<string | null> {
  const key = `${app}/${number}`;
  if (claims) {
    const now = await readClaim(store, bucket, app, slot);
    if (now !== null && now.claim?.record !== key) return `the claim of slot ${app}-pv${slot} names ${now.claim?.record ?? "a record that cannot be read"}`;
  }
  const other = await otherRecordOnSlot(store, bucket, app, slot, number);
  return other === null ? null : `${other} is on slot ${app}-pv${slot}`;
}

/**
 * An update of an existing live preview <app>/<number> in `slot`: "held" when the claim names its record;
 * "adopted" when the slot had no claim and its record holds it (the claim is written now); otherwise it is refused with
 * the holder (or why), and the caller writes nothing. No writer deadline applies: the claim it holds names a record
 * that exists, and the stale clean-up never removes such a claim, however long the update takes (adoption likewise).
 */
export async function holdForUpdate({
  store,
  bucket,
  app,
  slot,
  number,
  holder,
}: {
  store: ObjectStore;
  bucket: string;
  app: string;
  slot: number;
  number: number;
  /** slotHolders' answer for the slot, from the records and claims just read. */
  holder: string | undefined;
}): Promise<"held" | "adopted" | { taken: string }> {
  const record = `${app}/${number}`;
  const now = await readClaim(store, bucket, app, slot);
  if (now !== null) return now.claim?.record === record ? "held" : { taken: now.claim?.record ?? "a claim that cannot be read" };
  if (holder !== record) return { taken: holder ?? "nobody" };
  if ((await createClaim(store, bucket, app, slot, number)) !== null) return "adopted";
  const again = await readClaim(store, bucket, app, slot);
  return again?.claim?.record === record ? "held" : { taken: again?.claim?.record ?? "another deploy" };
}
