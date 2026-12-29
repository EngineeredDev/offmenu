// The warning record, gs://<manifests bucket>/warnings/<app>.json, one per app, the
// latest warning only. Written by reaper/act.ts (a person's login), read by the reaper (report and
// act) and, later, by the portal (the folder is its own managed folder, so a read grant can be added
// without touching anything else). Not read by the publisher: a warning changes nothing that runs.
//
//   { "v": 1, "app", "stage": "sleep" | "renewal" | "expired" | "delete", "reason": "idle" | "test",
//     "writtenAt": <ISO UTC>, "owner", "coOwner": <address> | null,
//     "lastActivity": <ISO UTC> | null, "idleDays": <whole days> | null,
//     "effectiveOn": <ISO UTC>, "message": <text> }
//
// stage: what happens on `effectiveOn` unless the app is used (sleep), renewed (renewal: the
// renewal runs out; expired: it ran out, archive follows), or restored (delete: the final notice).
// The owner's address is in the manifest already; the record holds no visitor's name.
import { WARNING_STAGES } from "./decide.ts";
import type { AppJudgement, DueWarning, WarningStage } from "./decide.ts";

/** warnings/<app>.json, as checkWarningRecord admits it. */
export interface WarningRecord {
  v: 1;
  app: string;
  stage: WarningStage;
  reason: "idle" | "test";
  writtenAt: string;
  owner: string;
  coOwner: string | null;
  lastActivity: string | null;
  idleDays: number | null;
  effectiveOn: string;
  message: string;
}
/** What warningRecord reads of a judged app: one with a `warning` (action warn or final-notice). */
export type WarnedApp = Pick<AppJudgement, "app" | "lastActivity" | "idleDays"> & { warning: DueWarning };

const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const EMAIL = /^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?@[a-z0-9.-]+\.[a-z]{2,63}$/;
const KEYS = ["v", "app", "stage", "reason", "writtenAt", "owner", "coOwner", "lastActivity", "idleDays", "effectiveOn", "message"];
const isTime = (v: unknown) => typeof v === "string" && ISO_UTC.test(v) && !Number.isNaN(Date.parse(v));
const day = (t: string) => t.slice(0, 10);

/** Throws unless `record` is a valid warning record for app `name`. */
export function checkWarningRecord(name: string, record: unknown): asserts record is WarningRecord;
// any: each check below narrows one field; an unknown parameter would need a cast on every read.
export function checkWarningRecord(name: string, record: any): asserts record is WarningRecord {
  const where = `warning record ${name}`;
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error(`${where}: must be an object`);
  for (const key of Object.keys(record)) if (!KEYS.includes(key)) throw new Error(`${where}: ${key} is not an allowed field`);
  for (const key of KEYS) if (!Object.hasOwn(record, key)) throw new Error(`${where}: ${key} is required`);
  if (record.v !== 1) throw new Error(`${where}: v must be 1`);
  if (record.app !== name || !APP.test(name)) throw new Error(`${where}: app must be ${name}`);
  if (!WARNING_STAGES.includes(record.stage)) throw new Error(`${where}: stage must be one of ${WARNING_STAGES.join(", ")}`);
  if (!["idle", "test"].includes(record.reason)) throw new Error(`${where}: reason must be idle or test`);
  for (const key of ["writtenAt", "effectiveOn"]) if (!isTime(record[key])) throw new Error(`${where}: ${key} must be an ISO 8601 UTC time`);
  if (record.lastActivity !== null && !isTime(record.lastActivity)) throw new Error(`${where}: lastActivity must be an ISO 8601 UTC time or null`);
  if (typeof record.owner !== "string" || !EMAIL.test(record.owner)) throw new Error(`${where}: owner must be an address`);
  if (record.coOwner !== null && !(typeof record.coOwner === "string" && EMAIL.test(record.coOwner)))
    throw new Error(`${where}: coOwner must be an address or null`);
  if (record.idleDays !== null && !(Number.isSafeInteger(record.idleDays) && record.idleDays >= 0))
    throw new Error(`${where}: idleDays must be a whole number of days or null`);
  if (typeof record.message !== "string" || record.message.length < 1 || record.message.length > 600)
    throw new Error(`${where}: message must be 1 to 600 characters`);
}

/** The owner-facing sentence for a stage. Plain text; app names and dates only. */
export function warningMessage({
  app,
  stage,
  effectiveOn,
  lastActivity,
  idleDays,
}: {
  app: string;
  stage: WarningStage;
  effectiveOn: string;
  lastActivity: string | null;
  idleDays: number | null;
}): string {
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
    default:
      throw new Error(`unknown warning stage ${stage}`);
  }
}

/** A warning record for a judged app (decide.ts judgeApp with a `warning`) and its manifest. */
export function warningRecord({
  judged,
  manifest,
  now,
  reason,
}: {
  judged: WarnedApp;
  manifest: { owner: string; coOwner?: string | null };
  now: number;
  reason: WarningRecord["reason"];
}): WarningRecord {
  const { stage, effectiveOn } = judged.warning;
  const record: WarningRecord = {
    v: 1,
    app: judged.app,
    stage,
    reason,
    writtenAt: new Date(now).toISOString(),
    owner: manifest.owner,
    coOwner: manifest.coOwner ?? null,
    lastActivity: judged.lastActivity ?? null,
    idleDays: Number.isInteger(judged.idleDays) ? judged.idleDays : null,
    effectiveOn,
    message: warningMessage({
      app: judged.app,
      stage,
      effectiveOn,
      lastActivity: judged.lastActivity ?? null,
      idleDays: Number.isInteger(judged.idleDays) ? judged.idleDays : null,
    }),
  };
  checkWarningRecord(judged.app, record);
  return record;
}
