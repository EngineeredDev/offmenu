// The slot claim under every
// order of its steps. Writers, stale clean-ups, a reaper run (a publish, its decide, then its deletes), `offmenu preview
// delete` and an update run step by step on an in-memory store with a server clock; after every step the test reads
// what a publisher would publish for the contested slot. The runs
// include the writer deadline, the clock as part of the order, container writers with an image in the slot's
// package, with three checks at the end of every run:
//   held      a writer that returned held is the slot's holder at the end, its record live, unless that preview was
//             deleted later by a person (preview delete);
//   content   every live record's image or site is still in the slot's package or folder: no step deleted content
//             or an image that a record written later names;
//   host      no published host fronts a slot folder that holds or will receive another record's upload (round 2).
//
// Steps (each reads or writes preview-slots/, previews/, the slot's package or its folder, or moves the clock):
//   writer   [1 choose] 2 claim | 2b other records | 3 push (container: its image into the package, the clock moves
//            on by the push's minutes) | 4 claim and deadline | 5 deadline again, then the record write
//            [5s a stall of the writer's own network beyond the margin | 5w the record write] | 6 confirm or back
//            out (its tombstone) | [7 static: its site into the folder, after held]
//   clean-up r: records listed, claims read, the server's time | d: cleanStale (it lists the records again after r's
//            time when a claim may go)
//   reaper   r: a publish (every unpruned tombstone gets prunedAt, as both publishers do), then the records and claims
//            read and decide | d: its actions, each content or image delete checked again just before (slotContentClear)
//   delete   preview delete of notes/7: r: its tombstone and a publish, the records read, slotContentRule | d: the check
//            again, the content and image, then its claim and record
// Placements are reduced exactly: a clean-up whose read finds no claim older than the stale limit with no record, or
// whose delete would find the claim changed or its record there, deletes nothing and is the run without it; reads at
// two gaps with the same clock and claim revision read the same. Two clean-ups never overlap: when both read before
// either deletes, the later delete is refused (the revision changed) or deletes what the earlier would have, so the
// pair acts as one. A reaper or preview delete is placed where its decision has an action.
import assert from "node:assert/strict";
import { test } from "vitest";

import { PREVIEW } from "../../generator/records.ts";
import type { PreviewRecord } from "../../generator/records.ts";
import { holdersOf, slotContentRule, slotFree } from "../../generator/slots.ts";
import type { ClaimRef, ClaimsRead } from "../../generator/slots.ts";
import { normalize } from "../../manifest/validate.ts";
import { jsonApiStore } from "../../providers/storage/gcs.ts";
import { probe, writeProbeRecord } from "../../providers/storage/probe.ts";
import { s3Store } from "../../providers/storage/s3.ts";
import { fakeS3 } from "../../providers/storage/testdata/fake-s3.ts";
import { memoryJsonApi } from "../../providers/storage/testdata/memory-json-api.ts";
import { memoryStore } from "../../providers/storage/testdata/memory-store.ts";
import { PreconditionFailed, StoreError } from "../../providers/storage/types.ts";
import type { ObjectStore, Revision } from "../../providers/storage/types.ts";
import { decide, tombstoneOf } from "../../reaper/previews.ts";
import { claimNew, cleanStale, createClaim, readClaim, readClaims, releaseClaim, serverNow, slotContentClear } from "./slot-claims.ts";
import type { ClaimOutcome, ClaimStep } from "./slot-claims.ts";

const BUCKET = "offmenu-manifests-test";
const REGISTRY = "registry.test/offmenu";
const T0 = Date.parse("2026-12-03T10:00:00Z");
const MIN = 60_000;
const STALE = T0 + (PREVIEW.claimStaleMinutes + 1) * MIN;
const CLAIM = "preview-slots/notes/1.json";
// AWS's published sample key (providers/storage/sigv4.ts tests): not a secret.
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };

const digest = (n: number) => n.toString(16).padStart(64, "0");
const record = (number: number, slot: number, { deleted = false, kind = "static" as "static" | "container" } = {}): PreviewRecord => ({
  v: 1,
  app: "notes",
  number,
  slot,
  kind,
  image: kind === "container" ? `${REGISTRY}/notes-pv${slot}@sha256:${digest(number)}` : null,
  site: kind === "static" ? `sha256:${digest(number)}` : null,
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
const key = (n: number) => `previews/notes/${n}.json`;
const json = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const named = (r: PreviewRecord) => (r.kind === "container" ? r.image!.split("@sha256:")[1] : r.site!.slice("sha256:".length));
const parentOf = (kind: "static" | "container") =>
  normalize({
    name: "notes",
    description: "A preview parent.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    ...(kind === "container" ? { type: "container", port: 8080 } : { type: "static" }),
    access: { everyone: true },
    previews: true,
  });
const PARENTS = { static: parentOf("static"), container: parentOf("container") };
/** The parent of the records' kind (all records of one run have one kind). */
const parentFor = (records: Record<string, PreviewRecord>) => PARENTS[Object.values(records)[0]?.kind ?? "container"];

/** A world: a store, its server clock, the slot's image package and static folder (digests), and, on the memory store, its objects. */
interface World {
  store: ObjectStore;
  clock: { now: number };
  pkg: Set<string>;
  folder: Set<string>;
  objects?: Map<string, { body: Buffer; revision: Revision; created: string }>;
}
function memoryWorld(): World {
  const clock = { now: T0 };
  const { store, data } = memoryStore([BUCKET], { now: () => new Date(clock.now) });
  return { store, clock, pkg: new Set(), folder: new Set(), objects: data.get(BUCKET)! };
}
async function writeRecord(w: World, r: PreviewRecord): Promise<string> {
  const written = await w.store.put(BUCKET, key(r.number), json(r), { ifAbsent: true, contentType: "application/json" });
  if (!written) throw new Error("no revision");
  return written;
}

/** The state at a gap: the clock, the slot's claim, the records (by "notes/<n>", with the store's creation times and revisions). */
interface Snap {
  clock: number;
  claim: { revision: string; record: string | null; created: string } | null;
  records: Record<string, PreviewRecord>;
  created: Record<string, string>;
  revisions: Record<string, string>;
  keys: string[];
}
async function snapshot(w: World): Promise<Snap> {
  const records: Record<string, PreviewRecord> = {};
  const created: Record<string, string> = {};
  const revisions: Record<string, string> = {};
  const keys: string[] = [];
  let claim: Snap["claim"] = null;
  if (w.objects) {
    for (const [k, o] of w.objects) {
      if (k === CLAIM) claim = { revision: o.revision, record: JSON.parse(o.body.toString()).record ?? null, created: o.created };
      if (!k.startsWith("previews/")) continue;
      const name = k.slice("previews/".length, -".json".length);
      keys.push(name);
      try {
        records[name] = JSON.parse(o.body.toString());
        created[name] = o.created;
        revisions[name] = o.revision;
      } catch {
        // an unreadable record object counts in keys only
      }
    }
  } else {
    const now = await readClaim(w.store, BUCKET, "notes", 1);
    claim = now && { revision: now.revision, record: now.claim?.record ?? null, created: now.created };
    for (const o of await w.store.list(BUCKET, "previews/", { recursive: true, fields: ["revision", "created"] })) {
      const name = o.key.slice("previews/".length, -".json".length);
      keys.push(name);
      const read = await w.store.get(BUCKET, o.key, { revision: o.revision }).catch(() => null);
      if (!read) continue;
      records[name] = JSON.parse(read.body.toString());
      created[name] = o.created;
      revisions[name] = o.revision;
    }
  }
  return { clock: w.clock.now, claim, records, created, revisions, keys: keys.sort() };
}
const claimsOf = (s: Snap): ClaimRef[] => (s.claim ? [{ app: "notes", slot: 1, record: s.claim.record }] : []);
/** What a publisher publishes for notes-pv1 at this state: the holder, and the host of a live holder. */
const publishedAt = (s: Snap) => {
  const holder = holdersOf(s.records, claimsOf(s), s.created).get("notes-pv1");
  return { holder, host: holder && s.records[holder]?.deletedAt === null ? holder : undefined };
};

/** Runs actors step by step: each parks before a step and runs it when the schedule names it. */
function stepper() {
  const parked = new Map<string, () => void>();
  const done = new Set<string>();
  let wake: (() => void)[] = [];
  const signal = () => {
    const w = wake;
    wake = [];
    for (const f of w) f();
  };
  const settled = async (who: string) => {
    while (!parked.has(who) && !done.has(who)) await new Promise<void>((r) => wake.push(r));
  };
  return {
    /** The pause of `who`; after `limit` steps it stops for good (a crash). */
    pause: (who: string, limit = Infinity) => {
      let steps = 0;
      return () => {
        steps += 1;
        if (steps > limit) {
          done.add(who);
          signal();
          return new Promise<void>(() => {});
        }
        return new Promise<void>((resolve) => {
          parked.set(who, resolve);
          signal();
        });
      };
    },
    finished: (who: string) => {
      done.add(who);
      signal();
    },
    async step(who: string) {
      await settled(who);
      if (done.has(who)) return;
      const go = parked.get(who)!;
      parked.delete(who);
      go();
      await settled(who);
    },
  };
}

interface WriterOptions {
  kind?: "static" | "container";
  /** Minutes the push takes (a container's image; the clock moves on at step 3). */
  push?: number;
  /** Minutes of a stall between the step-5 check and the record write: steps 5s and 5w (beyond the margin). */
  stall?: number;
  choose?: boolean;
  stopBeforeTombstone?: boolean;
  /** No step for the push (3) and the static upload (7): the families of rounds 1 and 2, where neither moves anything. */
  short?: boolean;
}
/** The kinds of a writer's steps, in order. */
const writerKinds = ({ kind = "static", stall, choose = false, short = false }: WriterOptions) => [
  ...(choose ? ["1"] : []),
  "2",
  "2b",
  ...(short ? [] : ["3"]),
  "4",
  "5",
  ...(stall !== undefined ? ["5s", "5w"] : []),
  "6",
  ...(kind === "static" && !short ? ["7"] : []),
];

/** A new preview's steps for notes/<number> in slot 1 (see the header). */
async function writer(w: World, number: number, pause: () => Promise<void>, o: WriterOptions = {}): Promise<ClaimOutcome> {
  const { kind = "static", push = 0, stall, choose = false, stopBeforeTombstone = false, short = false } = o;
  if (choose) {
    await pause();
    const claims = await readClaims(w.store, BUCKET);
    const s = await snapshot(w);
    if (!slotFree("notes", 1, s.records, claims.claims, s.created)) return { held: false, code: "taken", why: "no free slot (preview_limit)" };
  }
  const outcome = await claimNew({
    store: w.store,
    bucket: BUCKET,
    app: "notes",
    slot: 1,
    number,
    push: async () => {
      w.clock.now += push * MIN;
      if (kind === "container") w.pkg.add(digest(number));
    },
    writeRecord: async () => {
      if (stall !== undefined) {
        await pause();
        w.clock.now += stall * MIN;
        await pause();
      }
      return writeRecord(w, record(number, 1, { kind }));
    },
    pause: async (step: ClaimStep) => {
      if ((step === "6b" && !stopBeforeTombstone) || (step === 3 && short)) return;
      await pause();
    },
  });
  if (outcome.held && kind === "static") {
    if (!short) await pause();
    w.folder.add(digest(number));
  }
  return outcome;
}

/** A stale clean-up split in two (see the header). */
function cleanup(w: World) {
  let read: { claims: ClaimsRead; keys: string[]; now: number } | null = null;
  const removed: string[] = [];
  return {
    removed,
    async r() {
      const keys = (await snapshot(w)).keys;
      read = { keys, claims: await readClaims(w.store, BUCKET), now: await serverNow(w.store, BUCKET) };
    },
    async d() {
      const lines = (await cleanStale(w.store, BUCKET, read!.claims, read!.keys, read!.now)).lines;
      removed.push(...lines.filter((l) => l.startsWith("removed ")));
    },
  };
}

/** A publish: every unpruned tombstone gets prunedAt (its folder is gone, or generated for another record). */
async function publish(w: World): Promise<void> {
  const s = await snapshot(w);
  for (const [name, r] of Object.entries(s.records)) {
    if (r.deletedAt === null || r.prunedAt) continue;
    const at = new Date(Math.max(w.clock.now, Date.parse(r.deletedAt))).toISOString();
    await w.store.put(BUCKET, key(r.number), json({ ...r, prunedAt: at }), { ifRevision: s.revisions[name] as Revision }).catch(() => {});
  }
}

/** Deletes the slot's content or image for tombstone notes/<n>, after the check just before (slotContentClear). */
async function deleteSlotContent(w: World, n: number, what: "content" | "image"): Promise<void> {
  if (await slotContentClear(w.store, BUCKET, "notes", 1, n, { claims: true })) return;
  if (what === "content") w.folder.clear();
  else w.pkg.clear();
}

/** A reaper run (reaper/act.ts --previews --apply, or the preview step): a publish, then decide, then its actions. */
function reaper(w: World) {
  let plan: { actions: ReturnType<typeof decide>["actions"]; s: Snap } | null = null;
  return {
    async r() {
      await publish(w);
      const s = await snapshot(w);
      const { host } = publishedAt(s);
      const actions = decide(
        {
          records: s.records,
          claims: claimsOf(s),
          created: s.created,
          manifests: [parentFor(s.records)],
          published: new Set(host ? ["notes-pv1"] : []),
          content: new Set(w.folder.size ? ["notes-pv1"] : []),
          images: new Set(w.pkg.size ? ["notes-pv1"] : []),
        },
        w.clock.now + 2 * 60 * MIN,
      ).actions;
      plan = { actions, s };
    },
    async d() {
      for (const a of plan!.actions) {
        const r = plan!.s.records[a.key];
        const at = { ifRevision: plan!.s.revisions[a.key] as Revision };
        if (a.action === "tombstone") await w.store.put(BUCKET, key(r.number), json(tombstoneOf(r, a.reason, w.clock.now)), at).catch(() => {});
        else if (a.action === "pruned")
          await w.store.put(BUCKET, key(r.number), json({ ...r, prunedAt: new Date(w.clock.now).toISOString() }), at).catch(() => {});
        else if (a.action === "delete-content") await deleteSlotContent(w, r.number, "content");
        else if (a.action === "delete-image") await deleteSlotContent(w, r.number, "image");
        else {
          await releaseClaim(w.store, BUCKET, "notes", 1, a.key);
          await w.store.delete(BUCKET, key(r.number), at).catch(() => {});
        }
      }
    },
    planned: () => plan?.actions ?? [],
  };
}

/** `offmenu preview delete notes 7` by a person (the namespace seen gone): see the header. */
function previewDelete(w: World) {
  let rule: "delete" | "leave" | "wait" | null = null;
  return {
    ran: false,
    async r() {
      const s = await snapshot(w);
      const r = s.records["notes/7"];
      if (!r) return;
      this.ran = true;
      if (r.deletedAt === null)
        await w.store.put(BUCKET, key(7), json(tombstoneOf(r, "deleted", w.clock.now)), { ifRevision: s.revisions["notes/7"] as Revision }).catch(() => {});
      await publish(w);
      const now = await snapshot(w);
      rule = now.records["notes/7"] ? slotContentRule("notes/7", now.records, claimsOf(now), now.created) : "leave";
    },
    async d() {
      if (rule === null) return;
      if (rule === "delete") {
        if (await slotContentClear(w.store, BUCKET, "notes", 1, 7, { claims: true })) rule = "wait";
        else {
          w.folder.clear();
          w.pkg.clear();
        }
      }
      if (rule === "wait") return;
      await releaseClaim(w.store, BUCKET, "notes", 1, "notes/7");
      const head = await w.store.head(BUCKET, key(7), { fields: ["revision"] });
      if (head) await w.store.delete(BUCKET, key(7), { ifRevision: head.revision as Revision }).catch(() => {});
    },
  };
}

interface RunResult {
  outcomes: Record<string, ClaimOutcome | "written" | "refused">;
  /** After the events of each gap: the state, and what a publisher would publish. */
  snaps: Snap[];
  hosts: (string | undefined)[];
  /** The gaps at which a publish is known to have run. */
  forced: Set<number>;
  final: Snap;
  pkg: Set<string>;
  folder: Set<string>;
}

/** Runs one order with events at gaps (an event at gap g runs before position g of the order, in the order listed). */
async function run(
  w: World,
  order: string[],
  actors: Record<string, (pause: () => Promise<void>) => Promise<ClaimOutcome | "written" | "refused">>,
  events: Map<number, (() => Promise<unknown>)[]> = new Map(),
  { limits = {}, forced = new Set<number>() }: { limits?: Record<string, number>; forced?: Set<number> } = {},
): Promise<RunResult> {
  const s = stepper();
  const outcomes: RunResult["outcomes"] = {};
  const running = Object.entries(actors).map(([name, act]) =>
    act(s.pause(name, limits[name]))
      .then((outcome) => void (outcomes[name] = outcome))
      .finally(() => s.finished(name)),
  );
  const snaps: Snap[] = [];
  const hosts: (string | undefined)[] = [];
  for (let gap = 0; gap <= order.length; gap += 1) {
    for (const event of events.get(gap) ?? []) await event();
    const now = await snapshot(w);
    snaps.push(now);
    hosts.push(publishedAt(now).host);
    if (gap < order.length) await s.step(order[gap]);
  }
  await Promise.all(running.map((p) => Promise.race([p, new Promise((r) => setImmediate(r))])));
  return { outcomes, snaps, hosts, forced, final: snaps.at(-1)!, pkg: new Set(w.pkg), folder: new Set(w.folder) };
}

const at = (pairs: [number, () => Promise<unknown>][]) => {
  const m = new Map<number, (() => Promise<unknown>)[]>();
  for (const [g, f] of pairs) m.set(g, [...(m.get(g) ?? []), f]);
  return m;
};
const NUMBER: Record<string, number> = { A: 7, B: 8 };

/** Every interleaving of the actors' step counts: arrays of actor names. */
function interleavings(counts: [string, number][]): string[][] {
  const out: string[][] = [];
  const left = new Map(counts);
  const walk = (prefix: string[]) => {
    if ([...left.values()].every((n) => n === 0)) return void out.push(prefix);
    for (const [name] of counts) {
      if (left.get(name) === 0) continue;
      left.set(name, left.get(name)! - 1);
      walk([...prefix, name]);
      left.set(name, left.get(name)! + 1);
    }
  };
  walk([]);
  return out;
}
function kinds(order: string[], kindsOf: (actor: string) => string[]): string[] {
  const seen = new Map<string, number>();
  return order.map((actor) => {
    const n = seen.get(actor) ?? 0;
    seen.set(actor, n + 1);
    return kindsOf(actor)[n];
  });
}
/** One gap of each class: gaps g < h are the same when no step at positions g..h-1 is in `boundary`. */
function classes(stepKinds: string[], boundary: Set<string>): number[] {
  const out = [0];
  for (let i = 0; i < stepKinds.length; i += 1) if (boundary.has(stepKinds[i])) out.push(i + 1);
  return out;
}

/** The moments the host property was checked, and the runs, over every test. */
let moments = 0;
const counts: Record<string, number> = {};
const count = (what: string, by = 1) => (counts[what] = (counts[what] ?? 0) + by);

/**
 * The three checks at the end of a run (see the header). `owners`: records whose site is in the folder from the start.
 * `deleted`: the writers whose preview a person deleted during the run.
 */
function check(r: RunResult, where: string, { owners = [] as string[], deleted = [] as string[], liveLimit = 1 } = {}) {
  const held = Object.entries(r.outcomes).filter(([, o]) => (o as ClaimOutcome).held === true);
  assert.ok(held.filter(([n]) => !deleted.includes(`notes/${NUMBER[n]}`)).length <= 1, `two holders: ${where}`);
  const final = r.final;
  const live = Object.entries(final.records).filter(([, x]) => x.slot === 1 && x.deletedAt === null);
  assert.ok(live.length <= liveLimit, `${live.length} live records on one slot: ${where}`);
  // held
  for (const [name] of held) {
    const mine = `notes/${NUMBER[name]}`;
    if (deleted.includes(mine)) continue;
    assert.equal(publishedAt(final).holder, mine, `${mine} returned held and is not the holder: ${where}`);
    assert.equal(final.records[mine]?.deletedAt, null, `${mine} returned held and its record is not live: ${where}`);
  }
  // content
  for (const [name, x] of live) {
    const wanted = named(x);
    const who = Object.keys(NUMBER).find((n) => `notes/${NUMBER[n]}` === name);
    const there = x.kind === "container" ? r.pkg.has(wanted) : r.folder.has(wanted) || owners.includes(name);
    // A static writer's site goes in after held: a live record whose writer did not hold has no site yet (never published).
    if (x.kind === "static" && who && (r.outcomes[who] as ClaimOutcome | undefined)?.held !== true) continue;
    assert.ok(there, `the live record ${name} names ${x.kind === "container" ? "an image" : "a site"} that a step deleted: ${where}`);
  }
  // host (static uploads)
  const uploader = held.find(([n]) => !deleted.includes(`notes/${NUMBER[n]}`));
  const up = uploader && final.records[`notes/${NUMBER[uploader[0]]}`]?.kind === "static" ? `notes/${NUMBER[uploader[0]]}` : undefined;
  r.hosts.forEach((host, gap) => {
    moments += 1;
    if (host === undefined) return;
    for (const owner of owners) assert.equal(host, owner, `host ${host} fronts ${owner}'s site: ${where} (gap ${gap})`);
    const republished = [...r.forced].some((g) => g > gap);
    if (up && !republished) assert.equal(host, up, `host ${host} fronts ${up}'s upload: ${where} (gap ${gap})`);
  });
}

/** Where a stale clean-up deletes something, from a run's states: [read gap, delete gap] pairs at or after `from`. */
function cleanupPlacements(snaps: Snap[], from: number): [number, number][] {
  const out: [number, number][] = [];
  let last: string | null = null;
  for (let g = from; g < snaps.length; g += 1) {
    const s = snaps[g];
    const stale =
      s.claim && (s.claim.record === null || !s.keys.includes(s.claim.record)) && s.clock - Date.parse(s.claim.created) > PREVIEW.claimStaleMinutes * MIN;
    const id = stale ? `${s.clock} ${s.claim!.revision}` : null;
    if (!stale || id === last) {
      last = id;
      continue;
    }
    last = id;
    for (let h = g; h < snaps.length; h += 1) {
      const t = snaps[h];
      if (t.claim?.revision !== s.claim!.revision || (s.claim!.record !== null && t.keys.includes(s.claim!.record))) break;
      out.push([g, h]);
    }
  }
  return out;
}
/** Where a reaper run has something to do: [read gap, delete gap] pairs (one read per run of equal states). */
function reaperPlacements(snaps: Snap[], from: number, pkgAt: (g: number) => boolean, folderAt: (g: number) => boolean): [number, number][] {
  const out: [number, number][] = [];
  let last = "";
  for (let g = from; g < snaps.length; g += 1) {
    const s = snaps[g];
    const id = JSON.stringify([s.claim?.revision, s.revisions, pkgAt(g), folderAt(g)]);
    if (id === last) continue;
    last = id;
    // After a publish every unpruned tombstone is pruned: decide on that state.
    const records = Object.fromEntries(
      Object.entries(s.records).map(([k, r]) => [k, r.deletedAt !== null && !r.prunedAt ? { ...r, prunedAt: new Date(s.clock).toISOString() } : r]),
    );
    const { host } = publishedAt({ ...s, records });
    const actions = decide(
      {
        records,
        claims: claimsOf(s),
        created: s.created,
        manifests: [parentFor(records)],
        published: new Set(host ? ["notes-pv1"] : []),
        content: new Set(folderAt(g) ? ["notes-pv1"] : []),
        images: new Set(pkgAt(g) ? ["notes-pv1"] : []),
      },
      s.clock + 2 * 60 * MIN,
    ).actions;
    const unpruned = Object.values(s.records).some((r) => r.deletedAt !== null && !r.prunedAt);
    if (!actions.length && !unpruned) continue;
    for (let h = g; h < snaps.length; h += 1) out.push([g, h]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Named orders that once were open.

test("a formerly open order ends at A's deadline: A's push outlasts the stale limit, so it releases its claim and writes nothing", async () => {
  // A1 A2 [clean-up reads, the clock past the stale limit] A2b A4 [clean-up deletes] B1 A5 B2 A6 B2b B4 B5 B6.
  const order = ["A", "A", "A", "A", "B", "A", "B", "A", "B", "B", "B", "B"];
  const w = memoryWorld();
  const c = cleanup(w);
  const r = await run(
    w,
    order,
    { A: (p) => writer(w, 7, p, { choose: true, short: true }), B: (p) => writer(w, 8, p, { choose: true, short: true }) },
    at([
      [2, async () => void (w.clock.now = STALE)],
      [2, () => c.r()],
      [4, () => c.d()],
    ]),
  );
  assert.deepEqual([(r.outcomes.A as ClaimOutcome).held, (r.outcomes.A as { code?: string }).code], [false, "deadline"]);
  assert.equal(r.final.records["notes/7"], undefined);
  assert.equal(c.removed.length, 0, "A released its own claim first");
  check(r, "the formerly open order");
});

// ---------------------------------------------------------------------------------------------
// The enumerations.

const tombstones = (r: RunResult, label: string) => {
  if (Object.values(r.outcomes).some((o) => (o as { record?: string }).record === "tombstoned")) count(`${label} runs with a back-out tombstone`);
};

/**
 * F1: two container writers with pushes of 0, 21 or 31 minutes each, every order of their steps, with no, one or two
 * split stale clean-ups wherever they delete something. `stallA`: minutes A waits between its step-5 check and its
 * record write, within the margin, so a clean-up could meet that gap if a claim could be stale there.
 */
async function f1(label: string, stallA?: number) {
  const orders = interleavings([
    ["A", writerKinds({ kind: "container", stall: stallA }).length],
    ["B", 6],
  ]);
  for (const dA of [0, 21, 31])
    for (const dB of [0, 21, 31]) {
      const actors = (w: World) => ({
        A: (p: () => Promise<void>) => writer(w, 7, p, { kind: "container", push: dA, stall: stallA }),
        B: (p: () => Promise<void>) => writer(w, 8, p, { kind: "container", push: dB }),
      });
      for (const order of orders) {
        const where = `${label} ${order.join("")} A${dA} B${dB}`;
        const w0 = memoryWorld();
        const base = await run(w0, order, actors(w0));
        check(base, where);
        count(`${label} runs`);
        tombstones(base, label);
        for (const [r1, d1] of cleanupPlacements(base.snaps, 0)) {
          const w1 = memoryWorld();
          const c1 = cleanup(w1);
          const one = await run(
            w1,
            order,
            actors(w1),
            at([
              [r1, () => c1.r()],
              [d1, () => c1.d()],
            ]),
          );
          check(one, `${where} C1 ${r1}/${d1}`);
          count(`${label} runs`);
          tombstones(one, label);
          count(`${label} runs with a claim removed`, c1.removed.length ? 1 : 0);
          for (const [r2, d2] of cleanupPlacements(one.snaps, d1)) {
            const w2 = memoryWorld();
            const a = cleanup(w2);
            const b = cleanup(w2);
            const two = await run(
              w2,
              order,
              actors(w2),
              at([
                [r1, () => a.r()],
                [d1, () => a.d()],
                [r2, () => b.r()],
                [d2, () => b.d()],
              ]),
            );
            check(two, `${where} C1 ${r1}/${d1} C2 ${r2}/${d2}`);
            count(`${label} runs`);
            tombstones(two, label);
            if (a.removed.length && b.removed.length) count(`${label} runs with two claims removed`);
          }
        }
      }
    }
  assert.ok(counts[`${label} runs with a claim removed`] > 0);
  assert.ok(counts[`${label} runs with two claims removed`] > 0);
  // Within the margin a clean-up never takes the claim of a writer that still writes, so no writer ever backs out at
  // step 6: two writers lose only by a refusal, never by a tombstone (round 2 had 72 such runs).
  assert.equal(counts[`${label} runs with a back-out tombstone`] ?? 0, 0);
}

test(
  "F1: two container writers (pushes of 0, 21 or 31 minutes each), every order of their steps, with no, one or two split stale clean-ups wherever they delete something: the three checks, and no back-out tombstone",
  { timeout: 900_000 },
  () => f1("F1"),
);

test("F1b: the same, with A waiting 5 minutes (within the margin) between its step-5 check and its record write", { timeout: 900_000 }, () => f1("F1b", 5));

/**
 * F2: writer A stalls beyond the margin (31 minutes between its step-5 check and its record write), so a clean-up can
 * take its claim while it still writes; B then claims. Every order after A's stall began (before it, B finds A's claim
 * and stops: F1's ground); up to two split stale clean-ups where they delete something; then a reaper run or a preview
 * delete of notes/7 at every pair of gaps where it has something to do.
 */
async function f2(kindB: "container" | "static", pushB: number, cleaner: "reaper" | "delete", stallB?: number) {
  const stepsB = writerKinds({ kind: kindB, stall: stallB }).length;
  const tails = interleavings([
    ["A", kindB === "static" ? 3 : 2],
    ["B", stepsB],
  ]);
  const prefix = ["A", "A", "A", "A", "A", "A"];
  const actors = (w: World) => ({
    A: (p: () => Promise<void>) => writer(w, 7, p, { kind: kindB, stall: 31 }),
    B: (p: () => Promise<void>) => writer(w, 8, p, { kind: kindB, push: pushB, stall: stallB }),
  });
  for (const tail of tails) {
    const order = [...prefix, ...tail];
    const where = `${order.join("")} B ${kindB} ${pushB}${stallB ? " stalled" : ""} ${cleaner}`;
    const w0 = memoryWorld();
    const base = await run(w0, order, actors(w0));
    check(base, where);
    count("F2 runs");
    const cleanups: [number, number][][] = [[]];
    for (const p1 of cleanupPlacements(base.snaps, 0)) {
      cleanups.push([p1]);
      const w1 = memoryWorld();
      const c1 = cleanup(w1);
      const one = await run(
        w1,
        order,
        actors(w1),
        at([
          [p1[0], () => c1.r()],
          [p1[1], () => c1.d()],
        ]),
      );
      for (const p2 of cleanupPlacements(one.snaps, p1[1])) cleanups.push([p1, p2]);
    }
    for (const placed of cleanups) {
      const events = (w: World): [number, () => Promise<unknown>][] =>
        placed.flatMap(([r, d]) => {
          const c = cleanup(w);
          return [
            [r, () => c.r()],
            [d, () => c.d()],
          ] as [number, () => Promise<unknown>][];
        });
      // The run with the clean-ups only, traced, gives the cleaner's placements.
      const wt = memoryWorld();
      const pkgs: boolean[] = [];
      const folders: boolean[] = [];
      const traced = await run(
        wt,
        order,
        actors(wt),
        at([
          ...events(wt),
          ...Array.from(
            { length: order.length + 1 },
            (_, g) => [g, async () => void ((pkgs[g] = wt.pkg.size > 0), (folders[g] = wt.folder.size > 0))] as [number, () => Promise<unknown>],
          ),
        ]),
      );
      check(traced, `${where} ${JSON.stringify(placed)}`);
      count("F2 runs");
      const pairs =
        cleaner === "reaper"
          ? reaperPlacements(
              traced.snaps,
              0,
              (g) => pkgs[g],
              (g) => folders[g],
            )
          : traced.snaps.flatMap((s, g) => (s.records["notes/7"] ? traced.snaps.slice(g).map((_, i) => [g, g + i] as [number, number]) : []));
      const seen = new Set<string>();
      for (const [kr, kd] of pairs) {
        if (seen.has(`${kr} ${kd}`)) continue;
        seen.add(`${kr} ${kd}`);
        const w = memoryWorld();
        const k = cleaner === "reaper" ? reaper(w) : previewDelete(w);
        const r = await run(w, order, actors(w), at([...events(w), [kr, () => k.r()], [kd, () => k.d()]]), { forced: new Set([kr]) });
        const deleted = cleaner === "delete" && (k as ReturnType<typeof previewDelete>).ran ? ["notes/7"] : [];
        check(r, `${where} ${JSON.stringify(placed)} ${cleaner} ${kr}/${kd}`, { deleted });
        count("F2 runs");
        if ((r.outcomes.A as { record?: string }).record === "tombstoned") count("F2 runs with a back-out tombstone");
        if ((r.outcomes.B as ClaimOutcome).held && (r.outcomes.A as { record?: string }).record === "tombstoned")
          count("F2 runs: B holds beside A's back-out tombstone");
      }
    }
  }
}

for (const [kindB, pushB, stallB] of [
  ["container", 0, undefined],
  ["container", 31, undefined],
  ["static", 0, undefined],
  ["container", 15, 31],
] as const)
  for (const cleaner of ["reaper", "delete"] as const)
    test(
      `F2: A stalls beyond the margin; B ${kindB} (push ${pushB} minutes${stallB ? ", and B stalls too" : ""}); clean-ups; a ${cleaner === "reaper" ? "reaper run" : "preview delete of notes/7"} at every pair of gaps where it acts: the three checks`,
      { timeout: 900_000 },
      () => f2(kindB, pushB, cleaner, stallB),
    );

test("F2 reached its orders: back-out tombstones, and B holding beside one", () => {
  assert.ok(counts["F2 runs with a back-out tombstone"] > 0, JSON.stringify(counts));
  assert.ok(counts["F2 runs: B holds beside A's back-out tombstone"] > 0, JSON.stringify(counts));
});

// The families of rounds 1 and 2, on the new steps: a clean-up that moves the clock past the stale limit at its read.
const C3_BOUNDARY = new Set(["1", "2", "2b", "4", "5", "6", "u1", "u2"]);
const C2_BOUNDARY = new Set(["2", "2b", "4", "5", "6", "u2", "u3"]);
const classPairs = (k: string[]) => {
  const pairs: [number, number][] = [];
  for (const g2 of classes(k, C2_BOUNDARY)) for (const g3 of classes(k, C3_BOUNDARY).filter((g) => g >= g2)) pairs.push([g2, g3]);
  return pairs;
};
/** A clean-up whose read happens with the clock past the stale limit (a long push or a slow run). */
function lateCleanup(w: World) {
  const c = cleanup(w);
  return {
    removed: c.removed,
    r: async () => {
      w.clock.now = Math.max(w.clock.now, STALE);
      await c.r();
    },
    d: () => c.d(),
  };
}
/** An update of the live record notes/<number> in slot 1: read the claim, adopt when the slot has none, write the record. */
async function updater(w: World, pause: () => Promise<void>, number = 5): Promise<"written" | "refused"> {
  const mine = `notes/${number}`;
  await pause();
  const now = await readClaim(w.store, BUCKET, "notes", 1);
  await pause();
  if (now === null) {
    const s = await snapshot(w);
    if (holdersOf(s.records, claimsOf(s), s.created).get("notes-pv1") !== mine || s.records[mine]?.deletedAt !== null) return "refused";
    if ((await createClaim(w.store, BUCKET, "notes", 1, number)) === null) return "refused";
  } else if (now.claim?.record !== mine) return "refused";
  await pause();
  const head = await w.store.head(BUCKET, key(number), { fields: ["revision"] });
  if (!head) return "refused";
  const current = JSON.parse((await w.store.get(BUCKET, key(number), { revision: head.revision }))!.body.toString()) as PreviewRecord;
  if (current.deletedAt !== null) return "refused";
  try {
    await w.store.put(BUCKET, key(number), json({ ...record(number, 1), updatedAt: "2026-12-03T10:05:00.000Z" }), { ifRevision: head.revision as never });
  } catch (error) {
    if (!(error instanceof PreconditionFailed || error instanceof StoreError)) throw error;
    return "refused";
  }
  return "written";
}
const STATIC_KINDS = writerKinds({ choose: true, short: true });

test(
  "a writer that stops for good after each of its steps (6: before its back-out's tombstone write), against a full writer and a clean-up past the stale limit",
  { timeout: 900_000 },
  async () => {
    for (let crash = 1; crash <= 6; crash += 1) {
      const orders = interleavings([
        ["A", crash],
        ["B", STATIC_KINDS.length],
      ]);
      for (const order of orders) {
        const k = kinds(order, () => STATIC_KINDS);
        // Before its record (steps up to 4) a crashed writer's claim is read the same wherever it stands, so the
        // clean-up's read and delete run together; from its record on (steps 5, 6), every class pair runs.
        const pairs = classPairs(k).filter(([g2, g3]) => crash >= 5 || g3 === g2 || !classes(k, C3_BOUNDARY).includes(g2));
        for (const [g2, g3] of pairs) {
          const w = memoryWorld();
          const c = lateCleanup(w);
          const r = await run(
            w,
            order,
            {
              A: (p) => writer(w, 7, p, { choose: true, short: true, stopBeforeTombstone: crash === 6 }),
              B: (p) => writer(w, 8, p, { choose: true, short: true }),
            },
            at([
              [g2, () => c.r()],
              [g3, () => c.d()],
            ]),
            { limits: { A: crash } },
          );
          const where = `crash after ${crash}: ${order.join("")} C@${g2}/${g3}`;
          count("a writer that stops");
          check(r, where, { liveLimit: 2 });
          const a = r.final.records["notes/7"];
          if ((r.outcomes.B as ClaimOutcome | undefined)?.held && a && a.deletedAt === null) {
            count("a writer that stops: its live record beside the holder");
            assert.ok(!r.hosts.includes("notes/7"), `the stopped writer's record was published: ${where}`);
            const decision = decide(
              {
                records: r.final.records,
                claims: claimsOf(r.final),
                created: r.final.created,
                manifests: [parentFor(r.final.records)],
                published: null,
                content: null,
                images: null,
              },
              Date.parse("2026-12-03T11:00:00Z"),
            );
            assert.deepEqual(
              decision.actions.filter((x) => x.key === "notes/7").map((x) => [x.action, (x as { reason?: string }).reason]),
              [["tombstone", "over-limit"]],
              where,
            );
          }
        }
      }
    }
    assert.ok(counts["a writer that stops"] > 1000);
    // Round 3: a stopped writer's record has its claim (young at the write, naming an existing record), so no other
    // writer holds beside it in these orders (in round 2, 84 runs did).
    assert.equal(counts["a writer that stops: its live record beside the holder"] ?? 0, 0);
  },
);

test(
  "a tombstone on the contested slot, pruned (claim released, then record deleted) at one position of each class, against two writers that chose the slot earlier",
  { timeout: 900_000 },
  async () => {
    const W = writerKinds({ short: true });
    const orders = interleavings([
      ["A", W.length],
      ["B", W.length],
    ]);
    const P1_BOUNDARY = C3_BOUNDARY;
    const P2_BOUNDARY = new Set(["1", "2b", "6", "u3"]);
    for (const order of orders) {
      const k = kinds(order, () => W);
      for (const p1 of classes(k, P1_BOUNDARY))
        for (const p2 of classes(k, P2_BOUNDARY).filter((g) => g >= p1)) {
          const w = memoryWorld();
          await writeRecord(w, record(3, 1, { deleted: true }));
          assert.ok(await createClaim(w.store, BUCKET, "notes", 1, 3));
          const r = await run(
            w,
            order,
            { A: (p) => writer(w, 7, p, { short: true }), B: (p) => writer(w, 8, p, { short: true }) },
            at([
              [p1, () => releaseClaim(w.store, BUCKET, "notes", 1, "notes/3")],
              [p2, async () => w.store.delete(BUCKET, key(3), { ifRevision: (await w.store.head(BUCKET, key(3), { fields: ["revision"] }))!.revision })],
            ]),
          );
          check(r, `${order.join("")} P1@${p1} P2@${p2}`);
          count("a tombstone on the slot");
        }
    }
  },
);

for (const [label, number] of [
  ["another preview's live record notes/5", 5],
  ["the writer's own record notes/7 (a back-out racing an update of the same record)", 7],
] as const) {
  test(`a writer against an update of ${label}, and a clean-up past the stale limit`, { timeout: 900_000 }, async () => {
    const A = number === 5 ? writerKinds({ short: true }) : STATIC_KINDS;
    for (const claimed of number === 5 ? [true, false] : [false]) {
      const orders = interleavings([
        ["A", A.length],
        ["U", 3],
      ]);
      for (const order of orders) {
        const k = kinds(order, (a) => (a === "A" ? A : ["u1", "u2", "u3"]));
        for (const [g2, g3] of classPairs(k)) {
          const w = memoryWorld();
          if (number === 5) {
            await writeRecord(w, record(5, 1));
            w.folder.add(digest(5));
            if (claimed) assert.ok(await createClaim(w.store, BUCKET, "notes", 1, 5));
          }
          const c = lateCleanup(w);
          const r = await run(
            w,
            order,
            { A: (p) => writer(w, 7, p, { choose: number !== 5, short: true }), U: (p) => updater(w, p, number) },
            at([
              [g2, () => c.r()],
              [g3, () => c.d()],
            ]),
          );
          const where = `${label}, ${claimed ? "claimed" : "unclaimed"} ${order.join("")} C@${g2}/${g3}`;
          count(`an update of ${number === 5 ? "another" : "the same"} record`);
          if (number === 5) {
            assert.notEqual((r.outcomes.A as ClaimOutcome).held, true, `the writer took an updated preview's slot: ${where}`);
            check(r, where, { owners: ["notes/5"] });
          } else if (r.outcomes.U === "written") {
            const final = r.final.records["notes/7"];
            assert.ok(final && final.deletedAt === null, `the back-out turned the update into a tombstone: ${where}`);
            assert.equal(final.updatedAt, "2026-12-03T10:05:00.000Z", where);
            count("an update of the same record: written");
          }
        }
      }
    }
  });
}

test(
  "the same orders on the fake Cloud Storage and the fake S3: two container writers (pushes 0 and 31 minutes), the first clean-up placement that deletes, turned through the orders",
  { timeout: 900_000 },
  async () => {
    const orders = interleavings([
      ["A", 6],
      ["B", 6],
    ]).filter((o) => o[0] === "A");
    const gcsClock = { now: T0 };
    const api = memoryJsonApi([BUCKET], { now: () => new Date(gcsClock.now) });
    const s3Clock = { now: T0 };
    const server = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS, now: () => new Date(s3Clock.now) });
    const options = { endpoint: server.endpoint, region: "us-east-1", pathStyle: true, credentials: CREDENTIALS, fetchImpl: server.fetchImpl };
    const prober = s3Store({ ...options, writes: "probe" });
    await writeProbeRecord(prober, BUCKET, await probe(prober, BUCKET, "manifests", { profile: "local" }));
    const worlds: [string, World, () => void][] = [
      [
        "fake Cloud Storage",
        { store: jsonApiStore({ base: "https://storage.test", token: null, fetchImpl: api.fetchImpl }), clock: gcsClock, pkg: new Set(), folder: new Set() },
        () => api.store.get(BUCKET)!.clear(),
      ],
      [
        "fake S3",
        {
          store: s3Store({ ...options, writes: { probeRecords: BUCKET, profile: "local", buckets: { manifests: BUCKET } } }),
          clock: s3Clock,
          pkg: new Set(),
          folder: new Set(),
        },
        () => {
          const objects = server.store.get(BUCKET)!;
          for (const k of objects.keys()) if (!k.startsWith("storage-probe/")) objects.delete(k);
        },
      ],
    ];
    for (const [name, w, reset] of worlds) {
      const fresh = () => {
        reset();
        w.clock.now = T0;
        w.pkg.clear();
        w.folder.clear();
      };
      const actors = {
        A: (p: () => Promise<void>) => writer(w, 7, p, { kind: "container", push: 31 }),
        B: (p: () => Promise<void>) => writer(w, 8, p, { kind: "container" }),
      };
      for (const [index, order] of orders.entries()) {
        fresh();
        const base = await run(w, order, actors);
        check(base, `${name} ${order.join("")}`);
        const placements = cleanupPlacements(base.snaps, 0);
        if (placements.length) {
          const [g, h] = placements[index % placements.length];
          fresh();
          const c = cleanup(w);
          const r = await run(
            w,
            order,
            actors,
            at([
              [g, () => c.r()],
              [h, () => c.d()],
            ]),
          );
          check(r, `${name} ${order.join("")} C ${g}/${h}`);
        }
        count(`on the ${name}`);
      }
    }
  },
);

test("the counts", () => {
  // Every enumeration above ran (vitest runs a file's tests in order); the checks ran at the end of each run.
  console.log(`slot interleavings: ${JSON.stringify(counts)}; host property checked at ${moments} moments`);
  assert.ok(moments > 100_000, String(moments));
});
