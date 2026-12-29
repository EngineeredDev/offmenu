// Who
// holds a preview slot. A new preview of a parent first creates its slot's claim, preview-slots/<app>/<k>.json, with a
// create-only write, which succeeds once on both stores; the writer whose claim was created first keeps the slot. This
// file is the one answer to "who holds a slot" for every reader and every writer: both publishers, the generator, the
// reaper's decide and report, `offmenu preview list|delete`, `offmenu deploy --preview`, the preview step and adoption.
// It replaces the tie-break of Nothing compares revisions.
//
// Pure, node: modules and generator/records.ts only: it is exported with the generator (the manifest repository's
// publisher and preview step) and read by the reaper.
import { PREVIEW, previewKey, previewName } from "./records.ts";
import type { PlatformConfig, PreviewRecord } from "./records.ts";

/** The folder of slot claims in the manifests bucket (outside previews/, so no record reader reports a claim). */
export const SLOTS_PREFIX = "preview-slots";
/** The gcloud route's clock objects (ObjectStore.serverTime): skipped by every reader of claims, cleaned when stale. */
export const CLOCK_PREFIX = `${SLOTS_PREFIX}/.clock/`;

/** A slot claim's body: the nonce makes every claim's content, and so its S3 ETag, unique. */
export interface SlotClaim {
  v: 1;
  app: string;
  slot: number;
  /** The record that holds the slot: "<app>/<n>". */
  record: string;
  nonce: string;
}

const APP = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const CLAIM_NAME = new RegExp(`^${SLOTS_PREFIX}/(${APP})/([1-5])\\.json$`);
const CLOCK_NAME = new RegExp(`^${SLOTS_PREFIX}/\\.clock/[0-9a-f]{32}\\.json$`);
const NONCE = /^[0-9a-f]{32}$/;

/** preview-slots/<app>/<k>.json */
export const claimObject = (app: string, slot: number): string => `${SLOTS_PREFIX}/${app}/${slot}.json`;
/** { app, slot } of preview-slots/<app>/<k>.json; null for any other name (the clock folder included). */
export function claimObjectName(name: string): { app: string; slot: number } | null {
  const match = CLAIM_NAME.exec(name);
  return match && Number(match[2]) <= PREVIEW.maxPerApp ? { app: match[1], slot: Number(match[2]) } : null;
}
/** True for a clock object preview-slots/.clock/<32 hex>.json. */
export const isClockObject = (name: string): boolean => CLOCK_NAME.test(name);

/** The claim a writer creates for record <app>/<number> in slot `slot`. */
export const newClaim = (app: string, slot: number, number: number, nonce: string): SlotClaim => ({ v: 1, app, slot, record: previewKey(app, number), nonce });

/** Throws unless `body` is the claim of preview-slots/<app>/<slot>.json: the closed shape above. */
export function checkSlotClaim(app: string, slot: number, body: unknown): asserts body is SlotClaim {
  const fail = (message: string): never => {
    throw new Error(`slot claim ${claimObject(app, slot)}: ${message}`);
  };
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("not an object");
  const b = body as Record<string, unknown>;
  if (Object.keys(b).sort().join() !== "app,nonce,record,slot,v") fail("must be { v, app, slot, record, nonce }");
  if (b.v !== 1) fail("v must be 1");
  if (b.app !== app) fail(`app must be ${app}`);
  if (b.slot !== slot) fail(`slot must be ${slot}`);
  if (typeof b.record !== "string" || !new RegExp(`^${app}/[1-9][0-9]{0,5}$`).test(b.record)) fail(`record must be ${app}/<number>`);
  if (typeof b.nonce !== "string" || !NONCE.test(b.nonce)) fail("nonce must be 32 lowercase hex");
}

/** A claim as a reader saw it. `record` is null when its body could not be checked: it then holds the slot for nobody. */
export interface ClaimRef {
  app: string;
  slot: number;
  record: string | null;
}

/** A listed claim: its object's revision and creation time (the store's, never the body's), and its body. */
export interface ListedClaim extends ClaimRef {
  key: string;
  revision: string;
  /** The store's creation time; "" when the listing gave none (such a claim is never removed as stale). */
  created: string;
}

/** What a reader of preview-slots/ found: the claims, the clock objects, and one line per object left out. */
export interface ClaimsRead {
  claims: ListedClaim[];
  clocks: { key: string; revision: string; created: string }[];
  problems: string[];
}
export const NO_CLAIMS: ClaimsRead = { claims: [], clocks: [], problems: [] };

/** The fields slotHolders reads of a record. */
export type HolderRecord = Pick<PreviewRecord, "app" | "number" | "slot" | "deletedAt" | "prunedAt">;

/**
 * On a slot with no claim, a tombstone holds the slot over a live
 * record (the rule before claims) unless that live record was created after the tombstone's deletedAt. Such a record was written
 * by a writer that passed its step 2b before the tombstone's record existed and confirmed its own claim: the tombstone
 * is a back-out's (a writer that found that claim at its step 6), never published, and the live record is the one the
 * claim named. A real tombstone keeps its slot: a new writer finds it at step 2b and writes no record. `created` is
 * the store's creation time of the live record's object; a back-out writes deletedAt from the store's clock too.
 */
function createdAfterAll(record: string, tombstones: string[], records: Record<string, HolderRecord>, created: Record<string, string>): boolean {
  const at = Date.parse(created[record] ?? "");
  return Number.isFinite(at) && tombstones.every((t) => at > Date.parse(records[t].deletedAt ?? ""));
}

/**
 * Previews are on: the local profile, or a cloud configuration with the previews group (its grants
 * are applied). With previews off nothing reads or writes preview-slots/.
 */
export const previewsOn = (config: Partial<Pick<PlatformConfig, "profile" | "previews">>): boolean =>
  config.profile === "local" || config.previews !== undefined;

const earlier = (records: Record<string, HolderRecord>, created: Record<string, string>) => (a: string, b: string) => {
  const ta = Date.parse(created[a] ?? "");
  const tb = Date.parse(created[b] ?? "");
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  return records[a].number - records[b].number || (a < b ? -1 : a > b ? 1 : 0);
};

/**
 * Per slot of `app`, the record that holds it, from the parent's records (with the store's creation time
 * of each, `created`) and the slot claims:
 * - a slot with a claim: the record the claim names, when that record exists (live or a tombstone) on that slot;
 *   otherwise nobody (a writer in progress, a stale claim, or one whose body could not be read);
 * - a slot with no claim: a tombstone, when there is one (an unpruned one first): its namespace may still be
 *   terminating, and it keeps its slot until its record is deleted (the rule before claims, kept for every state without claims),
 *   except against a live record created after every tombstone's deletedAt (createdAfterAll: a back-out's tombstone
 *   beside the record that holds the slot), which holds it; else the record adoption would choose: the only live
 *   record; with several, the one with the earlier `created`, then the smaller number.
 * Returns { slot: "<app>/<n>" } for the slots someone holds.
 */
export function slotHolders(
  app: string,
  records: Record<string, HolderRecord>,
  claims: Iterable<ClaimRef>,
  created: Record<string, string> = {},
): Map<number, string> {
  const claimBySlot = new Map<number, ClaimRef>();
  for (const claim of claims) if (claim.app === app) claimBySlot.set(claim.slot, claim);
  const order = earlier(records, created);
  const holders = new Map<number, string>();
  for (let slot = 1; slot <= PREVIEW.maxPerApp; slot += 1) {
    const claim = claimBySlot.get(slot);
    if (claim) {
      const named = claim.record === null ? undefined : records[claim.record];
      if (named && named.app === app && named.slot === slot) holders.set(slot, claim.record!);
      continue;
    }
    const here = Object.keys(records).filter((k) => records[k].app === app && records[k].slot === slot);
    const live = here.filter((k) => records[k].deletedAt === null).sort(order);
    const tombstones = here
      .filter((k) => records[k].deletedAt !== null)
      .sort((a, b) => Number(Boolean(records[a].prunedAt)) - Number(Boolean(records[b].prunedAt)) || order(a, b));
    const after = tombstones.length ? live.filter((k) => createdAfterAll(k, tombstones, records, created)) : [];
    const holder = after[0] ?? tombstones[0] ?? live[0];
    if (holder !== undefined) holders.set(slot, holder);
  }
  return holders;
}

/** slotHolders for every parent of `records` and `claims`: { "<app>-pv<k>": "<app>/<n>" }. */
export function holdersOf(records: Record<string, HolderRecord>, claims: Iterable<ClaimRef>, created: Record<string, string> = {}): Map<string, string> {
  const list = [...claims];
  const apps = new Set([...Object.values(records).map((r) => r.app), ...list.map((c) => c.app)]);
  const out = new Map<string, string>();
  for (const app of [...apps].sort()) for (const [slot, key] of slotHolders(app, records, list, created)) out.set(previewName(app, slot), key);
  return out;
}

/** A slot is free only when it has no claim and nobody holds it (no live record and no tombstone record on it). */
export function slotFree(
  app: string,
  slot: number,
  records: Record<string, HolderRecord>,
  claims: Iterable<ClaimRef>,
  created: Record<string, string> = {},
): boolean {
  const list = [...claims];
  return !list.some((c) => c.app === app && c.slot === slot) && !slotHolders(app, records, list, created).has(slot);
}

/** What adoption does for one parent: each slot whose holder is a live record with no claim, and the live records it leaves out. */
export function adoptions(
  app: string,
  records: Record<string, HolderRecord>,
  claims: Iterable<ClaimRef>,
  created: Record<string, string> = {},
): { slot: number; record: string; others: string[] }[] {
  const list = [...claims];
  const out: { slot: number; record: string; others: string[] }[] = [];
  for (const [slot, record] of slotHolders(app, records, list, created)) {
    if (records[record].deletedAt !== null || list.some((c) => c.app === app && c.slot === slot)) continue;
    const others = Object.keys(records)
      .filter((k) => k !== record && records[k].app === app && records[k].slot === slot && records[k].deletedAt === null)
      .sort();
    out.push({ slot, record, others });
  }
  return out;
}

/**
 * What the clean-up of tombstone `key` may do with its slot's
 * static content and image package (both are the slot's, shared by every record on it):
 * - "delete": the slot's claim names `key`, or there is none and `key` holds the slot; and no other record object is
 *   on the slot. The caller checks again just before the delete (infra/scripts/slot-claims.ts slotContentClear).
 * - "leave": another record keeps them (the existing record the claim names; with no claim, another live record on the
 *   slot, or else the holder): `key`'s record may go without them.
 * - "wait": nothing yet, the record included: the claim names a record that does not exist yet (a writer in progress,
 *   whose image may already be in the package) or cannot be read, or `key` keeps them and another record is on the
 *   slot (it goes first).
 */
export function slotContentRule(
  key: string,
  records: Record<string, HolderRecord>,
  claims: Iterable<ClaimRef>,
  created: Record<string, string> = {},
): "delete" | "leave" | "wait" {
  const record = records[key];
  const list = [...claims];
  const claim = list.find((c) => c.app === record.app && c.slot === record.slot);
  const others = Object.keys(records).filter((k) => k !== key && records[k].app === record.app && records[k].slot === record.slot);
  let keeper: string | undefined;
  if (claim) {
    const named = claim.record === null ? undefined : records[claim.record];
    if (!named || named.app !== record.app || named.slot !== record.slot) return "wait";
    keeper = claim.record!;
  } else if (others.some((k) => records[k].deletedAt === null)) return "leave";
  else keeper = slotHolders(record.app, records, [], created).get(record.slot);
  if (keeper === key) return others.length ? "wait" : "delete";
  return keeper === undefined ? "wait" : "leave";
}
