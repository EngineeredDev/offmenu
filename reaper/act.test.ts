import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { main } from "./act.ts";
import { ARCHIVE_PREFIX, DEPLOY_LOG_BUCKET, RELEASES_PREFIX, SLEEP_PREFIX, SUMMARY_URL, WARNINGS_PREFIX } from "./testdata/today.ts";
import type { ActDeps } from "./act.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";

/** What the fake gcloud serves, as JSON; `cpFails`: the error every `storage cp` fails with. */
interface FakeData {
  summary?: unknown;
  deployLog?: unknown[];
  releases?: unknown[];
  sleep?: Record<string, unknown>;
  warnings?: Record<string, unknown>;
  archives?: Record<string, unknown>;
  cpFails?: string | null;
}
/** Printed lines; the tests read the last one directly, so a run that printed nothing fails there. */
interface Lines extends Array<string> {
  at(index: number): string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "testdata");
const ME = "jane.doe@example.org";
const NOW = Date.parse("2026-11-12T16:40:00.000Z");

/** A fake gcloud: reads as report.test.ts, plus sleep/ and `storage cp` (recorded, never sent). */
function fakeGcloud({ summary, deployLog = [], releases = [], sleep = {}, warnings = {}, archives = {}, cpFails = null }: FakeData = {}) {
  const calls: string[] = [];
  const writes: { url: string; precondition: string; record: Record<string, unknown> }[] = [];
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  const gcloud: Gcloud = async (args) => {
    calls.push(args.join(" "));
    if (args[1] === "cat" && args[2] === SUMMARY_URL) return ok(JSON.stringify(summary));
    if (args[1] === "objects" && args[3] === `gs://${DEPLOY_LOG_BUCKET}/**`) return ok(JSON.stringify(deployLog));
    if (args[1] === "objects" && args[3] === `${RELEASES_PREFIX}*.json`) return ok(JSON.stringify(releases));
    if (args[1] === "objects" && args[3] === `${SLEEP_PREFIX}*`) {
      return ok(JSON.stringify(Object.keys(sleep).map((app) => ({ name: `sleep/${app}.json`, generation: "42" }))));
    }
    // warnings/ and archive/.
    for (const [prefix, records] of [
      [WARNINGS_PREFIX, warnings],
      [ARCHIVE_PREFIX, archives],
    ] as const) {
      const folder = prefix.split("/").at(-2);
      if (args[1] === "objects" && args[3] === `${prefix}*`)
        return ok(JSON.stringify(Object.keys(records).map((app) => ({ name: `${folder}/${app}.json`, generation: "7" }))));
      if (args[1] === "cat" && args[2].startsWith(prefix)) return ok(JSON.stringify(records[args[2].slice(prefix.length).split(".json#")[0]]));
    }
    if (args[1] === "cat" && args[2].startsWith(SLEEP_PREFIX)) return ok(JSON.stringify(sleep[args[2].slice(SLEEP_PREFIX.length).split(".json#")[0]]));
    if (args[1] === "cp") {
      if (cpFails) return { code: 1, stdout: "", stderr: cpFails };
      writes.push({ url: args[3], precondition: args[4], record: JSON.parse(readFileSync(args[2], "utf8")) });
      return ok("");
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { gcloud, calls, writes };
}

function apps() {
  const dir = mkdtempSync(join(tmpdir(), "reaper-act-"));
  const manifest = (name: string, type: string, extra: string) =>
    `name: ${name}\ndescription: Test app ${name}.\nowner: ${ME}\ntier: 0\nsource:\n  laptop: true\ntype: ${type}\naccess:\n  everyone: true\n${extra}`;
  writeFileSync(join(dir, "manuals.yaml"), manifest("manuals", "static", ""));
  writeFileSync(join(dir, "notes.yaml"), manifest("notes", "container", "port: 8080\ndatabase: sqlite\n"));
  writeFileSync(join(dir, "static-test.yaml"), manifest("static-test", "static", ""));
  writeFileSync(join(dir, "jobs.yaml"), manifest("jobs", "container", "kind: worker\n").replace("access:\n  everyone: true\n", ""));
  return dir;
}

// History began the day before, so every real run stops.
const liveSummary = {
  v: 1,
  readThrough: "2026-11-12T16:32:52.248Z",
  historySince: "2026-11-11T08:00:00.123456780Z",
  gaps: [],
  lastVisit: { manuals: "2026-11-12T14:00:00.000Z", "static-test": "2026-11-12T14:10:00.000Z" },
};
// The same with 200 days of history and notes idle for 80 days: a real run sleeps notes.
const longSummary = { ...liveSummary, historySince: "2026-04-01T00:00:00.000Z", lastVisit: { ...liveSummary.lastVisit, notes: "2026-08-24T12:00:00.000Z" } };

// Real writes are refused before 2027-01-25; these cases run on
// 2026-11-12, so they move that date (a dependency of main, not a flag). Its own test is below.
async function run(argv: string[], deps: ActDeps) {
  const lines = [] as string[] as Lines;
  const code = await main(argv, { now: NOW, realActionsFrom: "2026-01-01T00:00:00.000Z", ...deps, print: (l) => lines.push(...String(l).split("\n")) });
  return { code, lines, text: lines.join("\n") };
}

test("real run on today's data: the history safeguard stops it, nothing is written, exit 1", async (t) => {
  const dir = apps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({ summary: liveSummary });
  const { code, lines } = await run(["--apps", dir, "--apply"], { gcloud: fake.gcloud });
  assert.equal(code, 1);
  assert.match(lines[0], /^NO ACTION for any app: history shorter than the idle period/);
  assert.deepEqual(fake.writes, []);
  assert.ok(!fake.calls.some((c) => c.includes(" cp ")));
});

test("real run with enough history: dry run names the one app to sleep; --apply writes it create-only and says to publish", async (t) => {
  const dir = apps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const dry = fakeGcloud({ summary: longSummary });
  const shown = await run(["--apps", dir], { gcloud: dry.gcloud });
  assert.equal(shown.code, 0);
  assert.match(shown.text, /^OK: .* 1 app\(s\) to put to sleep/m);
  assert.match(
    shown.text,
    /would write gs:\/\/offmenu-manifests-not-a-google-project\/sleep\/notes\.json: \{"v":1,"asleepSince":"2026-11-12T16:40:00.000Z","reason":"idle","idleDays":80\}/,
  );
  assert.match(shown.text, /dry run: nothing written/);
  assert.deepEqual(dry.writes, []);

  const real = fakeGcloud({ summary: longSummary });
  const applied = await run(["--apps", dir, "--apply"], { gcloud: real.gcloud });
  assert.equal(applied.code, 0);
  assert.deepEqual(real.writes, [
    {
      url: "gs://offmenu-manifests-not-a-google-project/sleep/notes.json",
      precondition: "--if-generation-match=0",
      record: { v: 1, asleepSince: "2026-11-12T16:40:00.000Z", reason: "idle", idleDays: 80 },
    },
  ]);
  assert.match(applied.text, /gh workflow run 'manifest publish' --repo example-org\/offmenu-manifests --ref main/);
});

test("a real run never acts on an app already asleep, and re-sleeps a woken one at the generation it read", async (t) => {
  const dir = apps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const asleep = fakeGcloud({ summary: longSummary, sleep: { notes: { v: 1, asleepSince: "2026-11-01T00:00:00.000Z", reason: "idle", idleDays: 75 } } });
  const quiet = await run(["--apps", dir, "--apply"], { gcloud: asleep.gcloud });
  assert.equal(quiet.code, 0);
  assert.match(quiet.text, /nothing to put to sleep/);
  assert.deepEqual(asleep.writes, []);
  const woken = fakeGcloud({ summary: longSummary, sleep: { notes: { v: 1, asleepSince: "2026-07-01T00:00:00.000Z", reason: "idle", idleDays: 75 } } });
  await run(["--apps", dir, "--apply"], { gcloud: woken.gcloud });
  assert.equal(woken.writes[0].precondition, "--if-generation-match=42");
});

test("--test-only-sleep: banner first and last, every overridden safeguard named, only that app, exit 3 (never 0)", async (t) => {
  const dir = apps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const dry = fakeGcloud({ summary: liveSummary });
  const shown = await run(["--apps", dir, "--test-only-sleep", "static-test"], { gcloud: dry.gcloud });
  assert.equal(shown.code, 3);
  assert.match(shown.lines[0], /^TEST ONLY: --test-only-sleep overrides the reaper's data safeguards/);
  assert.match(shown.lines.at(-1), /^TEST ONLY: /);
  assert.match(
    shown.text,
    /overriding 2 safeguard\(s\) for static-test:\n {2}- history-short: .*\n {2}- idle: static-test is active, 0 d idle, not due to sleep/,
  );
  assert.match(shown.text, /would write .*sleep\/static-test\.json: \{"v":1,"asleepSince":"2026-11-12T16:40:00.000Z","reason":"test","idleDays":0\}/);
  assert.deepEqual(dry.writes, []);

  const real = fakeGcloud({ summary: liveSummary });
  const applied = await run(["--apps", dir, "--test-only-sleep", "static-test", "--apply"], { gcloud: real.gcloud });
  assert.equal(applied.code, 3);
  assert.deepEqual(
    real.writes.map((w) => [w.url, w.precondition, w.record.reason]),
    [["gs://offmenu-manifests-not-a-google-project/sleep/static-test.json", "--if-generation-match=0", "test"]],
  );
});

test("--test-only-sleep works even when the access log cannot be read, and refuses workers, unknown and already-asleep apps", async (t) => {
  const dir = apps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const broken = fakeGcloud({ summary: "not an object" });
  const forced = await run(["--apps", dir, "--test-only-sleep", "manuals"], { gcloud: broken.gcloud });
  assert.equal(forced.code, 3);
  assert.match(forced.text, /access-log-malformed/);
  for (const [app, code, pattern] of [
    ["jobs", 2, /only web apps sleep/],
    ["nope", 2, /no manifest for nope/],
  ] as const) {
    const r = await run(["--apps", dir, "--test-only-sleep", app], { gcloud: fakeGcloud({ summary: liveSummary }).gcloud });
    assert.equal(r.code, code, app);
    assert.match(r.text, pattern);
  }
  const already = fakeGcloud({ summary: liveSummary, sleep: { manuals: { v: 1, asleepSince: "2026-11-12T16:00:00.000Z", reason: "test", idleDays: 0 } } });
  const again = await run(["--apps", dir, "--test-only-sleep", "manuals", "--apply"], { gcloud: already.gcloud });
  assert.equal(again.code, 1);
  assert.match(again.text, /already asleep/);
  assert.deepEqual(already.writes, []);
});

test("arguments: --apply never with fixture data or another time; the test flag needs one app name", async (t) => {
  const dir = apps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { gcloud } = fakeGcloud({ summary: liveSummary });
  for (const argv of [
    ["--apps", dir, "--apply", "--now", "2027-03-01T00:00:00Z"],
    ["--apps", dir, "--apply", "--summary", join(FIXTURE, "summary.json")],
    ["--apps", dir, "--test-only-sleep"],
    ["--apps", dir, "--test-only-sleep", "Two Apps"],
    ["--apps", dir, "--force"],
    [],
  ]) {
    assert.equal((await run(argv, { gcloud })).code, 2, argv.join(" "));
  }
});

test("a failed write is exit 1 and the publish hint is not printed", async (t) => {
  const dir = apps();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({ summary: liveSummary, cpFails: "ERROR: HTTPError 412: Precondition Failed" });
  const r = await run(["--apps", dir, "--test-only-sleep", "static-test", "--apply"], { gcloud: fake.gcloud });
  assert.equal(r.code, 1);
  assert.match(r.text, /ERROR: static-test: .*412/);
  assert.ok(!r.text.includes("gh workflow run"));
});
