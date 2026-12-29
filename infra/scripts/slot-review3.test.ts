// Two orders that once broke the slot claim, each as
// one test. They use only what round 2 already had (claimNew, cleanStale, slotHolders, adoptions, decide), so the same
// file runs against the code before round 3 and fails there; slot-interleavings.test.ts runs them among every order.
import assert from "node:assert/strict";
import { test } from "vitest";

import type { PreviewRecord } from "../../generator/records.ts";
import { adoptions, holdersOf, slotHolders } from "../../generator/slots.ts";
import type { ClaimsRead } from "../../generator/slots.ts";
import { normalize } from "../../manifest/validate.ts";
import { memoryStore } from "../../providers/storage/testdata/memory-store.ts";
import type { ObjectStore } from "../../providers/storage/types.ts";
import { decide } from "../../reaper/previews.ts";
import { claimNew, cleanStale, readClaims, serverNow } from "./slot-claims.ts";
import type { ClaimOutcome } from "./slot-claims.ts";

const BUCKET = "offmenu-manifests-test";
const T0 = Date.parse("2026-12-03T10:00:00Z");
const MIN = 60_000;
const digest = (n: number) => n.toString(16).padStart(64, "0");
const record = (number: number): PreviewRecord => ({
  v: 1,
  app: "notes",
  number,
  slot: 1,
  kind: "container",
  image: `registry.test/offmenu/notes-pv1@sha256:${digest(number)}`,
  site: null,
  updatedAt: "2026-12-03T10:00:00.000Z",
  deletedAt: null,
  prunedAt: null,
  meta: {
    createdAt: "2026-12-03T10:00:00.000Z",
    tool: "offmenu-cli/1",
    reason: null,
    source: { kind: "laptop", deployer: "pat@example.com", revision: null, dirty: null },
  },
});
const PARENT = normalize({
  name: "notes",
  description: "A preview parent.",
  owner: "jane.doe@example.org",
  tier: 0,
  source: { laptop: true },
  type: "container",
  port: 8080,
  access: { everyone: true },
  previews: true,
});

function world() {
  const clock = { now: T0 };
  const { store, data } = memoryStore([BUCKET], { now: () => new Date(clock.now) });
  return { store, clock, pkg: new Set<string>(), objects: data.get(BUCKET)! };
}
type World = ReturnType<typeof world>;
async function state(w: World) {
  const records: Record<string, PreviewRecord> = {};
  const created: Record<string, string> = {};
  for (const o of await w.store.list(BUCKET, "previews/", { recursive: true, fields: ["revision", "created"] })) {
    const r = JSON.parse((await w.store.get(BUCKET, o.key))!.body.toString()) as PreviewRecord;
    records[`notes/${r.number}`] = r;
    created[`notes/${r.number}`] = o.created;
  }
  const claims = (await readClaims(w.store, BUCKET)).claims;
  return { records, created, claims };
}
const keys = async (store: ObjectStore) => (await store.list(BUCKET, "previews/", { recursive: true, fields: [] })).map((o) => o.key.slice(9, -5));

/** A gate per named point: the writer waits at a point until the test lets it go. */
function gates() {
  const open = new Map<string, () => void>();
  const reached = new Map<string, () => void>();
  const at = new Map<string, Promise<void>>();
  const point = (name: string) => {
    if (!at.has(name)) at.set(name, new Promise((r) => reached.set(name, r)));
    return at.get(name)!;
  };
  return {
    wait: async (name: string) => {
      void point(name);
      reached.get(name)!();
      await new Promise<void>((r) => open.set(name, r));
    },
    /** Resolves when the writer reached `name`, or with "done" when it finished first. */
    reach: (name: string, done: Promise<unknown>) => Promise.race([point(name).then(() => "reached" as const), done.then(() => "done" as const)]),
    go: (name: string) => open.get(name)!(),
  };
}
/** A container writer of notes/<n>: pushes for `push` minutes; `stall` minutes between its step-5 check and its write. */
function writer(w: World, n: number, { push = 0, stall = 0 } = {}) {
  const g = gates();
  const done = claimNew({
    store: w.store,
    bucket: BUCKET,
    app: "notes",
    slot: 1,
    number: n,
    push: async () => {
      w.clock.now += push * MIN;
      w.pkg.add(digest(n));
    },
    writeRecord: async () => {
      await g.wait("stall");
      w.clock.now += stall * MIN;
      await g.wait("write");
      const written = await w.store.put(BUCKET, `previews/notes/${n}.json`, Buffer.from(JSON.stringify(record(n))), { ifAbsent: true });
      return written as string;
    },
    pause: async (step) => g.wait(String(step)),
  });
  /** Lets the writer run up to `name` (from where it stands); false when it finished before. */
  const runTo = async (...names: string[]) => {
    for (const name of names) {
      if ((await g.reach(name, done)) === "done") return false;
      if (name !== names.at(-1)) g.go(name);
    }
    return true;
  };
  return { done, runTo, go: g.go };
}
function splitCleanup(w: World) {
  let read: { claims: ClaimsRead; keys: string[]; now: number } | null = null;
  return {
    r: async () => void (read = { keys: await keys(w.store), claims: await readClaims(w.store, BUCKET), now: await serverNow(w.store, BUCKET) }),
    d: async () => (await cleanStale(w.store, BUCKET, read!.claims, read!.keys, read!.now)).lines,
  };
}
/** Steps a writer from where it stands to the end. */
async function finish(x: ReturnType<typeof writer>, from: string[]): Promise<ClaimOutcome> {
  for (const name of from) {
    if (!(await x.runTo(name))) break;
    x.go(name);
  }
  return x.done;
}

test("MF1: the reviewer's order, a writer that returned held stays the holder, and the reaper never tombstones it", async () => {
  // A claims, pushes for over 30 minutes and passes step 4; clean-up 1 takes A's claim; B claims and finds no record;
  // A writes, finds B's claim and backs out (a tombstone); B pushes for over 30 minutes; clean-up 2 reads; B confirms;
  // clean-up 2 deletes. Round 3: the deadline stops A at its step 4, and B at its own.
  const w = world();
  const A = writer(w, 7, { push: 31 });
  const B = writer(w, 8, { push: 31 });
  const c1 = splitCleanup(w);
  const c2 = splitCleanup(w);
  const aAt5 = await A.runTo("2", "2b", "3", "4", "5");
  await c1.r();
  await c1.d();
  await B.runTo("2", "2b", "3");
  if (aAt5) await finish(A, ["5", "stall", "write", "6", "6b"]);
  const a = await A.done;
  B.go("3");
  const bAt4 = await B.runTo("4");
  await c2.r();
  const b = bAt4 ? await finish(B, ["4", "5", "stall", "write", "6", "6b"]) : await B.done;
  await c2.d();
  const { records, created, claims } = await state(w);
  for (const [name, outcome] of [
    ["notes/7", a],
    ["notes/8", b],
  ] as const) {
    if (!outcome.held) continue;
    assert.equal(slotHolders("notes", records, claims, created).get(1), name, `${name} returned held and is not the holder`);
    const decision = decide({ records, claims, created, manifests: [PARENT], published: null, content: null, images: null }, w.clock.now + 2 * 60 * MIN);
    assert.ok(!decision.actions.some((x) => x.action === "tombstone" && x.key === name), `the reaper tombstones ${name}, which returned held`);
  }
  assert.ok(!(a.held && b.held));
});

test("MF1 beyond the margin: both writers stall between their check and their write past the stale limit; clean-up 2 reads during B's stall and deletes after B confirmed", async () => {
  // The listing after the server's time keeps B's claim; R2 is the second layer: with no claim, the live record created
  // after the back-out tombstone's deletedAt holds the slot.
  const w = world();
  const A = writer(w, 7, { push: 15, stall: 31 });
  const B = writer(w, 8, { push: 15, stall: 31 });
  const c1 = splitCleanup(w);
  const c2 = splitCleanup(w);
  assert.ok(await A.runTo("2", "2b", "3", "4", "5", "stall", "write"));
  await c1.r();
  assert.equal((await c1.d()).length, 1, "clean-up 1 takes A's claim during its stall");
  assert.ok(await B.runTo("2", "2b", "3"));
  const a = await finish(A, ["write", "6", "6b"]);
  assert.equal((a as { record?: string }).record, "tombstoned");
  assert.ok(await B.runTo("3", "4", "5", "stall", "write"));
  await c2.r();
  const b = await finish(B, ["write", "6", "6b"]);
  assert.equal(b.held, true);
  await c2.d();
  const { records, created, claims } = await state(w);
  assert.equal(slotHolders("notes", records, claims, created).get(1), "notes/8", "B returned held and is not the holder");
  const decision = decide({ records, claims, created, manifests: [PARENT], published: null, content: null, images: null }, w.clock.now + 2 * 60 * MIN);
  assert.ok(!decision.actions.some((x) => x.action === "tombstone" && x.key === "notes/8"), "the reaper tombstones B");
});

test("MF1's end state (R2): a back-out tombstone and a live record created after its deletedAt, no claim: the live record holds, adoption gives it its claim, the reaper keeps it", () => {
  const tomb = { ...record(7), deletedAt: "2026-12-03T10:40:00.000Z", meta: { ...record(7).meta, reason: "over-limit" as const } };
  const records = { "notes/7": tomb, "notes/8": record(8) };
  const created = { "notes/7": "2026-12-03T10:40:00.000Z", "notes/8": "2026-12-03T11:05:00.000Z" };
  assert.equal(holdersOf(records, [], created).get("notes-pv1"), "notes/8");
  assert.deepEqual(adoptions("notes", records, [], created), [{ slot: 1, record: "notes/8", others: [] }]);
  const decision = decide(
    { records, claims: [], created, manifests: [PARENT], published: null, content: null, images: null },
    Date.parse("2026-12-03T12:00:00Z"),
  );
  assert.ok(!decision.actions.some((x) => x.key === "notes/8"), JSON.stringify(decision.actions));
});

test("MF2: a pruned back-out tombstone while the slot's claim names a writer that pushed its image and has no record yet: nothing of the slot is deleted", async () => {
  // The reviewer's input to decide, then the same order run through the writers: A stalls past the stale limit, a
  // clean-up takes its claim, B claims and pushes, A writes and backs out, a publish prunes A's tombstone, the reaper
  // decides and acts, B confirms.
  const tomb = {
    ...record(7),
    deletedAt: "2026-12-03T10:40:00.000Z",
    prunedAt: "2026-12-03T10:41:00.000Z",
    meta: { ...record(7).meta, reason: "over-limit" as const },
  };
  const direct = decide(
    {
      records: { "notes/7": tomb },
      claims: [{ app: "notes", slot: 1, record: "notes/8" }],
      manifests: [PARENT],
      published: new Set(),
      content: new Set(["notes-pv1"]),
      images: new Set(["notes-pv1"]),
    },
    Date.parse("2026-12-03T12:00:00Z"),
  );
  assert.deepEqual(direct.actions, []);
  const w = world();
  const A = writer(w, 7, { stall: 31 });
  const B = writer(w, 8);
  const c = splitCleanup(w);
  assert.ok(await A.runTo("2", "2b", "3", "4", "5", "stall", "write"));
  await c.r();
  assert.equal((await c.d()).length, 1);
  assert.ok(await B.runTo("2", "2b", "3", "4"));
  const a = await finish(A, ["write", "6", "6b"]);
  assert.equal((a as { record?: string }).record, "tombstoned");
  // A publish prunes the tombstone (its folder is not published); the reaper then decides and acts.
  const head = await w.store.head(BUCKET, "previews/notes/7.json", { fields: ["revision"] });
  const body = JSON.parse((await w.store.get(BUCKET, "previews/notes/7.json"))!.body.toString());
  await w.store.put(BUCKET, "previews/notes/7.json", Buffer.from(JSON.stringify({ ...body, prunedAt: body.deletedAt })), { ifRevision: head!.revision });
  const { records, created, claims } = await state(w);
  const decision = decide(
    { records, claims, created, manifests: [PARENT], published: new Set(), content: new Set(), images: new Set(w.pkg.size ? ["notes-pv1"] : []) },
    w.clock.now + 2 * 60 * MIN,
  );
  for (const x of decision.actions) if (x.action === "delete-image") w.pkg.clear();
  const b = await finish(B, ["4", "5", "stall", "write", "6", "6b"]);
  assert.equal(b.held, true);
  assert.ok(w.pkg.has(digest(8)), "B's record names an image that the reaper deleted");
});
