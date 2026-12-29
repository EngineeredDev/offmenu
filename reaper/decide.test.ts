import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import {
  DAY_MS,
  FINAL_NOTICE_DAYS,
  HISTORY_DAYS,
  MAX_GAP_MINUTES,
  WORKER_RENEWAL_DAYS,
  WORKER_WARN_DAYS,
  addMonths,
  circuitBreaker,
  decide,
  judgeApp,
} from "./decide.ts";
import type { ArchiveRecord, SleepRecord } from "../generator/records.ts";
import type { AppEvidence, AppJudgement, DecideApp, DecideInput, DecidedApp, Decision, DueWarning, NextAction, Schedule, WarningStage } from "./decide.ts";
import type { WarningRecord } from "./records.ts";
import type { AccessResult, DeploysResult, RecordsResult, SummaryData } from "./sources.ts";

// The tests read these fields without a null check: a missing one fails the test where it is read.
type Read<T> = T & { next: NextAction; schedule: Schedule; warning: DueWarning; note: string };

const NOW = Date.parse("2027-06-01T12:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();
const daysAgo = (d: number, extraMs = 0) => at(NOW - d * DAY_MS - extraMs);
const minAgo = (m: number) => at(NOW - m * 60e3);

function summary(overrides: Partial<SummaryData> = {}) {
  return {
    v: 1,
    readThrough: minAgo(5),
    historySince: daysAgo(200),
    gaps: [],
    lastVisit: {},
    ...overrides,
  };
}
const access = (overrides?: Partial<SummaryData>): AccessResult => ({ ok: true, summary: summary(overrides) });
const deploys = (lastDeploy: Record<string, string> = {}): DeploysResult => ({ ok: true, lastDeploy });
const web = (name: string): DecideApp => ({ name, kind: "web", owner: `${name}@example.com` });

// A healthy run with `apps` (names) whose last visits are given in days ago.
function run(
  visits: Record<string, number>,
  {
    apps = Object.keys(visits),
    deployTimes = {},
    ...rest
  }: { apps?: string[]; deployTimes?: Record<string, string> } & Partial<Omit<DecideInput, "apps">> = {},
) {
  const lastVisit = Object.fromEntries(
    Object.entries(visits)
      .filter(([, d]) => d !== null)
      .map(([a, d]) => [a, daysAgo(d)]),
  );
  return decide({ now: NOW, apps: apps.map(web), access: access({ lastVisit }), deploys: deploys(deployTimes), ...rest });
}
const byApp = (report: Decision) => Object.fromEntries(report.apps.map((a) => [a.app, a])) as Record<string, Read<DecidedApp>>;
const codes = (report: Decision) => report.stops.map((s) => s.code);

test("idle boundaries: 59 active, 60 warn, 74 warn, 75 sleep", () => {
  const filler = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`busy${i}`, 1]));
  const r = run({ a59: 59, a60: 60, a74: 74, a75: 75, ...filler });
  assert.deepEqual(r.stops, []);
  assert.equal(r.trustworthy, true);
  const a = byApp(r);
  assert.equal(a.a59.state, "active");
  assert.equal(a.a59.action, "none");
  assert.deepEqual(a.a59.next, { action: "warn", on: daysAgo(-1) });
  assert.equal(a.a60.state, "warn-due");
  assert.equal(a.a60.action, "warn");
  assert.deepEqual(a.a60.next, { action: "sleep", on: daysAgo(-15) });
  assert.equal(a.a74.state, "warn-due");
  assert.equal(a.a75.state, "sleep-due");
  assert.equal(a.a75.action, "sleep");
  assert.equal(a.a75.next.action, "archive");
  assert.equal(a.a75.next.on, at(addMonths(NOW, 6)));
});

test("a day counts only when complete: 59 days and 23 hours is still 59", () => {
  const app = judgeApp({ name: "x", lastVisit: daysAgo(59, 23 * 3600e3) }, NOW);
  assert.equal(app.idleDays, 59);
  assert.equal(app.state, "active");
  assert.equal(judgeApp({ name: "x", lastVisit: daysAgo(60) }, NOW).state, "warn-due");
});

test("last activity is the later of the last visit and the last deploy", () => {
  const visitLater = judgeApp({ name: "x", lastVisit: daysAgo(10), lastDeploy: daysAgo(90) }, NOW);
  assert.equal(visitLater.idleDays, 10);
  const deployLater = judgeApp({ name: "x", lastVisit: daysAgo(90), lastDeploy: daysAgo(3) }, NOW);
  assert.equal(deployLater.idleDays, 3);
  assert.equal(deployLater.lastActivity, daysAgo(3));
});

test("an app never visited and deployed long ago counts from its deploy", () => {
  const app = judgeApp({ name: "old", lastVisit: null, lastDeploy: daysAgo(120) }, NOW) as Read<AppJudgement>;
  assert.equal(app.idleDays, 120);
  assert.equal(app.state, "sleep-due");
  assert.equal(app.schedule.warnOn, daysAgo(60));
  assert.equal(app.schedule.sleepOn, daysAgo(45));
});

test("a brand-new app (deployed yesterday, no visit yet) is active", () => {
  const app = judgeApp({ name: "new", lastDeploy: daysAgo(1) }, NOW) as Read<AppJudgement>;
  assert.equal(app.state, "active");
  assert.equal(app.action, "none");
  assert.equal(app.next.on, daysAgo(-59));
});

test("an app with neither a visit nor a deploy gets no action", () => {
  const app = judgeApp({ name: "ghost" }, NOW);
  assert.equal(app.state, "no-activity");
  assert.equal(app.action, "none");
  assert.equal(app.next, null);
});

test("a worker is never put to sleep; with no renewal it is judged from its deploy and flagged when the renewal ran out", () => {
  const filler = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`busy${i}`, 1]));
  const r = decide({
    now: NOW,
    apps: [{ name: "job", kind: "worker", owner: "o@example.com" }, ...Object.keys(filler).map(web)],
    access: access({ lastVisit: Object.fromEntries(Object.entries(filler).map(([a, d]) => [a, daysAgo(d)])) }),
    deploys: deploys({ job: daysAgo(100) }),
  });
  const job = byApp(r).job;
  assert.equal(job.state, "renewal-expired");
  assert.equal(job.action, "warn");
  assert.deepEqual(job.warning, { stage: "expired", effectiveOn: at(addMonths(Date.parse(daysAgo(10)), 6)) });
  assert.equal(job.next.action, "archive");
  assert.equal(r.breaker.acting, 1);
  assert.deepEqual(r.stops, []);
});

test("20% circuit breaker: exactly 20% acts, just over stops everyone", () => {
  const exactly = run({ idle: 80, b: 1, c: 1, d: 1, e: 1 });
  assert.deepEqual(exactly.stops, []);
  assert.equal(exactly.breaker.share, 0.2);
  assert.equal(byApp(exactly).idle.action, "sleep");

  const over = run({ i1: 80, i2: 61, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1 });
  assert.equal(over.breaker.acting, 2);
  assert.ok(over.breaker.share > 0.2 && over.breaker.share < 0.23);
  assert.deepEqual(codes(over), ["too-many"]);
  assert.equal(over.trustworthy, false);
  for (const a of over.apps) assert.equal(a.action, "none");
  assert.equal(byApp(over).i1.wouldAct, "sleep");
  assert.equal(byApp(over).i2.wouldAct, "warn");
});

test("breaker with fewer than 5 apps: at most one app per run (4 apps: 1 runs, 2 stop)", () => {
  const one = run({ idle: 80, b: 1, c: 1, d: 1 });
  assert.deepEqual(one.stops, []);
  assert.equal(one.breaker.rule, "count");
  assert.equal(one.breaker.maxActing, 1);
  assert.equal(byApp(one).idle.action, "sleep");
  const two = run({ i1: 80, i2: 61, c: 1, d: 1 });
  assert.deepEqual(codes(two), ["too-many"]);
  assert.match(two.stops[0].message, /2 of 4 apps; with fewer than 5 apps at most 1/);
  for (const a of two.apps) assert.equal(a.action, "none");
  // A single app idle on its own is 100% of the set, and still acts: the 20% rule does not apply.
  const alone = run({ idle: 80 });
  assert.deepEqual(alone.stops, []);
  assert.equal(byApp(alone).idle.action, "sleep");
});

test("breaker from 5 apps: the 20% share (5 apps: 1 runs, 2 stop; exactly 20% of 10 and 15 runs, one more stops)", () => {
  const five = run({ idle: 80, b: 1, c: 1, d: 1, e: 1 });
  assert.equal(five.breaker.rule, "share");
  assert.deepEqual(five.stops, []);
  const fiveTwo = run({ i1: 80, i2: 61, c: 1, d: 1, e: 1 });
  assert.deepEqual(codes(fiveTwo), ["too-many"]);
  assert.match(fiveTwo.stops[0].message, /2 of 5 apps \(40%\), more than 20%/);
  for (const [total, acting, stopped] of [
    [10, 2, false],
    [10, 3, true],
    [15, 3, false],
    [15, 4, true],
    [5, 1, false],
  ] as const) {
    const b = circuitBreaker(acting, total);
    assert.equal(b.over, stopped, `${acting} of ${total}`);
    assert.equal(b.rule, "share");
  }
  assert.equal(circuitBreaker(1, 4).over, false);
  assert.equal(circuitBreaker(2, 4).over, true);
  assert.equal(circuitBreaker(0, 4).over, false);
});

test("heartbeat: 30 minutes old is fine, 31 is stale and stops everyone", () => {
  const filler = { b: 1, c: 1, d: 1, e: 1 };
  const ok = decide({
    now: NOW,
    apps: ["idle", ...Object.keys(filler)].map(web),
    access: access({ readThrough: minAgo(30), lastVisit: { idle: daysAgo(80) } }),
    deploys: deploys(Object.fromEntries(Object.keys(filler).map((a) => [a, daysAgo(1)]))),
  });
  assert.deepEqual(ok.stops, []);
  const stale = decide({
    now: NOW,
    apps: ["idle", ...Object.keys(filler)].map(web),
    access: access({ readThrough: minAgo(31), lastVisit: { idle: daysAgo(80) } }),
    deploys: deploys(Object.fromEntries(Object.keys(filler).map((a) => [a, daysAgo(1)]))),
  });
  assert.deepEqual(codes(stale), ["heartbeat-stale"]);
  assert.equal(byApp(stale).idle.action, "none");
  assert.equal(byApp(stale).idle.wouldAct, "sleep");
});

test("a future report time makes today's heartbeat stale", () => {
  const r = decide({ now: NOW, apps: [web("a")], access: access({ readThrough: at(NOW - 200 * DAY_MS) }), deploys: deploys({ a: daysAgo(300) }) });
  assert.ok(codes(r).includes("heartbeat-stale"));
});

test("the test-only heartbeat override is never trustworthy", () => {
  const r = decide({
    now: NOW,
    apps: [web("a")],
    access: access({ readThrough: daysAgo(100), lastVisit: { a: daysAgo(1) } }),
    deploys: deploys(),
    ignoreHeartbeat: true,
  });
  assert.deepEqual(r.stops, []);
  assert.equal(r.testOnly, true);
  assert.equal(r.trustworthy, false);
});

test("history shorter than the idle period stops everyone; exactly the period is enough", () => {
  const short = run({ a: 1 }, { access: access({ historySince: daysAgo(HISTORY_DAYS - 1), lastVisit: {} }) });
  assert.deepEqual(codes(short), ["history-short"]);
  const enough = run({ a: 1 }, { access: access({ historySince: daysAgo(HISTORY_DAYS), lastVisit: { a: daysAgo(1) } }) });
  assert.deepEqual(enough.stops, []);
});

test("gaps: one over the limit inside the period stops everyone; at the limit, or older, does not", () => {
  const gap = (fromDays: number, minutes: number) => ({ from: daysAgo(fromDays), to: at(NOW - fromDays * DAY_MS + minutes * 60e3), reason: "envoy pod gone" });
  const over = run({ a: 1 }, { access: access({ gaps: [gap(10, MAX_GAP_MINUTES + 1)], lastVisit: { a: daysAgo(1) } }) });
  assert.deepEqual(codes(over), ["gap"]);
  const atLimit = run({ a: 1 }, { access: access({ gaps: [gap(10, MAX_GAP_MINUTES)], lastVisit: { a: daysAgo(1) } }) });
  assert.deepEqual(atLimit.stops, []);
  const old = run({ a: 1 }, { access: access({ gaps: [gap(HISTORY_DAYS + 2, 600)], lastVisit: { a: daysAgo(1) } }) });
  assert.deepEqual(old.stops, []);
  const straddling = run({ a: 1 }, { access: access({ gaps: [gap(HISTORY_DAYS + 0.1, 600)], lastVisit: { a: daysAgo(1) } }) });
  assert.deepEqual(codes(straddling), ["gap"]);
});

test("the access log unreadable or malformed stops everyone", () => {
  const unreadable = decide({ now: NOW, apps: [web("a")], access: { ok: false, error: "403" }, deploys: deploys({ a: daysAgo(300) }) });
  assert.deepEqual(codes(unreadable), ["access-log-unavailable"]);
  assert.equal(byApp(unreadable).a.action, "none");
  for (const bad of [
    { v: 2 },
    { readThrough: "soon" },
    { historySince: null },
    { gaps: null },
    { gaps: [{ from: "x" }] },
    { lastVisit: [] },
    { lastVisit: { a: "yesterday" } },
  ]) {
    const r = decide({ now: NOW, apps: [web("a")], access: access(bad), deploys: deploys() });
    assert.deepEqual(codes(r), ["access-log-malformed"], JSON.stringify(bad));
  }
});

test("the deploy log unreadable stops everyone, even apps with recent visits", () => {
  const r = decide({
    now: NOW,
    apps: [web("a"), web("b")],
    access: access({ lastVisit: { a: daysAgo(1), b: daysAgo(100) } }),
    deploys: { ok: false, error: "403 Forbidden" },
  });
  assert.deepEqual(codes(r), ["deploy-log-unavailable"]);
  assert.match(r.stops[0].message, /403 Forbidden/);
  for (const a of r.apps) assert.equal(a.action, "none");
  assert.equal(byApp(r).b.lastDeploy, null);
});

test("data newer than the report time (a past --now) stops everyone", () => {
  const visits = decide({ now: NOW, apps: [web("a")], access: access({ readThrough: at(NOW + DAY_MS) }), deploys: deploys() });
  assert.deepEqual(codes(visits), ["data-newer-than-now"]);
  const deploy = decide({ now: NOW, apps: [web("a")], access: access(), deploys: deploys({ a: at(NOW + DAY_MS) }) });
  assert.deepEqual(codes(deploy), ["data-newer-than-now"]);
});

test("no apps at all is a stop, not a 0% run", () => {
  assert.deepEqual(codes(decide({ now: NOW, apps: [], access: access(), deploys: deploys() })), ["no-apps"]);
});

test("visits and deploys of apps without a manifest are ignored", () => {
  const r = decide({
    now: NOW,
    apps: [web("a")],
    access: access({ lastVisit: { a: daysAgo(1), gone: daysAgo(500) } }),
    deploys: deploys({ gone: daysAgo(500) }),
  });
  assert.deepEqual(
    r.apps.map((a) => a.app),
    ["a"],
  );
});

test("addMonths keeps the day or clamps to the month's end", () => {
  assert.equal(at(addMonths(Date.parse("2027-01-31T00:00:00Z"), 1)), "2027-02-28T00:00:00.000Z");
  assert.equal(at(addMonths(Date.parse("2027-08-15T10:00:00Z"), 6)), "2028-02-15T10:00:00.000Z");
  assert.equal(at(addMonths(Date.parse("2028-02-29T00:00:00Z"), 12)), "2029-02-28T00:00:00.000Z");
});

test("the schedule: warn at 60 days, sleep at 75, archive 6 months asleep, delete 12 months archived", () => {
  const last = Date.parse("2027-03-01T00:00:00Z");
  const app = judgeApp({ name: "x", lastVisit: at(last) }, Date.parse("2027-03-02T00:00:00Z"));
  assert.deepEqual(app.schedule, {
    warnOn: "2027-04-30T00:00:00.000Z",
    sleepOn: "2027-05-15T00:00:00.000Z",
    archiveOn: "2027-11-15T00:00:00.000Z",
    deleteOn: "2028-11-15T00:00:00.000Z",
  });
});

// ---- Sleep records ------------------------------------------------------------------

const asleep = (daysAgoSlept: number, reason: SleepRecord["reason"] = "idle"): SleepRecord => ({
  v: 1,
  asleepSince: daysAgo(daysAgoSlept),
  reason,
  idleDays: 80,
});

test("an app with a sleep record and no visit since is asleep: no action, archive 6 months after it slept", () => {
  const r = decide({
    now: NOW,
    apps: ["old", "b", "c", "d", "e"].map(web),
    access: access({ lastVisit: { old: daysAgo(100), b: daysAgo(1), c: daysAgo(1), d: daysAgo(1), e: daysAgo(1) } }),
    deploys: deploys({ old: daysAgo(10) }),
    sleeping: { ok: true, records: { old: asleep(20) } },
  });
  const old = byApp(r).old;
  assert.deepEqual(r.stops, []);
  assert.equal(old.state, "asleep");
  assert.equal(old.action, "none");
  assert.equal(old.next.action, "archive");
  assert.equal(old.next.on, at(addMonths(Date.parse(daysAgo(20)), 6)));
  assert.match(old.note, /^asleep since /);
  assert.equal(r.breaker.acting, 0, "an asleep app is not acted on again");
});

test("a visit after asleep-since means the app was woken: judged from that visit, so the next run does not sleep it", () => {
  const r = decide({
    now: NOW,
    apps: [web("w")],
    access: access({ lastVisit: { w: daysAgo(3) } }),
    deploys: deploys(),
    sleeping: { ok: true, records: { w: asleep(10, "test") } },
  });
  const w = byApp(r).w;
  assert.equal(w.state, "active");
  assert.equal(w.idleDays, 3);
  assert.equal(w.action, "none");
  assert.match(w.note, /woken by a visit/);
});

test("a deploy after asleep-since does not wake it (the controller wakes on visits only)", () => {
  const r = decide({
    now: NOW,
    apps: [web("x")],
    access: access({ lastVisit: { x: daysAgo(100) } }),
    deploys: deploys({ x: daysAgo(2) }),
    sleeping: { ok: true, records: { x: asleep(20) } },
  });
  assert.equal(byApp(r).x.state, "asleep");
});

test("unreadable sleep records stop the run; a record newer than the report time too", () => {
  const unreadable = decide({
    now: NOW,
    apps: [web("a")],
    access: access({ lastVisit: { a: daysAgo(100) } }),
    deploys: deploys(),
    sleeping: { ok: false, error: "403" },
  });
  assert.deepEqual(codes(unreadable), ["sleep-state-unavailable"]);
  assert.equal(byApp(unreadable).a.action, "none");
  const future = decide({ now: NOW, apps: [web("a")], access: access(), deploys: deploys(), sleeping: { ok: true, records: { a: asleep(-2) } } });
  assert.deepEqual(codes(future), ["data-newer-than-now"]);
});

// ---- Warnings, archive, delete, workers ---------------------------------------------

const warning = (stage: WarningStage, writtenDaysAgo: number): WarningRecord => ({
  v: 1,
  app: "x",
  stage,
  reason: "idle",
  writtenAt: daysAgo(writtenDaysAgo),
  owner: "o@example.com",
  coOwner: null,
  lastActivity: null,
  idleDays: null,
  effectiveOn: daysAgo(-10),
  message: "m",
});
const archived = (archivedDaysAgo: number, edit: Partial<ArchiveRecord> = {}): ArchiveRecord => {
  const text = "name: x\n";
  return {
    v: 1,
    app: "x",
    reason: "idle",
    archivedAt: daysAgo(archivedDaysAgo),
    kind: "web",
    type: "static",
    manifest: { sha256: createHash("sha256").update(text).digest("hex"), text },
    release: null,
    volume: null,
    restoredAt: null,
    deletedAt: null,
    ...edit,
  };
};
const ok = <R>(records: Record<string, R>): RecordsResult<R> => ({ ok: true, records });

test("the rule constants: worker warned on day 75 of 90, final notice 30 days, no real action before 2027-01-25", () => {
  assert.equal(WORKER_WARN_DAYS, 75);
  assert.equal(WORKER_RENEWAL_DAYS, 90);
  assert.equal(FINAL_NOTICE_DAYS, 30);
  assert.equal(loadConfig().reaper.realActionsFrom, "2027-01-25T00:00:00.000Z");
});

test("warn-due: a warning written after the last activity stands (no second action); an older one does not", () => {
  const fresh = judgeApp({ name: "x", lastVisit: daysAgo(65), warning: warning("sleep", 4) }, NOW) as Read<AppJudgement>;
  assert.equal(fresh.state, "warn-due");
  assert.equal(fresh.action, "none");
  assert.match(fresh.note, /warned on/);
  const stale = judgeApp({ name: "x", lastVisit: daysAgo(65), warning: warning("sleep", 70) }, NOW);
  assert.equal(stale.action, "warn");
  assert.deepEqual(stale.warning, { stage: "sleep", effectiveOn: daysAgo(-10) });
  const otherStage = judgeApp({ name: "x", lastVisit: daysAgo(65), warning: warning("delete", 4) }, NOW);
  assert.equal(otherStage.action, "warn");
});

test("asleep 6 months: archive-due (exactly on the day), before that asleep", () => {
  const sleptOn = addMonths(NOW, -6);
  const due = judgeApp({ name: "x", lastVisit: daysAgo(400), sleep: { v: 1, asleepSince: at(sleptOn), reason: "idle", idleDays: 80 } }, NOW);
  assert.equal(due.state, "archive-due");
  assert.equal(due.action, "archive");
  const early = judgeApp(
    { name: "x", lastVisit: daysAgo(400), sleep: { v: 1, asleepSince: at(sleptOn + 1000), reason: "idle", idleDays: 80 } },
    NOW,
  ) as Read<AppJudgement>;
  assert.equal(early.state, "asleep");
  assert.equal(early.next.action, "archive");
});

test("archived: final notice 30 days before the year is up, delete only 30 days after the notice, never earlier", () => {
  const archivedDaysAgo = Math.round((NOW - addMonths(NOW, -12)) / DAY_MS); // exactly one year
  const young = judgeApp({ name: "x", archive: archived(100) }, NOW) as Read<AppJudgement>;
  assert.equal(young.state, "archived");
  assert.equal(young.next.action, "final-notice");
  const noticeDue = judgeApp({ name: "x", archive: archived(archivedDaysAgo - 30) }, NOW) as Read<AppJudgement>;
  assert.equal(noticeDue.state, "final-notice-due");
  assert.equal(noticeDue.action, "final-notice");
  assert.equal(noticeDue.warning.stage, "delete");
  assert.equal(noticeDue.warning.effectiveOn, at(addMonths(Date.parse(daysAgo(archivedDaysAgo - 30)), 12)));
  // A year and more, but no notice yet: the notice now, the delete 30 days from now.
  const late = judgeApp({ name: "x", archive: archived(archivedDaysAgo + 100) }, NOW) as Read<AppJudgement>;
  assert.equal(late.action, "final-notice");
  assert.equal(late.next.on, daysAgo(-FINAL_NOTICE_DAYS));
  // Notice written 29 days ago, the year long past: still waiting.
  const waiting = judgeApp({ name: "x", archive: archived(archivedDaysAgo + 100), warning: warning("delete", 29) }, NOW) as Read<AppJudgement>;
  assert.equal(waiting.state, "archived");
  assert.equal(waiting.action, "none");
  assert.equal(waiting.next.action, "delete");
  const due = judgeApp({ name: "x", archive: archived(archivedDaysAgo + 100), warning: warning("delete", 30) }, NOW);
  assert.equal(due.state, "delete-due");
  assert.equal(due.action, "delete");
  // A notice older than the archive does not count.
  const before = judgeApp({ name: "x", archive: archived(archivedDaysAgo + 100), warning: warning("delete", archivedDaysAgo + 200) }, NOW);
  assert.equal(before.action, "final-notice");
  const deleted = judgeApp({ name: "x", archive: archived(500, { deletedAt: daysAgo(5) }) }, NOW);
  assert.equal(deleted.state, "deleted");
  assert.equal(deleted.action, "none");
});

test("archived apps are not woken by visits; a restore counts as activity and ends the sleep it came from", () => {
  const visited = judgeApp({ name: "x", lastVisit: daysAgo(1), archive: archived(10) }, NOW) as Read<AppJudgement>;
  assert.equal(visited.state, "archived");
  assert.match(visited.note, /visited while archived/);
  const restored = judgeApp(
    {
      name: "x",
      lastVisit: daysAgo(400),
      sleep: { v: 1, asleepSince: daysAgo(300), reason: "idle", idleDays: 80 },
      archive: archived(100, { restoredAt: daysAgo(2) }),
    },
    NOW,
  );
  assert.equal(restored.state, "active");
  assert.equal(restored.idleDays, 2);
  assert.equal(restored.asleepSince, null);
});

test("workers: renewal or deploy counts, warned on day 75, flagged when it ran out, archived 6 months later; a future renewal is not counted", () => {
  const w = (edit: Partial<AppEvidence>) => judgeApp({ name: "w", kind: "worker", ...edit }, NOW) as Read<AppJudgement>;
  const renewedOn = (d: number) => daysAgo(d).slice(0, 10);
  assert.equal(w({ renewedOn: renewedOn(10), lastDeploy: daysAgo(300) }).state, "active");
  assert.equal(w({ renewedOn: renewedOn(10) }).action, "none");
  assert.equal(w({ renewedOn: renewedOn(300), lastDeploy: daysAgo(10) }).state, "active", "a deploy renews too");
  const due = w({ renewedOn: renewedOn(80) });
  assert.equal(due.state, "renewal-due");
  assert.equal(due.action, "warn");
  assert.equal(due.warning.stage, "renewal");
  const warned = w({ renewedOn: renewedOn(80), warning: warning("renewal", 3) });
  assert.equal(warned.action, "none");
  const expired = w({ renewedOn: renewedOn(95) });
  assert.equal(expired.state, "renewal-expired");
  assert.equal(expired.action, "warn");
  assert.equal(expired.warning.stage, "expired");
  assert.equal(w({ renewedOn: renewedOn(95), warning: warning("expired", 2) }).action, "none");
  const old = w({ renewedOn: renewedOn(90 + 200) });
  assert.equal(old.state, "archive-due");
  assert.equal(old.action, "archive");
  const future = w({ renewedOn: daysAgo(-5).slice(0, 10), lastDeploy: daysAgo(300) });
  assert.equal(future.state, "renewal-invalid");
  assert.equal(future.action, "none");
  assert.equal(w({}).state, "no-activity");
  assert.equal(w({ lastVisit: daysAgo(1) }).state, "no-activity", "visits never count for a worker");
});

test("acceptance (worker): with renewal not flagged, without renewal flagged; the 20% limit counts warnings", () => {
  const filler = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`busy${i}`, 1]));
  const r = decide({
    now: NOW,
    apps: [
      { name: "renewed", kind: "worker", owner: "o@example.com", renewedOn: daysAgo(10).slice(0, 10) },
      { name: "lapsed", kind: "worker", owner: "o@example.com" },
      ...Object.keys(filler).map(web),
    ],
    access: access({ lastVisit: Object.fromEntries(Object.entries(filler).map(([a, d]) => [a, daysAgo(d)])) }),
    deploys: deploys({ renewed: daysAgo(200), lapsed: daysAgo(200) }),
  });
  assert.deepEqual(r.stops, []);
  assert.equal(byApp(r).renewed.action, "none");
  assert.equal(byApp(r).lapsed.action, "warn");
  assert.equal(r.breaker.acting, 1);
});

test("warnings or archive records unreadable stop every action; records after the report time too", () => {
  const base = { now: NOW, apps: [web("a")], access: access({ lastVisit: { a: daysAgo(100) } }), deploys: deploys() };
  assert.deepEqual(codes(decide({ ...base, warnings: { ok: false, error: "403" } })), ["warnings-unavailable"]);
  assert.deepEqual(codes(decide({ ...base, archives: { ok: false, error: "403" } })), ["archive-state-unavailable"]);
  assert.equal(byApp(decide({ ...base, archives: { ok: false, error: "403" } })).a.action, "none");
  assert.deepEqual(codes(decide({ ...base, warnings: ok({ a: { ...warning("sleep", -2), app: "a" } }) })), ["data-newer-than-now"]);
  assert.deepEqual(codes(decide({ ...base, archives: ok({ a: { ...archived(10), app: "a", restoredAt: daysAgo(-3) } }) })), ["data-newer-than-now"]);
});

test("acceptance (access log unavailable): nothing is due to act, whatever the records say", () => {
  const r = decide({
    now: NOW,
    apps: [web("a"), web("b")],
    access: { ok: false, error: "403" },
    deploys: deploys({ a: daysAgo(400) }),
    sleeping: ok({ b: { v: 1, asleepSince: daysAgo(300), reason: "idle", idleDays: 80 } }),
    archives: ok({}),
    warnings: ok({}),
  });
  assert.deepEqual(codes(r), ["access-log-unavailable"]);
  assert.ok(r.apps.every((a) => a.action === "none"));
  assert.equal(byApp(r).b.wouldAct, "archive");
});
