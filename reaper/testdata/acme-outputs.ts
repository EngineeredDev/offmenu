// What the reaper prints and writes for a made-up company's configuration (examples/config/acme.json),
// with the fake bucket world and fake cluster of fakes.ts and no gcloud or kubectl: the daily report,
// the JSON report, the refusal before the first day of real actions, the daily step (a warning record, a
// sleep record and its delivery command) and the archive, restore and delete steps with their records.
// For infra/scripts/oss-check.ts. reaper/acme.test.ts runs the same flows with assertions. Dev-only.
import { rmSync } from "node:fs";

import type { PlatformConfig } from "../../config/load.ts";
import { main as act } from "../act.ts";
import { main as report } from "../report.ts";
import { bucketsOf } from "../sources.ts";
import { appsDir, fakeCluster, fakeGcloud } from "./fakes.ts";

const OWNER = "lead@acme.example";

/** Output labels and their texts. The owner address is replaced by `<owner>` where the output is about the owner, as acme.test.ts does. */
export async function reaperOutputs(config: PlatformConfig): Promise<Record<string, string>> {
  const buckets = bucketsOf(config);
  // After the configuration's first day of real actions, with 200 days of history.
  const from = Date.parse(config.reaper.realActionsFrom);
  const AT = from + 425 * 86400e3;
  const iso = (ms: number) => new Date(ms).toISOString();
  const daysAgo = (d: number) => iso(AT - d * 86400e3);
  const healthy = (lastVisit: Record<string, string> = {}) => ({
    v: 1,
    readThrough: iso(AT - 5 * 60e3),
    historySince: iso(AT - 200 * 86400e3),
    gaps: [],
    lastVisit,
  });
  const world = (more: Parameters<typeof fakeGcloud>[0] = {}) => fakeGcloud({ buckets, ...more });
  const run = async (argv: string[], deps: object, main: typeof act | typeof report = act) => {
    const lines: string[] = [];
    const code = await main(argv, {
      config,
      wait: async () => {},
      pollMs: 1000,
      timeoutMs: 60_000,
      print: (l: string) => lines.push(...String(l).split("\n")),
      now: AT,
      ...deps,
    } as never);
    return { code, text: lines.join("\n") };
  };
  const hide = (text: string) => text.replaceAll(OWNER, "<owner>");
  const out: Record<string, string> = {};
  const dirs: string[] = [];
  const apps = () => {
    const dir = appsDir(OWNER);
    dirs.push(dir);
    return dir;
  };
  try {
    const busy = { "throwaway-gone": daysAgo(1), "throwaway-fake": daysAgo(1), "manuals": daysAgo(1), notes: daysAgo(1), "throwaway-data": daysAgo(65) };

    const reportWorld = world({ summary: healthy(busy) });
    out["the daily report"] = hide((await run(["--apps", apps(), "--who"], { gcloud: reportWorld.gcloud }, report)).text);
    out["the JSON report"] = (await run(["--apps", apps(), "--json"], { gcloud: reportWorld.gcloud }, report)).text;
    out["the report's gcloud calls"] = reportWorld.calls.join("\n");

    const early = from - 180 * 86400e3;
    const earlyWorld = world({ summary: { ...healthy(busy), readThrough: iso(early - 60e3), historySince: iso(early - 150 * 86400e3) } });
    out["the refusal before the first day of real actions"] = hide((await run(["--apps", apps(), "--apply"], { gcloud: earlyWorld.gcloud, now: early })).text);

    const warnWorld = world({ summary: healthy(busy) });
    out["the daily step"] = hide((await run(["--apps", apps(), "--apply"], { gcloud: warnWorld.gcloud })).text);
    out["the warning record"] = JSON.stringify({ ...warnWorld.record("warnings", "throwaway-data"), owner: "<owner>" });
    out["the daily step's gcloud calls"] = warnWorld.calls.join("\n");

    const sleepWorld = world({ summary: healthy({ ...busy, "throwaway-data": daysAgo(100) }), objects: {} });
    out["the sleep step"] = hide((await run(["--apps", apps(), "--apply"], { gcloud: sleepWorld.gcloud })).text);

    const image = `${config.registry}/throwaway-data@sha256:${"a".repeat(64)}`;
    const M = `gs://${buckets.manifests}`;
    const life = world({
      summary: { ...healthy(), historySince: daysAgo(10) },
      objects: { [`${M}/releases/throwaway-data.json`]: { image }, [`gs://${buckets.sqliteBackup}/throwaway-data/app.db/ltx/0/0000000001.ltx`]: "x" },
    });
    const cluster = fakeCluster({ project: config.gcp!.project });
    life.put(`${M}/sleep/throwaway-data.json`, { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 });
    const step = (flag: string) =>
      run(["--apps", apps(), `--test-only-${flag}`, "throwaway-data", "--apply"], { gcloud: life.gcloud, kubectl: cluster.kubectl });
    const lifecycle: string[] = [(await step("archive")).text];
    lifecycle.push((await run(["--apps", apps(), "--test-only-archive", "throwaway-data"], { gcloud: life.gcloud, kubectl: cluster.kubectl })).text);
    cluster.state.deployment = false;
    lifecycle.push((await step("archive")).text);
    lifecycle.push((await step("restore")).text);
    cluster.state.deployment = false;
    for (const flag of ["archive", "archive", "warn"]) await step(flag);
    lifecycle.push((await step("delete")).text);
    out["the archive, restore and delete steps"] = hide(lifecycle.join("\n"));
    out["the lifecycle records"] = hide(JSON.stringify([...life.store].map(([url, o]) => [url, o.body])));
    out["the lifecycle objects the cluster was given"] = JSON.stringify(cluster.state.created);
    out["the lifecycle's gcloud calls"] = life.calls.join("\n");
    out["the lifecycle's kubectl calls"] = cluster.calls.join("\n");
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
  return out;
}
