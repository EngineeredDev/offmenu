// The slot claim, against the fake Cloud Storage and the
// fake S3, the same tests. Every interleaving of two writers' seven steps for one slot, with a stale clean-up and the
// prune of an unrelated tombstone inserted between them; then one test per rule of the claim.
import assert from "node:assert/strict";
import { test } from "vitest";

import { adoptions, holdersOf, slotFree, slotHolders } from "../../generator/slots.ts";
import type { ClaimsRead } from "../../generator/slots.ts";
import { checkPreviewRecord, claimTimesProblem, PREVIEW, PREVIEW_CLAIM_MARGIN_MINUTES } from "../../generator/records.ts";
import type { PreviewRecord } from "../../generator/records.ts";
import { jsonApiStore } from "../../providers/storage/gcs.ts";
import { probe, writeProbeRecord } from "../../providers/storage/probe.ts";
import { s3Store } from "../../providers/storage/s3.ts";
import { PreconditionFailed } from "../../providers/storage/types.ts";
import type { ObjectStore } from "../../providers/storage/types.ts";
import { fakeS3 } from "../../providers/storage/testdata/fake-s3.ts";
import { memoryJsonApi } from "../../providers/storage/testdata/memory-json-api.ts";
import {
  adopt,
  claimNew,
  cleanStale,
  createClaim,
  holdForUpdate,
  readClaim,
  readClaims,
  releaseClaim,
  retireOwnRecord,
  serverNow,
  slotContentClear,
} from "./slot-claims.ts";

const BUCKET = "offmenu-manifests-test";
const T0 = Date.parse("2026-12-03T10:00:00Z");
const MINUTE = 60_000;
// AWS's published sample key (providers/storage/sigv4.ts tests): not a secret.
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };

interface Backend {
  name: string;
  store: ObjectStore;
  /** The server's clock, in milliseconds; this machine's clock is never read for an age. */
  clock: { now: number };
  /** Empties the bucket (the S3 probe record stays). */
  reset(): void;
}

async function backends(): Promise<Backend[]> {
  const gcsClock = { now: T0 };
  const api = memoryJsonApi([BUCKET], { now: () => new Date(gcsClock.now) });
  const s3Clock = { now: T0 };
  const server = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS, now: () => new Date(s3Clock.now) });
  const options = { endpoint: server.endpoint, region: "us-east-1", pathStyle: true, credentials: CREDENTIALS, fetchImpl: server.fetchImpl };
  const prober = s3Store({ ...options, writes: "probe" });
  await writeProbeRecord(prober, BUCKET, await probe(prober, BUCKET, "manifests", { profile: "local" }));
  return [
    {
      name: "fake Cloud Storage",
      store: jsonApiStore({ base: "https://storage.test", token: null, fetchImpl: api.fetchImpl }),
      clock: gcsClock,
      reset: () => api.store.get(BUCKET)!.clear(),
    },
    {
      name: "fake S3",
      store: s3Store({ ...options, writes: { probeRecords: BUCKET, profile: "local", buckets: { manifests: BUCKET } } }),
      clock: s3Clock,
      reset: () => {
        const objects = server.store.get(BUCKET)!;
        for (const key of objects.keys()) if (!key.startsWith("storage-probe/")) objects.delete(key);
      },
    },
  ];
}
const BACKENDS = await backends();

const record = (number: number, slot: number, deleted = false): PreviewRecord => ({
  v: 1,
  app: "notes",
  number,
  slot,
  kind: "static",
  image: null,
  site: `sha256:${"a".repeat(64)}`,
  updatedAt: "2026-12-03T10:00:00.000Z",
  deletedAt: deleted ? "2026-12-03T10:01:00.000Z" : null,
  prunedAt: deleted ? "2026-12-03T10:02:00.000Z" : null,
  meta: {
    createdAt: "2026-12-03T10:00:00.000Z",
    tool: "offmenu-cli/1",
    reason: deleted ? "deleted" : null,
    source: { kind: "laptop", deployer: "pat@example.com", revision: null, dirty: null },
  },
});
const recordKey = (number: number) => `previews/notes/${number}.json`;
const json = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);

/** The records as a reader sees them: by "notes/<n>", with the store's creation times. */
async function readRecords(store: ObjectStore): Promise<{ records: Record<string, PreviewRecord>; created: Record<string, string> }> {
  const records: Record<string, PreviewRecord> = {};
  const created: Record<string, string> = {};
  for (const o of await store.list(BUCKET, "previews/", { recursive: true, fields: ["revision", "created"] })) {
    const read = await store.get(BUCKET, o.key, { revision: o.revision }).catch(() => null);
    if (!read) continue;
    const r = JSON.parse(read.body.toString()) as PreviewRecord;
    records[`${r.app}/${r.number}`] = r;
    created[`${r.app}/${r.number}`] = o.created;
  }
  return { records, created };
}
/** Writes a record create-only; returns the revision written. */
async function writeRecord(store: ObjectStore, r: PreviewRecord): Promise<string> {
  const written = await store.put(BUCKET, recordKey(r.number), json(r), { ifAbsent: true, contentType: "application/json" });
  return written ?? (await store.head(BUCKET, recordKey(r.number), { fields: ["revision"] }))!.revision;
}
const listedKeys = async (store: ObjectStore) =>
  (await store.list(BUCKET, "previews/", { recursive: true, fields: [] })).map((o) => o.key.replace(/^previews\/(.+)\.json$/, "$1"));
/** Claims, then the record objects listed (the order of every reader), then the server's time: stale claims removed. */
async function cleanUp(b: Backend): Promise<string[]> {
  const claims = await readClaims(b.store, BUCKET);
  return (await cleanStale(b.store, BUCKET, claims, await listedKeys(b.store), await serverNow(b.store, BUCKET))).lines;
}

for (const b of BACKENDS) {
  test(`${b.name}: an old open order: B chose the slot before A claimed; A2 A3 A4 [clean-up reads] A5 A6 [clean-up deletes] B2 B3 B4 B5 B6: never two holders`, async () => {
    b.reset();
    b.clock.now = T0;
    // B's step 1: slot 1 is free.
    const before = await readRecords(b.store);
    assert.equal(slotFree("notes", 1, before.records, (await readClaims(b.store, BUCKET)).claims, before.created), true);
    const claimFor = (number: number, onPush: () => Promise<void> = async () => {}) =>
      claimNew({
        store: b.store,
        bucket: BUCKET,
        app: "notes",
        slot: 1,
        number,
        push: onPush,
        writeRecord: () => writeRecord(b.store, record(number, 1)),
      });
    let cleanupRead: { claims: ClaimsRead; records: Record<string, PreviewRecord> } | null = null;
    // A pushes for longer than the stale limit; the clean-up reads while A has no record yet.
    const a = await claimFor(7, async () => {
      b.clock.now = T0 + 31 * MINUTE;
      cleanupRead = { claims: await readClaims(b.store, BUCKET), records: (await readRecords(b.store)).records };
    });
    // A push longer than the writer deadline (here, longer than the stale limit) ends at step 4: A
    // releases its claim and writes no record. (Before round 3 A returned { held: true }; before round 1, so did B.)
    assert.deepEqual([a.held, !a.held && a.code], [false, "deadline"]);
    assert.equal(await b.store.head(BUCKET, recordKey(7)), null, "A wrote no record");
    // The clean-up's delete is refused or finds nothing: A's claim is gone.
    await cleanStale(b.store, BUCKET, cleanupRead!.claims, Object.keys(cleanupRead!.records), b.clock.now);
    const bb = await claimFor(8);
    assert.equal(bb.held, true);
    assert.ok(!(a.held && bb.held), "both writers hold the slot");
    const final = await readRecords(b.store);
    const live = Object.values(final.records).filter((r) => r.slot === 1 && r.deletedAt === null);
    assert.equal(live.length, 1, "one live record on the slot");
  });
}

for (const b of BACKENDS) {
  const fresh = () => {
    b.reset();
    b.clock.now = T0;
    return b.store;
  };

  test(`${b.name}: the claim is created, create-only, before any content or record; a refused claim pushes and writes nothing`, async () => {
    const store = fresh();
    const events: string[] = [];
    const first = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      push: async () => void events.push(`push 7 (claim: ${(await readClaim(store, BUCKET, "notes", 1))?.claim?.record})`),
      writeRecord: async () => {
        events.push(`record 7 (claim: ${(await readClaim(store, BUCKET, "notes", 1))?.claim?.record})`);
        return writeRecord(store, record(7, 1));
      },
    });
    assert.equal(first.held, true);
    assert.deepEqual(events, ["push 7 (claim: notes/7)", "record 7 (claim: notes/7)"]);
    const second = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 8,
      push: async () => void events.push("push 8"),
      writeRecord: async () => (events.push("record 8"), "1"),
    });
    assert.deepEqual(second, { held: false, code: "taken", why: "another deploy took slot notes-pv1 first" });
    assert.equal(events.length, 2, "nothing of the loser ran");
  });

  test(`${b.name}: step 4: a claim taken during the push (removed as stale, then claimed by another writer, or just gone) means no record is written`, async () => {
    for (const thief of [8, null]) {
      const store = fresh();
      let wrote = false;
      const outcome = await claimNew({
        store,
        bucket: BUCKET,
        app: "notes",
        slot: 1,
        number: 7,
        push: async () => {
          // The push outlasted the stale limit: a clean-up removed the claim, and maybe another writer claimed the slot.
          b.clock.now = T0 + 31 * MINUTE;
          assert.equal((await cleanUp(b)).length, 1);
          if (thief) assert.ok(await createClaim(store, BUCKET, "notes", 1, thief));
        },
        writeRecord: async () => {
          wrote = true;
          return writeRecord(store, record(7, 1));
        },
      });
      assert.equal(outcome.held, false);
      assert.match((outcome as { why: string }).why, /was taken while its content was being pushed/);
      assert.equal(wrote, false, "no record written");
      assert.equal((await readClaim(store, BUCKET, "notes", 1))?.claim?.record ?? null, thief ? `notes/${thief}` : null, "the other claim is untouched");
    }
  });

  test(`${b.name}: two runs of one record: run 1's release (by its nonce) never takes run 2's re-created claim`, async () => {
    const store = fresh();
    const first = await createClaim(store, BUCKET, "notes", 1, 7);
    assert.ok(first);
    // Run 1's claim is removed as stale; run 2 (a retry, or a second attempt of the same pull request) claims again.
    b.clock.now = T0 + 31 * MINUTE;
    assert.equal((await cleanUp(b)).length, 1);
    const second = await createClaim(store, BUCKET, "notes", 1, 7);
    assert.ok(second && second !== first);
    // Run 1 cleans up after itself: same record, another nonce: nothing is deleted.
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7", { nonce: first! }), "not-ours");
    assert.equal((await readClaim(store, BUCKET, "notes", 1))?.claim?.nonce, second);
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7", { nonce: second! }), "released");
  });

  test(`${b.name}: a back-out turns the record it wrote into a tombstone at the revision written, never a later write`, async () => {
    const store = fresh();
    let wrote = "";
    const outcome = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: async () => (wrote = await writeRecord(store, record(7, 1))),
      pause: async (step) => {
        if (step !== 6) return;
        // Between its record and its confirmation another writer takes the slot.
        assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "released");
        assert.ok(await createClaim(store, BUCKET, "notes", 1, 8));
      },
    });
    assert.equal(outcome.held, false);
    assert.equal((outcome as { record?: string }).record, "tombstoned");
    assert.match((outcome as { why: string }).why, /this record is now a tombstone \(over-limit\)/);
    const tomb = JSON.parse((await store.get(BUCKET, recordKey(7)))!.body.toString());
    assert.equal(tomb.meta.reason, "over-limit");
    assert.ok(tomb.deletedAt && tomb.prunedAt === null);
    assert.notEqual((await store.head(BUCKET, recordKey(7), { fields: ["revision"] }))!.revision, wrote, "written at the revision it wrote, as a new revision");
    checkPreviewRecord("notes", 7, tomb, { registry: "registry.test/offmenu" });
    // Another writer that chose slot 1 earlier now finds the tombstone at step 2b and backs out.
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/8"), "released");
    const late = await claimNew({ store, bucket: BUCKET, app: "notes", slot: 1, number: 9, writeRecord: () => writeRecord(store, record(9, 1)) });
    assert.deepEqual(late, { held: false, code: "taken", why: "slot notes-pv1 is not free: notes/7 is on it" });
    // A record rewritten between its write and the back-out (another run of the same number) is left as it is.
    const later = fresh();
    const kept = await claimNew({
      store: later,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: () => writeRecord(later, record(7, 1)),
      pause: async (step) => {
        if (step !== 6) return;
        const now = (await later.head(BUCKET, recordKey(7), { fields: ["revision"] }))!.revision;
        await later.put(BUCKET, recordKey(7), json({ ...record(7, 1), updatedAt: "2026-12-03T10:09:00.000Z" }), { ifRevision: now });
        assert.equal(await releaseClaim(later, BUCKET, "notes", 1, "notes/7"), "released");
        assert.ok(await createClaim(later, BUCKET, "notes", 1, 8));
      },
    });
    assert.equal((kept as { record?: string }).record, "changed");
    const body = JSON.parse((await later.get(BUCKET, recordKey(7)))!.body.toString());
    assert.equal(body.updatedAt, "2026-12-03T10:09:00.000Z", "the later write stays");
    assert.equal(body.deletedAt, null, "and is not turned into a tombstone");
  });

  test(`${b.name}: a back-out whose record another run rewrites between its read and its tombstone write leaves that write alone`, async () => {
    const store = fresh();
    const written = await writeRecord(store, record(7, 1));
    let raced = false;
    const racing: ObjectStore = {
      ...store,
      get: async (bucket, k, options) => {
        const read = await store.get(bucket, k, options);
        if (!raced && k === recordKey(7)) {
          raced = true;
          await store.put(BUCKET, recordKey(7), json({ ...record(7, 1), updatedAt: "2026-12-03T10:09:00.000Z" }), { ifRevision: written as never });
        }
        return read;
      },
    };
    assert.equal(await retireOwnRecord(racing, BUCKET, "notes", 7, written), "changed");
    const body = JSON.parse((await store.get(BUCKET, recordKey(7)))!.body.toString());
    assert.deepEqual([body.updatedAt, body.deletedAt], ["2026-12-03T10:09:00.000Z", null]);
    assert.equal(await retireOwnRecord(store, BUCKET, "notes", 9, written), "absent");
  });

  test(`${b.name}: adoption never adopts a fresh tombstone, and a fresh tombstone keeps its slot from being free`, async () => {
    const store = fresh();
    await writeRecord(store, { ...record(7, 1, true), prunedAt: null });
    const { records, created } = await readRecords(store);
    const claims = await readClaims(store, BUCKET);
    assert.deepEqual((await adopt(store, BUCKET, records, created, claims)).adopted, []);
    assert.equal(slotFree("notes", 1, records, claims.claims, created), false);
  });

  test(`${b.name}: stale clean-up counts every record object listed, readable or not; an odd object under preview-slots/ is one problem, never a failed read`, async () => {
    const store = fresh();
    // A record object that cannot be read (an update rewrote it between a listing and a read, or it is not JSON).
    await store.put(BUCKET, recordKey(7), Buffer.from("{not json"), { contentType: "application/json" });
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    b.clock.now = T0 + 31 * MINUTE;
    assert.deepEqual(await cleanUp(b), [], "its claim is kept");
    // A claim object too large to be a claim, and one that is not JSON: each held for nobody, the read goes on.
    await store.put(BUCKET, "preview-slots/notes/2.json", Buffer.alloc(4096, 120), { contentType: "application/json" });
    await store.put(BUCKET, "preview-slots/notes/3.json", Buffer.from("not json"), { contentType: "application/json" });
    const read = await readClaims(store, BUCKET);
    assert.deepEqual(
      read.claims.map((c) => [c.slot, c.record]),
      [
        [1, "notes/7"],
        [2, null],
        [3, null],
      ],
    );
    assert.equal(read.problems.length, 2);
    assert.match(read.problems.join("\n"), /larger than 1024 bytes/);
    assert.equal(slotFree("notes", 2, {}, read.claims), false, "an odd claim object keeps its slot from being free");
    // A listing that gives no size: the body read is capped too.
    const sizeless: ObjectStore = {
      ...store,
      list: async (bucket, prefix, options) => (await store.list(bucket, prefix, options)).map((o) => ({ ...o, size: undefined })) as never,
    };
    assert.match((await readClaims(sizeless, BUCKET)).problems.join("\n"), /preview-slots\/notes\/2\.json: larger than 1024 bytes/);
  });

  test(`${b.name}: a claim listed with no creation time is not kept for ever: clean-up treats it as old when it names no record`, async () => {
    const store = fresh();
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    await writeRecord(store, record(8, 2));
    assert.ok(await createClaim(store, BUCKET, "notes", 2, 8));
    const claims = await readClaims(store, BUCKET);
    const timeless = { ...claims, claims: claims.claims.map((c) => ({ ...c, created: "" })) };
    const result = await cleanStale(store, BUCKET, timeless, await listedKeys(store), T0);
    assert.deepEqual(result.lines, ["removed preview-slots/notes/1.json: a claim of notes/7 with no such record, listed with no creation time"]);
    assert.equal((await readClaim(store, BUCKET, "notes", 2))?.claim?.record, "notes/8", "a claim naming a record is kept");
  });

  test(`${b.name}: release is by the body: a claim naming another record is never deleted`, async () => {
    const store = fresh();
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/8"), "not-ours");
    assert.equal((await readClaim(store, BUCKET, "notes", 1))?.claim?.record, "notes/7");
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "released");
    assert.equal(await readClaim(store, BUCKET, "notes", 1), null);
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "absent");
  });

  test(`${b.name}: stale clean-up: no record and older than 30 minutes by the server's clock is removed; younger, or naming a record, is kept`, async () => {
    const store = fresh();
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    await writeRecord(store, record(8, 2));
    assert.ok(await createClaim(store, BUCKET, "notes", 2, 8));
    // The server's clock is 29 minutes on: kept.
    b.clock.now = T0 + 29 * MINUTE;
    assert.deepEqual(await cleanUp(b), []);
    // 31 minutes on: the claim with no record goes; the one naming an existing record never does.
    b.clock.now = T0 + 31 * MINUTE;
    assert.deepEqual(await cleanUp(b), ["removed preview-slots/notes/1.json: a claim of notes/7 with no such record, older than 30 minutes"]);
    assert.equal((await readClaim(store, BUCKET, "notes", 2))?.claim?.record, "notes/8");
    b.clock.now = T0 + 300 * MINUTE;
    assert.deepEqual(await cleanUp(b), []);
  });

  test(`${b.name}: the server's time decides the age, never this machine's: a server whose clock is days behind`, async () => {
    const store = fresh();
    // This machine is 2026-12-03 or later; the server says 2026-01-01. By the laptop the claim would be months old.
    b.clock.now = Date.parse("2026-01-01T00:00:00Z");
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    assert.ok(Date.now() - b.clock.now > 30 * 24 * 60 * MINUTE);
    assert.deepEqual(await cleanUp(b), [], "young by the server's clock: kept");
    b.clock.now += 31 * MINUTE;
    assert.equal((await cleanUp(b)).length, 1);
  });

  test(`${b.name}: a stale claim is removed only at the revision read: one re-created in between (a new nonce) is kept`, async () => {
    const store = fresh();
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    b.clock.now = T0 + 31 * MINUTE;
    const claims: ClaimsRead = await readClaims(store, BUCKET);
    // Another run removes it and a writer claims the slot again before this clean-up deletes.
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "released");
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    const result = await cleanStale(store, BUCKET, claims, [], T0 + 31 * MINUTE);
    assert.deepEqual(result.lines, ["preview-slots/notes/1.json: changed since it was read; left"]);
    assert.ok(await readClaim(store, BUCKET, "notes", 1));
    // The two claims had different bodies, so different revisions (on S3: different ETags).
    const again = await store.head(BUCKET, "preview-slots/notes/1.json", { fields: ["revision"] });
    assert.notEqual(again!.revision, claims.claims[0].revision);
    await assert.rejects(store.delete(BUCKET, "preview-slots/notes/1.json", { ifRevision: claims.claims[0].revision as never }), PreconditionFailed);
  });

  test(`${b.name}: a tombstone that is not pruned holds its slot (with its claim, or without one from before the change)`, async () => {
    const store = fresh();
    await writeRecord(store, { ...record(9, 1, true), prunedAt: null });
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 9));
    await writeRecord(store, { ...record(10, 2, true), prunedAt: null });
    const { records, created } = await readRecords(store);
    const claims = (await readClaims(store, BUCKET)).claims;
    assert.equal(slotHolders("notes", records, claims, created).get(1), "notes/9");
    assert.equal(slotHolders("notes", records, claims, created).get(2), "notes/10");
    assert.equal(slotFree("notes", 1, records, claims, created), false);
    assert.equal(slotFree("notes", 2, records, claims, created), false);
    assert.equal(slotFree("notes", 3, records, claims, created), true);
    // Clean-up never takes a claim that names an existing record.
    b.clock.now = T0 + 999 * MINUTE;
    assert.deepEqual(await cleanUp(b), []);
  });

  test(`${b.name}: adoption gives a record from before the change a claim without changing who holds the slot; two adopters agree`, async () => {
    const store = fresh();
    await writeRecord(store, record(7, 1));
    b.clock.now = T0 + 1000;
    await writeRecord(store, record(3, 1));
    await writeRecord(store, record(5, 2));
    const { records, created } = await readRecords(store);
    const none: ClaimsRead = await readClaims(store, BUCKET);
    const before = holdersOf(records, none.claims, created);
    assert.deepEqual(
      [...before],
      [
        ["notes-pv1", "notes/7"],
        ["notes-pv2", "notes/5"],
      ],
    );
    // Two runs adopt at once from the same read: each claim is created once, and both name the same holder.
    const [one, two] = await Promise.all([adopt(store, BUCKET, records, created, none), adopt(store, BUCKET, records, created, none)]);
    assert.deepEqual([...one.adopted, ...two.adopted].sort(), ["notes/5", "notes/7"]);
    assert.ok(one.refused || two.refused);
    assert.match(
      [...one.lines, ...two.lines].join("\n"),
      /notes\/3 shares slot notes-pv1 with notes\/7, which holds it \(written first\); notes\/3 is not published: offmenu preview delete notes 3/,
    );
    const after = await readClaims(store, BUCKET);
    assert.deepEqual([...holdersOf(records, after.claims, created)], [...before], "the same holders before and after adoption");
    assert.equal((await adopt(store, BUCKET, records, created, after)).adopted.length, 0, "nothing left to adopt");
    // Tombstones are not adopted.
    await writeRecord(store, record(11, 4, true));
    const later = await readRecords(store);
    assert.equal((await adopt(store, BUCKET, later.records, later.created, await readClaims(store, BUCKET))).adopted.length, 0);
  });

  test(`${b.name}: an update: no claim and its record holds the slot, it adopts; the claim names it, it goes on; another record's claim, it is refused`, async () => {
    const store = fresh();
    await writeRecord(store, record(7, 1));
    assert.equal(await holdForUpdate({ store, bucket: BUCKET, app: "notes", slot: 1, number: 7, holder: "notes/7" }), "adopted");
    assert.equal(await holdForUpdate({ store, bucket: BUCKET, app: "notes", slot: 1, number: 7, holder: "notes/7" }), "held");
    await writeRecord(store, record(8, 2));
    assert.ok(await createClaim(store, BUCKET, "notes", 2, 9));
    assert.deepEqual(await holdForUpdate({ store, bucket: BUCKET, app: "notes", slot: 2, number: 8, holder: undefined }), { taken: "notes/9" });
    // No claim, but another live record holds the slot: refused, nothing written.
    assert.deepEqual(await holdForUpdate({ store, bucket: BUCKET, app: "notes", slot: 3, number: 12, holder: "notes/4" }), { taken: "notes/4" });
    assert.equal(await readClaim(store, BUCKET, "notes", 3), null);
  });
}

test("the gcloud route's clock objects: a new name each run, and a left-over one older than the stale limit is cleaned", async () => {
  const { gcloudStore } = await import("./storage-gcloud.ts");
  const { jsonApiGcloud } = await import("./testdata/gcloud-json-api.ts");
  const clock = { now: T0 };
  const api = memoryJsonApi([BUCKET], { now: () => new Date(clock.now), deleteIgnoresCondition: true });
  const store = gcloudStore(jsonApiGcloud({ base: "http://emulator.test", fetchImpl: api.fetchImpl }));
  await serverNow(store, BUCKET);
  await serverNow(store, BUCKET);
  const clocks = api.requests.filter((r) => r.method === "POST").map((r) => r.url.searchParams.get("name"));
  assert.equal(clocks.length, 2);
  assert.notEqual(clocks[0], clocks[1], "two runs never meet on one key");
  for (const name of clocks) assert.match(name!, /^preview-slots\/\.clock\/[0-9a-f]{32}\.json$/);
  assert.deepEqual(await store.list(BUCKET, "preview-slots/", { recursive: true, fields: [] }), [], "each run deletes its own");
  // A run that stopped before its delete left one behind.
  await store.put(BUCKET, "preview-slots/.clock/0123456789abcdef0123456789abcdef.json", Buffer.from('{"v":1}\n'), { ifAbsent: true });
  const young = await readClaims(store, BUCKET);
  assert.equal(young.clocks.length, 1);
  assert.equal((await cleanStale(store, BUCKET, young, [], T0 + 29 * MINUTE)).read.clocks.length, 1, "younger than the limit: kept");
  await cleanStale(store, BUCKET, young, [], T0 + 31 * MINUTE);
  assert.deepEqual(await store.list(BUCKET, "preview-slots/", { recursive: true, fields: [] }), []);
});

test("ties of creation time break by name: slotHolders by the smaller number", () => {
  const records = { "notes/12": record(12, 1), "notes/3": record(3, 1) };
  const same = { "notes/12": "2026-12-03T10:00:05.000Z", "notes/3": "2026-12-03T10:00:05.000Z" };
  assert.equal(slotHolders("notes", records, [], same).get(1), "notes/3");
  assert.equal(slotHolders("notes", records, [], { ...same, "notes/12": "2026-12-03T10:00:04.000Z" }).get(1), "notes/12");
});

// The writer deadline and the tombstone on back-out.
for (const b of BACKENDS) {
  const fresh = () => {
    b.reset();
    b.clock.now = T0;
    return b.store;
  };
  /** A writer of notes/<number> in slot 1 whose push and record write run `onPush` and `onWrite` first. */
  const writer = (store: ObjectStore, number: number, { onPush = async () => {}, onWrite = async () => {} } = {}) => {
    const wrote: string[] = [];
    const outcome = claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number,
      push: onPush,
      writeRecord: async () => {
        await onWrite();
        wrote.push(`notes/${number}`);
        return writeRecord(store, record(number, 1));
      },
    });
    return { outcome, wrote };
  };

  test(`${b.name}: R1: a push longer than the writer deadline ends at step 4: the claim is released by its nonce, no record is written, code deadline`, async () => {
    const store = fresh();
    const reached: string[] = [];
    let wrote = false;
    const done = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      push: async () => void (b.clock.now = T0 + 21 * MINUTE),
      writeRecord: async () => ((wrote = true), writeRecord(store, record(7, 1))),
      pause: async (step) => void reached.push(String(step)),
    });
    assert.deepEqual(reached, ["2", "2b", "3", "4"], "it stops at step 4, before step 5");
    assert.deepEqual([done.held, !done.held && done.code], [false, "deadline"]);
    assert.match(
      (done as { why: string }).why,
      /the claim of slot notes-pv1 is 21 minutes old: the push took longer than the 20-minute deadline, so no record was written/,
    );
    assert.equal(wrote, false);
    assert.equal(await readClaim(store, BUCKET, "notes", 1), null, "its own claim is released");
    // 19 minutes is within the deadline.
    const quick = writer(fresh(), 7, { onPush: async () => void (b.clock.now = T0 + 19 * MINUTE) });
    assert.equal((await quick.outcome).held, true);
  });

  test(`${b.name}: R1: the check again just before the record write at step 5 (time that passed after step 4 counts)`, async () => {
    const store = fresh();
    let step4 = false;
    const outcome = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: async () => writeRecord(store, record(7, 1)),
      pause: async (step) => {
        if (step === 5) {
          step4 = true;
          b.clock.now = T0 + 25 * MINUTE;
        }
      },
    });
    assert.ok(step4);
    assert.deepEqual([outcome.held, !outcome.held && outcome.code], [false, "deadline"]);
    assert.equal(await store.head(BUCKET, recordKey(7)), null, "no record");
    assert.equal(await readClaim(store, BUCKET, "notes", 1), null);
  });

  test(`${b.name}: R1: fail closed: no store time, or no creation time for the claim, and the writer backs out with code deadline`, async () => {
    for (const blind of ["time", "created"] as const) {
      const store = fresh();
      const broken: ObjectStore =
        blind === "time"
          ? {
              ...store,
              serverTime: async () => {
                throw new Error("no Date header");
              },
            }
          : { ...store, head: async (bucket, key, options) => ({ ...(await store.head(bucket, key, options))!, created: undefined }) as never };
      const outcome = await claimNew({ store: broken, bucket: BUCKET, app: "notes", slot: 1, number: 7, writeRecord: () => writeRecord(store, record(7, 1)) });
      assert.deepEqual([outcome.held, !outcome.held && outcome.code], [false, "deadline"], blind);
      assert.match((outcome as { why: string }).why, blind === "time" ? /the store's time could not be read/ : /no creation time/);
      assert.equal(await store.head(BUCKET, recordKey(7)), null, `${blind}: no record`);
      assert.equal(await readClaim(store, BUCKET, "notes", 1), null, `${blind}: claim released`);
    }
  });

  test(`${b.name}: R1: the stale clean-up lists the record objects after it read the server's time, so a split clean-up never takes a confirmed writer's claim`, async () => {
    // MF1's second half: the clean-up reads the claims and the time while B has no record; B writes and confirms; the
    // clean-up deletes later from that read. Before round 3 it removed B's claim (its listing was the caller's, older).
    const store = fresh();
    let read: { claims: ClaimsRead; keys: string[]; now: number } | null = null;
    // B stalls between its step-5 check and its write for longer than the stale limit (beyond the margin, on purpose);
    // the clean-up reads then.
    const { outcome } = writer(store, 8, {
      onWrite: async () => {
        b.clock.now = T0 + 31 * MINUTE;
        read = { claims: await readClaims(store, BUCKET), keys: await listedKeys(store), now: await serverNow(store, BUCKET) };
      },
    });
    assert.equal((await outcome).held, true);
    assert.deepEqual(read!.keys, [], "the clean-up read before B's record");
    assert.equal(read!.claims.claims.length, 1);
    assert.deepEqual((await cleanStale(store, BUCKET, read!.claims, read!.keys, read!.now)).lines, [], "B's claim is kept");
    assert.equal((await readClaim(store, BUCKET, "notes", 1))?.claim?.record, "notes/8");
  });

  test(`${b.name}: should-fix 2: an adoption that names the writer's own record at step 6 (another nonce) is held, not a back-out`, async () => {
    const store = fresh();
    const outcome = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: () => writeRecord(store, record(7, 1)),
      pause: async (step) => {
        if (step !== 6) return;
        // A clean-up removed the claim; an adopter saw the live record with no claim and gave it one.
        assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "released");
        const { records, created } = await readRecords(store);
        assert.deepEqual((await adopt(store, BUCKET, records, created, await readClaims(store, BUCKET))).adopted, ["notes/7"]);
      },
    });
    assert.equal(outcome.held, true);
    const body = JSON.parse((await store.get(BUCKET, recordKey(7)))!.body.toString());
    assert.equal(body.deletedAt, null, "the record stays live");
    assert.equal((await readClaim(store, BUCKET, "notes", 1))?.claim?.nonce, (outcome as { nonce: string }).nonce, "the nonce of the claim that names it");
  });

  test(`${b.name}: step 6 finds its claim gone (removed as stale: the writer overran the margin): it backs out, code deadline, its record a tombstone`, async () => {
    const store = fresh();
    const outcome = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: () => writeRecord(store, record(7, 1)),
      pause: async (step) => {
        if (step === 6) assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "released");
      },
    });
    assert.deepEqual([outcome.held, !outcome.held && outcome.code, (outcome as { record?: string }).record], [false, "deadline", "tombstoned"]);
    assert.match(
      (outcome as { why: string }).why,
      /removed as stale before this record was confirmed: the steps after the deadline check took longer than the 10-minute margin/,
    );
    assert.equal(await readClaim(store, BUCKET, "notes", 1), null, "no claim is re-created");
  });

  test(`${b.name}: should-fix 2: the writer's own release stays by its nonce: an adopter's claim naming its record is never released by the writer`, async () => {
    const store = fresh();
    const mine = await createClaim(store, BUCKET, "notes", 1, 7);
    assert.ok(mine);
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7", { nonce: mine! }), "released");
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7", { nonce: mine! }), "not-ours");
  });

  test(`${b.name}: should-fix 1: the revision a back-out tombstones is the write's own answer: another run's rewrite right after the write is left alone`, async () => {
    const store = fresh();
    const outcome = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: async () => {
        const written = await store.put(BUCKET, recordKey(7), json(record(7, 1)), { ifAbsent: true, contentType: "application/json" });
        assert.ok(written, "the store answers the revision it wrote");
        // Another run of notes/7 (an update holding the claim by its record) rewrites it at once, before any head.
        await store.put(BUCKET, recordKey(7), json({ ...record(7, 1), updatedAt: "2026-12-03T10:09:00.000Z" }), { ifRevision: written! });
        return written!;
      },
      pause: async (step) => {
        if (step !== 6) return;
        assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "released");
        assert.ok(await createClaim(store, BUCKET, "notes", 1, 8));
      },
    });
    assert.equal((outcome as { record?: string }).record, "changed");
    const body = JSON.parse((await store.get(BUCKET, recordKey(7)))!.body.toString());
    assert.deepEqual([body.updatedAt, body.deletedAt], ["2026-12-03T10:09:00.000Z", null], "the other run's write stays live");
  });

  test(`${b.name}: R1: an update's claim names an existing record and adoption's too: the stale clean-up never removes them, however long`, async () => {
    const store = fresh();
    await writeRecord(store, record(7, 1));
    assert.equal(await holdForUpdate({ store, bucket: BUCKET, app: "notes", slot: 1, number: 7, holder: "notes/7" }), "adopted");
    await writeRecord(store, record(8, 2));
    const { records, created } = await readRecords(store);
    assert.deepEqual((await adopt(store, BUCKET, records, created, await readClaims(store, BUCKET))).adopted, ["notes/8"]);
    b.clock.now = T0 + 10_000 * MINUTE;
    assert.deepEqual(await cleanUp(b), []);
    assert.equal(await holdForUpdate({ store, bucket: BUCKET, app: "notes", slot: 1, number: 7, holder: "notes/7" }), "held");
  });

  test(`${b.name}: R1: a back-out's tombstone carries the store's time as deletedAt, not this machine's`, async () => {
    const store = fresh();
    b.clock.now = Date.parse("2026-01-01T00:00:00Z");
    const outcome = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: () =>
        writeRecord(store, { ...record(7, 1), updatedAt: "2025-12-31T23:00:00.000Z", meta: { ...record(7, 1).meta, createdAt: "2025-12-31T23:00:00.000Z" } }),
      pause: async (step) => {
        if (step !== 6) return;
        assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "released");
        assert.ok(await createClaim(store, BUCKET, "notes", 1, 8));
      },
    });
    assert.equal((outcome as { record?: string }).record, "tombstoned");
    const tomb = JSON.parse((await store.get(BUCKET, recordKey(7)))!.body.toString());
    assert.equal(tomb.deletedAt, "2026-01-01T00:00:00.000Z");
  });

  test(`${b.name}: fix 1: a back-out whose store time cannot be read writes the claim's creation time (the store's) as deletedAt, never this machine's`, async () => {
    const store = fresh();
    b.clock.now = Date.parse("2026-01-01T00:00:00Z");
    let written = false;
    let claimCreated = "";
    const blind: ObjectStore = {
      ...store,
      serverTime: async (bucket, scratch) => {
        if (written) throw new Error("no Date header");
        return store.serverTime(bucket, scratch);
      },
    };
    const outcome = await claimNew({
      store: blind,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: async () => {
        const revision = await writeRecord(store, {
          ...record(7, 1),
          updatedAt: "2025-12-31T23:00:00.000Z",
          meta: { ...record(7, 1).meta, createdAt: "2025-12-31T23:00:00.000Z" },
        });
        written = true;
        return revision;
      },
      pause: async (step) => {
        if (step !== 6) return;
        claimCreated = (await readClaim(store, BUCKET, "notes", 1))!.created;
        b.clock.now += 5 * MINUTE;
        assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/7"), "released");
        assert.ok(await createClaim(store, BUCKET, "notes", 1, 8));
      },
    });
    assert.equal((outcome as { record?: string }).record, "tombstoned");
    const tomb = JSON.parse((await store.get(BUCKET, recordKey(7)))!.body.toString());
    assert.equal(tomb.deletedAt, new Date(Date.parse(claimCreated)).toISOString());
    assert.equal(tomb.deletedAt, "2026-01-01T00:00:00.000Z");
  });

  test(`${b.name}: fix 2: a write that succeeded with no revision in the answer: the revision is read and kept only when it holds the bytes written, and the claim stays`, async () => {
    // Held: the revision read holds this writer's bytes.
    const store = fresh();
    const bytes = json(record(7, 1));
    const held = await claimNew({
      store,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: async () => {
        await store.put(BUCKET, recordKey(7), bytes, { ifAbsent: true, contentType: "application/json" });
        return { unanswered: bytes };
      },
    });
    assert.equal(held.held, true);
    assert.equal((held as { written: string | null }).written, (await store.head(BUCKET, recordKey(7), { fields: ["revision"] }))!.revision);
    assert.equal((await readClaim(store, BUCKET, "notes", 1))?.claim?.record, "notes/7", "the claim stays");
    // Rewritten by another run before the read: not this writer's bytes, so a back-out leaves it alone.
    const other = fresh();
    const lost = await claimNew({
      store: other,
      bucket: BUCKET,
      app: "notes",
      slot: 1,
      number: 7,
      writeRecord: async () => {
        const first = await other.put(BUCKET, recordKey(7), bytes, { ifAbsent: true, contentType: "application/json" });
        await other.put(BUCKET, recordKey(7), json({ ...record(7, 1), updatedAt: "2026-12-03T10:09:00.000Z" }), { ifRevision: first! });
        return { unanswered: bytes };
      },
      pause: async (step) => {
        if (step !== 6) return;
        assert.equal(await releaseClaim(other, BUCKET, "notes", 1, "notes/7"), "released");
        assert.ok(await createClaim(other, BUCKET, "notes", 1, 8));
      },
    });
    assert.equal((lost as { record?: string }).record, "changed");
    const body = JSON.parse((await other.get(BUCKET, recordKey(7)))!.body.toString());
    assert.deepEqual([body.updatedAt, body.deletedAt], ["2026-12-03T10:09:00.000Z", null]);
  });

  test(`${b.name}: fix 2: a record write that throws keeps the claim when the record object is there (the write landed), and releases it when not`, async () => {
    for (const landed of [true, false]) {
      const store = fresh();
      await assert.rejects(
        claimNew({
          store,
          bucket: BUCKET,
          app: "notes",
          slot: 1,
          number: 7,
          writeRecord: async () => {
            if (landed) await writeRecord(store, record(7, 1));
            throw new Error("timed out");
          },
        }),
        /timed out/,
      );
      assert.equal((await readClaim(store, BUCKET, "notes", 1))?.claim?.record ?? null, landed ? "notes/7" : null, String(landed));
    }
  });

  test(`${b.name}: R3: the check just before a slot's content or image is deleted: a claim naming another record (no record yet), another record object, or none`, async () => {
    const store = fresh();
    await writeRecord(store, record(7, 1, true));
    assert.equal(await slotContentClear(store, BUCKET, "notes", 1, 7, { claims: true }), null);
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 8));
    assert.equal(await slotContentClear(store, BUCKET, "notes", 1, 7, { claims: true }), "the claim of slot notes-pv1 names notes/8");
    assert.equal(await slotContentClear(store, BUCKET, "notes", 1, 7, { claims: false }), null, "previews off: preview-slots/ is not read");
    assert.equal(await releaseClaim(store, BUCKET, "notes", 1, "notes/8"), "released");
    assert.ok(await createClaim(store, BUCKET, "notes", 1, 7));
    assert.equal(await slotContentClear(store, BUCKET, "notes", 1, 7, { claims: true }), null, "the claim names the tombstone itself");
    await writeRecord(store, record(9, 1, true));
    assert.equal(await slotContentClear(store, BUCKET, "notes", 1, 7, { claims: true }), "notes/9 is on slot notes-pv1");
    await store.put(BUCKET, recordKey(9), Buffer.from("{not json"));
    assert.match((await slotContentClear(store, BUCKET, "notes", 1, 7, { claims: true }))!, /a record whose slot cannot be read/);
  });
}

test("R1: the writer deadline is at least 10 minutes less than the stale limit, checked on load", () => {
  assert.equal(claimTimesProblem(PREVIEW.claimWriterMinutes, PREVIEW.claimStaleMinutes), null);
  assert.deepEqual([PREVIEW.claimWriterMinutes, PREVIEW.claimStaleMinutes, PREVIEW_CLAIM_MARGIN_MINUTES], [20, 30, 10]);
  assert.match(claimTimesProblem(25, 30)!, /at least 10 minutes less than the stale limit/);
  assert.match(claimTimesProblem(0, 30)!, /at least 1/);
});

test("R2: with no claim, a live record created after a tombstone's deletedAt holds the slot, and adoption repairs its claim; a real tombstone still holds against an older record", () => {
  const back = {
    ...record(7, 1, true),
    deletedAt: "2026-12-03T10:40:00.000Z",
    prunedAt: null,
    meta: { ...record(7, 1, true).meta, reason: "over-limit" as const },
  };
  const live = record(8, 1);
  const records = { "notes/7": back, "notes/8": live };
  const after = { "notes/7": "2026-12-03T10:41:00.000Z", "notes/8": "2026-12-03T10:42:00.000Z" };
  assert.equal(slotHolders("notes", records, [], after).get(1), "notes/8");
  assert.deepEqual(adoptions("notes", records, [], after), [{ slot: 1, record: "notes/8", others: [] }]);
  // Created before the tombstone's deletedAt (or with no creation time): the rule before claims, the tombstone holds.
  assert.equal(slotHolders("notes", records, [], { ...after, "notes/8": "2026-12-03T10:39:00.000Z" }).get(1), "notes/7");
  assert.equal(slotHolders("notes", records, [], {}).get(1), "notes/7");
  assert.deepEqual(adoptions("notes", records, [], {}), []);
  // A claim decides first, as before.
  assert.equal(slotHolders("notes", records, [{ app: "notes", slot: 1, record: "notes/7" }], after).get(1), "notes/7");
  // Every tombstone on the slot counts: with one deleted after the live record was created, the order before claims holds.
  const later = { ...back, number: 9, deletedAt: "2026-12-03T10:50:00.000Z" };
  assert.equal(slotHolders("notes", { ...records, "notes/9": later }, [], after).get(1), "notes/7");
});
