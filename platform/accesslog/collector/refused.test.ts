// Run: mise exec -- npx vitest run platform/accesslog/collector/refused.test.ts
// The collector's count of refused requests per app and day, in state/summary.json. It is a
// count: no user, address or path. An older summary loads and starts counting; the readers of the summary (the portal's
// check, the reaper's read) take the new field without change.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { checkSummary } from "../../../portal/portal.ts";
import { readSummary } from "../../../reaper/sources.ts";
import { Collector, isRefusal, newSummary, pruneRefused, REFUSED_DAYS } from "./collector.ts";
import type { Pod } from "./collector.ts";

const ROUTE = (app: string) => `httproute/${app}/${app}/rule/0/match/0/${app}_offmenu_int`;
const line = (app: string, t: string, fields: Record<string, unknown>) =>
  JSON.stringify({ log_type: "offmenu-access", start_time: t, route: ROUTE(app), method: "GET", path: "/", status: 200, request_id: `${app}-${t}`, ...fields });

/** Envoy's answers for a JWT refusal and an RBAC refusal, as Envoy words them. */
const JWT = { status: 401, status_details: "jwt_authn_access_denied{Jwt_is_missing}" };
const RBAC = { status: 403, status_details: "rbac_access_denied_matched_policy[none]" };
const UPSTREAM_403 = { status: 403, status_details: "via_upstream" };

function fake(lines: [string, string][]) {
  const pod: Pod = {
    metadata: { name: "envoy-x", uid: "uid-1" },
    status: { containerStatuses: [{ name: "envoy", restartCount: 0, state: { running: { startedAt: "2026-12-03T08:00:00Z" } } }] },
  };
  const kube = {
    listPods: async () => [pod],
    readLog: async (_pod: Pod, { sinceTime }: { sinceTime?: string }) =>
      lines
        .filter(([ts]) => !sinceTime || ts >= `${sinceTime.slice(0, 19)}.000000000Z`)
        .map(([ts, text]) => `${ts} ${text}\n`)
        .join(""),
  };
  const objects = new Map<string, string>();
  const store = {
    get: async (name: string) => objects.get(name) ?? null,
    put: async (name: string, body: string) => void objects.set(name, body),
  };
  return { kube, store, objects };
}
const NOW = "2026-12-03T10:00:00.000Z";
const clock = () => NOW;
const ts = (s: string) => `2026-12-03T${s}.000000001Z`;

test("what counts as refused: Envoy's own 401 and 403 on an app's route, by status and route only", () => {
  assert.equal(isRefusal({ status: 401, status_details: "jwt_authn_access_denied{x}" }), true);
  assert.equal(isRefusal({ status: 403, status_details: "rbac_access_denied_matched_policy[none]" }), true);
  assert.equal(isRefusal({ status: 403 }), true, "no detail: Envoy's");
  assert.equal(isRefusal(UPSTREAM_403), false, "the app's own answer");
  for (const status of [200, 302, 404, 429, 500, 503, "401x", null]) assert.equal(isRefusal({ status, status_details: "x" }), false, String(status));
});

test("the counts hold only the app and the day: a log full of users, addresses and paths leaves none of them in the summary", async () => {
  const secret = ["alice@example.com", "bob@example.com", "10.1.2.3", "/very/secret/path", "curl/8.0", "uid-secret"];
  const lines: [string, string][] = [
    [ts("09:00:00"), line("notes", "2026-12-03T09:00:00.000Z", { ...JWT, user: "-", path: "/very/secret/path?token=1" })],
    [
      ts("09:00:01"),
      line("notes", "2026-12-03T09:00:01.000Z", { ...RBAC, user: "bob@example.com", user_agent: "curl/8.0", downstream_remote_address: "10.1.2.3" }),
    ],
    [ts("09:00:02"), line("notes", "2026-12-03T09:00:02.000Z", { ...RBAC, user: "alice@example.com" })],
    [ts("09:00:03"), line("notes", "2026-12-03T09:00:03.000Z", { ...UPSTREAM_403, user: "alice@example.com" })],
    [ts("09:00:04"), line("notes", "2026-12-03T09:00:04.000Z", { status: 200, user: "alice@example.com" })],
    [ts("09:00:05"), line("site", "2026-12-02T23:59:59.000Z", { ...JWT, user: "bob@example.com" })],
    [ts("09:00:06"), JSON.stringify({ log_type: "offmenu-access", route: null, ...JWT, user: "bob@example.com", request_id: "uid-secret" })],
  ];
  const { kube, store, objects } = fake(lines);
  const c = new Collector({ kube, store, now: clock });
  await c.load();
  await c.poll();
  await c.flush();
  const text = objects.get("state/summary.json")!;
  const summary = JSON.parse(text);
  assert.deepEqual(
    summary.refused,
    { notes: { "2026-12-03": 3 }, site: { "2026-12-02": 1 } },
    "401s and 403s on a route; none for the app's own 403, a 200 or a line with no route",
  );
  for (const word of secret) assert.ok(!text.includes(word), `the summary holds ${word}`);
  assert.deepEqual(Object.keys(summary).sort(), [
    "cursors",
    "gaps",
    "historySince",
    "lastVisit",
    "readThrough",
    "refused",
    "refusedSince",
    "started",
    "updated",
    "v",
  ]);
  assert.equal(summary.refusedSince, NOW);
});

test("an older summary (no counts) loads and starts counting; the days are kept for 14 days only", async () => {
  const old = { ...newSummary("2026-11-01T00:00:00.000Z") } as Record<string, unknown>;
  delete old.refused;
  delete old.refusedSince;
  const { kube, store, objects } = fake([[ts("09:00:00"), line("notes", "2026-12-03T09:00:00.000Z", { ...JWT })]]);
  objects.set("state/summary.json", JSON.stringify(old));
  const c = new Collector({ kube, store, now: clock });
  await c.load();
  assert.deepEqual(c.summary!.refused, {});
  assert.equal(c.summary!.refusedSince, NOW);
  await c.poll();
  await c.flush();
  assert.deepEqual(JSON.parse(objects.get("state/summary.json")!).refused, { notes: { "2026-12-03": 1 } });

  const days = (from: string, n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10), 1]));
  const kept = pruneRefused({ notes: days("2026-11-04", 30), gone: { "2026-10-01": 5 } }, "2026-12-03");
  assert.deepEqual(Object.keys(kept), ["notes"]);
  assert.equal(Object.keys(kept.notes).length, REFUSED_DAYS);
  assert.equal(Object.keys(kept.notes).sort()[0], "2026-11-20");
  assert.equal(Object.keys(kept.notes).sort().at(-1), "2026-12-03");
});

test("counts survive a restart with the cursor, so a request is not counted twice; an app named constructor is counted", async () => {
  const lines: [string, string][] = [
    [ts("09:00:00"), line("constructor", "2026-12-03T09:00:00.000Z", { ...JWT })],
    [ts("09:00:01"), line("notes", "2026-12-03T09:00:01.000Z", { ...RBAC })],
  ];
  const { kube, store, objects } = fake(lines);
  const first = new Collector({ kube, store, now: clock });
  await first.load();
  await first.poll();
  await first.flush();
  const second = new Collector({ kube, store, now: clock });
  await second.load();
  await second.poll();
  await second.flush();
  assert.deepEqual(JSON.parse(objects.get("state/summary.json")!).refused, { constructor: { "2026-12-03": 1 }, notes: { "2026-12-03": 1 } });
});

test("the readers of the summary take the new fields unchanged: the portal's check and the reaper's read", async () => {
  const { kube, store, objects } = fake([[ts("09:00:00"), line("notes", "2026-12-03T09:00:00.000Z", { ...JWT })]]);
  const c = new Collector({ kube, store, now: clock });
  await c.load();
  await c.poll();
  await c.flush();
  const summary = JSON.parse(objects.get("state/summary.json")!);
  assert.deepEqual(checkSummary(summary), { readThrough: summary.readThrough, lastVisit: {} });
  const dir = mkdtempSync(join(tmpdir(), "refused-"));
  try {
    const file = join(dir, "summary.json");
    writeFileSync(file, objects.get("state/summary.json")!);
    const read = await readSummary({
      gcloud: async () => ({ code: 1, stdout: "", stderr: "" }),
      buckets: { manifests: "m", deployLog: "d", accessLog: "a" } as never,
      file,
    });
    assert.equal(read.ok, true);
    assert.deepEqual(Object.keys((read as { summary: object }).summary).sort(), ["gaps", "historySince", "lastVisit", "readThrough", "v"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
