// The reaper's daily report. Read-only: it warns, sleeps, archives and deletes
// nothing (reaper/act.ts does, with a person's login).
// The manifest repository runs it daily (.github/workflows/reaper-report.yml).
//
//   node reaper/report.ts --apps <manifests folder> [--now <ISO time>] [--json] [--who]
//                          [--summary <file>] [--deploys <file>] [--sleeping <file>]
//                          [--warnings <file>] [--archives <file>]
//                          [--api] [--step-summary <file>] [--test-only-ignore-heartbeat]
//
// Exit 0: the report is trustworthy. 1: a safeguard stopped it (no action for any app; the first
// line says why). 2: bad arguments or manifests. 3: --test-only-ignore-heartbeat was given.
// --api: read through the Cloud Storage JSON API with `gcloud auth print-access-token` (the
// scheduled workflow); exit 0 then also when the only stop is the expected short history.
import { parseArgs } from "node:util";

import { appendFileSync } from "node:fs";

import { loadConfig, requireCloudStorage } from "../config/load.ts";
import { gcloudFor } from "../infra/scripts/lib.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { majorsOf, isRetired, retiredServices } from "../manifest/services.ts";
import { MIN_APPS_FOR_SHARE, decide, stopLines } from "./decide.ts";
import { UsageError, activeAccount, bucketsOf, checkNow, loadApps, readAll, readPreviews, runAsCli, storageApi } from "./sources.ts";
import type { ManifestLike, ServiceUse } from "../manifest/services.ts";
import type { DecidedApp, Decision } from "./decide.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import type { FetchLike, StorageApi } from "./sources.ts";
import type { PlatformConfig } from "../generator/records.ts";
import { PREVIEW } from "../generator/records.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";
import { decide as decidePreviews } from "./previews.ts";
import type { PreviewStatus } from "./previews.ts";

/** An app on a retired service major, and the majors it can move to (retiredOf). */
export interface RetiredService extends ServiceUse {
  app: string;
  supported: number[];
}
/** formatReport and jsonReport: the gcloud account (null: unknown), --who, and the retired services. */
export interface ReportOptions {
  me?: string | null;
  who?: boolean;
  retired?: RetiredService[];
}
/** The --json document: the report with owners as one label each. */
export type JsonReport = Omit<Decision, "apps"> & { retiredServices: RetiredService[]; apps: (Omit<DecidedApp, "owner" | "coOwner"> & { owner: string })[] };

const USAGE = `usage: node reaper/report.ts --apps <manifests folder> [--now <ISO time>] [--json] [--who]
       [--summary <file>] [--deploys <file>] [--sleeping <file>] [--warnings <file>] [--archives <file>]
       [--api] [--step-summary <file>]
       [--test-only-ignore-heartbeat]`;

function options(argv: string[]) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        apps: { type: "string" },
        now: { type: "string" },
        json: { type: "boolean", default: false },
        who: { type: "boolean", default: false },
        summary: { type: "string" },
        deploys: { type: "string" },
        sleeping: { type: "string" },
        warnings: { type: "string" },
        archives: { type: "string" },
        api: { type: "boolean", default: false },
        "step-summary": { type: "string" },
        "test-only-ignore-heartbeat": { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new UsageError(`${error.message}\n${USAGE}`);
  }
  if (!values.apps) throw new UsageError(`--apps is required (a checkout of the manifest repository's apps/)\n${USAGE}`);
  checkNow(values.now);
  return values;
}

const day = (t: string | null | undefined) => (t ? t.slice(0, 10) : "never");

/** "you", "another owner", or the address(es) with --who. */
export function ownerLabel(app: { owner?: string | null; coOwner?: string | null }, me: string | null, who: boolean): string {
  if (who) return [app.owner, app.coOwner].filter(Boolean).join(", ");
  const owners = [app.owner, app.coOwner].filter(Boolean).map((o) => o!.toLowerCase());
  return me && owners.includes(me) ? "you" : "another owner";
}

function stateText(a: DecidedApp) {
  const warned = a.warnedAt ? ` (warned ${day(a.warnedAt)})` : "";
  if (a.state === "asleep") return `asleep since ${day(a.asleepSince)}${a.sleepTest ? " (test)" : ""}`;
  if (a.state === "archive-due") return `archive-due (asleep since ${day(a.asleepSince ?? a.schedule?.expiresOn)})`;
  if (a.state === "archived")
    return `archived since ${day(a.archivedAt)}${a.archiveTest ? " (test)" : ""}${a.warningStage === "delete" ? `, final notice ${day(a.warnedAt)}` : ""}`;
  if (a.state === "final-notice-due") return `archived since ${day(a.archivedAt)}${a.archiveTest ? " (test)" : ""}, final notice due`;
  if (a.state === "delete-due") return `delete-due (final notice ${day(a.warnedAt)})`;
  if (a.state === "deleted") return "deleted (manifest still there)";
  if (a.state === "warn-due") return a.action === "none" && a.wouldAct === "none" && a.warningStage === "sleep" ? `warned ${day(a.warnedAt)}` : "warn-due";
  if (a.state === "renewal-due") return `worker: renewal-due${a.warningStage === "renewal" ? warned : ""}`;
  if (a.state === "renewal-expired") return `worker: renewal expired${a.warningStage === "expired" ? warned : ""}`;
  if (a.state === "renewal-invalid") return "worker: renewedOn in the future";
  if (a.state === "no-activity") return a.kind === "worker" ? "worker: no renewal or deploy recorded" : "no visit or deploy recorded";
  if (a.state === "active" && a.kind === "worker") return `worker: renewed until ${day(a.schedule!.expiresOn)}`;
  return a.state;
}

/**
 * The apps that run a service major the catalog has retired (manifest/services.json):
 * [{ app, service, major, supported: [majors] }]. They keep running; the owner should move up.
 */
export const retiredOf = (apps: { name: string; manifest: ManifestLike | null }[]): RetiredService[] =>
  apps.flatMap((a) =>
    retiredServices(a.manifest).map(({ service, major }) => ({
      app: a.name,
      service,
      major,
      supported: majorsOf(service).filter((m) => !isRetired(service, m)),
    })),
  );

/** Pure: the lines of the readable report. */
export function formatReport(report: Decision, { me = null, who = false, retired = [] }: ReportOptions = {}): string[] {
  const lines: string[] = [];
  if (report.stops.length) {
    lines.push(...stopLines("NO ACTION for any app", report.stops));
  } else if (report.testOnly) {
    lines.push("TEST ONLY: --test-only-ignore-heartbeat skipped the heartbeat check; this report is not trustworthy");
  } else {
    lines.push(`OK: report for ${report.now}; the data passed every safeguard`);
  }
  if (report.stops.length && report.testOnly) lines.push("  also: TEST ONLY: --test-only-ignore-heartbeat skipped the heartbeat check");
  lines.push(`report time ${report.now}; read-only: nothing is warned, slept, archived or deleted (reaper/act.ts does that)`);
  const b = report.breaker;
  lines.push(
    b.rule === "count"
      ? `would act on ${b.acting} of ${b.total} apps (limit ${b.maxActing} app per run while there are fewer than ${MIN_APPS_FOR_SHARE} apps)`
      : `would act on ${b.acting} of ${b.total} apps (${Math.round(b.share * 100)}%; limit ${b.limit * 100}%)`,
  );
  lines.push("");
  const rows = report.apps.map((a) => [
    a.app,
    ownerLabel(a, me, who),
    a.kind,
    day(a.lastVisit),
    day(a.lastDeploy),
    a.idleDays === null ? "-" : `${a.idleDays} d`,
    stateText(a),
    a.action === a.wouldAct ? a.action : `none (would ${a.wouldAct})`,
    a.next ? `${a.next.action} ${day(a.next.on)}` : "-",
  ]);
  const header = ["app", "owner", "kind", "last visit", "last deploy", "idle", "state", "this run", "next"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i])))
      .join("  ")
      .trimEnd();
  lines.push(line(header));
  for (const r of rows) lines.push(line(r));
  if (retired.length) {
    lines.push("");
    lines.push("on a retired service major (they keep running; the owner moves up with a manifest change):");
    for (const r of retired) lines.push(`  ${r.app}: ${r.service} ${r.major} (supported: ${r.supported.join(", ")})`);
  }
  return lines;
}

/** Pure: the --json document. Owners are labels unless --who. */
export function jsonReport(report: Decision, { me = null, who = false, retired = [] }: ReportOptions = {}): JsonReport {
  return {
    ...report,
    retiredServices: retired,
    apps: report.apps.map(({ owner, coOwner, ...a }) => ({ ...a, owner: ownerLabel({ owner, coOwner }, me, who) })),
  };
}

/** Pure: the GitHub step summary (owners as labels; app names are validated manifest names). */
export function stepSummary(lines: string[], code: number): string {
  const verdict =
    code === 0
      ? "trustworthy"
      : code === 3
        ? "TEST ONLY"
        : code === 4
          ? "no action: history still shorter than the idle period (expected)"
          : "NO ACTION: a safeguard stopped the run";
  return `### Reaper report\n\n${verdict}\n\n\`\`\`text\n${lines.join("\n").replaceAll("`", "'")}\n\`\`\`\n`;
}

async function accessToken(gcloud: Gcloud) {
  const result = await gcloud(["auth", "print-access-token"], { allowFailure: true });
  const token = result.stdout.trim();
  if (result.code !== 0 || !token) throw new Error("no access token (gcloud auth print-access-token failed)");
  return token;
}

export async function main(
  argv: string[],
  {
    config = loadConfig(),
    // The runner's project is the configuration's, like its buckets.
    gcloud = gcloudFor(config),
    now = Date.now(),
    print = console.log,
    fetchImpl = fetch,
  }: {
    /** The installation: its buckets, its project (for gcloud unless one is given), its manifest rules. Leaving it out is the platform configuration the loader finds. */
    config?: PlatformConfig;
    gcloud?: Gcloud;
    now?: number;
    print?: (line: string) => void;
    fetchImpl?: FetchLike;
  } = {},
): Promise<number> {
  // Cloud Storage only; on S3, one line before anything runs.
  requireCloudStorage(config, "reaper report");
  let values;
  let apps;
  try {
    values = options(argv);
    apps = loadApps(values.apps!, { settings: settingsFrom(config) });
  } catch (error) {
    print(`ERROR: ${error.message}`);
    return 2;
  }
  const at = values.now ? Date.parse(values.now) : now;
  let api: StorageApi | null = null;
  if (values.api) {
    try {
      api = storageApi({ token: await accessToken(gcloud), fetchImpl });
    } catch (error) {
      print(`ERROR: ${error.message}`);
      return 1;
    }
  }
  // The scheduled report has no gcloud account of a person: owners are always labels there.
  const [data, me] = await Promise.all([
    readAll({ gcloud, buckets: bucketsOf(config), api, files: values }),
    values.who || values.api ? null : activeAccount({ gcloud }),
  ]);
  const report = decide({ now: at, apps, ...data, ignoreHeartbeat: values["test-only-ignore-heartbeat"] });
  const retired = retiredOf(apps);
  const lines = formatReport(report, { me, who: values.who, retired });
  // A previews section, only when a manifest sets previews (so every other report is as before).
  // It never changes the exit code: previews are disposable, and a failed read is one line.
  const previews = apps.some((a) => a.manifest.previews === true) ? await previewSection({ config, gcloud, api, apps, now: at }) : null;
  if (previews) lines.push("", ...previews.lines);
  if (values.json)
    print(JSON.stringify({ ...jsonReport(report, { me, who: values.who, retired }), ...(previews ? { previews: previews.json } : {}) }, null, 2));
  else for (const l of lines) print(l);
  let code = report.stops.length ? 1 : report.testOnly ? 3 : 0;
  // Scheduled runs: until the access log holds 75 days every run stops on history;
  // that is expected, not an alert, so it does not fail the workflow. Any other stop does.
  if (values.api && code === 1 && report.stops.every((stop) => stop.code === "history-short")) code = 4;
  if (values["step-summary"]) appendFileSync(values["step-summary"], stepSummary(lines, code));
  if (values.api && code === 4) {
    print("::notice title=reaper::no action: the access log history is still shorter than the idle period (expected until it holds 75 days)");
    return 0;
  }
  if (values.api && code === 1) print(`::error title=reaper stopped::${report.stops[0].message.replaceAll("\n", " ")}`);
  return code;
}

/**
 * The report's previews section (reaper/previews.ts decide, with no view of the published objects,
 * the static bucket or the registry): live previews, the ones being removed, those past their expiry, and the
 * container previews whose image a person deletes with reaper/act.ts --previews --apply.
 */
export async function previewSection({
  config,
  gcloud,
  api,
  apps,
  now,
}: {
  config: PlatformConfig;
  gcloud: Gcloud;
  api: StorageApi | null;
  apps: { manifest: NormalizedManifest }[];
  now: number;
}): Promise<{ lines: string[]; json: { previews: PreviewStatus[]; expired: string[]; images: string[]; problems: string[] } | { error: string } }> {
  let read: Awaited<ReturnType<typeof readPreviews>>;
  try {
    read = await readPreviews({ gcloud, buckets: bucketsOf(config), api, config });
  } catch (error) {
    const message = `previews: the records could not be read (${String(error.message).slice(0, 200)}); nothing reported about previews`;
    return { lines: [message], json: { error: message } };
  }
  const decision = decidePreviews(
    {
      records: read.records,
      claims: read.claims?.claims ?? [],
      created: read.created,
      manifests: apps.map((a) => a.manifest),
      published: null,
      content: null,
      images: null,
      problems: [...read.problems, ...(read.claims?.problems ?? [])],
    },
    now,
  );
  const live = decision.previews.filter((p) => p.state === "live");
  const deleting = decision.previews.filter((p) => p.state === "deleting");
  const images = deleting.filter((p) => p.kind === "container").map((p) => p.folder);
  const lines = [`previews: ${live.length} live, ${deleting.length} being removed (limits: ${PREVIEW.maxPerApp} per app, ${PREVIEW.maxTotal} in all)`];
  for (const p of live) lines.push(`  ${p.key}: live in ${p.folder}, updated ${p.updatedAt.slice(0, 10)}, expires ${p.expiresAt.slice(0, 10)}`);
  for (const p of deleting) lines.push(`  ${p.key}: being removed (${p.reason}) from ${p.folder}${p.freeFrom ? `, slot free from ${p.freeFrom}` : ""}`);
  for (const key of decision.expired) lines.push(`  ${key}: past its ${PREVIEW.expiryDays} days: reaper/act.ts --previews --apply removes it`);
  for (const folder of images) lines.push(`  image ${folder}: deleted by reaper/act.ts --previews --apply (a person's login)`);
  for (const p of decision.problems) lines.push(`  reported, not acted on: ${p}`);
  return { lines, json: { previews: decision.previews, expired: decision.expired, images, problems: decision.problems } };
}

runAsCli("/reaper/report.ts", main);
