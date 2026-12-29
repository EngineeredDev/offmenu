// The clean-up rules of previews, one pure function
// (no clock, no I/O, like decide.ts), used by reaper/act.ts --previews, the reaper's report, `offmenu preview` and
// the scheduled preview step, infra/scripts/previews-ci.ts. The rules of preview
// requests are below it (decideRequests: parse, order, consume, closed markers, shared repositories, limits).
//
// For every preview record it decides one step of the removal in order:
//   1. a live record that must go becomes a tombstone (reason expired, parent-gone, previews-off, tier,
//      parent-changed or over-limit);
//   2. (a publish removes the preview's folder from offmenu/; reaper/act.ts prints the command, as for sleep records)
//   3. a tombstone whose folder is gone from offmenu/ gets prunedAt, when the publisher did not set it;
//   4. a tombstone with prunedAt has its slot's static objects and (on a laptop) its image deleted;
//   5. a tombstone at least PREVIEW.tombstoneMinutes after prunedAt, with nothing left in its slot, is deleted: only
//      then is the slot free.
// A record it cannot read is reported, never acted on.
import { PREVIEW, previewKey, previewName } from "../generator/records.ts";
import { holdersOf, slotContentRule, slotFree } from "../generator/slots.ts";
import type { ClaimRef } from "../generator/slots.ts";
import { previewParentProblem, previewSourceProblem } from "../manifest/validate.ts";
import type { ArchiveRecord, PreviewReason, PreviewRecord } from "../generator/records.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";

/** decide()'s input. */
export interface PreviewsInput {
  /** Valid records, live or tombstone, by "<app>/<n>". */
  records: Record<string, PreviewRecord>;
  /** The slot claims and the store's creation times of the records, for generator/slots.ts slotHolders. */
  claims?: ClaimRef[];
  created?: Record<string, string>;
  /** The manifests of apps/ (an app kept only in git history is not a parent). */
  manifests: NormalizedManifest[];
  archived?: Record<string, ArchiveRecord>;
  /** The slot folders now in offmenu/ of the manifests bucket, or null when that was not read (no prunedAt then). */
  published: Set<string> | null;
  /** The slot folders that still hold objects in the static bucket, or null when not read. */
  content: Set<string> | null;
  /**
   * The slot folders that still have an image, or null when not known (the scheduled step has no registry rights). With
   * null, a container preview's tombstone is never deleted: its image stays until a person runs reaper/act.ts.
   */
  images: Set<string> | null;
  /** Lines about records that could not be read (shown, never acted on). */
  problems?: string[];
}

/** One step for one preview. */
export type PreviewAction =
  | { action: "tombstone"; key: string; reason: PreviewReason; why: string }
  | { action: "pruned"; key: string }
  | { action: "delete-content"; key: string; folder: string }
  | { action: "delete-image"; key: string; folder: string }
  | { action: "delete-record"; key: string };

/** What a preview is now, for the report and `offmenu preview list`. */
export interface PreviewStatus {
  key: string;
  app: string;
  number: number;
  slot: number;
  folder: string;
  kind: PreviewRecord["kind"];
  state: "live" | "deleting";
  updatedAt: string;
  expiresAt: string;
  deletedAt: string | null;
  prunedAt: string | null;
  /** When the slot can be taken again: prunedAt plus PREVIEW.tombstoneMinutes, or null while prunedAt is not set. */
  freeFrom: string | null;
  reason: PreviewReason | null;
}

export interface PreviewsDecision {
  actions: PreviewAction[];
  previews: PreviewStatus[];
  /** Live previews past their expiry (they become tombstones in this run). */
  expired: string[];
  problems: string[];
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();

/** When a live preview expires: PREVIEW.expiryDays after its last update. */
export const expiresAt = (record: Pick<PreviewRecord, "updatedAt">): string => iso(Date.parse(record.updatedAt) + PREVIEW.expiryDays * DAY);
/** When a tombstone's slot is free: PREVIEW.tombstoneMinutes after prunedAt, or null before prunedAt. */
export const freeFrom = (record: Pick<PreviewRecord, "prunedAt">): string | null =>
  record.prunedAt ? iso(Date.parse(record.prunedAt) + PREVIEW.tombstoneMinutes * MINUTE) : null;

/** A record as a tombstone with `reason` at `now` (generation-matched by the writer). */
export function tombstoneOf(record: PreviewRecord, reason: PreviewReason, now: number): PreviewRecord {
  const at = Math.max(now, Date.parse(record.updatedAt));
  return { ...record, deletedAt: iso(at), prunedAt: null, meta: { ...record.meta, reason } };
}

/** The rules (see the header): every step due now, and each preview's state. Pure. */
export function decide(input: PreviewsInput, now: number): PreviewsDecision {
  const byName = new Map(input.manifests.map((m) => [m.name, m]));
  const actions: PreviewAction[] = [];
  const expired: string[] = [];
  const keys = Object.keys(input.records).sort((a, b) => {
    const x = input.records[a];
    const y = input.records[b];
    return x.app < y.app ? -1 : x.app > y.app ? 1 : x.slot - y.slot || x.number - y.number;
  });
  // Limits: one record per (app, slot), the one generator/slots.ts slotHolders names (the slot's claim, else the record
  // adoption would choose); at most PREVIEW.maxTotal live in all, the first by (app, slot) kept.
  const holders = holdersOf(input.records, input.claims ?? [], input.created ?? {});
  let liveKept = 0;
  const states: PreviewStatus[] = [];
  for (const key of keys) {
    const record = input.records[key];
    const folder = previewName(record.app, record.slot);
    const state: PreviewStatus = {
      key,
      app: record.app,
      number: record.number,
      slot: record.slot,
      folder,
      kind: record.kind,
      state: record.deletedAt === null ? "live" : "deleting",
      updatedAt: record.updatedAt,
      expiresAt: expiresAt(record),
      deletedAt: record.deletedAt,
      prunedAt: record.prunedAt ?? null,
      freeFrom: freeFrom(record),
      reason: record.meta.reason,
    };
    states.push(state);
    if (record.deletedAt === null) {
      const problem =
        previewParentProblem(record, byName.get(record.app), input.archived ?? {}) ?? previewSourceProblem(record, byName.get(record.app), input.manifests);
      if (problem) {
        actions.push({ action: "tombstone", key, reason: problem.reason, why: problem.message });
        continue;
      }
      if (now - Date.parse(record.updatedAt) >= PREVIEW.expiryDays * DAY) {
        expired.push(key);
        actions.push({ action: "tombstone", key, reason: "expired", why: `last updated ${record.updatedAt}, ${PREVIEW.expiryDays} days ago or more` });
        continue;
      }
      if (holders.get(folder) !== key) {
        // A live record its slot's claim does not name yet (another writer between its claim and its record) is left
        // for that writer to confirm or back out; one the slot is held by another record for is over the limit.
        if (holders.get(folder) === undefined) continue;
        actions.push({ action: "tombstone", key, reason: "over-limit", why: `slot ${folder} is held by ${holders.get(folder)}` });
        continue;
      }
      if (liveKept >= PREVIEW.maxTotal) {
        actions.push({ action: "tombstone", key, reason: "over-limit", why: `more than ${PREVIEW.maxTotal} live previews in all` });
        continue;
      }
      liveKept += 1;
      continue;
    }
    // A tombstone: step 3, then 4, then 5.
    if ((record.prunedAt ?? null) === null) {
      if (input.published && !input.published.has(folder)) actions.push({ action: "pruned", key });
      continue;
    }
    // The slot's content and image package are deleted only when no other record and no writer in progress can need
    // them (generator/slots.ts slotContentRule): "leave" (another record keeps
    // them) lets this record go without them; "wait" keeps everything for a later run.
    const rule = slotContentRule(key, input.records, input.claims ?? [], input.created ?? {});
    if (rule === "wait") continue;
    const contentLeft = rule === "delete" && (input.content === null || input.content.has(folder));
    const imageLeft = rule === "delete" && record.kind === "container" && (input.images === null || input.images.has(folder));
    if (contentLeft && input.content !== null) actions.push({ action: "delete-content", key, folder });
    if (imageLeft && input.images !== null) actions.push({ action: "delete-image", key, folder });
    // Another record that keeps the slot's content keeps nothing of this tombstone alive.
    if (!contentLeft && !imageLeft && now >= Date.parse(record.prunedAt!) + PREVIEW.tombstoneMinutes * MINUTE) actions.push({ action: "delete-record", key });
  }
  return { actions, previews: states, expired, problems: input.problems ?? [] };
}

/** One line per action, for the dry run and the report. Only checked fields: app, number, slot, reason, times. */
export function actionLine(action: PreviewAction, records: Record<string, PreviewRecord>): string {
  const r = records[action.key];
  const what = `${previewKey(r.app, r.number)} (slot ${r.slot})`;
  switch (action.action) {
    case "tombstone":
      return `${what}: remove (${action.reason}): ${action.why}`;
    case "pruned":
      return `${what}: its folder is gone from the published objects: set prunedAt`;
    case "delete-content":
      return `${what}: delete the static objects of ${action.folder}/`;
    case "delete-image":
      return `${what}: delete the image ${action.folder}`;
    case "delete-record":
      return `${what}: delete the record; slot ${previewName(r.app, r.slot)} is free`;
  }
}

// ---------------------------------------------------------------------------------------------
// Preview requests. The trusted preview workflow of an
// app repository can only create objects under preview-requests/<app>/<n>/ (infra/terraform/main/previews.tf):
//   <sha256 hex>.tar.gz                  the site, at most 128 MiB
//   <runId>-<runAttempt>-<action>.json   the request, at most 4 KiB
// The app and the number come from the object's path only. decideRequests turns the requests of one run of the preview
// step into writes, pure: the I/O is infra/scripts/previews-ci.ts.

export const REQUESTS_PREFIX = "preview-requests";
export const CLOSED_PREFIX = "preview-closed";
/** The tool that writes records from requests (generator/records.ts PREVIEW_TOOLS). */
export const STEP_TOOL = "offmenu-previews/1";
/** The largest site a request may name: the static deploy's cap (cli/lib/static.ts MAX_TARBALL). */
export const MAX_SITE_BYTES = 128 * 1024 * 1024;
const HOUR = 60 * MINUTE;

const APP = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const NUMBER = "[1-9][0-9]{0,5}";
const REQUEST_NAME = new RegExp(
  `^${REQUESTS_PREFIX}/(${APP})/(${NUMBER})/(?:([1-9][0-9]{0,19})-([1-9][0-9]{0,19})-(deploy|close)\\.json|([0-9a-f]{64})\\.tar\\.gz)$`,
);
const MARKER_NAME = new RegExp(`^${CLOSED_PREFIX}/(${APP})/(${NUMBER})\\.json$`);
const ID = /^[1-9][0-9]{0,19}$/;

/** What an object's name under preview-requests/ says: a request or a site, of one app and number; null for any other name. */
export type RequestObjectName =
  | { kind: "request"; app: string; number: number; runId: string; runAttempt: string; action: "deploy" | "close" }
  | { kind: "site"; app: string; number: number; sha: string };

export function requestObjectName(name: string): RequestObjectName | null {
  const m = REQUEST_NAME.exec(name);
  if (!m) return null;
  const [app, number] = [m[1], Number(m[2])];
  if (m[6]) return { kind: "site", app, number, sha: m[6] };
  return { kind: "request", app, number, runId: m[3], runAttempt: m[4], action: m[5] as "deploy" | "close" };
}

/** { app, number } of preview-closed/<app>/<n>.json, else null. */
export function markerObjectName(name: string): { app: string; number: number } | null {
  const m = MARKER_NAME.exec(name);
  return m ? { app: m[1], number: Number(m[2]) } : null;
}
export const markerObject = (app: string, number: number): string => `${CLOSED_PREFIX}/${app}/${number}.json`;
export const requestFolder = (app: string): string => `${REQUESTS_PREFIX}/${app}/`;

/** A request body, closed: a deploy names its site, a close names none. */
export type PreviewRequest =
  | {
      v: 1;
      action: "deploy";
      event: "opened" | "synchronize" | "reopened";
      site: string;
      repositoryId: string;
      headRepositoryId: string;
      sha: string;
      runId: string;
      runAttempt: string;
      authorId: string;
    }
  | { v: 1; action: "close"; event: "closed"; repositoryId: string; runId: string; runAttempt: string };

const DEPLOY_KEYS = ["v", "action", "event", "site", "repositoryId", "headRepositoryId", "sha", "runId", "runAttempt", "authorId"];
const CLOSE_KEYS = ["v", "action", "event", "repositoryId", "runId", "runAttempt"];

/**
 * Throws unless `body` is a request for the object named `name` (requestObjectName): the closed shape above, numeric
 * IDs of at most 20 digits, a 40-hex commit, the action and run of the object's name. One short line, never the
 * body's text.
 */
export function checkPreviewRequest(body: unknown, name: Extract<RequestObjectName, { kind: "request" }>): asserts body is PreviewRequest {
  const fail = (message: string): never => {
    throw new Error(`not a preview request: ${message}`);
  };
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("not an object");
  const b = body as Record<string, unknown>;
  const keys = b.action === "deploy" ? DEPLOY_KEYS : b.action === "close" ? CLOSE_KEYS : fail("action is deploy or close");
  // Never text from the body in the message (it reaches the log and the step summary): the key's letters, digits and _ only.
  for (const key of Object.keys(b))
    if (!keys.includes(key)) fail(`${key.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "a field"} is not a field of a ${String(b.action)} request`);
  for (const key of keys) if (!Object.hasOwn(b, key)) fail(`${key} is required`);
  if (b.v !== 1) fail("v must be 1");
  if (b.action !== name.action) fail(`action must be ${name.action}, as the object's name says`);
  if (b.action === "deploy" ? !["opened", "synchronize", "reopened"].includes(b.event as string) : b.event !== "closed")
    fail("event must be opened, synchronize or reopened for a deploy, closed for a close");
  for (const key of keys.filter((k) => /Id$|^run/.test(k)))
    if (typeof b[key] !== "string" || !ID.test(b[key] as string)) fail(`${key} must be a numeric string`);
  if (b.runId !== name.runId || b.runAttempt !== name.runAttempt) fail("runId and runAttempt must be the object's name's");
  if (b.action === "deploy") {
    if (typeof b.site !== "string" || !/^sha256:[0-9a-f]{64}$/.test(b.site)) fail("site must be sha256:<64 lowercase hex>");
    if (typeof b.sha !== "string" || !/^[0-9a-f]{40}$/.test(b.sha)) fail("sha must be 40 lowercase hex");
  }
}

/** preview-closed/<app>/<n>.json: the server time of the close request that closed number n. */
export interface ClosedMarker {
  v: 1;
  closedAt: string;
}

export function checkClosedMarker(marker: unknown): asserts marker is ClosedMarker {
  const m = marker as Record<string, unknown> | null;
  if (
    !m ||
    typeof m !== "object" ||
    Object.keys(m).sort().join() !== "closedAt,v" ||
    m.v !== 1 ||
    typeof m.closedAt !== "string" ||
    Number.isNaN(Date.parse(m.closedAt))
  )
    throw new Error("not a closed marker: { v: 1, closedAt }");
}

/** One listed object under preview-requests/<app>/, with what the server says about it. */
export interface RequestListing {
  name: string;
  generation: string;
  /** The server's creation time (RFC 3339). */
  timeCreated: string;
  size: number;
}

/** decideRequests()'s input: the parents' requests as listed, the bodies read, and every record and marker. */
export interface RequestsInput {
  manifests: NormalizedManifest[];
  archived?: Record<string, ArchiveRecord>;
  /** Valid records, live or tombstone, by "<app>/<n>", and the generations they were read at. */
  records: Record<string, PreviewRecord>;
  generations: Record<string, string>;
  /** The slot claims (a claimed slot is not free) and the records' creation times. */
  claims?: ClaimRef[];
  created?: Record<string, string>;
  /** Closed markers by "<app>/<n>": closedAt and the generation read. */
  markers: Record<string, { closedAt: string; generation: string }>;
  /** Per parent: what was listed under preview-requests/<app>/ (at most PREVIEW.listPages pages). */
  listings: Record<string, RequestListing[]>;
  /** The parents whose listing stopped at PREVIEW.listPages pages with more to come. */
  truncated?: string[];
  /** Per request object name: its text, or why it could not be read. Requests over PREVIEW.requestBytes are not read. */
  bodies: Record<string, { text: string } | { error: string }>;
}

/** What one run does for one preview number. */
export interface NumberPlan {
  app: string;
  number: number;
  key: string;
  /** The record to write (a new or updated live record, or a tombstone), or null when it stays as it is. */
  record: PreviewRecord | null;
  /** The generation the write must match: "0" to create. */
  generation: string;
  created: boolean;
  /** The site to copy into the slot first: the request folder's tarball of the last deploy taken. */
  copy: { name: string; generation: string; size: number; site: string } | null;
  /** The closed marker to write (closedAt, at a generation) or to delete (a reopened pull request), or null. */
  marker: { write: string; generation: string } | { delete: string } | null;
  /** Requests decided (taken or refused), deleted once the writes above succeeded. */
  decided: RequestListing[];
  refused: string[];
  /** Requests left for a later run, and why: a read failed, or the preview is being removed. */
  left: string[];
}

/** decideRequests()'s result. */
export interface RequestsDecision {
  numbers: NumberPlan[];
  /** Objects to delete outside any plan: odd names, sites no record and no request left names, older than a day. */
  deletes: { name: string; generation: string; why: string }[];
  /** One line each, for the run summary: only checked fields (app, number, slot, reason, server times). */
  lines: string[];
}

const isoOf = (time: string): string => new Date(Date.parse(time)).toISOString();
/** Run IDs and attempts as numbers, from a request's name (never a revision: no code compares revisions). */
const runOf = (name: string): [bigint, bigint] => {
  const parsed = requestObjectName(name);
  return parsed?.kind === "request" ? [BigInt(parsed.runId), BigInt(parsed.runAttempt)] : [0n, 0n];
};
const compare = (x: bigint, y: bigint) => (x < y ? -1 : x > y ? 1 : 0);
/** By the server's creation time; ties by the name (run ID, attempt, then the text). */
const byTime = (a: RequestListing, b: RequestListing) => {
  const [ra, aa] = runOf(a.name);
  const [rb, ab] = runOf(b.name);
  return Date.parse(a.timeCreated) - Date.parse(b.timeCreated) || compare(ra, rb) || compare(aa, ab) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
};

/** Why `parent` takes no request from GitHub, or null: the parent rules, a static app built on GitHub, a repository of its own. */
export function requestParentProblem(
  app: string,
  parent: NormalizedManifest | undefined,
  manifests: NormalizedManifest[],
  archived: Record<string, ArchiveRecord> = {},
): string | null {
  const problem = previewParentProblem({ app, kind: "static" }, parent, archived);
  if (problem) return problem.message;
  const id = parent!.source.githubRepositoryId;
  if (!id) return `${app} is built on a laptop; its previews come from offmenu deploy --preview`;
  const other = manifests.find((m) => m.name !== app && m.source.githubRepositoryId === id);
  if (other) return `${app} shares repository ${id} with ${other.name}; previews need a repository of their own`;
  return null;
}

/**
 * The rules for one run, pure. Requests of every parent are taken in the order of the server's
 * creation time, then their names (run ID, then attempt), never a time a requester wrote. Per number:
 * - a deploy makes or updates the preview (the lowest free slot: no claim and no record on it, generator/slots.ts
 *   slotFree; PREVIEW.maxPerApp per parent, PREVIEW.maxTotal in
 *   all; the site must be in the request folder and at most MAX_SITE_BYTES) unless the number is closed: while a closed
 *   marker younger than PREVIEW.closedDays exists, only a `reopened` request created after closedAt deploys (and the
 *   marker goes);
 * - a close tombstones a live preview (reason closed) and writes or advances the marker;
 * - a request that cannot be read, and every later request of its number, is left for a later run; so are the
 *   requests of a number whose preview is a tombstone (its slot is not free yet) and of the number a capped listing
 *   stopped in;
 * - any other problem refuses the request (named in the summary, then deleted).
 * Sites under the folder that no record and no request left names, and older than PREVIEW.tarballGraceHours, are
 * deleted; so is any object with another name.
 */
export function decideRequests(input: RequestsInput, now: number): RequestsDecision {
  const byName = new Map(input.manifests.map((m) => [m.name, m]));
  const lines: string[] = [];
  const deletes: RequestsDecision["deletes"] = [];
  const state = new Map<string, { record: PreviewRecord | null; marker: { closedAt: string } | null }>();
  const plans = new Map<string, NumberPlan>();
  const deferred = new Set<string>();
  // A slot is taken unless generator/slots.ts slotFree says so (no claim, no record on it).
  const held = new Map<string, Set<number>>();
  for (const app of new Set([...Object.values(input.records).map((r) => r.app), ...(input.claims ?? []).map((c) => c.app)])) {
    const taken = new Set<number>();
    for (let k = 1; k <= PREVIEW.maxPerApp; k += 1) if (!slotFree(app, k, input.records, input.claims ?? [], input.created ?? {})) taken.add(k);
    held.set(app, taken);
  }
  let live = Object.values(input.records).filter((r) => r.deletedAt === null).length;
  const sites = new Map<string, RequestListing>();
  const requests: { listing: RequestListing; parsed: Extract<RequestObjectName, { kind: "request" }> }[] = [];
  const plan = (app: string, number: number): NumberPlan => {
    const key = previewKey(app, number);
    if (!plans.has(key)) {
      plans.set(key, {
        app,
        number,
        key,
        record: null,
        generation: input.generations[key] ?? "0",
        created: false,
        copy: null,
        marker: null,
        decided: [],
        refused: [],
        left: [],
      });
      const marker = input.markers[key];
      const fresh = marker && now - Date.parse(marker.closedAt) < PREVIEW.closedDays * DAY;
      state.set(key, { record: input.records[key] ?? null, marker: fresh ? { closedAt: marker.closedAt } : null });
    }
    return plans.get(key)!;
  };

  for (const app of Object.keys(input.listings).sort()) {
    const listed = input.listings[app];
    for (const listing of listed) {
      const parsed = requestObjectName(listing.name);
      if (!parsed || parsed.app !== app || !/^[0-9]{1,20}$/.test(listing.generation) || Number.isNaN(Date.parse(listing.timeCreated))) {
        deletes.push({ name: listing.name, generation: listing.generation, why: `${app}: an object not named like a request or a site` });
        continue;
      }
      if (parsed.kind === "site") sites.set(listing.name, listing);
      else requests.push({ listing, parsed });
    }
    // A capped listing may stop inside a number's requests: that number waits for a run that sees all of them.
    if (input.truncated?.includes(app) && listed.length) {
      const last = requestObjectName(listed[listed.length - 1].name);
      if (last) deferred.add(previewKey(app, last.number));
      lines.push(`${app}: more requests than one run reads (${PREVIEW.listPages} listing pages); the rest wait for the next run`);
    }
  }
  requests.sort((a, b) => byTime(a.listing, b.listing));

  for (const { listing, parsed } of requests) {
    const { app, number } = parsed;
    const p = plan(app, number);
    const s = state.get(p.key)!;
    const what = `${app} ${number}`;
    const refuse = (why: string) => {
      p.decided.push(listing);
      p.refused.push(why);
      lines.push(`refused: ${what}: ${why}`);
    };
    const leave = (why: string) => {
      deferred.add(p.key);
      p.left.push(why);
    };
    if (deferred.has(p.key)) {
      p.left.push("an earlier request of this number waits");
      continue;
    }
    const parent = byName.get(app);
    const parentProblem = requestParentProblem(app, parent, input.manifests, input.archived);
    if (parentProblem) {
      refuse(parentProblem);
      continue;
    }
    if (listing.size > PREVIEW.requestBytes) {
      refuse(`a request of more than ${PREVIEW.requestBytes} bytes`);
      continue;
    }
    const body = input.bodies[listing.name];
    if (!body || "error" in body) {
      leave("the request could not be read");
      continue;
    }
    let request: PreviewRequest;
    try {
      const value: unknown = JSON.parse(body.text);
      checkPreviewRequest(value, parsed);
      request = value;
    } catch (error) {
      refuse(error instanceof SyntaxError ? "not a preview request: not JSON" : String((error as Error).message).slice(0, 120));
      continue;
    }
    const id = parent!.source.githubRepositoryId!;
    if (request.repositoryId !== id) {
      refuse(`from repository ${request.repositoryId}, not ${app}'s ${id}`);
      continue;
    }
    if (s.record && s.record.deletedAt !== null) {
      leave("its preview is being removed; the request waits until the slot is free");
      continue;
    }
    const at = isoOf(listing.timeCreated);
    if (request.action === "close") {
      p.decided.push(listing);
      if (s.record) {
        const existed = Object.hasOwn(input.records, p.key) && input.records[p.key].deletedAt === null;
        if (existed) {
          s.record = tombstoneOf(s.record, "closed", now);
        } else {
          // Made earlier in this run and never written: nothing to remove, and its slot is free again.
          held.get(app)?.delete(s.record.slot);
          s.record = null;
          p.copy = null;
        }
        live -= 1;
        lines.push(`close ${what}: removed (closed at ${at})`);
      } else {
        lines.push(`close ${what}: no live preview (closed at ${at})`);
      }
      if (!s.marker || Date.parse(at) > Date.parse(s.marker.closedAt)) s.marker = { closedAt: at };
      continue;
    }
    if (request.headRepositoryId !== id) {
      refuse(`its head repository ${request.headRepositoryId} is not ${id}: a fork's pull request never deploys`);
      continue;
    }
    if (s.marker) {
      if (request.event !== "reopened" || Date.parse(at) <= Date.parse(s.marker.closedAt)) {
        refuse(`the pull request closed at ${s.marker.closedAt}; only a request made after it reopened deploys again`);
        continue;
      }
    }
    const site = sites.get(`${requestFolder(app)}${number}/${request.site.slice("sha256:".length)}.tar.gz`);
    if (!site) {
      refuse("its site is not in the request folder");
      continue;
    }
    if (site.size > MAX_SITE_BYTES) {
      refuse(`its site is ${site.size} bytes, more than ${MAX_SITE_BYTES}`);
      continue;
    }
    const current = s.record;
    if (current && Date.parse(at) < Date.parse(current.updatedAt)) {
      refuse(`older than the preview's last update (${current.updatedAt})`);
      continue;
    }
    let slot: number;
    if (current) {
      slot = current.slot;
    } else {
      const taken = held.get(app) ?? new Set<number>();
      const free = [1, 2, 3, 4, 5].slice(0, PREVIEW.maxPerApp).find((k) => !taken.has(k));
      if (free === undefined) {
        refuse(`${PREVIEW.maxPerApp} previews`);
        continue;
      }
      if (live >= PREVIEW.maxTotal) {
        refuse(`the installation has ${PREVIEW.maxTotal} live previews`);
        continue;
      }
      slot = free;
      taken.add(slot);
      held.set(app, taken);
      live += 1;
    }
    p.decided.push(listing);
    if (s.marker) {
      s.marker = null;
      lines.push(`reopened ${what}: the closed mark goes`);
    }
    s.record = {
      v: 1,
      app,
      number,
      slot,
      kind: "static",
      image: null,
      site: request.site,
      updatedAt: at,
      deletedAt: null,
      prunedAt: null,
      meta: {
        createdAt: current?.meta.createdAt ?? at,
        tool: STEP_TOOL,
        reason: null,
        source: {
          kind: "github",
          repositoryId: request.repositoryId,
          pullRequest: number,
          sha: request.sha,
          runId: request.runId,
          runAttempt: request.runAttempt,
          authorId: request.authorId,
          request: { name: listing.name, generation: listing.generation, timeCreated: at },
        },
      },
    };
    p.copy = { name: site.name, generation: site.generation, size: site.size, site: request.site };
    lines.push(`deploy ${what}: slot ${previewName(app, slot)} (${current ? "updated" : "new"}), ${request.site.slice(0, 19)}…, requested at ${at}`);
  }

  // What each number writes: its final record when it changed, and its marker.
  for (const p of plans.values()) {
    const s = state.get(p.key)!;
    const before = input.records[p.key] ?? null;
    if (s.record !== before) {
      p.record = s.record;
      p.created = before === null && s.record !== null;
    }
    if (!s.record || s.record.deletedAt !== null) p.copy = null;
    const marker = input.markers[p.key];
    if (s.marker && (!marker || marker.closedAt !== s.marker.closedAt)) p.marker = { write: s.marker.closedAt, generation: marker?.generation ?? "0" };
    else if (!s.marker && marker && plans.get(p.key)!.decided.length && now - Date.parse(marker.closedAt) < PREVIEW.closedDays * DAY)
      p.marker = { delete: marker.generation };
    if (p.left.length) lines.push(`left for a later run: ${p.app} ${p.number}: ${p.left[0]}`);
  }

  // Sites: kept while a record or a request left names them, or for PREVIEW.tarballGraceHours (the request comes a moment after).
  const named = new Set<string>();
  for (const r of Object.values(input.records)) if (r.site) named.add(`${requestFolder(r.app)}${r.number}/${r.site.slice(7)}.tar.gz`);
  for (const p of plans.values()) {
    const final = state.get(p.key)!.record;
    if (final?.site) named.add(`${requestFolder(p.app)}${p.number}/${final.site.slice(7)}.tar.gz`);
  }
  const waiting = new Set([...plans.values()].filter((p) => p.left.length).map((p) => p.key));
  for (const site of sites.values()) {
    const parsed = requestObjectName(site.name) as Extract<RequestObjectName, { kind: "site" }>;
    if (named.has(site.name) || waiting.has(previewKey(parsed.app, parsed.number)) || deferred.has(previewKey(parsed.app, parsed.number))) continue;
    if (now - Date.parse(site.timeCreated) > PREVIEW.tarballGraceHours * HOUR)
      deletes.push({ name: site.name, generation: site.generation, why: `${parsed.app} ${parsed.number}: a site no request uses` });
  }
  return { numbers: [...plans.values()], deletes, lines };
}
