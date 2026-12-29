// The reaper's writing steps. Separate from the report (report.ts) on purpose:
// the report is read-only and runs daily in the manifest repository; this writes, only with
// --apply, with a person's login (a project editor).
//
//   node reaper/act.ts --apps <manifests folder> [--apply]                    the daily step
//   node reaper/act.ts --apps <manifests folder> --archive|--restore|--delete <app> [--from-backup] [--apply]
//   node reaper/act.ts --apps <manifests folder> --test-only-<sleep|warn|archive|restore|delete> <app> [--from-backup] [--apply]
//   node reaper/act.ts --apps <manifests folder> --previews [--apply]          Reaper/previews-act.ts
//
// The daily step judges every app exactly as the report does (decide.ts, every safeguard) and
// writes, for each app due: the sleep record sleep/<app>.json (3.6), or the warning record
// warnings/<app>.json (5.1: day 60, a worker's renewal, the final notice before a delete). Archive
// and delete are never done by the daily step: it names the apps due and the one command per app,
// which a person runs after the user's yes. Those per-app commands decide again
// under every safeguard and act only if the reaper's decision for that app is exactly that action.
// Restore brings an archived app back with its data (reaper/lifecycle.ts).
//
// No real write before reaper.realActionsFrom of the platform configuration, whatever the data says.
// Real runs accept no fixture data: --now, --summary, --deploys, --sleeping, --warnings and --archives are for a dry run.
//
// The --test-only-* flags (acceptance): act on exactly the named app
// whatever the safeguards and dates say, name every safeguard they override, write records with
// reason "test", print a TEST ONLY banner first and last and always exit 3, never 0. Warn, archive,
// restore and delete act only on a throwaway app: its name starts with "throwaway-" and its
// manifest's description with "Throwaway"; reaper/lifecycle.ts checks the name again before any
// cluster or bucket call. --test-only-sleep keeps its 3.6 rule (any one web app; it loses no data).
//
// Exit 0: real run, done (dry run or written). 1: a safeguard or a check stopped it, or a write
// failed. 2: bad arguments or manifests, or a test flag on an app it may not touch. 3: a test flag.
import { parseArgs } from "node:util";

import { loadConfig, requireCloudStorage } from "../config/load.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { gcloudFor } from "../infra/scripts/lib.ts";
import {
  deleteRecord as deleteBucketRecord,
  recordUrl,
  sleepUrl,
  writeRecord as writeBucketRecord,
  writeSleepRecord,
} from "../infra/scripts/reaper-records.ts";
import { realKubectl } from "./cluster.ts";
import { DAY_MS, THROWAWAY_DESCRIPTION, THROWAWAY_PREFIX, decide, stopLines } from "./decide.ts";
import { archive, publishCommand, remove, restore } from "./lifecycle.ts";
import { previewsMain } from "./previews-act.ts";
import { warningRecord } from "./records.ts";
import { UsageError, bucketsOf, checkNow, loadApps, readAll, runAsCli } from "./sources.ts";
import type { SleepRecord } from "../generator/records.ts";
import type { Kubectl } from "./cluster.ts";
import type { DecidedApp, Decision, Schedule } from "./decide.ts";
import type { LifecycleContext, LifecycleResult, RecordPrefix } from "./lifecycle.ts";
import type { WarnedApp, WarningRecord } from "./records.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import type { ReaperApp } from "./sources.ts";
import type { PlatformConfig } from "../generator/records.ts";

/** One record a run writes: the generation it replaces ("0": create only). */
export interface PlannedWrite {
  prefix: RecordPrefix;
  app: string;
  record: SleepRecord | WarningRecord;
  generation: string;
}
/** plan's result: the exit code, the lines to print, the writes, and the apps due for archive or delete. */
export interface Plan {
  code: number;
  lines: string[];
  writes: PlannedWrite[];
  due?: { app: string; action: "archive" | "delete" }[];
}
/** main's injected dependencies (the tests pass fakes). */
/** The parsed command line: parseArgs cannot type the options built from FIXTURES, TEST_FLAGS and REAL_FLAGS. */
type ActValues = {
  apps?: string;
  apply: boolean;
  "from-backup": boolean;
  "kube-context": string;
  now?: string;
  summary?: string;
  deploys?: string;
  sleeping?: string;
  warnings?: string;
  archives?: string;
  [option: string]: string | boolean | undefined;
};
export interface ActDeps {
  gcloud?: Gcloud;
  kubectl?: Kubectl | null;
  now?: number;
  print?: (line: string) => void;
  /** The installation: its buckets, its project (for gcloud unless one is given), its manifest rules. Leaving it out is the platform configuration the loader finds. */
  config?: PlatformConfig;
  /** Leaving it out is the configuration's reaper.realActionsFrom. */
  realActionsFrom?: string;
  wait?: (ms: number) => Promise<unknown>;
  pollMs?: number;
  timeoutMs?: number;
}

export const TEST_FLAGS = {
  sleep: "test-only-sleep",
  warn: "test-only-warn",
  archive: "test-only-archive",
  restore: "test-only-restore",
  delete: "test-only-delete",
};
export const REAL_FLAGS = { archive: "archive", restore: "restore", delete: "delete" };
const FIXTURES = ["now", "summary", "deploys", "sleeping", "warnings", "archives"];
const usage = (context: string) => `usage: node reaper/act.ts --apps <manifests folder> [--apply]
       node reaper/act.ts --apps <manifests folder> --archive|--restore|--delete <app> [--from-backup] [--apply]
       node reaper/act.ts --apps <manifests folder> --test-only-sleep|--test-only-warn|--test-only-archive|--test-only-restore|--test-only-delete <app> [--from-backup] [--apply]
       dry run only: [--now <ISO time>] [--summary <file>] [--deploys <file>] [--sleeping <file>] [--warnings <file>] [--archives <file>]
       [--kube-context <context containing ${context}>]`;
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const BANNER = "TEST ONLY: --test-only-sleep overrides the reaper's data safeguards for one named app. Not a real run.";
const banner = (flag: string) =>
  flag === TEST_FLAGS.sleep ? BANNER : `TEST ONLY: --${flag} acts on one throwaway app and overrides the reaper's safeguards and dates for it. Not a real run.`;
/** What to do after a sleep record is written: publish, on the configuration's manifest repository and branch. */
export const publishHint = (config: Pick<PlatformConfig, "manifests">): string[] => [
  "next: publish, so Flux hands the Deployment to the sleep controller:",
  `  ${publishCommand(config)}`,
  `  (or any merge to ${config.manifests.branch} of the manifest repository publishes it too)`,
];
const iso = (ms: number) => new Date(ms).toISOString();

function options(argv: string[], config: PlatformConfig) {
  const USAGE = usage(config.cluster.name);
  let values: ActValues;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        apps: { type: "string" },
        apply: { type: "boolean", default: false },
        "from-backup": { type: "boolean", default: false },
        "kube-context": { type: "string", default: config.cluster.context },
        ...Object.fromEntries(FIXTURES.map((k) => [k, { type: "string" }])),
        ...Object.fromEntries(Object.values(TEST_FLAGS).map((f) => [f, { type: "string" }])),
        ...Object.fromEntries(Object.values(REAL_FLAGS).map((f) => [f, { type: "string" }])),
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new UsageError(`${error.message}\n${USAGE}`);
  }
  if (!values.apps) throw new UsageError(`--apps is required\n${USAGE}`);
  checkNow(values.now);
  const fixtures = FIXTURES.filter((k) => values[k] !== undefined);
  if (values.apply && fixtures.length) {
    throw new UsageError(`--apply writes real records, so it judges real data at the real time: drop ${fixtures.map((k) => `--${k}`).join(", ")}`);
  }
  const flags = [...Object.values(TEST_FLAGS), ...Object.values(REAL_FLAGS)].filter((f) => values[f] !== undefined);
  if (flags.length > 1) throw new UsageError(`one action at a time: ${flags.map((f) => `--${f}`).join(", ")}`);
  const flag = flags[0] ?? null;
  if (flag && !APP.test(values[flag] as string)) throw new UsageError(`--${flag} needs the name of one app`);
  if (values["from-backup"] && ![TEST_FLAGS.restore, REAL_FLAGS.restore].includes(flag))
    throw new UsageError("--from-backup goes with --restore or --test-only-restore");
  return { values, flag, app: flag ? (values[flag] as string) : null };
}

/** Why `manifest` is not a throwaway app the test-only lifecycle flags may touch, or null. */
export function throwawayProblem(manifest: { name: string; description?: string }): string | null {
  if (!manifest.name.startsWith(THROWAWAY_PREFIX)) return `${manifest.name} is not a throwaway app: its name does not start with ${THROWAWAY_PREFIX}`;
  if (!THROWAWAY_DESCRIPTION.test(manifest.description ?? ""))
    return `${manifest.name} is not a throwaway app: its manifest description does not start with "Throwaway"`;
  return null;
}

/** The record a sleep writes. */
export const sleepRecord = (now: number, reason: SleepRecord["reason"], idleDays: number | null): SleepRecord => ({
  v: 1,
  asleepSince: new Date(now).toISOString(),
  reason,
  idleDays: Number.isInteger(idleDays) ? idleDays : null,
});

/**
 * Pure: what the daily step or --test-only-sleep would write. Returns { code, lines, writes:
 * [{ prefix, app, record, generation }], due: [{ app, action }] }.
 */
export function plan({
  report,
  apps,
  testApp,
  now,
  generations = {},
}: {
  report: Decision;
  apps: ReaperApp[];
  testApp: string | null;
  now: number;
  generations?: Partial<Record<RecordPrefix, Record<string, string>>>;
}): Plan {
  const lines: string[] = [];
  const writes: PlannedWrite[] = [];
  const gen = (prefix: RecordPrefix, app: string) => generations[prefix]?.[app] ?? "0";
  if (testApp) {
    lines.push(BANNER);
    const manifest = apps.find((a) => a.name === testApp);
    const judged = report.apps.find((a) => a.app === testApp) as DecidedApp;
    if (!manifest) return { code: 2, lines: [...lines, `ERROR: no manifest for ${testApp}`], writes };
    if (manifest.kind !== "web")
      return { code: 2, lines: [...lines, `ERROR: ${testApp} is a ${manifest.kind}; only web apps sleep (a visit wakes them)`], writes };
    if (judged.state === "asleep" || judged.state === "archive-due")
      return { code: 1, lines: [...lines, `ERROR: ${testApp} is already asleep since ${judged.asleepSince}: nothing to do`], writes };
    if (judged.archivedAt) return { code: 1, lines: [...lines, `ERROR: ${testApp} is archived since ${judged.archivedAt}: restore it instead`], writes };
    const overridden = report.stops.map((s) => `${s.code}: ${s.message}`);
    if (judged.wouldAct !== "sleep")
      overridden.push(`idle: ${testApp} is ${judged.state}${judged.idleDays === null ? "" : `, ${judged.idleDays} d idle`}, not due to sleep`);
    lines.push(overridden.length ? `overriding ${overridden.length} safeguard(s) for ${testApp}:` : `no safeguard to override for ${testApp}`);
    for (const o of overridden) lines.push(`  - ${o}`);
    writes.push({ prefix: "sleep", app: testApp, record: sleepRecord(now, "test", judged.idleDays), generation: gen("sleep", testApp) });
    return { code: 3, lines, writes, due: [] };
  }
  if (report.stops.length) return { code: 1, lines: stopLines("NO ACTION for any app", report.stops), writes, due: [] };
  const due: { app: string; action: "archive" | "delete" }[] = [];
  for (const a of report.apps) {
    if (a.action === "sleep") writes.push({ prefix: "sleep", app: a.app, record: sleepRecord(now, "idle", a.idleDays), generation: gen("sleep", a.app) });
    if (a.action === "warn" || a.action === "final-notice") {
      const manifest = apps.find((m) => m.name === a.app) as ReaperApp;
      writes.push({
        prefix: "warnings",
        app: a.app,
        record: warningRecord({ judged: a as WarnedApp, manifest, now, reason: "idle" }),
        generation: gen("warnings", a.app),
      });
    }
    if (a.action === "archive" || a.action === "delete") due.push({ app: a.app, action: a.action });
  }
  const sleeps = writes.filter((w) => w.prefix === "sleep").length;
  lines.unshift(
    `OK: report for ${report.now}; the data passed every safeguard; ${sleeps} app(s) to put to sleep, ${writes.length - sleeps} warning(s) to write, ${due.length} app(s) due for archive or delete`,
  );
  return { code: 0, lines, writes, due };
}

/** Pure: the warning a --test-only-warn writes for a throwaway app, by its state. */
export function testWarning({ judged, manifest, now }: { judged: DecidedApp; manifest: ReaperApp; now: number }): WarningRecord {
  const s: Partial<Schedule> = judged.schedule ?? {};
  const stage = judged.archivedAt ? "delete" : manifest.kind === "worker" ? (judged.state === "renewal-expired" ? "expired" : "renewal") : "sleep";
  const fallback = { delete: s.deleteOn, sleep: s.sleepOn, renewal: s.expiresOn, expired: s.archiveOn }[stage];
  const effectiveOn = judged.warning?.stage === stage ? judged.warning.effectiveOn : fallback && Date.parse(fallback) > now ? fallback : iso(now + 15 * DAY_MS);
  return warningRecord({ judged: { ...judged, warning: { stage, effectiveOn } }, manifest, now, reason: "test" });
}

export async function main(
  argv: string[],
  {
    config = loadConfig(),
    // The runner's project is the configuration's, like its buckets.
    gcloud = gcloudFor(config),
    kubectl = null,
    now = Date.now(),
    print = console.log,
    realActionsFrom = config.reaper.realActionsFrom,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    pollMs = 10_000,
    timeoutMs = 600_000,
  }: ActDeps = {},
): Promise<number> {
  // Cloud Storage only; on S3, one line before anything runs.
  requireCloudStorage(config, "reaper act");
  // The previews' clean-up has its own options and rules (reaper/previews-act.ts).
  if (argv.includes("--previews")) return previewsMain(argv, { config, gcloud, now, print });
  let parsed;
  let apps;
  try {
    parsed = options(argv, config);
    apps = loadApps(parsed.values.apps!, { settings: settingsFrom(config) });
  } catch (error) {
    print(`ERROR: ${error.message}`);
    return 2;
  }
  const { values, flag, app } = parsed;
  const isTest = Boolean(flag?.startsWith("test-only-"));
  const at = values.now ? Date.parse(values.now) : now;
  const buckets = bucketsOf(config);
  const data = await readAll({ gcloud, buckets, files: values });
  const { sleeping, warnings, archives } = data;
  const report = decide({ now: at, apps, ...data });
  const generations = { sleep: sleeping.generations ?? {}, warnings: warnings.generations ?? {}, archive: archives.generations ?? {} };
  const writeRecord = (prefix: RecordPrefix, name: string, record: unknown, generation: string) =>
    prefix === "sleep"
      ? writeSleepRecord(buckets.manifests, name, record, generation, { gcloud })
      : writeBucketRecord(buckets.manifests, prefix, name, record, generation, { gcloud });
  const deleteRecord = (prefix: RecordPrefix, name: string, generation: string) => deleteBucketRecord(buckets.manifests, prefix, name, generation, { gcloud });
  const urlOf = (prefix: RecordPrefix, name: string) => (prefix === "sleep" ? sleepUrl(buckets.manifests, name) : recordUrl(buckets.manifests, prefix, name));

  // No real write before realActionsFrom, whatever the data says.
  // A first day that is not a time never lets a real action through (`at < NaN` would be false).
  const from = Date.parse(realActionsFrom);
  const tooEarly = !isTest && values.apply && !(at >= from);
  if (tooEarly) {
    print(
      `NO ACTION for any app: no real action before ${realActionsFrom}${Number.isFinite(from) ? "" : " (not a time: reaper.realActionsFrom must be an ISO 8601 UTC time)"} (the access log must hold 75 days of history first). Use a --test-only-* flag on a throwaway app to test`,
    );
    return 1;
  }

  // ---- the daily step, and --test-only-sleep ----
  if (!flag || flag === TEST_FLAGS.sleep) {
    const testApp = flag === TEST_FLAGS.sleep ? app : null;
    const result = plan({ report, apps, testApp, now: at, generations });
    for (const l of result.lines) print(l);
    for (const { app: name, action } of result.due ?? []) {
      print(
        `${name}: ${action} due: a person runs, after the user's yes:\n  mise exec -- node reaper/act.ts --apps ${values.apps} --${action} ${name} --apply`,
      );
    }
    if (!result.writes.length) {
      if (result.code === 0) print("nothing to put to sleep or warn");
      if (testApp) print(BANNER);
      return result.code;
    }
    for (const w of result.writes) print(`${values.apply ? "writing" : "would write"} ${urlOf(w.prefix, w.app)}: ${JSON.stringify(w.record)}`);
    if (!values.apply) {
      print("dry run: nothing written (add --apply to write)");
      if (testApp) print(BANNER);
      return result.code;
    }
    let failed = false;
    for (const w of result.writes) {
      // Create-only, or at the generation just read (a woken app slept again, a newer warning).
      try {
        await writeRecord(w.prefix, w.app, w.record, w.generation);
        print(`written: ${urlOf(w.prefix, w.app)}`);
      } catch (error) {
        failed = true;
        print(`ERROR: ${w.app}: ${error.message}`);
      }
    }
    if (!failed && result.writes.some((w) => w.prefix === "sleep")) for (const l of publishHint(config)) print(l);
    if (testApp) print(BANNER);
    return failed ? 1 : result.code;
  }

  // ---- one app: warn (test only), archive, restore, delete ----
  const action = [...Object.entries(TEST_FLAGS), ...Object.entries(REAL_FLAGS)].find(([, f]) => f === flag)![0];
  const manifest = apps.find((a) => a.name === app);
  const judged = report.apps.find((a) => a.app === app) as DecidedApp;
  const lines: string[] = [];
  const finish = (code: number) => {
    for (const l of lines) print(l);
    if (isTest) print(banner(flag));
    return code;
  };
  if (isTest) print(banner(flag));
  if (!manifest) return finish(lines.push(`ERROR: no manifest for ${app}`) && 2);
  if (isTest) {
    const problem = throwawayProblem(manifest);
    if (problem) return finish(lines.push(`ERROR: refused: ${problem}. --${flag} acts only on throwaway apps`) && 2);
  }
  const record = archives.ok ? (archives.records?.[app!] ?? null) : null;
  if (isTest) {
    const overridden = report.stops.map((s) => `${s.code}: ${s.message}`);
    if (judged.wouldAct !== action && !(action === "warn" && judged.wouldAct === "final-notice")) {
      overridden.push(
        `${action}: ${app} is ${judged.state}${judged.idleDays === null ? "" : `, ${judged.idleDays} d idle`}; a real run would ${judged.wouldAct === "none" ? "do nothing" : judged.wouldAct}${judged.next ? ` (next: ${judged.next.action} ${judged.next.on.slice(0, 10)})` : ""}`,
      );
    }
    lines.push(overridden.length ? `overriding ${overridden.length} safeguard(s) for ${app}:` : `no safeguard to override for ${app}`);
    for (const o of overridden) lines.push(`  - ${o}`);
    // A test acts on what a test made; it never needs a real data source, but it needs the records.
    for (const [name, source] of [
      ["sleep", sleeping],
      ["warnings", warnings],
      ["archive", archives],
    ] as const) {
      if (!source.ok) return finish(lines.push(`ERROR: the ${name} records could not be read (${source.error}); a test needs them`) && 1);
    }
  } else if (action === "restore") {
    // A restore only undoes an archive: it needs the records, not the visit data.
    for (const [name, source] of [
      ["sleep", sleeping],
      ["archive", archives],
    ] as const) {
      if (!source.ok) return finish(lines.push(`ERROR: the ${name} records could not be read (${source.error})`) && 1);
    }
  } else {
    if (report.stops.length) return finish(lines.push(...stopLines(`NO ACTION for ${app}`, report.stops)) && 1);
    const resumable = action === "archive" && record && record.restoredAt === null && record.deletedAt === null;
    if (judged.wouldAct !== action && !resumable) {
      return finish(lines.push(`ERROR: ${app} is ${judged.state}; the reaper's decision for it is ${judged.wouldAct}, not ${action}`) && 1);
    }
  }
  if (record && action !== "warn") {
    const wantReason = isTest ? "test" : "idle";
    const fresh = action === "archive" && record.restoredAt !== null;
    if (!fresh && record.reason !== wantReason) {
      return finish(
        lines.push(
          `ERROR: ${app}'s archive record has reason ${record.reason}: ${isTest ? "a test flag acts only on what a test archived" : "use the --test-only- flag for an archive a test made"}`,
        ) && 1,
      );
    }
  }

  if (action === "warn") {
    const w = testWarning({ judged, manifest, now: at });
    lines.push(`${values.apply ? "writing" : "would write"} ${urlOf("warnings", app!)}: ${JSON.stringify(w)}`);
    if (!values.apply) return finish(lines.push("dry run: nothing written (add --apply to write)") && 3);
    try {
      await writeRecord("warnings", app!, w, generations.warnings[app!] ?? "0");
      lines.push(`written: ${urlOf("warnings", app!)}`);
    } catch (error) {
      return finish(lines.push(`ERROR: ${app}: ${error.message}`) && 1);
    }
    return finish(3);
  }
  if (action === "archive" && isTest && manifest.kind === "web" && !record?.archivedAt && !(judged.state === "asleep" || judged.state === "archive-due")) {
    return finish(lines.push(`ERROR: ${app} is not asleep: put it to sleep first (--test-only-sleep ${app}, publish, wait until its pod is gone)`) && 1);
  }
  if (action === "delete") {
    const notice = warnings.records?.[app!];
    if (!(record && notice?.stage === "delete" && Date.parse(notice.writtenAt) >= Date.parse(record.archivedAt))) {
      return finish(
        lines.push(
          `ERROR: ${app} has no final notice written after its archive: a delete always follows one${isTest ? ` (--test-only-warn ${app} --apply writes it)` : ""}`,
        ) && 1,
      );
    }
    lines.push(`final notice written ${notice.writtenAt}: ${notice.message}`);
  }
  const ctx: LifecycleContext = {
    config,
    app: manifest,
    archive: record,
    archiveGeneration: generations.archive[app!] ?? "0",
    sleep: sleeping.records?.[app!] ?? null,
    sleepGeneration: generations.sleep[app!] ?? "0",
    test: isTest,
    apply: values.apply,
    now: at,
    gcloud,
    kubectl: kubectl ?? realKubectl(values["kube-context"], { config }),
    print: (l) => lines.push(...String(l).split("\n")),
    writeRecord,
    deleteRecord,
    wait,
    pollMs,
    timeoutMs,
    fromBackup: values["from-backup"],
  };
  let result: LifecycleResult;
  try {
    result = await { archive, restore, delete: remove }[action as keyof typeof REAL_FLAGS](ctx);
  } catch (error) {
    return finish(lines.push(`ERROR: ${app}: ${error.message}`) && 1);
  }
  if (!values.apply && result.ok) lines.push("dry run: nothing written or deleted (add --apply)");
  return finish(!result.ok ? 1 : isTest ? 3 : 0);
}

// The local profile has no gcloud (main's default): --previews reaches its storage through the port-forward.
runAsCli("/reaper/act.ts", (argv) => (argv.includes("--previews") ? previewsMain(argv, { config: loadConfig() }) : main(argv)));
