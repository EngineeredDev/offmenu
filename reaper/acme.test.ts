// Run: mise exec -- npx vitest run reaper/acme.test.ts
// The reaper on a second installation (examples/config/acme.json): the buckets, the cluster, the
// registry, the manifest repository and the first day of real actions are acme's, and everything the
// reaper writes or prints (report, records, warnings, commands) names none of the values that
// config/example-values.json lists for the default configuration (config/assumptions.ts). The same code
// is tested on the default configuration in the other test files of this folder.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll as after, test } from "vitest";

import { inventoryHits, OUTPUT_ROWS } from "../config/assumptions.ts";
import { loadConfig } from "../config/load.ts";
import { main as act } from "./act.ts";
import { realKubectl } from "./cluster.ts";
import { appsDir, fakeCluster, fakeGcloud } from "./testdata/fakes.ts";
import { registryOf } from "./lifecycle.ts";
import { main as report } from "./report.ts";
import { bucketsOf, readDeploys, storageApi } from "./sources.ts";
import type { FetchLike } from "./sources.ts";

const ACME = loadConfig({ path: fileURLToPath(new URL("../examples/config/acme.json", import.meta.url)) });
const BUCKETS = bucketsOf(ACME);
const OWNER = "lead@acme.example";
// After acme's reaper.realActionsFrom (2030-01-01), with 200 days of history.
const AT = Date.parse("2031-03-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const daysAgo = (d: number) => iso(AT - d * 86400e3);
const healthy = (lastVisit: Record<string, string> = {}) => ({
  v: 1,
  readThrough: iso(AT - 5 * 60e3),
  historySince: "2030-08-01T00:00:00.000Z",
  gaps: [],
  lastVisit,
});
const work = mkdtempSync(join(tmpdir(), "reaper-acme-"));
after(() => rmSync(work, { recursive: true, force: true }));

const namesNothing = (what: string, text: string) => assert.deepEqual(inventoryHits(text, OUTPUT_ROWS), [], `${what} names the default configuration`);
const world = (more: Parameters<typeof fakeGcloud>[0] = {}) => fakeGcloud({ buckets: BUCKETS, ...more });

async function run(argv: string[], deps: Parameters<typeof act>[1] & { now?: number }, main: typeof act | typeof report = act) {
  const lines: string[] = [];
  const code = await main(argv, {
    config: ACME,
    wait: async () => {},
    pollMs: 1000,
    timeoutMs: 60_000,
    print: (l: string) => lines.push(...String(l).split("\n")),
    ...deps,
  } as never);
  return { code, lines, text: lines.join("\n") };
}

test("the configuration's values: buckets, registry, publish command", () => {
  assert.deepEqual(BUCKETS, {
    accessLog: "offmenu-access-log-acme-offmenu",
    deployLog: "offmenu-deploy-log-acme-offmenu",
    manifests: "offmenu-manifests-acme-offmenu",
    static: "offmenu-static-acme-offmenu",
    sqliteBackup: "offmenu-sqlite-backups-acme-offmenu",
  });
  assert.deepEqual(registryOf(ACME.registry), { location: "europe-west1", repository: "offmenu" });
  assert.throws(() => registryOf("registry.example.com/team"), /is not an Artifact Registry repository/);
});

test("the daily report reads only the acme buckets and prints nothing of today's", async (t) => {
  const dir = appsDir(OWNER);
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = world({
    summary: healthy({ "throwaway-data": daysAgo(65), notes: daysAgo(1), manuals: daysAgo(1), "throwaway-gone": daysAgo(1), "throwaway-fake": daysAgo(1) }),
  });
  const r = await run(["--apps", dir, "--who"], { gcloud: fake.gcloud, now: AT }, report);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /throwaway-data\s.*warn-due/);
  assert.ok(fake.calls.every((c) => !c.includes("not-a-google-project")));
  assert.ok(fake.calls.some((c) => c.includes("offmenu-access-log-acme-offmenu")) && fake.calls.some((c) => c.includes("offmenu-manifests-acme-offmenu")));
  namesNothing("the report", r.text.replaceAll(OWNER, "<owner>"));
  const json = await run(["--apps", dir, "--json"], { gcloud: fake.gcloud, now: AT }, report);
  namesNothing("the JSON report", json.text);
});

test("the JSON API reader asks the acme buckets, and a token never leaves its header", async () => {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => ({ items: [] }), text: async () => "{}" };
  };
  const api = storageApi({ token: "t", fetchImpl });
  const result = await readDeploys({ gcloud: async () => assert.fail("no gcloud"), buckets: BUCKETS, api });
  assert.deepEqual(result, { ok: true, lastDeploy: {} });
  assert.deepEqual(
    urls.map((u) => new URL(u).pathname),
    ["/storage/v1/b/offmenu-deploy-log-acme-offmenu/o", "/storage/v1/b/offmenu-manifests-acme-offmenu/o"],
  );
});

test("no real action before acme's date; after it the daily step writes the warning into the acme bucket", async (t) => {
  const dir = appsDir(OWNER);
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const busy = { "throwaway-gone": daysAgo(1), "throwaway-fake": daysAgo(1), manuals: daysAgo(1), notes: daysAgo(1), "throwaway-data": daysAgo(65) };
  const early = Date.parse("2029-06-01T12:00:00.000Z");
  const fake = world({ summary: { ...healthy(busy), readThrough: iso(early - 60e3), historySince: "2029-01-01T00:00:00.000Z" } });
  const refused = await run(["--apps", dir, "--apply"], { gcloud: fake.gcloud, now: early });
  assert.equal(refused.code, 1);
  assert.match(refused.lines[0], /^NO ACTION for any app: no real action before 2030-01-01T00:00:00.000Z/);
  namesNothing("the refusal", refused.text);
  const written = world({ summary: healthy(busy) });
  const r = await run(["--apps", dir, "--apply"], { gcloud: written.gcloud, now: AT });
  assert.equal(r.code, 0, r.text);
  const w = written.record("warnings", "throwaway-data");
  assert.deepEqual([w.stage, w.reason, w.owner, w.idleDays], ["sleep", "idle", OWNER, 65]);
  assert.ok(written.calls.some((c) => c.includes("gs://offmenu-manifests-acme-offmenu/warnings/throwaway-data.json")));
  namesNothing("the daily step", r.text.replaceAll(OWNER, "<owner>"));
  namesNothing("the warning record", JSON.stringify({ ...w, owner: "<owner>" }));
  // The command the step prints to deliver a sleep record: the acme repository and branch.
  const asleep = world({
    summary: healthy({ ...busy, "throwaway-data": daysAgo(100) }),
    objects: {},
  });
  const slept = await run(["--apps", dir, "--apply"], { gcloud: asleep.gcloud, now: AT });
  assert.equal(slept.code, 0, slept.text);
  assert.match(slept.text, /gh workflow run 'manifest publish' --repo acme-tools\/manifests --ref main/);
  namesNothing("the sleep step", slept.text.replaceAll(OWNER, "<owner>"));
  assert.equal(asleep.record("sleep", "throwaway-data").reason, "idle");
});

test("archive, restore and delete of a throwaway app: acme's buckets, snapshot class, label, registry, kube context and publish command", async (t) => {
  const dir = appsDir(OWNER);
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const image = `${ACME.registry}/throwaway-data@sha256:${"a".repeat(64)}`;
  const ltx = `gs://${BUCKETS.sqliteBackup}/throwaway-data/app.db/ltx/0/0000000001.ltx`;
  const M = `gs://${BUCKETS.manifests}`;
  const fake = world({ summary: { ...healthy(), historySince: daysAgo(10) }, objects: { [`${M}/releases/throwaway-data.json`]: { image }, [ltx]: "x" } });
  const cluster = fakeCluster({ project: ACME.gcp!.project });
  fake.put(`${M}/sleep/throwaway-data.json`, { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 });
  const step = (flag: string, more: string[] = []) =>
    run(["--apps", dir, `--test-only-${flag}`, "throwaway-data", "--apply", ...more], { gcloud: fake.gcloud, kubectl: cluster.kubectl, now: AT });
  const all: string[] = [];
  const a = await step("archive");
  assert.equal(a.code, 3, a.text);
  assert.match(a.text, /gh workflow run 'manifest publish' --repo acme-tools\/manifests --ref main/);
  assert.match(a.text, /gs:\/\/offmenu-manifests-acme-offmenu\/archive\/throwaway-data\.json \(step A\)/);
  const dry = await run(["--apps", dir, "--test-only-archive", "throwaway-data"], { gcloud: fake.gcloud, kubectl: cluster.kubectl, now: AT });
  cluster.state.deployment = false;
  const b = await step("archive");
  assert.equal(b.code, 3, b.text);
  const snapshot = cluster.state.created.find((o) => o.kind === "VolumeSnapshot");
  assert.equal(snapshot.spec.volumeSnapshotClassName, "acme-archive");
  assert.equal(snapshot.metadata.labels["offmenu.acme.example/archive"], "true");
  const volume = fake.record("archive", "throwaway-data").volume;
  assert.equal(volume.snapshotHandle, `projects/acme-offmenu/global/snapshots/snapshot-${volume.snapshot}`);
  assert.match(volume.backupNewest, /^gs:\/\/offmenu-sqlite-backups-acme-offmenu\/throwaway-data\//);
  const restored = await step("restore");
  assert.equal(restored.code, 3, restored.text);
  assert.match(restored.text, /gh workflow run 'manifest publish' --repo acme-tools\/manifests --ref main/);
  cluster.state.deployment = false;
  assert.equal((await step("archive")).code, 3);
  assert.equal((await step("archive")).code, 3);
  assert.equal((await step("warn")).code, 3);
  const removed = await step("delete");
  assert.equal(removed.code, 3, removed.text);
  assert.ok(fake.calls.some((c) => c.startsWith("artifacts packages delete throwaway-data --repository=offmenu --location=europe-west1")));
  assert.match(removed.text, /kubectl --context acme-tools delete namespace throwaway-data/);
  assert.match(removed.text, /--apps <checkout of manifests>\/apps --bucket-releases --allow-prune/);
  assert.ok(![...fake.store.keys()].some((u) => u.startsWith(`gs://${BUCKETS.sqliteBackup}/throwaway-data/`)));
  assert.ok(fake.calls.every((c) => !c.includes("not-a-google-project")));
  all.push(a.text, dry.text, b.text, restored.text, removed.text, JSON.stringify([...fake.store].map(([url, o]) => [url, o.body])));
  namesNothing("the lifecycle output and records", all.join("\n").replaceAll(OWNER, "<owner>"));
});

test("kubectl is pinned to acme's context or one that contains acme's cluster name, and acme's kubeconfig", () => {
  assert.throws(() => realKubectl("offmenu", { config: ACME }), /refusing kube context offmenu: it must be acme-tools or contain "acme-tools"/);
  assert.doesNotThrow(() => realKubectl(ACME.cluster.context, { config: ACME }));
  assert.doesNotThrow(() => realKubectl("gke_acme-offmenu_europe-west1-b_acme-tools", { config: ACME }));
  assert.doesNotThrow(() => realKubectl(undefined, { config: ACME }));
  assert.throws(() => realKubectl("other", { config: loadConfig() }), /refusing kube context other: it must be offmenu or contain "offmenu"/);
  // A context equal to the configured one passes even when it does not contain the cluster name.
  const odd = { profile: "cloud" as const, cluster: { ...ACME.cluster, name: "acme-tools", context: "my-laptop-context" } };
  assert.doesNotThrow(() => realKubectl("my-laptop-context", { config: odd }));
});

test("the check can fail: the same flow on today's configuration prints today's values", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const today = loadConfig();
  const fake = fakeGcloud({ summary: { ...healthy(), historySince: daysAgo(10) } });
  fake.put(`gs://${today.manifests.bucket}/sleep/throwaway-data.json`, { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 });
  const r = await run(["--apps", dir, "--test-only-archive", "throwaway-data"], {
    gcloud: fake.gcloud,
    kubectl: fakeCluster().kubectl,
    now: AT,
    config: today,
  });
  assert.deepEqual(
    inventoryHits(r.text, OUTPUT_ROWS).map((row) => row.split(" ")[0]),
    ["A1", "B1"],
  );
});
