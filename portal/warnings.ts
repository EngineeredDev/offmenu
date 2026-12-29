// The reaper's warning records, for the security pages.
// gs://<manifests bucket>/warnings/<app>.json, one per app, written by reaper/act.ts.
// The portal may read them only after the platform team switches on its read access: the Terraform variable
// portal_reads_warnings (infra/terraform/main/platform-warnings.tf). Without it a read answers 403 and the page says so.
//
// A record is read directly by name, for each app the visitor may see. The folder is listed only for an admin's list
// page, to find records that belong to no app of the index; if the folder-level grant does not allow that list, that
// section says it is unavailable and nothing else changes.
//
// Every record is checked as checkIndex checks the index: closed set of fields, known kinds, times, bounded sizes.
// Nothing about a person is shown: not the record's owner or co-owner, and its text only when it is exactly the
// sentence the reaper writes from the app's name and dates (standardText).
import { storage } from "./data.ts";
import type { Settings, Storage } from "./data.ts";

const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const NAME = /^warnings\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\.json$/;
const EMAIL = /^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?@[a-z0-9.-]+\.[a-z]{2,63}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;
const KEYS = ["v", "app", "stage", "reason", "writtenAt", "owner", "coOwner", "lastActivity", "idleDays", "effectiveOn", "message"];
export const WARNING_STAGES = ["sleep", "renewal", "expired", "delete"] as const;
export type WarningStage = (typeof WARNING_STAGES)[number];

/** What the page shows of one record: never the owner, the co-owner or a text that is not the standard one. */
export interface Warning {
  app: string;
  stage: WarningStage;
  reason: "idle" | "test";
  writtenAt: string;
  effectiveOn: string;
  lastActivity: string | null;
  idleDays: number | null;
  /** The record's message, only when it is exactly the reaper's sentence for these fields; otherwise null. */
  text: string | null;
}

/** The warning records, read-only. Errors carry `status` as data.ts storage errors do. */
export interface WarningsSource {
  /** One record by app name: a direct read of warnings/<app>.json. */
  record(name: string): Promise<unknown>;
  /** The app names of the records in the folder (a list), and whether more than MAX_NAMES were cut. Only an admin's list page asks. */
  names(): Promise<{ names: string[]; cut: boolean }>;
}

export const MAX_NAMES = 2000;

/**
 * A cache that also keeps a refused (403) or missing (404) answer for the same time as a success, so a portal whose
 * grant is off asks the storage service once a minute, not once a page. Other failures are not kept (data.ts `cached`
 * keeps only successes, and is not changed here).
 */
function memo<T>(ttlSeconds: number, load: (key: string) => Promise<T>, now: () => number): (key?: string) => Promise<T> {
  const entries = new Map<string, { until: number; value?: T; error?: unknown }>();
  return async (key = "") => {
    const hit = entries.get(key);
    if (hit && hit.until > now()) {
      if (Object.hasOwn(hit, "error")) throw hit.error;
      return hit.value as T;
    }
    try {
      const value = await load(key);
      entries.set(key, { value, until: now() + ttlSeconds * 1000 });
      return value;
    } catch (error) {
      if (error?.status === 403 || error?.status === 404) entries.set(key, { error, until: now() + ttlSeconds * 1000 });
      throw error;
    }
  };
}

/** The production source: warnings/ of the manifests bucket, each answer kept for the portal's usual 60 seconds. */
export function warningsSource(cfg: Settings, deps: { storage?: Storage; now?: () => number } = {}): WarningsSource {
  const gcs = deps.storage ?? storage(cfg);
  const now = deps.now ?? Date.now;
  return {
    record: memo(cfg.deploysTtl, (name) => gcs.getJson(cfg.manifestsBucket, `warnings/${name}.json`), now),
    names: memo(
      cfg.deploysTtl,
      async () => {
        const names: string[] = [];
        let cut = false;
        for (const item of await gcs.list(cfg.manifestsBucket, "warnings/")) {
          const match = NAME.exec(item.name);
          if (!match || match[1].length > 63) continue;
          if (names.length < MAX_NAMES) names.push(match[1]);
          else cut = true;
        }
        return { names, cut };
      },
      now,
    ),
  };
}

const day = (iso: string) => iso.slice(0, 10);

/**
 * The sentence reaper/records.ts `warningMessage` writes: only the app's name and dates. A copy, because the
 * portal's image holds no reaper code; a test keeps the two equal.
 */
export function standardText({
  app,
  stage,
  effectiveOn,
  lastActivity,
  idleDays,
}: Pick<Warning, "app" | "stage" | "effectiveOn" | "lastActivity" | "idleDays">): string {
  const since = lastActivity ? `since ${day(lastActivity)}${idleDays === null ? "" : ` (${idleDays} days)`}` : "for a long time";
  switch (stage) {
    case "sleep":
      return `${app} has had no visit and no deploy ${since}. It will be put to sleep on ${day(effectiveOn)} unless someone opens it. Asleep, it keeps its data, URL and access, and the next visit wakes it.`;
    case "renewal":
      return `${app} is a worker and has not been renewed or deployed ${since}. Its renewal runs out on ${day(effectiveOn)}: change renewedOn in its manifest to today's date to keep it.`;
    case "expired":
      return `${app} is a worker whose renewal ran out. It will be archived on ${day(effectiveOn)} unless renewedOn in its manifest is set to today's date.`;
    case "delete":
      return `FINAL NOTICE: ${app} was archived and will be deleted with its data on ${day(effectiveOn)}. Ask the platform team to restore it before then to keep it.`;
  }
}

const isTime = (value: unknown): value is string => typeof value === "string" && ISO.test(value) && !Number.isNaN(Date.parse(value));

/** The checked record for `name`, or an error naming what is wrong (never the record's text). */
export function checkWarning(name: string, record: unknown): Warning;
// any: each field is read right after the check that guards it, as in checkIndex.
export function checkWarning(name: string, record: any): Warning {
  const fail = (what: string): never => {
    throw new Error(`the warning record for ${name} is not valid: ${what}`);
  };
  if (!APP.test(name)) fail("name");
  if (!record || typeof record !== "object" || Array.isArray(record)) return fail("not an object");
  for (const key of Object.keys(record)) if (!KEYS.includes(key)) fail("an unknown field");
  for (const key of KEYS) if (!Object.hasOwn(record, key)) fail(`${key} is missing`);
  if (record.v !== 1) fail("v");
  if (record.app !== name) fail("app");
  if (!(WARNING_STAGES as readonly unknown[]).includes(record.stage)) fail("stage");
  if (record.reason !== "idle" && record.reason !== "test") fail("reason");
  for (const key of ["writtenAt", "effectiveOn"]) if (!isTime(record[key])) fail(key);
  if (record.lastActivity !== null && !isTime(record.lastActivity)) fail("lastActivity");
  if (typeof record.owner !== "string" || !EMAIL.test(record.owner)) fail("owner");
  if (record.coOwner !== null && !(typeof record.coOwner === "string" && EMAIL.test(record.coOwner))) fail("coOwner");
  if (record.idleDays !== null && !(Number.isSafeInteger(record.idleDays) && record.idleDays >= 0 && record.idleDays <= 100_000)) fail("idleDays");
  if (typeof record.message !== "string" || record.message.length < 1 || record.message.length > 600) fail("message");
  const warning: Warning = {
    app: name,
    stage: record.stage,
    reason: record.reason,
    writtenAt: record.writtenAt,
    effectiveOn: record.effectiveOn,
    lastActivity: record.lastActivity,
    idleDays: record.idleDays,
    text: null,
  };
  if (record.message === standardText(warning)) warning.text = record.message;
  return warning;
}

/** One app's warnings, or why they could not be read. */
export type AppWarnings = { ok: true; list: Warning[] } | { ok: false; error: string };

/** The records that belong to no app of the index, for an admin's list page. */
export type Unmatched =
  | { state: "not-wanted" }
  | { state: "unavailable"; error: string }
  | { state: "ok"; items: { name: string; result: AppWarnings }[]; cut: boolean };

/** What the security pages know of the warnings. */
export type WarningsView = { state: "local" } | { state: "no-grant" } | { state: "ok"; byApp: Map<string, AppWarnings>; unmatched: Unmatched };

const READS_AT_ONCE = 8;
const MAX_UNMATCHED = 50;
const reason = (error: { message?: unknown } | null | undefined) => String(error?.message ?? error).slice(0, 200);

/** One record, checked: { ok } for a record or none (404), a thrown error with status 403 for no grant. */
async function oneRecord(source: WarningsSource, name: string): Promise<AppWarnings> {
  try {
    return { ok: true, list: [checkWarning(name, await source.record(name))] };
  } catch (error) {
    if (error?.status === 404) return { ok: true, list: [] };
    if (error?.status === 403) throw error;
    return { ok: false, error: reason(error) };
  }
}

/** The records of `names`, 8 at a time. Throws the first 403: no grant, for the whole view. */
async function readAll(source: WarningsSource, names: string[]): Promise<Map<string, AppWarnings>> {
  const results = new Map<string, AppWarnings>();
  for (let i = 0; i < names.length; i += READS_AT_ONCE) {
    await Promise.all(names.slice(i, i + READS_AT_ONCE).map(async (name) => results.set(name, await oneRecord(source, name))));
  }
  return results;
}

/**
 * The warnings of `shown` apps, read directly by name (a 403 on any read is "no grant" for the whole view), and, when
 * `wantUnmatched`, the records that belong to no app of the index (an archived app's final notice), found by listing the
 * folder: if the list fails the per-app rows still show and that section says it is unavailable. Nothing is read for an
 * app that is not in `shown`, and nothing at all when there is nothing to show. `source` null is the laptop, which runs
 * no reaper.
 */
export async function readWarnings({
  source,
  shown,
  indexNames,
  wantUnmatched,
}: {
  source: WarningsSource | null;
  shown: string[];
  indexNames: ReadonlySet<string>;
  wantUnmatched: boolean;
}): Promise<WarningsView> {
  if (!source) return { state: "local" };
  const byApp = new Map<string, AppWarnings>();
  if (!shown.length && !wantUnmatched) return { state: "ok", byApp, unmatched: { state: "not-wanted" } };
  try {
    for (const [name, result] of await readAll(source, shown)) byApp.set(name, result);
  } catch (error) {
    if (error?.status === 403) return { state: "no-grant" };
    throw error;
  }
  if (!wantUnmatched) return { state: "ok", byApp, unmatched: { state: "not-wanted" } };
  let listed: { names: string[]; cut: boolean };
  try {
    listed = await source.names();
  } catch (error) {
    return { state: "ok", byApp, unmatched: { state: "unavailable", error: reason(error) } };
  }
  const none = listed.names.filter((name) => !indexNames.has(name));
  const names = none.slice(0, MAX_UNMATCHED);
  try {
    const results = await readAll(source, names);
    return {
      state: "ok",
      byApp,
      unmatched: { state: "ok", items: names.map((name) => ({ name, result: results.get(name)! })), cut: listed.cut || none.length > names.length },
    };
  } catch (error) {
    return { state: "ok", byApp, unmatched: { state: "unavailable", error: reason(error) } };
  }
}
