// Offline tests of the sleep controller: mise exec -- npx vitest run platform/sleep/
import assert from "node:assert/strict";
import { test } from "vitest";

import { PREVIEW } from "../../../generator/records.ts";
import { ASLEEP, DEFAULT_KEYS, IDLE as IDLE_KEY, SleepController, WOKEN, applyBody, desired, idleKeyOf, keysFor, visitOf } from "./sleep.ts";
import type { ApplyBody, LogEvent, SleepKube } from "./sleep.ts";

const A = "2027-03-01T12:00:00.000Z";
const at = (iso: string) => Date.parse(iso);
const record = (fields: Record<string, unknown>) =>
  JSON.stringify({
    log_type: "offmenu-access",
    route: "httproute/static-test/static-test/rule/0/match/0/static-test_offmenu_int",
    user: "member@offmenu.test",
    status: 200,
    status_details: "via_upstream",
    response_flags: "-",
    start_time: "2027-03-01T12:05:00.000Z",
    ...fields,
  });
const deployment = ({
  name = "static-test",
  replicas = 1,
  annotations = { [ASLEEP]: A },
}: { name?: string; replicas?: number; annotations?: Record<string, string> } = {}) => ({
  metadata: { name, namespace: name, annotations },
  spec: { replicas },
});

test("a permitted visit: route, verified user, and status below 400 or Envoy's own no-endpoint 503", () => {
  assert.deepEqual(visitOf(record({})), { app: "static-test", time: at("2027-03-01T12:05:00.000Z") });
  // The two forms of "no ready endpoint": Envoy Gateway v1.10's direct 503 (measured in kind), and UH.
  assert.ok(visitOf(record({ status: 503, status_details: "direct_response" })));
  assert.ok(visitOf(record({ status: 503, status_details: "no_healthy_upstream", response_flags: "UH" })));
  for (const [what, fields] of [
    ["no user (401)", { user: null, status: 401 }],
    ["empty user", { user: "" }],
    ["denied by RBAC (403, user present)", { status: 403, status_details: "rbac_access_denied_matched_policy[DENY]" }],
    ["the app's own 503", { status: 503, status_details: "via_upstream" }],
    ["404 without a route", { route: null, status: 404 }],
    ["500", { status: 500 }],
    ["not an access record", { log_type: "other" }],
    ["bad time", { start_time: "yesterday" }],
  ] as [string, Record<string, unknown>][]) {
    assert.equal(visitOf(record(fields)), null, what);
  }
  assert.equal(visitOf("not json"), null);
  assert.equal(visitOf('{"broken'), null);
});

test("desired: asleep with no visit after asleep-since is 0; the first visit after it wakes; older visits do not", () => {
  assert.deepEqual(desired(deployment(), undefined), { app: "static-test", replicas: 0, wokenAt: null, change: true, event: "sleep" });
  assert.equal(desired(deployment({ replicas: 0 }), undefined)!.change, false);
  assert.equal(desired(deployment({ replicas: 0 }), at("2027-03-01T11:59:59.000Z"))!.change, false, "a visit before asleep-since does not wake");
  assert.deepEqual(desired(deployment({ replicas: 0 }), at("2027-03-01T12:05:00.000Z")), {
    app: "static-test",
    replicas: 1,
    wokenAt: "2027-03-01T12:05:00.000Z",
    change: true,
    event: "wake",
  });
});

test("desired: a woken app stays up, later visits write nothing, and a newer asleep-since sleeps it again", () => {
  const woken = { [ASLEEP]: A, [WOKEN]: "2027-03-01T12:05:00.123456789Z" };
  const up = desired(deployment({ replicas: 1, annotations: woken }), at("2027-03-02T09:00:00.000Z"));
  assert.deepEqual(up, { app: "static-test", replicas: 1, wokenAt: woken[WOKEN], change: false, event: null });
  // Someone scaled it to 0 by hand: put back to 1.
  assert.equal(desired(deployment({ replicas: 0, annotations: woken }), undefined)!.replicas, 1);
  const again = { ...woken, [ASLEEP]: "2027-06-01T00:00:00.000Z" };
  assert.deepEqual(desired(deployment({ replicas: 1, annotations: again }), at("2027-03-02T09:00:00.000Z")), {
    app: "static-test",
    replicas: 0,
    wokenAt: woken[WOKEN],
    change: true,
    event: "sleep",
  });
  assert.equal(desired(deployment({ replicas: 0, annotations: again }), at("2027-06-01T00:00:01.000Z"))!.event, "wake");
});

test("desired: a visit between the sleep decision and the controller's first look cancels the sleep", () => {
  const d = desired(deployment({ replicas: 1 }), at("2027-03-01T12:00:30.000Z"))!;
  assert.equal(d.replicas, 1);
  assert.equal(d.event, "wake");
  assert.equal(d.wokenAt, "2027-03-01T12:00:30.000Z");
});

test("desired: not the controller's Deployment", () => {
  assert.equal(desired(deployment({ annotations: {} }), undefined), null, "no asleep-since: Flux owns replicas");
  assert.equal(desired(deployment({ annotations: { [ASLEEP]: "soon" } }), undefined), null);
  assert.equal(desired({ metadata: { name: "other", namespace: "static-test", annotations: { [ASLEEP]: A } }, spec: {} }, undefined), null);
});

test("apply body: only replicas and woken-at, nothing else", () => {
  assert.deepEqual(applyBody("x", { replicas: 0, wokenAt: null }), {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "x", namespace: "x" },
    spec: { replicas: 0 },
  });
  assert.deepEqual(applyBody("x", { replicas: 1, wokenAt: A }).metadata.annotations, { [WOKEN]: A });
});

test("controller: sleeps, then wakes on a followed 503 for that app, without waiting for the next tick", async () => {
  const state = deployment();
  const applied: ApplyBody[] = [];
  // Set by followLog below, which c.follow() calls before the first read.
  let follow!: { since: string; onLine: (line: string) => void };
  const kube: SleepKube = {
    listDeployments: async () => [structuredClone(state), { metadata: { name: "manuals", namespace: "manuals", annotations: {} }, spec: { replicas: 1 } }],
    apply: async (app, body) => {
      applied.push(body);
      state.spec.replicas = body.spec.replicas;
      if (body.metadata.annotations) state.metadata.annotations = { ...state.metadata.annotations, ...body.metadata.annotations };
    },
    listEnvoyPods: async () => [{ metadata: { uid: "u1", name: "envoy-1" }, status: { phase: "Running" } }],
    followLog: (pod, since, onLine) => new Promise(() => (follow = { since, onLine })),
  };
  const events: LogEvent[] = [];
  const c = new SleepController({ kube, now: () => at("2027-03-01T12:01:00.000Z"), log: (e) => events.push(e), lookbackSeconds: 900 });
  await c.follow();
  assert.equal(follow.since, "2027-03-01T11:46:00.000Z", "the log is read from 15 minutes back");
  await c.reconcile();
  assert.deepEqual(applied, [
    { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "static-test", namespace: "static-test" }, spec: { replicas: 0 } },
  ]);
  assert.ok(c.asleep.has("static-test"));
  // A 403 and another app's visit change nothing.
  follow.onLine(`2027-03-01T12:02:00.000000001Z ${record({ status: 403, start_time: "2027-03-01T12:02:00.000Z" })}`);
  follow.onLine(`2027-03-01T12:02:00.000000002Z ${record({ route: "httproute/manuals/manuals/rule/0", start_time: "2027-03-01T12:02:00.000Z" })}`);
  assert.equal(c.pending, null);
  follow.onLine(`2027-03-01T12:02:01.000000000Z ${record({ status: 503, status_details: "direct_response", start_time: "2027-03-01T12:02:01.000Z" })}`);
  assert.ok(c.pending, "a wake is reconciled at once");
  await c.pending;
  assert.deepEqual(applied.at(-1)!.spec, { replicas: 1 });
  assert.equal(applied.at(-1)!.metadata.annotations![WOKEN], "2027-03-01T12:02:01.000Z");
  assert.deepEqual(
    events.map((e) => e.event),
    ["sleep", "wake"],
  );
  assert.ok(!JSON.stringify(events).includes("member@"), "no visitor name in the controller's log");
  await c.reconcile();
  assert.equal(applied.length, 2, "nothing more to do");
});

test("controller: a failed apply is logged and retried on the next reconcile", async () => {
  let fail = true;
  const applied: ApplyBody[] = [];
  // Only what reconcile() calls.
  const kube = {
    listDeployments: async () => [deployment()],
    apply: async (app, body) => {
      if (fail) throw new Error('409 Conflict: Apply failed with 1 conflict: conflict with "kustomize-controller": .spec.replicas');
      applied.push(body);
    },
  } as SleepKube;
  const events: LogEvent[] = [];
  const c = new SleepController({ kube, log: (e) => events.push(e) });
  await c.reconcile();
  assert.equal(events[0].event, "apply-failed");
  assert.match(events[0].error as string, /conflict with "kustomize-controller"/);
  fail = false;
  await c.reconcile();
  assert.equal(applied.length, 1);
});

// ---- the annotation prefix -------------------------------------------------------

test("the keys: today's prefix by default, the prefix of OFFMENU_ANNOTATION_PREFIX when set, a bad prefix refused", () => {
  assert.deepEqual(DEFAULT_KEYS, { asleep: "offmenu.dev/asleep-since", woken: "offmenu.dev/woken-at" });
  assert.deepEqual(keysFor("offmenu.dev/"), DEFAULT_KEYS);
  assert.deepEqual(keysFor("offmenu.localhost/"), { asleep: "offmenu.localhost/asleep-since", woken: "offmenu.localhost/woken-at" });
  for (const bad of ["", "offmenu.localhost", "offmenu/", "/offmenu.localhost/", "Offmenu.localhost/", "a b.example/", "x\n.example/"]) {
    assert.throws(() => keysFor(bad), /OFFMENU_ANNOTATION_PREFIX/, JSON.stringify(bad));
  }
});

test("with the local prefix the controller acts on the local annotations and ignores today's", () => {
  const keys = keysFor("offmenu.localhost/");
  const local = (annotations: Record<string, string>, replicas = 1) => deployment({ annotations, replicas });
  assert.deepEqual(desired(local({ [keys.asleep]: A }), undefined, keys), { app: "static-test", replicas: 0, wokenAt: null, change: true, event: "sleep" });
  assert.equal(desired(local({ [ASLEEP]: A }), undefined, keys), null, "today's key means nothing under the local prefix");
  assert.equal(desired(local({ [keys.asleep]: A }), undefined), null, "and the local key means nothing under the default");
  const woken = desired(local({ [keys.asleep]: A }, 0), at("2027-03-01T12:05:00.000Z"), keys)!;
  assert.deepEqual([woken.replicas, woken.event], [1, "wake"]);
  assert.deepEqual(applyBody("x", woken, keys).metadata.annotations, { [keys.woken]: "2027-03-01T12:05:00.000Z" });
  assert.equal(applyBody("x", woken).metadata.annotations![WOKEN], "2027-03-01T12:05:00.000Z", "the default body is today's");
});

test("controller with the local keys: sleeps a Deployment marked with the local prefix, and logs that key", async () => {
  const keys = keysFor("offmenu.localhost/");
  const applied: ApplyBody[] = [];
  const kube = {
    listDeployments: async () => [deployment({ annotations: { [keys.asleep]: A } }), deployment({ name: "other", annotations: { [ASLEEP]: A } })],
    apply: async (_app: string, body: ApplyBody) => void applied.push(body),
  } as unknown as SleepKube;
  const events: LogEvent[] = [];
  const c = new SleepController({ kube, keys, log: (e) => events.push(e) });
  await c.reconcile();
  assert.deepEqual(
    applied.map((b) => b.metadata.name),
    ["static-test"],
    "only the Deployment marked with the local prefix",
  );
  assert.equal(events[0].asleepSince, A);
});

// ---- previews: sleep after idle minutes --------------

test("idle minutes: active for 60 minutes after the newest of asleep-since, woken-at and the last visit; then 0; a visit at 0 wakes and is recorded", () => {
  const T = "2026-12-02T10:00:00.000Z";
  const IDLE = "offmenu.dev/idle-minutes";
  assert.equal(IDLE_KEY, IDLE);
  assert.equal(idleKeyOf(keysFor("offmenu.localhost/")), "offmenu.localhost/idle-minutes");
  // The generator writes PREVIEW.idleMinutes and the admission policy pins it; the tests below use 60 minutes.
  assert.equal(PREVIEW.idleMinutes, 60);
  const preview = (replicas: number | undefined, extra: Record<string, string> = {}) => ({
    metadata: { name: "notes-pv1", namespace: "notes-pv1", annotations: { [ASLEEP]: T, [IDLE]: String(PREVIEW.idleMinutes), ...extra } },
    spec: replicas === undefined ? {} : { replicas },
  });
  const minutes = (n: number) => at(T) + n * 60_000;
  // A new or updated preview is awake for its first 60 minutes (asleep-since is the record's updatedAt).
  assert.deepEqual(desired(preview(1), undefined, DEFAULT_KEYS, minutes(0)), { app: "notes-pv1", replicas: 1, wokenAt: null, change: false, event: null });
  assert.equal(desired(preview(1), undefined, DEFAULT_KEYS, minutes(59.9))!.replicas, 1);
  assert.deepEqual(desired(preview(1), undefined, DEFAULT_KEYS, minutes(60)), { app: "notes-pv1", replicas: 0, wokenAt: null, change: true, event: "sleep" });
  // Kubernetes stores a count on create (1 by default); an unset one would be set to 1 while active.
  assert.equal(desired(preview(undefined), undefined, DEFAULT_KEYS, minutes(10))!.change, true, "an unset count is set to 1");
  // A visit keeps it awake 60 minutes from the visit, without a write.
  const kept = desired(preview(1), minutes(50), DEFAULT_KEYS, minutes(100))!;
  assert.deepEqual(kept, { app: "notes-pv1", replicas: 1, wokenAt: null, change: false, event: null });
  assert.equal(desired(preview(1), minutes(50), DEFAULT_KEYS, minutes(110))!.replicas, 0);
  // A permitted visit while at 0 wakes it and records woken-at.
  assert.deepEqual(desired(preview(0), minutes(200), DEFAULT_KEYS, minutes(200.1)), {
    app: "notes-pv1",
    replicas: 1,
    wokenAt: new Date(minutes(200)).toISOString(),
    change: true,
    event: "wake",
  });
  // After a restart the last visit is gone; woken-at is the floor.
  const woken = new Date(minutes(200)).toISOString();
  assert.equal(desired(preview(1, { [WOKEN]: woken }), undefined, DEFAULT_KEYS, minutes(259))!.replicas, 1);
  assert.equal(desired(preview(1, { [WOKEN]: woken }), undefined, DEFAULT_KEYS, minutes(260))!.replicas, 0);
  // An old visit (before woken-at) changes nothing; at 0 with no new visit it stays asleep.
  assert.deepEqual(desired(preview(0, { [WOKEN]: woken }), minutes(150), DEFAULT_KEYS, minutes(300)), {
    app: "notes-pv1",
    replicas: 0,
    wokenAt: woken,
    change: false,
    event: null,
  });
  // The idle time comes from the annotation only, and an idle time that is not whole minutes is left alone.
  assert.equal(desired(preview(1, { [IDLE]: "5" }), undefined, DEFAULT_KEYS, minutes(6))!.replicas, 0);
  for (const bad of ["0", "-1", "60s", "1441", "", "6e1"]) assert.equal(desired(preview(1, { [IDLE]: bad }), undefined, DEFAULT_KEYS, minutes(1)), null, bad);
  // Without a clock no idle decision is made.
  assert.equal(desired(preview(1), undefined), null);
  // An app's Deployment (no idle-minutes) keeps today's rule, whatever the clock: woken stays woken.
  const app = { metadata: { name: "notes", namespace: "notes", annotations: { [ASLEEP]: T, [WOKEN]: woken } }, spec: { replicas: 1 } };
  assert.deepEqual(desired(app, undefined, DEFAULT_KEYS, minutes(10_000)), desired(app, undefined));
  assert.equal(desired(app, undefined, DEFAULT_KEYS, minutes(10_000))!.replicas, 1);
});

test("idle minutes: the controller puts an idle preview to sleep and wakes it on a permitted visit to its own route only", async () => {
  const T = "2026-12-02T10:00:00.000Z";
  const keys = keysFor("offmenu.localhost/");
  const idle = "offmenu.localhost/idle-minutes";
  const state = { metadata: { name: "notes-pv1", namespace: "notes-pv1", annotations: { [keys.asleep]: T, [idle]: "60" } }, spec: { replicas: 1 } };
  const parent = { metadata: { name: "notes", namespace: "notes", annotations: {} }, spec: { replicas: 1 } };
  const applied: ApplyBody[] = [];
  let clock = at(T) + 61 * 60_000;
  let follow!: { onLine: (line: string) => void };
  const kube: SleepKube = {
    listDeployments: async () => [structuredClone(state), structuredClone(parent)],
    apply: async (_app, body) => {
      applied.push(body);
      state.spec.replicas = body.spec.replicas;
      if (body.metadata.annotations) Object.assign(state.metadata.annotations, body.metadata.annotations);
    },
    listEnvoyPods: async () => [{ metadata: { uid: "u1", name: "envoy-1" }, status: { phase: "Running" } }],
    followLog: (_pod, _since, onLine) => new Promise(() => (follow = { onLine })),
  };
  const c = new SleepController({ kube, keys, now: () => clock, log: () => {} });
  await c.follow();
  await c.reconcile();
  assert.deepEqual(applied, [{ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "notes-pv1", namespace: "notes-pv1" }, spec: { replicas: 0 } }]);
  assert.ok(c.asleep.has("notes-pv1"));
  // A visit to the parent wakes nothing; a visit to the preview's route wakes the preview at once.
  const visitAt = new Date(clock + 1000).toISOString();
  follow.onLine(`${visitAt} ${record({ route: "httproute/notes/notes/rule/0", start_time: visitAt })}`);
  assert.equal(c.pending, null);
  follow.onLine(`${visitAt} ${record({ route: "httproute/notes-pv1/notes-pv1/rule/0", status: 503, status_details: "direct_response", start_time: visitAt })}`);
  assert.ok(c.pending);
  await c.pending;
  assert.deepEqual(applied.at(-1), {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "notes-pv1", namespace: "notes-pv1", annotations: { [keys.woken]: visitAt } },
    spec: { replicas: 1 },
  });
  // An hour after that visit, with no other, it sleeps again.
  clock = Date.parse(visitAt) + 60 * 60_000;
  await c.reconcile();
  assert.deepEqual(applied.at(-1)!.spec, { replicas: 0 });
  assert.equal(applied.length, 3);
});
