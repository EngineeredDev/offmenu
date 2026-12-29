// The reaper's decisions. Pure: no clock, no I/O. report.ts (the daily report)
// and act.ts (warn, sleep, archive, restore, delete) read the data (sources.ts) and use what this
// returns. Rules and safeguards.
import type { ArchiveRecord, SleepRecord } from "../generator/records.ts";
import type { WarningRecord } from "./records.ts";
import type { AccessResult, DeploysOk, DeploysResult, RecordsOk, RecordsResult, SummaryData } from "./sources.ts";

export type AppKind = "web" | "worker";
/** What an owner is warned of (WARNING_STAGES). */
export type WarningStage = "sleep" | "renewal" | "expired" | "delete";
/** Why a run stops; any stop means no action for any app. */
export type StopCode =
  | "no-apps"
  | "access-log-unavailable"
  | "access-log-malformed"
  | "data-newer-than-now"
  | "heartbeat-stale"
  | "history-short"
  | "gap"
  | "deploy-log-unavailable"
  | "deploy-log-malformed"
  | "sleep-state-unavailable"
  | "warnings-unavailable"
  | "archive-state-unavailable"
  | "too-many";
export interface Stop {
  code: StopCode;
  message: string;
}
/** What a run does to one app. */
export type Action = "none" | "warn" | "sleep" | "archive" | "final-notice" | "delete";
/** An app's state, as judgeApp names it. */
export type AppState =
  | "active"
  | "warn-due"
  | "sleep-due"
  | "asleep"
  | "archive-due"
  | "archived"
  | "final-notice-due"
  | "delete-due"
  | "deleted"
  | "no-activity"
  | "renewal-invalid"
  | "renewal-due"
  | "renewal-expired";
/** The next step and its day ("expire": a worker's renewal runs out). */
export interface NextAction {
  action: Exclude<Action, "none"> | "expire";
  on: string;
}
export interface Schedule {
  warnOn: string | null;
  sleepOn: string | null;
  expiresOn?: string;
  archiveOn: string;
  deleteOn: string;
}
/** The warning a run would write: its stage and the day it takes effect. */
export interface DueWarning {
  stage: WarningStage;
  effectiveOn: string;
}
/** state/summary.json once summaryProblems found it usable. */
export interface Summary {
  v: 1;
  readThrough: string;
  historySince: string;
  gaps: { from: string; to: string }[];
  lastVisit: Record<string, string>;
}
/** What judgeApp reads of one app. */
export interface AppEvidence {
  name: string;
  kind?: AppKind;
  lastVisit?: string | null;
  lastDeploy?: string | null;
  sleep?: SleepRecord | null;
  warning?: WarningRecord | null;
  archive?: ArchiveRecord | null;
  renewedOn?: string | null;
}
/** What judgeApp knows of an app before it judges it; every result carries it. */
export interface AppFacts {
  app: string;
  kind: AppKind;
  lastVisit: string | null;
  lastDeploy: string | null;
  lastActivity: string | null;
  asleepSince: string | null;
  sleepTest: boolean;
  archivedAt: string | null;
  archiveTest: boolean;
  warnedAt: string | null;
  warningStage: WarningStage | null;
  renewedOn: string | null;
}
/** judgeApp's result: one app's state, the action a run would take and what comes next. */
export interface AppJudgement extends AppFacts {
  idleDays: number | null;
  state: AppState;
  action: Action;
  next: NextAction | null;
  schedule: Schedule | null;
  note: string | null;
  warning?: DueWarning;
}
/** What decide reads of an app's manifest (sources.loadApps entries have it). */
export interface DecideApp {
  name: string;
  kind?: AppKind;
  owner?: string | null;
  coOwner?: string | null;
  renewedOn?: string | null;
}
/** What decide and dataStops judge: the report time, the apps and sources.readAll's result. */
export interface DecideInput {
  now: number;
  apps: DecideApp[];
  access: AccessResult;
  deploys: DeploysResult;
  sleeping?: RecordsResult<SleepRecord>;
  warnings?: RecordsResult<WarningRecord>;
  archives?: RecordsResult<ArchiveRecord>;
  ignoreHeartbeat?: boolean;
}
export interface CircuitBreaker {
  acting: number;
  total: number;
  share: number;
  rule: "share" | "count";
  limit: number;
  maxActing: number;
  over: boolean;
  message: string;
}
/** decide's breaker: `over` is replaced by `tripped` (true only when no data safeguard stopped the run). */
export type DecisionBreaker = Omit<CircuitBreaker, "over"> & { over?: boolean; tripped?: boolean };
/** One app in decide's result: `action` is "none" under any stop, `wouldAct` keeps what it would have been. */
export type DecidedApp = AppJudgement & { owner: string | null; coOwner: string | null; wouldAct: Action };
/** decide's result: the whole report. */
export interface Decision {
  now: string;
  trustworthy: boolean;
  testOnly: boolean;
  stops: Stop[];
  breaker: DecisionBreaker;
  apps: DecidedApp[];
}
/** A record source that dataStops checks; each entry's functions read only that entry's source. */
interface CheckedSource {
  source: DeploysResult | RecordsResult<SleepRecord> | RecordsResult<WarningRecord> | RecordsResult<ArchiveRecord>;
  unavailable: StopCode;
  what: string;
  // Methods, not function properties: a method's parameter is bivariant, so each entry's functions
  // can take its own source's shape.
  entries(source: DeploysOk | RecordsOk<SleepRecord> | RecordsOk<WarningRecord> | RecordsOk<ArchiveRecord>): Record<string, unknown>;
  times(entry: unknown): unknown[];
  newer: string;
  checkTimes?: boolean;
}

export const DAY_MS = 86400e3;
export const WARN_DAYS = 60;
export const SLEEP_DAYS = 75;
export const ARCHIVE_AFTER_ASLEEP_MONTHS = 6;
export const DELETE_AFTER_ARCHIVED_MONTHS = 12;
export const WORKER_RENEWAL_DAYS = 90;
// A worker's owner is warned this many days into the renewal period (15 days before it
// runs out, as a web app is warned 15 days before it sleeps).
export const WORKER_WARN_DAYS = 75;
// The final notice comes at least this long before a delete; a delete never happens
// sooner after the notice, whatever the dates say.
export const FINAL_NOTICE_DAYS = 30;
// The test-only lifecycle flags (warn, archive, restore, delete) act only on an app whose
// name starts with this AND whose manifest description starts with THROWAWAY_DESCRIPTION.
export const THROWAWAY_PREFIX = "throwaway-";
export const THROWAWAY_DESCRIPTION = /^throwaway\b/i;
// The stages of a warning record (warnings/<app>.json): what the owner is warned of.
export const WARNING_STAGES: WarningStage[] = ["sleep", "renewal", "expired", "delete"];
// The access log must cover the longest period a run judges by visits: the sleep step's 75 days.
export const HISTORY_DAYS = SLEEP_DAYS;
// The collector writes the summary every 10 minutes.
export const HEARTBEAT_MAX_MINUTES = 30;
// A gap longer than this may hide a visit.
export const MAX_GAP_MINUTES = 15;
// More than this share of apps acting in one run stops the run ...
export const MAX_ACTION_SHARE = 0.2;
// ... but only from this many apps on. With fewer, at most MAX_ACTIONS_FEW_APPS apps per run (20%
// of 4 apps is 0.8 of an app: the share alone would block every action, or allow all of a tiny set).
export const MIN_APPS_FOR_SHARE = 5;
export const MAX_ACTIONS_FEW_APPS = 1;
// Allowed clock skew before data counts as "newer than now".
const SKEW_MS = 5 * 60e3;

const parse = (value: unknown) => (typeof value === "string" ? Date.parse(value) : NaN);
const iso = (ms: number) => new Date(ms).toISOString();
const span = (ms: number) =>
  ms < 2 * 3600e3 ? `${Math.round(ms / 60e3)} min` : ms < 2 * DAY_MS ? `${(ms / 3600e3).toFixed(1)} h` : `${Math.floor(ms / DAY_MS)} d`;

/** Adds calendar months in UTC (the 31st of a short month becomes its last day). */
export function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}

/** Whole days from `fromMs` to `nowMs`, rounded down. */
export const idleDays = (fromMs: number, nowMs: number): number => Math.floor((nowMs - fromMs) / DAY_MS);

/**
 * Checks the summary's shape and returns the problems (empty when usable). Only the fields the
 * reaper reads are checked; `cursors` is ignored.
 */
export function summaryProblems(summary: SummaryData): string[] {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) return ["the summary is not a JSON object"];
  const problems: string[] = [];
  if (summary.v !== 1) problems.push(`summary version ${JSON.stringify(summary.v)}, expected 1`);
  if (!Number.isFinite(parse(summary.readThrough))) problems.push("readThrough is not a time");
  if (!Number.isFinite(parse(summary.historySince))) problems.push("historySince is not a time");
  if (!Array.isArray(summary.gaps)) problems.push("gaps is not a list");
  else if (summary.gaps.some((g) => !Number.isFinite(parse(g?.from)) || !Number.isFinite(parse(g?.to)))) problems.push("a gap has no valid from/to");
  if (!summary.lastVisit || typeof summary.lastVisit !== "object" || Array.isArray(summary.lastVisit)) problems.push("lastVisit is not an object");
  else if (Object.values(summary.lastVisit).some((t) => !Number.isFinite(parse(t)))) problems.push("a lastVisit time is not a time");
  return problems;
}

/**
 * The safeguards on the data. Each returned stop means: no action for any app.
 *   access:  { ok: true, summary } | { ok: false, error }
 *   deploys: { ok: true, lastDeploy: { <app>: ISO } } | { ok: false, error }
 */
export function dataStops({
  now,
  apps,
  access,
  deploys,
  sleeping = { ok: true, records: {} },
  warnings = { ok: true, records: {} },
  archives = { ok: true, records: {} },
  ignoreHeartbeat = false,
}: DecideInput): Stop[] {
  const stops: Stop[] = [];
  const stop = (code: StopCode, message: string) => stops.push({ code, message });
  if (!apps.length) stop("no-apps", "no app manifests: nothing to judge, and the 20% limit cannot be computed");

  if (!access?.ok) {
    stop("access-log-unavailable", `the access log summary could not be read (${access?.error ?? "no data"})`);
  } else {
    const problems = summaryProblems(access.summary);
    if (problems.length) {
      stop("access-log-malformed", `the access log summary is not usable: ${problems.join("; ")}`);
    } else {
      const s = access.summary as Summary;
      const readThrough = parse(s.readThrough);
      const windowStart = now - HISTORY_DAYS * DAY_MS;
      if (readThrough > now + SKEW_MS) {
        stop(
          "data-newer-than-now",
          `the access log was read through ${s.readThrough}, after the report time ${iso(now)}: a past date cannot be judged with today's data`,
        );
      } else if (now - readThrough > HEARTBEAT_MAX_MINUTES * 60e3 && !ignoreHeartbeat) {
        stop(
          "heartbeat-stale",
          `the access log heartbeat is stale: read through ${s.readThrough}, ${span(now - readThrough)} before ${iso(now)} (limit ${HEARTBEAT_MAX_MINUTES} min)`,
        );
      }
      const since = parse(s.historySince);
      if (since > windowStart) {
        stop(
          "history-short",
          `history shorter than the idle period: the access log starts ${s.historySince} (${Math.max(0, idleDays(since, now))} d before ${iso(now)}); ${HISTORY_DAYS} d are needed, first on ${iso(since + HISTORY_DAYS * DAY_MS)}`,
        );
      }
      for (const g of s.gaps) {
        const from = parse(g.from);
        const to = parse(g.to);
        if (to >= windowStart && from <= now && to - from > MAX_GAP_MINUTES * 60e3) {
          stop(
            "gap",
            `a gap in the access log within the last ${HISTORY_DAYS} d: ${g.from} .. ${g.to} (${Math.round((to - from) / 60e3)} min, limit ${MAX_GAP_MINUTES} min)`,
          );
        }
      }
      const future = Object.entries(s.lastVisit).filter(([, t]) => parse(t) > now + SKEW_MS);
      if (future.length && readThrough <= now + SKEW_MS) {
        stop("data-newer-than-now", `visits recorded after the report time ${iso(now)} (${future.map(([a]) => a).join(", ")})`);
      }
    }
  }

  // The deploy records; the sleep records (unknown means a run could sleep an app twice or
  // count an asleep app as idle); warnings (a sleep, an expiry or a delete waits for one)
  // and archive records (which apps are archived, since when, whether restored or deleted). Each
  // unreadable source stops the run, and so does any of its times after the report time.
  for (const { source, unavailable, what, entries, times, newer, checkTimes = false } of [
    {
      source: deploys,
      unavailable: "deploy-log-unavailable",
      what: "deploy records",
      entries: (d: DeploysOk) => d.lastDeploy,
      times: (t: string) => [t],
      newer: "deploys recorded",
      checkTimes: true,
    },
    {
      source: sleeping,
      unavailable: "sleep-state-unavailable",
      what: "sleep records",
      entries: (s: RecordsOk<SleepRecord>) => s.records,
      times: (r: SleepRecord) => [r.asleepSince],
      newer: "apps put to sleep",
    },
    {
      source: warnings,
      unavailable: "warnings-unavailable",
      what: "warning records",
      entries: (w: RecordsOk<WarningRecord>) => w.records,
      times: (r: WarningRecord) => [r.writtenAt],
      newer: "warnings written",
    },
    {
      source: archives,
      unavailable: "archive-state-unavailable",
      what: "archive records",
      entries: (a: RecordsOk<ArchiveRecord>) => a.records,
      times: (r: ArchiveRecord) => [r.archivedAt, r.restoredAt, r.deletedAt],
      newer: "archive records written",
    },
  ] as CheckedSource[]) {
    if (!source?.ok) {
      stop(unavailable, `the ${what} could not be read (${source?.error ?? "no data"})`);
      continue;
    }
    const all = Object.entries(entries(source) ?? {});
    const bad = checkTimes ? all.filter(([, t]) => !Number.isFinite(parse(t))) : [];
    if (bad.length) stop("deploy-log-malformed", `deploy times that are not times: ${bad.map(([a]) => a).join(", ")}`);
    const future = all.filter(([, r]) => times(r).some((t) => parse(t) > now + SKEW_MS));
    if (future.length) stop("data-newer-than-now", `${newer} after the report time ${iso(now)} (${future.map(([a]) => a).join(", ")})`);
  }
  // Data that could not be read at all is named first.
  const first = (s: Stop) => (/-(unavailable|malformed)$/.test(s.code) ? 0 : 1);
  return stops.sort((a, b) => first(a) - first(b));
}

/** The lines that name the stops: `<head>: <first stop>`, then `  also: <stop>` for each other. */
export const stopLines = (head: string, stops: Stop[]): string[] => [`${head}: ${stops[0].message}`, ...stops.slice(1).map((s) => `  also: ${s.message}`)];

/**
 * One app, judged on its own. `lastVisit` and `lastDeploy` are ISO times or null; `sleep`,
 * `warning` and `archive` the app's records or null; `renewedOn` a worker's manifest date or null.
 * Returns the state, the action a run at `now` would take, and the next action with its date.
 * Actions: none, warn (warning.stage sleep, renewal or expired), sleep, archive, final-notice
 * (warning.stage delete), delete.
 */
export function judgeApp(
  { name, kind = "web", lastVisit = null, lastDeploy = null, sleep = null, warning = null, archive = null, renewedOn = null }: AppEvidence,
  now: number,
): AppJudgement {
  // A restore counts as activity, like a deploy, and ends the sleep it came from.
  const restoredAt = archive?.restoredAt ?? null;
  const times = [lastVisit, lastDeploy, restoredAt].map(parse).filter(Number.isFinite);
  const lastActivity = times.length ? Math.max(...times) : null;
  const liveSleep = sleep && !(parse(restoredAt) >= parse(sleep.asleepSince)) ? sleep : null;
  const asleepSince = liveSleep ? parse(liveSleep.asleepSince) : NaN;
  const base = {
    app: name,
    kind,
    lastVisit,
    lastDeploy,
    lastActivity: lastActivity === null ? null : iso(lastActivity),
    asleepSince: Number.isFinite(asleepSince) ? liveSleep!.asleepSince : null,
    sleepTest: liveSleep?.reason === "test",
    archivedAt: archive && archive.restoredAt === null ? archive.archivedAt : null,
    archiveTest: archive?.restoredAt === null && archive.reason === "test",
    warnedAt: warning?.writtenAt ?? null,
    warningStage: warning?.stage ?? null,
    renewedOn: kind === "worker" ? renewedOn : null,
  };
  const warned = (stage: WarningStage, after: number) => warning?.stage === stage && parse(warning.writtenAt) > after;

  // Archived (no restore since). Final notice FINAL_NOTICE_DAYS before the delete date;
  // the delete never sooner than FINAL_NOTICE_DAYS after the notice. Visits do not count here: an
  // archived app only comes back by a restore.
  if (archive && archive.restoredAt === null) {
    const archivedAt = parse(archive.archivedAt);
    const deleteOn = addMonths(archivedAt, DELETE_AFTER_ARCHIVED_MONTHS);
    const noticeOn = deleteOn - FINAL_NOTICE_DAYS * DAY_MS;
    const notes = [`archived since ${archive.archivedAt}${archive.reason === "test" ? " (test: safeguards were overridden)" : ""}`];
    if (archive.volume && archive.volume.claimDeletedAt === null && archive.deletedAt === null)
      notes.push("its volume is not removed yet (act.ts --archive again after the publish)");
    if (parse(lastVisit) > archivedAt) notes.push(`visited while archived on ${lastVisit!.slice(0, 10)}`);
    const schedule = (deleteAt: number) => ({ warnOn: null, sleepOn: base.asleepSince, archiveOn: archive.archivedAt, deleteOn: iso(deleteAt) });
    const days = lastActivity === null ? null : idleDays(lastActivity, now);
    if (archive.deletedAt !== null) {
      return {
        ...base,
        idleDays: days,
        state: "deleted",
        action: "none",
        next: null,
        schedule: { ...schedule(parse(archive.deletedAt)) },
        note: [...notes, `data deleted on ${archive.deletedAt.slice(0, 10)}; the manifest still claims the name until a person removes it`].join("; "),
      };
    }
    const notice = warning?.stage === "delete" && parse(warning.writtenAt) >= archivedAt ? warning : null;
    if (!notice) {
      if (now < noticeOn) {
        return {
          ...base,
          idleDays: days,
          state: "archived",
          action: "none",
          next: { action: "final-notice", on: iso(noticeOn) },
          schedule: schedule(deleteOn),
          note: notes.join("; "),
        };
      }
      const deleteAt = Math.max(deleteOn, now + FINAL_NOTICE_DAYS * DAY_MS);
      return {
        ...base,
        idleDays: days,
        state: "final-notice-due",
        action: "final-notice",
        warning: { stage: "delete", effectiveOn: iso(deleteAt) },
        next: { action: "delete", on: iso(deleteAt) },
        schedule: schedule(deleteAt),
        note: notes.join("; "),
      };
    }
    const deleteAt = Math.max(deleteOn, parse(notice.writtenAt) + FINAL_NOTICE_DAYS * DAY_MS);
    notes.push(`final notice on ${notice.writtenAt.slice(0, 10)}`);
    if (now < deleteAt) {
      return {
        ...base,
        idleDays: days,
        state: "archived",
        action: "none",
        next: { action: "delete", on: iso(deleteAt) },
        schedule: schedule(deleteAt),
        note: notes.join("; "),
      };
    }
    return { ...base, idleDays: days, state: "delete-due", action: "delete", next: null, schedule: schedule(deleteAt), note: notes.join("; ") };
  }

  // Asleep until a permitted visit after asleep-since (the sleep controller wakes it on
  // exactly that; a deploy does not wake it). Archive 6 months after asleep-since.
  if (Number.isFinite(asleepSince) && !(parse(lastVisit) > asleepSince)) {
    const archiveOn = addMonths(asleepSince, ARCHIVE_AFTER_ASLEEP_MONTHS);
    const days = lastActivity === null ? null : idleDays(lastActivity, now);
    const test = liveSleep!.reason === "test" ? " (test: safeguards were overridden)" : "";
    if (now < archiveOn) {
      return {
        ...base,
        idleDays: days,
        state: "asleep",
        action: "none",
        next: { action: "archive", on: iso(archiveOn) },
        schedule: {
          warnOn: null,
          sleepOn: liveSleep!.asleepSince,
          archiveOn: iso(archiveOn),
          deleteOn: iso(addMonths(archiveOn, DELETE_AFTER_ARCHIVED_MONTHS)),
        },
        note: `asleep since ${liveSleep!.asleepSince}${test}`,
      };
    }
    return {
      ...base,
      idleDays: days,
      state: "archive-due",
      action: "archive",
      next: { action: "final-notice", on: iso(addMonths(now, DELETE_AFTER_ARCHIVED_MONTHS) - FINAL_NOTICE_DAYS * DAY_MS) },
      schedule: { warnOn: null, sleepOn: liveSleep!.asleepSince, archiveOn: iso(archiveOn), deleteOn: iso(addMonths(now, DELETE_AFTER_ARCHIVED_MONTHS)) },
      note: `asleep since ${liveSleep!.asleepSince}${test}; archive due since ${iso(archiveOn).slice(0, 10)}`,
    };
  }
  const woken = Number.isFinite(asleepSince) ? `woken by a visit on ${lastVisit!.slice(0, 10)} after sleeping on ${liveSleep!.asleepSince.slice(0, 10)}` : null;
  if (kind === "worker") return judgeWorker({ base, lastDeploy, restoredAt, renewedOn, warned }, now);
  if (lastActivity === null) {
    return {
      ...base,
      idleDays: null,
      state: "no-activity",
      action: "none",
      next: null,
      schedule: null,
      note: "no visit and no deploy recorded: nothing to count from",
    };
  }
  const idle = idleDays(lastActivity, now);
  const warnOn = lastActivity + WARN_DAYS * DAY_MS;
  const sleepOn = lastActivity + SLEEP_DAYS * DAY_MS;
  // Archive counts from the actual sleep; in a dry run nothing sleeps, so from the later of the
  // sleep date and now (a sleep-due app would sleep in this run).
  const archiveOn = addMonths(Math.max(sleepOn, now), ARCHIVE_AFTER_ASLEEP_MONTHS);
  const deleteOn = addMonths(archiveOn, DELETE_AFTER_ARCHIVED_MONTHS);
  const schedule = { warnOn: iso(warnOn), sleepOn: iso(sleepOn), archiveOn: iso(archiveOn), deleteOn: iso(deleteOn) };
  if (idle < WARN_DAYS) return { ...base, idleDays: idle, state: "active", action: "none", next: { action: "warn", on: iso(warnOn) }, schedule, note: woken };
  if (idle < SLEEP_DAYS) {
    // One warning per idle period: a warning written after the last activity stands.
    if (warned("sleep", lastActivity)) {
      return {
        ...base,
        idleDays: idle,
        state: "warn-due",
        action: "none",
        next: { action: "sleep", on: iso(sleepOn) },
        schedule,
        note: [woken, `warned on ${warning!.writtenAt.slice(0, 10)}`].filter(Boolean).join("; "),
      };
    }
    return {
      ...base,
      idleDays: idle,
      state: "warn-due",
      action: "warn",
      warning: { stage: "sleep", effectiveOn: iso(sleepOn) },
      next: { action: "sleep", on: iso(sleepOn) },
      schedule,
      note: woken,
    };
  }
  return { ...base, idleDays: idle, state: "sleep-due", action: "sleep", next: { action: "archive", on: iso(archiveOn) }, schedule, note: woken };
}

/**
 * A worker is never visited, so it is judged by its renewal: the later of the manifest's
 * `renewedOn` (owner, by pull request), its last deploy and a restore. Warned on day
 * WORKER_WARN_DAYS, flagged as expired on day WORKER_RENEWAL_DAYS (a second warning), archived 6
 * months after it expired. A worker is never put to sleep (nothing would wake it).
 */
function judgeWorker(
  {
    base,
    lastDeploy,
    restoredAt,
    renewedOn,
    warned,
  }: {
    base: AppFacts;
    lastDeploy: string | null;
    restoredAt: string | null;
    renewedOn: string | null;
    warned: (stage: WarningStage, after: number) => boolean;
  },
  now: number,
): AppJudgement {
  const renewed = typeof renewedOn === "string" ? Date.parse(`${renewedOn}T00:00:00.000Z`) : NaN;
  if (Number.isFinite(renewed) && renewed > now + DAY_MS) {
    return {
      ...base,
      idleDays: null,
      state: "renewal-invalid",
      action: "none",
      next: null,
      schedule: null,
      note: `worker: renewedOn ${renewedOn} is after the report time; not counted, no action until it is corrected`,
    };
  }
  const times = [renewed, parse(lastDeploy), parse(restoredAt)].filter(Number.isFinite);
  if (!times.length) {
    return {
      ...base,
      idleDays: null,
      state: "no-activity",
      action: "none",
      next: null,
      schedule: null,
      note: "worker: no renewal and no deploy recorded: nothing to count from",
    };
  }
  const from = Math.max(...times);
  const days = idleDays(from, now);
  const warnOn = from + WORKER_WARN_DAYS * DAY_MS;
  const expiresOn = from + WORKER_RENEWAL_DAYS * DAY_MS;
  const archiveOn = addMonths(expiresOn, ARCHIVE_AFTER_ASLEEP_MONTHS);
  const schedule = {
    warnOn: iso(warnOn),
    sleepOn: null,
    expiresOn: iso(expiresOn),
    archiveOn: iso(archiveOn),
    deleteOn: iso(addMonths(archiveOn, DELETE_AFTER_ARCHIVED_MONTHS)),
  };
  const counted = `counted from ${iso(from).slice(0, 10)} (${from === renewed ? "renewal" : from === parse(lastDeploy) ? "deploy" : "restore"})`;
  const w = { ...base, idleDays: days, schedule };
  if (days < WORKER_WARN_DAYS) {
    return {
      ...w,
      state: "active",
      action: "none",
      next: { action: "warn", on: iso(warnOn) },
      note: `worker: renewal valid until ${iso(expiresOn).slice(0, 10)}, ${counted}`,
    };
  }
  if (days < WORKER_RENEWAL_DAYS) {
    if (warned("renewal", from)) {
      return {
        ...w,
        state: "renewal-due",
        action: "none",
        next: { action: "expire", on: iso(expiresOn) },
        note: `worker: renewal runs out ${iso(expiresOn).slice(0, 10)}; warned on ${base.warnedAt!.slice(0, 10)}`,
      };
    }
    return {
      ...w,
      state: "renewal-due",
      action: "warn",
      warning: { stage: "renewal", effectiveOn: iso(expiresOn) },
      next: { action: "expire", on: iso(expiresOn) },
      note: `worker: renewal runs out ${iso(expiresOn).slice(0, 10)}, ${counted}`,
    };
  }
  if (now < archiveOn) {
    if (warned("expired", from)) {
      return {
        ...w,
        state: "renewal-expired",
        action: "none",
        next: { action: "archive", on: iso(archiveOn) },
        note: `worker: renewal ran out ${iso(expiresOn).slice(0, 10)}; flagged on ${base.warnedAt!.slice(0, 10)}`,
      };
    }
    return {
      ...w,
      state: "renewal-expired",
      action: "warn",
      warning: { stage: "expired", effectiveOn: iso(archiveOn) },
      next: { action: "archive", on: iso(archiveOn) },
      note: `worker: renewal ran out ${iso(expiresOn).slice(0, 10)}, ${counted}`,
    };
  }
  return {
    ...w,
    state: "archive-due",
    action: "archive",
    next: { action: "final-notice", on: iso(addMonths(now, DELETE_AFTER_ARCHIVED_MONTHS) - FINAL_NOTICE_DAYS * DAY_MS) },
    note: `worker: renewal ran out ${iso(expiresOn).slice(0, 10)}; archive due since ${iso(archiveOn).slice(0, 10)}`,
  };
}

/**
 * The circuit breaker. From MIN_APPS_FOR_SHARE apps on: more than
 * MAX_ACTION_SHARE of all apps acting stops the run (exactly 20% runs). Below that: more than
 * MAX_ACTIONS_FEW_APPS acting stops it. Returns { acting, total, share, rule, limit, maxActing, over, message }.
 */
export function circuitBreaker(acting: number, total: number): CircuitBreaker {
  const share = total ? acting / total : 0;
  const byShare = total >= MIN_APPS_FOR_SHARE;
  // Whole numbers at the boundary (0.2 is not exact in binary): acting / total > 20% is
  // acting * 100 > total * 20.
  const percent = Math.round(MAX_ACTION_SHARE * 100);
  const maxActing = byShare ? Math.floor((total * percent) / 100) : MAX_ACTIONS_FEW_APPS;
  const over = acting > maxActing;
  const message = byShare
    ? `a run would act on ${acting} of ${total} apps (${Math.round(share * 100)}%), more than ${MAX_ACTION_SHARE * 100}%: stopped for a person to check`
    : `a run would act on ${acting} of ${total} apps; with fewer than ${MIN_APPS_FOR_SHARE} apps at most ${MAX_ACTIONS_FEW_APPS} app may be acted on per run: stopped for a person to check`;
  return { acting, total, share, rule: byShare ? "share" : "count", limit: MAX_ACTION_SHARE, maxActing, over, message };
}

/**
 * The whole report. `apps`: [{ name, kind, owner, coOwner }] from the manifests.
 * Returns { trustworthy, testOnly, stops, breaker, apps }. When any stop is present every app's
 * action is "none" and `wouldAct` keeps what it would have been.
 */
export function decide({
  now,
  apps,
  access,
  deploys,
  sleeping = { ok: true, records: {} },
  warnings = { ok: true, records: {} },
  archives = { ok: true, records: {} },
  ignoreHeartbeat = false,
}: DecideInput): Decision {
  if (!Number.isFinite(now)) throw new Error("decide: now must be a time in ms");
  const stops = dataStops({ now, apps, access, deploys, sleeping, warnings, archives, ignoreHeartbeat });
  const lastVisit: Record<string, string> =
    access?.ok && summaryProblems(access.summary).length === 0 ? (access.summary.lastVisit as Record<string, string>) : {};
  const lastDeploy: Record<string, string> = deploys?.ok ? (deploys.lastDeploy ?? {}) : {};
  const records: Record<string, SleepRecord> = sleeping?.ok ? (sleeping.records ?? {}) : {};
  const warningRecords: Record<string, WarningRecord> = warnings?.ok ? (warnings.records ?? {}) : {};
  const archiveRecords: Record<string, ArchiveRecord> = archives?.ok ? (archives.records ?? {}) : {};
  const judged = [...apps]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((m) => ({
      ...judgeApp(
        {
          name: m.name,
          kind: m.kind ?? "web",
          lastVisit: lastVisit[m.name] ?? null,
          lastDeploy: lastDeploy[m.name] ?? null,
          sleep: records[m.name] ?? null,
          warning: warningRecords[m.name] ?? null,
          archive: archiveRecords[m.name] ?? null,
          renewedOn: m.renewedOn ?? null,
        },
        now,
      ),
      owner: m.owner ?? null,
      coOwner: m.coOwner ?? null,
    }));
  const acting = judged.filter((a) => a.action !== "none").length;
  const breaker: DecisionBreaker = circuitBreaker(acting, apps.length);
  // Counted on untrustworthy data the share means nothing, so the breaker only judges a run the
  // data safeguards let through.
  breaker.tripped = stops.length === 0 && breaker.over;
  delete breaker.over;
  if (breaker.tripped) stops.push({ code: "too-many", message: breaker.message });
  const stopped = stops.length > 0;
  return {
    now: iso(now),
    trustworthy: !stopped && !ignoreHeartbeat,
    testOnly: ignoreHeartbeat,
    stops,
    breaker,
    apps: judged.map((a) => ({ ...a, wouldAct: a.action, action: stopped ? "none" : a.action })),
  };
}
