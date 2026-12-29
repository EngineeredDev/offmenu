// Read the access log bucket from the laptop (read-only). Layout and the visit rules.
//
//   node infra/scripts/access-log.ts last                       last visit per app, and whether the log is usable
//   node infra/scripts/access-log.ts visits <app> [--days 30] [--who]   one line per visit
//
// `last` reads one object (state/summary.json). It exits 1 when the log is unavailable: no summary,
// or a summary older than --stale-minutes (default 30; the collector writes it every 10 minutes).
// `visits` reads the app's record files of the last --days days. Users are shown as user-1, user-2,...
// unless --who is given.
import { loadConfig, requireCloudStorage } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { APP_NAME as APP, gcloudFor } from "./lib.ts";
import type { RunResult } from "./lib.ts";
import { gcloudStore } from "./storage-gcloud.ts";

/** state/summary.json, the fields read here. */
export interface AccessSummary {
  readThrough?: string | null;
  historySince?: string;
  gaps?: { from: string; to: string; reason: string }[];
  lastVisit?: Record<string, string>;
}

/** One access record (a line of a records/ file), the fields read here. */
export interface AccessRecord {
  app?: string;
  user?: string | null;
  status?: number | string;
  content_type?: string | null;
  start_time: string;
  request_id?: string;
}

/** One visit: its first request's time and the user. */
export interface Visit {
  time: string;
  user: string;
}

/** The part of lib.ts gcloud() main() uses: stdout, or a throw. */
export type ReadGcloud = (args: string[]) => Promise<Pick<RunResult, "stdout">>;

interface Args {
  command: string;
  days: number;
  who: boolean;
  staleMinutes: number;
  app?: string;
}

export const SESSION_GAP_MS = 30 * 60 * 1000;
const DAY_MS = 86400e3;

const age = (ms: number) => (ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : ms < 2 * DAY_MS ? `${(ms / 3600e3).toFixed(1)} h` : `${Math.floor(ms / DAY_MS)} d`);

/** The verdict and table for `last`. Pure. */
export function lastVisitReport(
  summary: AccessSummary | null,
  nowMs: number,
  { staleMinutes = 30, windowDays = 75 }: { staleMinutes?: number; windowDays?: number } = {},
): { ok: boolean; lines: string[] } {
  if (!summary) return { ok: false, lines: ["UNAVAILABLE: no summary in the bucket (collector never ran, or no read access)"] };
  const lines: string[] = [];
  const updated = Date.parse(summary.readThrough ?? "");
  const fresh = Number.isFinite(updated) && nowMs - updated <= staleMinutes * 60e3;
  lines.push(
    fresh
      ? `log OK: read through ${summary.readThrough} (${age(nowMs - updated)} ago)`
      : `UNAVAILABLE: the collector last read Envoy at ${summary.readThrough ?? "never"}${Number.isFinite(updated) ? ` (${age(nowMs - updated)} ago)` : ""}, more than ${staleMinutes} min`,
  );
  lines.push(`history since ${summary.historySince ?? "?"}`);
  const windowStart = nowMs - windowDays * DAY_MS;
  const gaps = (summary.gaps ?? []).filter((g) => Date.parse(g.to) >= windowStart);
  for (const g of gaps) lines.push(`gap ${g.from} .. ${g.to} (${age(Date.parse(g.to) - Date.parse(g.from))}): ${g.reason}`);
  if (!gaps.length) lines.push(`no gaps in the last ${windowDays} days`);
  const apps = Object.entries(summary.lastVisit ?? {}).sort(([, a], [, b]) => (a < b ? 1 : -1));
  if (!apps.length) lines.push("no visits recorded");
  for (const [app, time] of apps) lines.push(`${app.padEnd(22)} ${time}  ${age(nowMs - Date.parse(time))} ago`);
  return { ok: fresh, lines };
}

/**
 * Visits to an app: records of the app with a user, status below 400 and an HTML response,
 * one visit per user per 30 minutes without a request. Duplicates (same request_id) count once.
 */
export function visitsOf(records: AccessRecord[], app: string, sinceMs = 0): Visit[] {
  const seen = new Set<string>();
  // The first filter keeps only records whose user is a non-empty string.
  const pages = records
    .filter(
      (r) =>
        r.app === app &&
        typeof r.user === "string" &&
        r.user &&
        Number(r.status) < 400 &&
        String(r.content_type ?? "").startsWith("text/html") &&
        Date.parse(r.start_time) >= sinceMs,
    )
    .filter((r) => (r.request_id ? !seen.has(r.request_id) && seen.add(r.request_id) : true))
    .sort((a, b) => (a.start_time < b.start_time ? -1 : 1)) as (AccessRecord & { user: string })[];
  const last = new Map<string, number>();
  const visits: Visit[] = [];
  for (const r of pages) {
    const t = Date.parse(r.start_time);
    // No earlier request (undefined) compares false: a visit.
    if (!(last.get(r.user)! > t - SESSION_GAP_MS)) visits.push({ time: r.start_time, user: r.user });
    last.set(r.user, t);
  }
  return visits;
}

/** Record file names of the app on or after a day: records/<app>/<YYYY-MM-DD>/<name>.ndjson. */
export function recordFilesSince(urls: string[], app: string, sinceDay: string): string[] {
  const re = new RegExp(`^gs://[^/]+/records/${app}/(\\d{4}-\\d\\d-\\d\\d)/[^/]+\\.ndjson$`);
  return urls.filter((u) => (re.exec(u)?.[1] ?? "") >= sinceDay);
}

function parseArgs(argv: string[]): Args {
  const [command, ...rest] = argv;
  const opts: Args = { command, days: 30, who: false, staleMinutes: 30 };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--who") opts.who = true;
    else if (a === "--days") opts.days = Number(rest[++i]);
    else if (a === "--stale-minutes") opts.staleMinutes = Number(rest[++i]);
    else if (!opts.app && APP.test(a)) opts.app = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!["last", "visits"].includes(command) || (command === "visits" && !opts.app) || !(opts.days > 0)) {
    throw new Error("Usage: access-log.ts last [--stale-minutes 30] | visits <app> [--days 30] [--who]");
  }
  return opts;
}

export async function main(
  argv: string[],
  {
    config = loadConfig(),
    gcloud = gcloudFor(config),
    now = Date.now(),
    print = console.log,
  }: {
    /** The installation: its access log bucket and its project, for the runner too. Leaving it out is the configuration the loader finds. */
    config?: PlatformConfig;
    gcloud?: ReadGcloud;
    now?: number;
    print?: (line: string) => void;
  } = {},
): Promise<number> {
  // Cloud Storage only; on S3, one line before anything runs.
  requireCloudStorage(config, "access-log");
  const opts = parseArgs(argv);
  if (opts.command === "last") {
    let summary: AccessSummary | null = null;
    try {
      // A ReadGcloud throws on failure, so the store sees only successes and the error reaches the test below unchanged.
      const store = gcloudStore(async (args) => ({ stdout: (await gcloud(args)).stdout, stderr: "", code: 0 }));
      const read = await store.get(config.accessLog.bucket, "state/summary.json");
      summary = JSON.parse(read!.body.toString("utf8"));
    } catch (error) {
      if (!/not found|No URLs matched|404/i.test(error.message)) throw error;
    }
    const report = lastVisitReport(summary, now, { staleMinutes: opts.staleMinutes });
    report.lines.forEach((l) => print(l));
    return report.ok ? 0 : 1;
  }
  const sinceMs = now - opts.days * DAY_MS;
  let urls: string[] = [];
  try {
    urls = (await gcloud(["storage", "ls", `gs://${config.accessLog.bucket}/records/${opts.app}/**`])).stdout.split("\n").filter(Boolean);
  } catch (error) {
    if (!/One or more URLs matched no objects|not found/i.test(error.message)) throw error;
  }
  const files = recordFilesSince(urls, opts.app!, new Date(sinceMs).toISOString().slice(0, 10));
  const records: AccessRecord[] = [];
  for (let i = 0; i < files.length; i += 100) {
    const out = (await gcloud(["storage", "cat", ...files.slice(i, i + 100)])).stdout;
    for (const line of out.split("\n")) if (line.trim()) records.push(JSON.parse(line));
  }
  const names = new Map<string, string>();
  const who = (u: string) => (opts.who ? u : (names.get(u) ?? (names.set(u, `user-${names.size + 1}`), names.get(u))));
  const visits = visitsOf(records, opts.app!, sinceMs);
  for (const v of visits) print(`${v.time}  ${who(v.user)}`);
  print(`${visits.length} visits to ${opts.app} in ${opts.days} days (${records.length} records in ${files.length} files)`);
  return 0;
}

if (process.argv[1]?.endsWith("/access-log.ts")) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error) => {
      console.error(error.message);
      process.exitCode = 2;
    },
  );
}
