import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { main } from "./report.ts";
import { readDeploys } from "./sources.ts";
import { ARCHIVE_PREFIX, BUCKETS, DEPLOY_LOG_BUCKET, RELEASES_PREFIX, SLEEP_PREFIX, SUMMARY_URL, WARNINGS_PREFIX } from "./testdata/today.ts";
import type { Decision, Schedule } from "./decide.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import type { FetchLike } from "./sources.ts";

/** What the fake gcloud serves: a value to return as JSON, or an error string for the call to fail with. */
interface FakeData {
  summary?: unknown;
  deployLog?: unknown[] | string;
  releases?: unknown[] | string;
  sleep?: Record<string, unknown> | string;
  warnings?: Record<string, unknown> | string;
  archives?: Record<string, unknown> | string;
  account?: string;
}
/** The --json document as these tests read it; an app they look up must be there, or reading it fails the test. */
interface JsonDoc {
  trustworthy: boolean;
  stops: unknown[];
  apps: { find(match: (a: { app: string }) => boolean): { action: string; owner: string; schedule: Schedule } };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "testdata");
const APPS = join(FIXTURE, "apps");
const ME = "jane.doe@example.org";

/**
 * A fake gcloud with the shapes the real one returns. `summary`: object, or an error string;
 * `deployLog` / `releases`: lists for `objects list`, or an error string.
 */
function fakeGcloud({ summary, deployLog = [], releases = [], sleep = {}, warnings = {}, archives = {}, account = ME }: FakeData = {}) {
  const calls: string[] = [];
  const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
  const gcloud: Gcloud = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "config") return { code: 0, stdout: `${account}\n`, stderr: "" };
    if (args[0] === "storage" && args[1] === "cat" && args[2] === SUMMARY_URL) {
      return typeof summary === "string" ? fail(summary) : { code: 0, stdout: JSON.stringify(summary), stderr: "" };
    }
    if (args[0] === "storage" && args[1] === "objects" && args[3] === `gs://${DEPLOY_LOG_BUCKET}/**`) {
      return typeof deployLog === "string" ? fail(deployLog) : { code: 0, stdout: JSON.stringify(deployLog), stderr: "" };
    }
    if (args[0] === "storage" && args[1] === "objects" && args[3] === `${RELEASES_PREFIX}*.json`) {
      return typeof releases === "string" ? fail(releases) : { code: 0, stdout: JSON.stringify(releases), stderr: "" };
    }
    // warnings/ and archive/ (empty unless given).
    for (const [prefix, records] of [
      [WARNINGS_PREFIX, warnings],
      [ARCHIVE_PREFIX, archives],
    ] as const) {
      const folder = prefix.split("/").at(-2);
      if (args[0] === "storage" && args[1] === "objects" && args[3] === `${prefix}*`) {
        if (typeof records === "string") return fail(records);
        return {
          code: 0,
          stdout: JSON.stringify(Object.keys(records).map((app, i) => ({ name: `${folder}/${app}.json`, generation: String(200 + i) }))),
          stderr: "",
        };
      }
      if (args[0] === "storage" && args[1] === "cat" && args[2].startsWith(prefix)) {
        return { code: 0, stdout: JSON.stringify((records as Record<string, unknown>)[args[2].slice(prefix.length).split(".json#")[0]]), stderr: "" };
      }
    }
    if (args[0] === "storage" && args[1] === "objects" && args[3] === `${SLEEP_PREFIX}*`) {
      if (typeof sleep === "string") return fail(sleep);
      return { code: 0, stdout: JSON.stringify(Object.keys(sleep).map((app, i) => ({ name: `sleep/${app}.json`, generation: String(100 + i) }))), stderr: "" };
    }
    if (args[0] === "storage" && args[1] === "cat" && args[2].startsWith(SLEEP_PREFIX)) {
      const app = args[2].slice(SLEEP_PREFIX.length).split(".json#")[0];
      return { code: 0, stdout: JSON.stringify((sleep as Record<string, unknown>)[app]), stderr: "" };
    }
    throw new Error(`unexpected gcloud call: ${args.join(" ")}`);
  };
  return { gcloud, calls };
}

// What buckets of a young installation hold: history began the day before.
const LIVE_NOW = Date.parse("2026-11-12T16:40:00.000Z");
const liveSummary = {
  v: 1,
  readThrough: "2026-11-12T16:32:52.248Z",
  historySince: "2026-11-11T08:00:00.123456780Z",
  gaps: [],
  lastVisit: { manuals: "2026-11-12T14:00:00.000Z", "static-test": "2026-11-12T14:10:00.000Z" },
  cursors: { "uid-1": { pod: "envoy-offmenu-x" } },
};
const liveDeployLog = [
  { name: "manuals/20261112T130000Z-aaaaaaaaaaaa.json", creation_time: "2026-11-12T13:00:07+0000" },
  { name: "static-test/20261112T131000Z-bbbbbbbbbbbb.json", creation_time: "2026-11-12T13:10:07+0000" },
];
const liveReleases = [{ name: "releases/notes.json", update_time: "2026-11-12T00:37:35+0000" }];

function liveApps() {
  const dir = mkdtempSync(join(tmpdir(), "reaper-apps-"));
  const manifest = (name: string, type: string, extra: string) =>
    `name: ${name}\ndescription: Test app ${name}.\nowner: ${ME}\ntier: 0\nsource:\n  laptop: true\ntype: ${type}\naccess:\n  everyone: true\n${extra}`;
  writeFileSync(join(dir, "manuals.yaml"), manifest("manuals", "static", ""));
  writeFileSync(join(dir, "notes.yaml"), manifest("notes", "container", "port: 8080\ndatabase: sqlite\n"));
  writeFileSync(join(dir, "static-test.yaml"), manifest("static-test", "static", ""));
  return dir;
}

async function capture(argv: string[], deps: Parameters<typeof main>[1]) {
  const lines: string[] = [];
  const code = await main(argv, { ...deps, print: (l) => lines.push(...String(l).split("\n")) });
  return { code, lines, text: lines.join("\n") };
}

test("one day of history: no action for anyone, history shorter than the idle period, exit 1", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { gcloud, calls } = fakeGcloud({ summary: liveSummary, deployLog: liveDeployLog, releases: liveReleases });
  const { code, lines } = await capture(["--apps", dir], { gcloud, now: LIVE_NOW });
  assert.equal(code, 1);
  assert.match(lines[0], /^NO ACTION for any app: history shorter than the idle period/);
  const notes = lines.find((l) => l.startsWith("notes ")) as string;
  assert.match(notes, /never\s+2026-11-12\s+0 d\s+active\s+none\s+warn 2027-01-11/);
  assert.ok(
    calls.every((c) => !c.includes("records/")),
    "the reaper never reads raw visit records",
  );
});

test("the fixture of 10 apps on 2027-06-01: trustworthy, exactly 20% acting, exit 0", async () => {
  const { gcloud } = fakeGcloud();
  const { code, lines, text } = await capture(
    ["--apps", APPS, "--summary", join(FIXTURE, "summary.json"), "--deploys", join(FIXTURE, "deploys.json"), "--now", "2027-06-01T12:00:00Z"],
    { gcloud, now: Date.parse("2026-11-12T00:00:00Z") },
  );
  assert.equal(code, 0);
  assert.match(lines[0], /^OK: /);
  assert.match(text, /would act on 2 of 10 apps \(20%; limit 20%\)/);
  const row = (app: string) => lines.find((l) => l.startsWith(`${app} `)) as string;
  assert.match(row("wiki"), /^wiki\s+you\s+web/);
  assert.match(row("dash"), /another owner.*62 d\s+warn-due\s+warn\s+sleep 2027-06-14/);
  assert.match(row("old-tool"), /never\s+2027-02-01\s+120 d\s+sleep-due\s+sleep\s+archive 2027-12-01/);
  assert.match(row("fresh"), /never\s+2027-05-31\s+0 d\s+active\s+none\s+warn 2027-07-30/);
  assert.match(row("nightly"), /worker\s+never\s+2026-11-20\s+31 d\s+worker: renewed until 2027-07-30\s+none\s+warn 2027-07-15$/);
  assert.match(row("ghost"), /no visit or deploy recorded\s+none/);
  assert.ok(!/@/.test(text), "no address without --who");
  assert.ok(!text.includes("removed-app"));
});

test("--who shows owner addresses; the summary never holds visitor names to show", async () => {
  const { gcloud, calls } = fakeGcloud();
  const { text } = await capture(
    ["--apps", APPS, "--summary", join(FIXTURE, "summary.json"), "--deploys", join(FIXTURE, "deploys.json"), "--now", "2027-06-01T12:00:00Z", "--who"],
    { gcloud },
  );
  assert.match(text, /^wiki\s+jane\.doe@example\.org/m);
  assert.ok(!calls.some((c) => c.startsWith("config")), "--who does not ask gcloud for the account");
});

test("--json: the same report as data, owners as labels", async () => {
  const { gcloud } = fakeGcloud();
  const { code, text } = await capture(
    ["--apps", APPS, "--summary", join(FIXTURE, "summary.json"), "--deploys", join(FIXTURE, "deploys.json"), "--now", "2027-06-01T12:00:00Z", "--json"],
    { gcloud },
  );
  assert.equal(code, 0);
  const doc: JsonDoc = JSON.parse(text);
  assert.equal(doc.trustworthy, true);
  assert.deepEqual(doc.stops, []);
  const old = doc.apps.find((a) => a.app === "old-tool");
  assert.equal(old.action, "sleep");
  assert.equal(old.owner, "another owner");
  assert.equal(old.schedule.sleepOn, "2027-04-17T09:00:00.000Z");
  assert.equal(doc.apps.find((a) => a.app === "wiki").owner, "you");
  assert.ok(!text.includes("@"));
});

test("a far-future --now refuses on today's heartbeat; the test-only override shows the table and exits 3", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const deps = { gcloud: fakeGcloud({ summary: liveSummary, deployLog: liveDeployLog, releases: liveReleases }).gcloud, now: LIVE_NOW };
  const refused = await capture(["--apps", dir, "--now", "2027-06-01T12:00:00Z"], deps);
  assert.equal(refused.code, 1);
  assert.match(refused.lines[0], /^NO ACTION for any app: the access log heartbeat is stale/);

  const demo = await capture(["--apps", dir, "--now", "2027-06-01T12:00:00Z", "--test-only-ignore-heartbeat"], deps);
  // Every app is past day 75, so 3 of 3 would act: the breaker still stops the run.
  assert.equal(demo.code, 1);
  assert.match(demo.lines[0], /^NO ACTION for any app: a run would act on 3 of 3 apps; with fewer than 5 apps at most 1 app may be acted on per run/);
  assert.match(demo.text, /would act on 3 of 3 apps \(limit 1 app per run while there are fewer than 5 apps\)/);
  assert.match(demo.text, /TEST ONLY/);
  assert.match(demo.text, /sleep-due\s+none \(would sleep\)/);

  const quiet = await capture(["--apps", dir, "--now", "2027-01-30T12:00:00Z", "--test-only-ignore-heartbeat"], deps);
  assert.equal(quiet.code, 1, "79 days: still every app, still the breaker");
});

test("the test-only override alone exits 3, never 0", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const summary = {
    ...liveSummary,
    historySince: "2026-01-01T00:00:00Z",
    lastVisit: { manuals: "2027-05-30T00:00:00Z", notes: "2027-05-30T00:00:00Z", "static-test": "2027-05-30T00:00:00Z" },
  };
  const { gcloud } = fakeGcloud({ summary, deployLog: liveDeployLog, releases: liveReleases });
  const { code, lines } = await capture(["--apps", dir, "--now", "2027-06-01T12:00:00Z", "--test-only-ignore-heartbeat"], { gcloud, now: LIVE_NOW });
  assert.equal(code, 3);
  assert.match(lines[0], /^TEST ONLY: /);
});

test("the deploy log unreadable: no action for anyone, exit 1", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { gcloud } = fakeGcloud({
    summary: liveSummary,
    deployLog: "ERROR: (gcloud.storage.objects.list) HTTPError 403: caller does not have storage.objects.list access",
  });
  const { code, lines, text } = await capture(["--apps", dir], { gcloud, now: LIVE_NOW });
  assert.equal(code, 1);
  assert.match(lines[0], /^NO ACTION for any app: /);
  assert.match(text, /the deploy records could not be read \(.*403/);
});

test("the release records unreadable count as the deploy log unreadable", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { gcloud } = fakeGcloud({ summary: liveSummary, deployLog: liveDeployLog, releases: "ERROR: HTTPError 403" });
  const { code, text } = await capture(["--apps", dir], { gcloud, now: LIVE_NOW });
  assert.equal(code, 1);
  assert.match(text, /^NO ACTION for any app: the deploy records could not be read/);
});

test("no summary in the bucket: no action for anyone, exit 1", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { gcloud } = fakeGcloud({ summary: "ERROR: (gcloud.storage.cat) The following URLs matched no objects or files" });
  const { code, lines } = await capture(["--apps", dir], { gcloud, now: LIVE_NOW });
  assert.equal(code, 1);
  assert.match(lines[0], /^NO ACTION for any app: the access log summary could not be read/);
});

test("bad arguments and invalid manifests exit 2", async (t) => {
  const { gcloud } = fakeGcloud();
  assert.equal((await capture([], { gcloud })).code, 2);
  assert.equal((await capture(["--apps", APPS, "--now", "tomorrow"], { gcloud })).code, 2);
  assert.equal((await capture(["--apps", APPS, "--force"], { gcloud })).code, 2);
  const dir = mkdtempSync(join(tmpdir(), "reaper-bad-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "x.yaml"), "name: x\n");
  const bad = await capture(["--apps", dir], { gcloud });
  assert.equal(bad.code, 2);
  assert.match(bad.lines[0], /^ERROR: the manifests .* are not all valid/);
});

test("readDeploys: Cloud Storage's times, newest per app across the deploy log and release records", async () => {
  const { gcloud } = fakeGcloud({
    deployLog: [
      ...liveDeployLog,
      { name: "static-test/20261112T150946Z-cccccccccccc.json", creation_time: "2026-11-12T15:10:04+0000" },
      { name: "Bad Name/x.json", creation_time: "2026-11-12T15:10:04+0000" },
    ],
    releases: [
      ...liveReleases,
      { name: "releases/manuals.json", update_time: "2026-11-11T23:50:13+0000" },
      { name: "releases/manuals.json", update_time: "2026-11-12T00:02:30+0000" },
    ],
  });
  const result = await readDeploys({ gcloud, buckets: BUCKETS });
  assert.deepEqual(result, {
    ok: true,
    lastDeploy: {
      manuals: "2026-11-12T13:00:07.000Z",
      "static-test": "2026-11-12T15:10:04.000Z",
      notes: "2026-11-12T00:37:35.000Z",
    },
  });
});

test("readDeploys: an empty folder is no deploys; a missing bucket is unreadable", async () => {
  const empty = await readDeploys({
    gcloud: fakeGcloud({ deployLog: "ERROR: The following URLs matched no objects or files", releases: [] }).gcloud,
    buckets: BUCKETS,
  });
  assert.deepEqual(empty, { ok: true, lastDeploy: {} });
  const missing = await readDeploys({
    gcloud: fakeGcloud({ deployLog: `ERROR: (gcloud.storage.objects.list) gs://${DEPLOY_LOG_BUCKET} not found: 404.` }).gcloud,
    buckets: BUCKETS,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not found: 404/);
});

// ---- The scheduled report (--api) and sleep records -----------------------------------

/** A fake Cloud Storage JSON API: `objects` maps "bucket/name" to { body, timeCreated, updated }. */
function fakeApi(objects: Record<string, { body: string; timeCreated?: string; updated?: string }>, { denied = [] }: { denied?: string[] } = {}) {
  const requests: URL[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    requests.push(u);
    if (init.headers.authorization !== "Bearer t0k3n") return new Response("{}", { status: 401 });
    const parts = u.pathname.split("/");
    const bucket = parts[4];
    const name = parts[6];
    if (denied.includes(bucket)) return new Response(JSON.stringify({ error: { message: "denied" } }), { status: 403 });
    if (name === undefined) {
      const prefix = u.searchParams.get("prefix");
      const items = Object.entries(objects)
        .filter(([k]) => k.startsWith(`${bucket}/${prefix}`))
        .map(([k, o]) => ({ name: k.slice(bucket.length + 1), generation: "7", timeCreated: o.timeCreated, updated: o.updated }));
      return Response.json({ items });
    }
    const o = objects[`${bucket}/${decodeURIComponent(name)}`];
    return o ? new Response(o.body) : new Response("{}", { status: 404 });
  };
  return { fetchImpl, requests };
}
const tokenGcloud: Gcloud = async (args) => {
  if (args[0] === "auth") return { code: 0, stdout: "t0k3n\n", stderr: "" };
  throw new Error(`unexpected gcloud ${args.join(" ")}`);
};

test("--api: reads only the summary, the deploy log listing, the release listing, sleep/, warnings/ and archive/; history-short exits 0 with a notice", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const stepFile = join(dir, "..", `step-${process.pid}.md`);
  t.onTestFinished(() => rmSync(stepFile, { force: true }));
  const api = fakeApi({
    "offmenu-access-log-not-a-google-project/state/summary.json": { body: JSON.stringify(liveSummary) },
    "offmenu-deploy-log-not-a-google-project/manuals/20261112T130000Z-aaaaaaaaaaaa.json": {
      body: '{"deployer":"x@example.com"}',
      timeCreated: "2026-11-12T13:00:07.000Z",
    },
    "offmenu-manifests-not-a-google-project/releases/notes.json": { body: "{}", updated: "2026-11-12T00:37:35.000Z" },
    "offmenu-manifests-not-a-google-project/sleep/static-test.json": {
      body: JSON.stringify({ v: 1, asleepSince: "2026-11-12T16:00:00.000Z", reason: "test", idleDays: null }),
    },
  });
  const { code, lines, text } = await capture(["--apps", dir, "--api", "--step-summary", stepFile], {
    gcloud: tokenGcloud,
    now: LIVE_NOW,
    fetchImpl: api.fetchImpl,
  });
  assert.equal(code, 0);
  assert.match(lines[0], /^NO ACTION for any app: history shorter/);
  assert.match(text, /::notice title=reaper::no action: the access log history is still shorter/);
  assert.match(text, /^static-test .*asleep since 2026-11-12 \(test\)\s+none\s+archive 2027-05-12$/m);
  assert.match(text, /^manuals .*2026-11-12\s+2026-11-12/m);
  // Only these reads; never a record's content in the deploy log (deployer addresses).
  const reads = api.requests.map(
    (u) => `${u.pathname.split("/")[4]} ${decodeURIComponent(u.pathname.split("/")[6] ?? `list:${u.searchParams.get("prefix")}`)}`,
  );
  assert.deepEqual(reads.sort(), [
    "offmenu-access-log-not-a-google-project state/summary.json",
    "offmenu-deploy-log-not-a-google-project list:",
    "offmenu-manifests-not-a-google-project list:archive/",
    "offmenu-manifests-not-a-google-project list:releases/",
    "offmenu-manifests-not-a-google-project list:sleep/",
    "offmenu-manifests-not-a-google-project list:warnings/",
    "offmenu-manifests-not-a-google-project sleep/static-test.json",
  ]);
  assert.ok(!text.includes("@"), "no address in the scheduled report");
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync(stepFile, "utf8"), /### Reaper report\n\nno action: history still shorter than the idle period \(expected\)/);
});

test("--api: any other stop fails the run with an error annotation (the alert)", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const api = fakeApi(
    { "offmenu-access-log-not-a-google-project/state/summary.json": { body: JSON.stringify(liveSummary) } },
    { denied: ["offmenu-deploy-log-not-a-google-project"] },
  );
  const { code, text } = await capture(["--apps", dir, "--api"], { gcloud: tokenGcloud, now: LIVE_NOW, fetchImpl: api.fetchImpl });
  assert.equal(code, 1);
  assert.match(text, /::error title=reaper stopped::the deploy records could not be read \(list gs:\/\/offmenu-deploy-log-not-a-google-project\/: 403/);
  const noToken = await capture(["--apps", dir, "--api"], {
    gcloud: async () => ({ code: 1, stdout: "", stderr: "no creds" }),
    now: LIVE_NOW,
    fetchImpl: api.fetchImpl,
  });
  assert.equal(noToken.code, 1);
});

test("sleep records unreadable (laptop): no action for anyone, exit 1", async (t) => {
  const dir = liveApps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { gcloud } = fakeGcloud({
    summary: liveSummary,
    deployLog: liveDeployLog,
    releases: liveReleases,
    sleep: "ERROR: HTTPError 403: no storage.objects.list",
  });
  const { code, text } = await capture(["--apps", dir], { gcloud, now: LIVE_NOW });
  assert.equal(code, 1);
  assert.match(text, /the sleep records could not be read/);
});

// Apps on a retired service major are listed (manifest/services.json).
test("the report lists the apps that run a retired service major; none while nothing is retired", async () => {
  const { CATALOG } = await import("../manifest/services.ts");
  const { formatReport, jsonReport, retiredOf } = await import("./report.ts");
  const app = (name: string, services: Record<string, number>) => ({ name, manifest: { name, services } });
  const apps = [app("old-db", { postgres: 17, redis: 8 }), app("new-db", { postgres: 18 }), { name: "plain", manifest: { name: "plain" } }];
  assert.deepEqual(retiredOf(apps), []);
  const entry = CATALOG.services.postgres.majors["17"];
  entry.retired = true;
  try {
    const retired = retiredOf(apps);
    assert.deepEqual(retired, [{ app: "old-db", service: "postgres", major: 17, supported: [18] }]);
    // Only the fields formatReport and jsonReport read for this case.
    const empty = {
      now: "2027-03-01T00:00:00.000Z",
      stops: [],
      apps: [],
      breaker: { rule: "count", acting: 0, total: 0, maxActing: 1 },
    } as unknown as Decision;
    const lines = formatReport(empty, { retired });
    assert.deepEqual(lines.slice(-2), [
      "on a retired service major (they keep running; the owner moves up with a manifest change):",
      "  old-db: postgres 17 (supported: 18)",
    ]);
    assert.deepEqual(jsonReport(empty, { retired }).retiredServices, retired);
  } finally {
    entry.retired = false;
  }
});
