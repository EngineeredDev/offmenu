import assert from "node:assert/strict";
import { test } from "vitest";

import { appOf, Collector, dayOf, isVisit, normTs, parseLine, toRecord } from "./collector.ts";
import type { Pod, Summary } from "./collector.ts";

/** One fake Envoy pod: its log lines as [kubelet time, text], now and for the previous instance. */
type FakePod = { name: string; uid: string; restarts: number; startedAt: string; current: [string, string][]; previous: [string, string][] | null };

const ROUTE = (app: string) => `httproute/${app}/${app}/rule/0/match/0/${app}_offmenu_int`;
const rec = (app: string | null, t: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    log_type: "offmenu-access",
    start_time: t,
    host: `${app}.offmenu.int`,
    route: app ? ROUTE(app) : null,
    user: "<user>",
    method: "GET",
    path: "/",
    status: 200,
    content_type: "text/html",
    request_id: `${app}-${t}`,
    ...fields,
  });

// A kubelet with real semantics: sinceTime has second precision and is inclusive, limitBytes cuts
// mid-line, previous serves the one earlier instance, only the current file is served.
class FakeKube {
  declare pods: Map<string, FakePod>;
  constructor() {
    this.pods = new Map();
  }
  pod(name: string, uid: string, startedAt: string): FakePod {
    const p = { name, uid, restarts: 0, startedAt, current: [], previous: null };
    this.pods.set(uid, p);
    return p;
  }
  restart(uid: string, startedAt: string) {
    const p = this.pods.get(uid)!;
    Object.assign(p, { previous: p.current, current: [], restarts: p.restarts + 1, startedAt });
  }
  async listPods(): Promise<Pod[]> {
    return [...this.pods.values()].map((p) => ({
      metadata: { name: p.name, uid: p.uid },
      status: {
        containerStatuses: [
          { name: "envoy", restartCount: p.restarts, state: { running: { startedAt: p.startedAt } } },
          { name: "shutdown-manager", restartCount: 0 },
        ],
      },
    }));
  }
  async readLog(pod: Pod, { sinceTime, previous, limitBytes }: { sinceTime?: string; previous?: boolean; limitBytes?: number }) {
    const p = this.pods.get(pod.metadata.uid)!;
    const lines = previous ? p.previous : p.current;
    if (!lines) throw new Error("previous terminated container not found");
    let body = lines
      .filter(([ts]) => !sinceTime || ts >= normTs(sinceTime)!)
      .map(([ts, text]) => `${ts} ${text}\n`)
      .join("");
    if (limitBytes && Buffer.byteLength(body) > limitBytes) body = Buffer.from(body).subarray(0, limitBytes).toString();
    return body;
  }
}

class FakeStore {
  declare objects: Map<string, string>;
  declare failAfter: number;
  constructor() {
    this.objects = new Map();
    this.failAfter = Infinity;
  }
  async get(name: string) {
    return this.objects.get(name) ?? null;
  }
  async put(name: string, body: string, { ifGenerationMatch }: { ifGenerationMatch?: number } = {}) {
    if (this.failAfter-- <= 0) throw new Error("injected write failure");
    if (ifGenerationMatch === 0 && this.objects.has(name)) throw new Error(`412 ${name} exists`);
    this.objects.set(name, body);
  }
  records() {
    return [...this.objects]
      .filter(([n]) => n.startsWith("records/"))
      .flatMap(([n, b]) =>
        b
          .trim()
          .split("\n")
          .map((l) => ({ object: n, ...JSON.parse(l) })),
      );
  }
  summary(): Summary {
    return JSON.parse(this.objects.get("state/summary.json")!);
  }
}

let clock = Date.parse("2026-11-12T10:00:00Z");
const now = () => new Date(clock).toISOString();
const collector = (kube: FakeKube, store: FakeStore, opts: { maxBytes?: number } = {}) => new Collector({ kube, store, now, ...opts });
const ts = (s: string) => `2026-11-12T${s}.000000001Z`;

test("pure helpers", () => {
  assert.equal(normTs("2026-11-11T08:00:00.12345678Z"), "2026-11-11T08:00:00.123456780Z");
  assert.equal(normTs("2026-11-11T08:00:00Z"), "2026-11-11T08:00:00.000000000Z");
  assert.equal(normTs("[2026-11-11"), null);
  assert.deepEqual(parseLine('2026-11-11T08:00:00.1Z {"a":1}'), { ts: "2026-11-11T08:00:00.100000000Z", text: '{"a":1}' });
  assert.equal(parseLine("garbage"), null);
  assert.equal(appOf(ROUTE("manuals")), "manuals");
  assert.equal(appOf(null), null);
  assert.equal(appOf("httproute/Bad_NS/x/rule/0"), null);
  assert.equal(appOf("tcproute/manuals/x"), null);
  assert.equal(toRecord("[2026-11-11 08:00:00.339][1][error] not json"), null);
  assert.equal(toRecord(rec(null, "2026-11-12T09:00:00.000Z")), null, "no route: dropped");
  assert.equal(toRecord(JSON.stringify({ route: ROUTE("echo") })), null, "not our log_type");
  assert.equal(toRecord(rec("echo", "2026-11-12T09:00:00.000Z"))!.app, "echo");
  assert.equal(isVisit({ user: "<user>", status: 200 }), true);
  assert.equal(isVisit({ user: "<user>", status: 304 }), true);
  assert.equal(isVisit({ user: "<user>", status: 403 }), false);
  assert.equal(isVisit({ user: null, status: 401 }), false);
  assert.equal(isVisit({ user: "<user>", status: 503 }), false);
  assert.equal(isVisit({ user: "<user>", status: 503, status_details: "via_upstream", response_flags: "-" }), false, "the app's own 503");
  // A permitted visitor waking a sleeping app (Envoy Gateway v1.10: direct 503; or UH).
  assert.equal(isVisit({ user: "<user>", status: 503, status_details: "direct_response", response_flags: "-" }), true);
  assert.equal(isVisit({ user: "<user>", status: 503, status_details: "no_healthy_upstream", response_flags: "UH" }), true);
  assert.equal(isVisit({ user: null, status: 503, status_details: "direct_response" }), false);
  assert.equal(dayOf({ start_time: "2026-11-11T23:59:59.999Z" }, ts("00:00:01")), "2026-11-11");
  assert.equal(dayOf({}, ts("00:00:01")), "2026-11-12");
});

test("first run keeps routed records only, groups them by app and day, and writes the summary", async () => {
  const kube = new FakeKube();
  const p = kube.pod("envoy-a", "uid-a", ts("08:00:00"));
  p.current.push(
    [ts("08:00:00"), "[2026-11-12 08:00:00.000][1][info] starting"],
    [ts("09:00:00"), rec("manuals", "2026-11-12T09:00:00.000Z")],
    [ts("09:00:01"), rec(null, "2026-11-12T09:00:01.000Z", { status: 404, user: null })],
    [ts("09:00:02"), rec("echo", "2026-11-12T09:00:02.000Z", { status: 401, user: null })],
    [ts("09:00:03"), rec("echo", "2026-11-12T09:00:03.000Z", { status: 403 })],
    [ts("09:00:04"), rec("notes", "2026-11-11T23:59:59.000Z")],
  );
  const store = new FakeStore();
  const c = collector(kube, store);
  await c.load();
  await c.poll();
  assert.equal(await c.flush(), 3);
  const records = store.records();
  assert.deepEqual(records.map((r) => r.app).sort(), ["echo", "echo", "manuals", "notes"]);
  assert.ok(records.every((r) => r.object.startsWith(`records/${r.app}/${r.start_time.slice(0, 10)}/`)));
  const s = store.summary();
  assert.deepEqual(s.lastVisit, { manuals: "2026-11-12T09:00:00.000Z", notes: "2026-11-11T23:59:59.000Z" }, "401/403 are not visits");
  assert.equal(s.cursors["uid-a"].ts, ts("09:00:04"));
  assert.equal(s.updated, now());
  assert.equal(s.readThrough, now());
  assert.equal(s.historySince, ts("08:00:00"));
  assert.deepEqual(s.gaps, []);
});

test("a restart resumes from the saved cursor: the downtime is backfilled, nothing is written twice", async () => {
  const kube = new FakeKube();
  const p = kube.pod("envoy-a", "uid-a", ts("08:00:00"));
  p.current.push([ts("09:00:00"), rec("manuals", "2026-11-12T09:00:00.000Z")]);
  const store = new FakeStore();
  let c = collector(kube, store);
  await c.load();
  await c.poll();
  await c.flush();
  // Down for an hour; Envoy keeps logging, including in the same second as the cursor.
  p.current.push([`2026-11-12T09:00:00.500000000Z`, rec("manuals", "2026-11-12T09:00:00.500Z")]);
  p.current.push([ts("09:30:00"), rec("echo", "2026-11-12T09:30:00.000Z")]);
  clock += 3600e3;
  c = collector(kube, store);
  await c.load();
  await c.poll();
  await c.flush();
  const ids = store.records().map((r) => r.request_id);
  assert.deepEqual(ids.sort(), ["echo-2026-11-12T09:30:00.000Z", "manuals-2026-11-12T09:00:00.000Z", "manuals-2026-11-12T09:00:00.500Z"]);
  assert.deepEqual(store.summary().gaps, []);
  assert.equal(store.summary().lastVisit.echo, "2026-11-12T09:30:00.000Z");
});

test("an Envoy container restart: the previous instance is read to the end, then the new one", async () => {
  const kube = new FakeKube();
  const p = kube.pod("envoy-a", "uid-a", ts("08:00:00"));
  p.current.push([ts("09:00:00"), rec("echo", "2026-11-12T09:00:00.000Z")]);
  const store = new FakeStore();
  const c = collector(kube, store);
  await c.load();
  await c.poll();
  p.current.push([ts("09:00:10"), rec("echo", "2026-11-12T09:00:10.000Z")]);
  kube.restart("uid-a", ts("09:00:20"));
  p.current.push([ts("09:00:21"), "[info] starting"], [ts("09:00:30"), rec("echo", "2026-11-12T09:00:30.000Z")]);
  await c.poll();
  await c.flush();
  assert.equal(store.records().length, 3);
  assert.deepEqual(store.summary().gaps, []);
  // Two restarts while unread: the first instance's tail is gone, which is a gap.
  kube.restart("uid-a", ts("09:10:00"));
  kube.restart("uid-a", ts("09:20:00"));
  p.current.push([ts("09:20:01"), rec("echo", "2026-11-12T09:20:01.000Z")]);
  await c.poll();
  await c.flush();
  const gaps = store.summary().gaps;
  assert.equal(gaps.length, 1);
  assert.deepEqual([gaps[0].from, gaps[0].to], [ts("09:00:30"), ts("09:20:00")]);
});

test("a replaced Envoy pod: the old pod's unread tail is a gap, the new pod is read from its start", async () => {
  const kube = new FakeKube();
  kube.pod("envoy-a", "uid-a", ts("08:00:00")).current.push([ts("09:00:00"), rec("echo", "2026-11-12T09:00:00.000Z")]);
  const store = new FakeStore();
  const c = collector(kube, store);
  await c.load();
  await c.poll();
  const polledA = now();
  clock += 60e3;
  kube.pods.delete("uid-a");
  kube.pod("envoy-b", "uid-b", ts("10:00:30")).current.push([ts("10:00:31"), rec("echo", "2026-11-12T10:00:31.000Z")]);
  await c.poll();
  await c.flush();
  const s = store.summary();
  assert.equal(store.records().length, 2);
  assert.deepEqual(Object.keys(s.cursors), ["uid-b"]);
  assert.equal(s.gaps.length, 1);
  assert.deepEqual([s.gaps[0].from, s.gaps[0].to], [polledA, now()]);
  assert.match(s.gaps[0].reason, /envoy-a gone/);
});

test("lines rotated away before they were read are a gap", async () => {
  const kube = new FakeKube();
  const p = kube.pod("envoy-a", "uid-a", ts("08:00:00"));
  p.current.push([ts("09:00:00"), rec("echo", "2026-11-12T09:00:00.000Z")]);
  const store = new FakeStore();
  const c = collector(kube, store);
  await c.load();
  await c.poll();
  p.current = [[ts("09:40:00"), rec("echo", "2026-11-12T09:40:00.000Z")]];
  await c.poll();
  await c.flush();
  const s = store.summary();
  assert.deepEqual(
    s.gaps.map((g) => [g.from, g.to]),
    [[ts("09:00:00"), ts("09:40:00")]],
  );
  assert.equal(store.records().length, 2);
});

test("first run: the history starts where every pod's available log starts; a quiet new pod is no gap", async () => {
  const kube = new FakeKube();
  kube.pod("envoy-a", "uid-a", ts("01:00:00")).current.push([ts("07:00:00"), rec("echo", "2026-11-12T07:00:00.000Z")]);
  kube.pod("envoy-b", "uid-b", ts("08:00:00")).current.push([ts("09:00:01"), rec("echo", "2026-11-12T09:00:01.000Z")]);
  const store = new FakeStore();
  const c = collector(kube, store);
  await c.load();
  await c.poll();
  kube.pod("envoy-c", "uid-c", ts("09:30:00")).current.push([ts("09:59:00"), rec("echo", "2026-11-12T09:59:00.000Z")]);
  await c.poll();
  await c.flush();
  const s = store.summary();
  assert.equal(s.historySince, ts("09:00:01"));
  assert.deepEqual(s.gaps, []);
  assert.equal(store.records().length, 3);
});

test("a backlog larger than one read is taken in several reads, without loss or duplicates", async () => {
  const kube = new FakeKube();
  const p = kube.pod("envoy-a", "uid-a", ts("08:00:00"));
  for (let i = 0; i < 500; i++) {
    const t = new Date(Date.parse("2026-11-12T08:00:00Z") + i * 250).toISOString();
    p.current.push([normTs(t.replace(/Z$/, "000001Z"))!, rec("echo", t)]);
  }
  const store = new FakeStore();
  const c = collector(kube, store, { maxBytes: 4096 });
  await c.load();
  let rounds = 0;
  while (await c.poll()) {
    await c.flush();
    clock += 1000;
    rounds++;
  }
  await c.flush();
  assert.ok(rounds > 10, `${rounds} rounds`);
  const ids = store.records().map((r) => r.request_id);
  assert.equal(ids.length, 500);
  assert.equal(new Set(ids).size, 500);
});

test("a failed write keeps the records; a crash before the summary re-reads (at least once, never lost)", async () => {
  const kube = new FakeKube();
  const p = kube.pod("envoy-a", "uid-a", ts("08:00:00"));
  p.current.push([ts("09:00:00"), rec("echo", "2026-11-12T09:00:00.000Z")], [ts("09:00:01"), rec("manuals", "2026-11-12T09:00:01.000Z")]);
  const store = new FakeStore();
  let c = collector(kube, store);
  await c.load();
  await c.poll();
  store.failAfter = 1; // the first records object is written, then everything fails
  await assert.rejects(c.flush(), /injected/);
  assert.equal(store.records().length, 1);
  assert.equal(c.buffer.size, 1, "the unwritten group stays buffered");
  assert.equal(await store.get("state/summary.json"), null);
  // The process dies here. The new one has no saved cursor, so it reads everything again.
  store.failAfter = Infinity;
  clock += 1000;
  c = collector(kube, store);
  await c.load();
  await c.poll();
  await c.flush();
  const ids = store.records().map((r) => r.request_id);
  assert.equal(new Set(ids).size, 2, "nothing lost");
  assert.equal(ids.length, 3, "one record twice: readers tolerate duplicates (request_id)");
});

test("an unreadable summary stops the collector instead of starting over", async () => {
  const store = new FakeStore();
  store.get = async () => {
    throw new Error("read state/summary.json: 403");
  };
  await assert.rejects(collector(new FakeKube(), store).load(), /403/);
  const bad = new FakeStore();
  bad.objects.set("state/summary.json", JSON.stringify({ v: 99 }));
  await assert.rejects(collector(new FakeKube(), bad).load(), /version 99/);
});
