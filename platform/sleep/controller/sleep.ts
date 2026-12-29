// offmenu sleep controller.
//
// Owns `spec.replicas` of every app Deployment that the generator marked asleep (annotation
// offmenu.dev/asleep-since, written from a sleep record by the publisher; Flux then no
// longer sends `replicas`). It sets 0 (asleep) or 1 (woken) with server-side apply under its own
// field manager, and records a wake in offmenu.dev/woken-at, which Flux never sends.
//
// A wake is a visit Envoy logged for the app after asleep-since: a record with the app's route, a
// verified user and either a status below 400 or Envoy's own 503 for a route with no ready
// endpoint (status_details "direct_response", or response flag UH). Envoy writes a user only when
// the token verified, and a 503 only after the app's RBAC rules let the request through (a denied
// visitor gets 401 or 403), so only a visitor the app's SecurityPolicy admits can wake it.
//
// A Deployment that also carries
// offmenu.dev/idle-minutes (a preview's; the admission policy allows it nowhere else, value "60") is
// active while the newest of asleep-since, woken-at and the last permitted visit is less than that many minutes
// old: replicas 1 while active, else 0. A permitted visit while at 0 sets woken-at, as a wake does. The idle time
// comes only from the annotation; there is no other setting of it.
//
// The visits come from Envoy's log, read through the Kubernetes API (pods/log, follow=true), as
// the access-log collector reads it (platform/accesslog). Nothing here talks to Google; the
// controller holds no credential but its own ServiceAccount token. No dependencies.
import { readFileSync } from "node:fs";
import http from "node:http";
import type { IncomingMessage } from "node:http";
import https from "node:https";

// The annotation keys are the installation's `annotationPrefix` plus a fixed name. The
// prefix comes from OFFMENU_ANNOTATION_PREFIX; the constants below are the default prefix, used
// when the variable is absent.
export const ASLEEP = "offmenu.dev/asleep-since";
export const WOKEN = "offmenu.dev/woken-at";
export const IDLE = "offmenu.dev/idle-minutes";
/** The two annotation keys the controller reads and writes. */
export interface Keys {
  asleep: string;
  woken: string;
}
export const DEFAULT_KEYS: Keys = { asleep: ASLEEP, woken: WOKEN };
/** The idle-minutes key of the same prefix as `keys`: read, never written. */
export const idleKeyOf = (keys: Keys): string => keys.asleep.replace(/asleep-since$/, "idle-minutes");
// An idle time the controller accepts: whole minutes, 1 to 1440. The admission policy allows only "60".
const MINUTES = /^[1-9][0-9]{0,3}$/;
const PREFIX = /^(?=.{4,254}$)([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/$/;

/** The keys for an annotation prefix (`offmenu.localhost/`); throws a line that names the variable when it is not one. */
export function keysFor(prefix: string): Keys {
  if (!PREFIX.test(prefix)) throw new Error(`OFFMENU_ANNOTATION_PREFIX ${JSON.stringify(prefix)} is not a DNS name followed by "/"`);
  return { asleep: `${prefix}asleep-since`, woken: `${prefix}woken-at` };
}
export const MANAGER = "offmenu-sleep";
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ROUTE = /^httproute\/([^/]+)\//;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;
const KUBELET_TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z) /;

/** The fields of an app Deployment the controller reads. */
export interface Deployment {
  metadata?: { name?: string; namespace?: string; annotations?: Record<string, string> };
  spec?: { replicas?: number };
}

/** What desired() decides for one Deployment. */
export interface Desired {
  app: string;
  replicas: 0 | 1;
  wokenAt: string | null;
  change: boolean;
  event: "wake" | "sleep" | null;
}

/** The server-side apply body: only the fields the controller owns. */
export interface ApplyBody {
  apiVersion: "apps/v1";
  kind: "Deployment";
  metadata: { name: string; namespace: string; annotations?: Record<string, string> };
  spec: { replicas: number };
}

/** The fields of an Envoy pod the controller reads. */
export interface EnvoyPod {
  metadata: { name: string; uid: string };
  status?: { phase?: string };
}

/** What the controller calls on the Kubernetes API (kubeClient below, or a fake in the tests). */
export interface SleepKube {
  listDeployments(): Promise<Deployment[]>;
  apply(app: string, body: ApplyBody): Promise<void>;
  listEnvoyPods(): Promise<EnvoyPod[]>;
  followLog(pod: EnvoyPod, sinceTime: string, onLine: (line: string) => void): Promise<void>;
}

/** One JSON log line of the controller. */
export type LogEvent = Record<string, unknown>;

// ---- pure ------------------------------------------------------------------------------------

const ms = (iso: unknown) => (typeof iso === "string" && ISO.test(iso) ? Date.parse(iso) : NaN);
const iso = (t: number) => new Date(t).toISOString();

/** The app of a route name: its namespace (each app's route lives in a namespace named after it). */
export function appOf(route: unknown): string | null {
  const ns = typeof route === "string" ? ROUTE.exec(route)?.[1] : null;
  return ns && ns.length <= 63 && APP.test(ns) ? ns : null;
}

/** A permitted visit (see the header): { app, time } or null. */
export function visitOf(text: unknown): { app: string; time: number } | null {
  if (typeof text !== "string" || text[0] !== "{") return null;
  let r: {
    log_type?: unknown;
    route?: unknown;
    status?: unknown;
    start_time?: unknown;
    user?: unknown;
    status_details?: unknown;
    response_flags?: unknown;
  } | null;
  try {
    r = JSON.parse(text);
  } catch {
    return null;
  }
  if (!r || r.log_type !== "offmenu-access") return null;
  const app = appOf(r.route);
  const status = Number(r.status);
  const time = ms(r.start_time);
  if (!app || typeof r.user !== "string" || r.user === "" || !Number.isFinite(time)) return null;
  const noEndpoint =
    status === 503 &&
    (r.status_details === "direct_response" ||
      String(r.response_flags ?? "")
        .split(",")
        .includes("UH"));
  return (Number.isInteger(status) && status < 400) || noEndpoint ? { app, time } : null;
}

/** The idle minutes a Deployment carries, or null when it carries none (an app) or one that is not whole minutes 1 to 1440 (left alone). */
export function idleMinutesOf(deployment: Deployment, keys: Keys = DEFAULT_KEYS): number | null | "invalid" {
  const value = deployment.metadata?.annotations?.[idleKeyOf(keys)];
  if (value === undefined) return null;
  return MINUTES.test(value) && Number(value) <= 1440 ? Number(value) : "invalid";
}

/**
 * What one Deployment should look like. `lastVisit`: newest permitted visit seen in the log (ms) or
 * undefined. `now` (ms): the time, read only for a Deployment with idle minutes. Returns null when the
 * Deployment is not the controller's (no valid asleep-since, not the app's own Deployment, an idle time
 * that is not whole minutes), else { app, replicas, wokenAt, change, event }.
 */
export function desired(deployment: Deployment, lastVisit: number | undefined, keys: Keys = DEFAULT_KEYS, now: number = Number.NaN): Desired | null {
  const { name, namespace, annotations = {} } = deployment.metadata ?? {};
  if (!name || name !== namespace || !APP.test(name)) return null;
  const asleep = ms(annotations[keys.asleep]);
  if (!Number.isFinite(asleep)) return null;
  const idle = idleMinutesOf(deployment, keys);
  if (idle === "invalid") return null;
  if (idle !== null) return desiredIdle(deployment, name, asleep, idle, lastVisit, keys, now);
  let woken = ms(annotations[keys.woken]);
  let event: Desired["event"] = null;
  // The first permitted visit after asleep-since wakes it. Later visits change nothing (no write
  // per page view); a newer asleep-since (the app slept again) needs a newer visit.
  // lastVisit!: Number.isFinite is true only for a number.
  if (Number.isFinite(lastVisit) && lastVisit! > asleep && !(woken > asleep)) {
    event = "wake";
    woken = lastVisit!;
  }
  const replicas = woken > asleep ? 1 : 0;
  const current = deployment.spec?.replicas;
  // Keep the stored text as it is unless this is a new wake, so an unchanged value is no change.
  const wokenAt = event === "wake" ? iso(woken) : Number.isFinite(woken) ? annotations[keys.woken] : null;
  const change = current !== replicas || (wokenAt !== null && wokenAt !== annotations[keys.woken]);
  if (!event && current !== replicas) event = replicas === 0 ? "sleep" : "wake";
  return { app: name, replicas, wokenAt, change, event: change ? event : null };
}

/** desired() for a Deployment with idle minutes (a preview): active for `idle` minutes after the newest of asleep-since, woken-at and the last visit. */
function desiredIdle(
  deployment: Deployment,
  app: string,
  asleep: number,
  idle: number,
  lastVisit: number | undefined,
  keys: Keys,
  now: number,
): Desired | null {
  if (!Number.isFinite(now)) return null;
  const annotations = deployment.metadata?.annotations ?? {};
  const stored = ms(annotations[keys.woken]);
  const visit = Number.isFinite(lastVisit) ? (lastVisit as number) : Number.NaN;
  const newest = Math.max(asleep, Number.isFinite(stored) ? stored : -Infinity, Number.isFinite(visit) ? visit : -Infinity);
  const active = now - newest < idle * 60_000;
  const current = deployment.spec?.replicas;
  const replicas = active ? 1 : 0;
  // A permitted visit while the Deployment is at 0 is a wake, recorded in woken-at; at 1 a visit writes nothing
  // (no write per page view), so after a restart woken-at is the floor of the last activity.
  const wake = active && current === 0 && Number.isFinite(visit) && visit === newest && visit > asleep && !(stored >= visit);
  const wokenAt = wake ? iso(visit) : Number.isFinite(stored) ? annotations[keys.woken] : null;
  const change = current !== replicas || (wokenAt !== null && wokenAt !== annotations[keys.woken]);
  const event = !change ? null : wake || replicas === 1 ? "wake" : "sleep";
  return { app, replicas, wokenAt, change, event };
}

/** The server-side apply body: only the fields this controller owns. */
export function applyBody(app: string, want: Pick<Desired, "replicas" | "wokenAt">, keys: Keys = DEFAULT_KEYS): ApplyBody {
  const metadata: ApplyBody["metadata"] = { name: app, namespace: app };
  if (want.wokenAt) metadata.annotations = { [keys.woken]: want.wokenAt };
  return { apiVersion: "apps/v1", kind: "Deployment", metadata, spec: { replicas: want.replicas } };
}

// ---- the controller --------------------------------------------------------------------------

export class SleepController {
  declare kube: SleepKube;
  declare keys: Keys;
  declare now: () => number;
  declare log: (event: LogEvent) => void;
  declare lastVisit: Map<string, number>;
  declare asleep: Set<string>;
  declare followers: Map<string, { since: string; active: boolean }>;
  declare startSince: string;
  declare lastOk: number;
  declare pending: Promise<void> | null;

  constructor({
    kube,
    keys = DEFAULT_KEYS,
    now = () => Date.now(),
    log = (e) => console.log(JSON.stringify(e)),
    lookbackSeconds = 900,
  }: {
    kube: SleepKube;
    keys?: Keys;
    now?: () => number;
    log?: (event: LogEvent) => void;
    lookbackSeconds?: number;
  }) {
    this.kube = kube;
    this.keys = keys;
    this.now = now;
    this.log = (event) => log({ at: iso(this.now()), ...event });
    this.lastVisit = new Map();
    this.asleep = new Set();
    this.followers = new Map(); // pod uid -> { since, active }
    this.startSince = iso(this.now() - lookbackSeconds * 1000);
    this.lastOk = this.now();
    this.pending = null;
  }

  /** One log line from an Envoy pod. Returns true if it calls for a reconcile now. */
  onLine(line: string): boolean {
    const m = KUBELET_TS.exec(line);
    const visit = visitOf(m ? line.slice(m[0].length) : line);
    if (!visit) return false;
    // The first visit of an app compares undefined >= time, which is false, so it is stored.
    if (!(this.lastVisit.get(visit.app)! >= visit.time)) this.lastVisit.set(visit.app, visit.time);
    return this.asleep.has(visit.app);
  }

  async reconcile(): Promise<void> {
    const deployments = await this.kube.listDeployments();
    this.lastOk = this.now();
    const asleep = new Set<string>();
    for (const d of deployments) {
      // A Deployment with no name finds no visit, and desired() returns null for it.
      const want = desired(d, this.lastVisit.get(d.metadata?.name as string), this.keys, this.now());
      if (!want) continue;
      if (want.replicas === 0) asleep.add(want.app);
      if (!want.change) continue;
      try {
        await this.kube.apply(want.app, applyBody(want.app, want, this.keys));
        this.log({ event: want.event, app: want.app, replicas: want.replicas, asleepSince: d.metadata!.annotations![this.keys.asleep], wokenAt: want.wokenAt });
        if (want.replicas === 1) asleep.delete(want.app);
      } catch (error) {
        this.log({ event: "apply-failed", app: want.app, error: error.message.slice(0, 300) });
      }
    }
    this.asleep = asleep;
  }

  /** Starts a follower for every Envoy pod without one. */
  async follow(): Promise<void> {
    const pods = await this.kube.listEnvoyPods();
    for (const pod of pods) {
      const uid = pod.metadata.uid;
      const f = this.followers.get(uid) ?? { since: this.startSince, active: false };
      this.followers.set(uid, f);
      if (f.active || pod.status?.phase !== "Running") continue;
      f.active = true;
      this.kube
        .followLog(pod, f.since, (line) => {
          const ts = KUBELET_TS.exec(line)?.[1];
          if (ts) f.since = ts;
          if (this.onLine(line)) this.soon();
        })
        .catch((error) => this.log({ event: "follow-failed", pod: pod.metadata.name, error: error.message.slice(0, 200) }))
        .finally(() => (f.active = false));
    }
    const live = new Set(pods.map((p) => p.metadata.uid));
    for (const uid of this.followers.keys()) if (!live.has(uid)) this.followers.delete(uid);
  }

  /** A reconcile as soon as possible, at most one queued. */
  soon(): void {
    if (this.pending) return;
    this.pending = Promise.resolve()
      .then(() => this.reconcile())
      .catch((error) => this.log({ event: "reconcile-failed", error: error.message.slice(0, 300) }))
      .finally(() => (this.pending = null));
  }
}

// ---- real client -------------------------------------------------------------------------------

export function kubeClient(env: NodeJS.ProcessEnv): SleepKube {
  const api = env.OFFMENU_KUBE_API ?? `https://${env.KUBERNETES_SERVICE_HOST}:${env.KUBERNETES_SERVICE_PORT}`;
  const ns = env.OFFMENU_ENVOY_NAMESPACE ?? "envoy-gateway-system";
  const selector =
    env.OFFMENU_ENVOY_SELECTOR ?? "app.kubernetes.io/name=envoy,app.kubernetes.io/component=proxy,gateway.envoyproxy.io/owning-gateway-name=offmenu";
  const ca = env.OFFMENU_KUBE_CA_FILE ? readFileSync(env.OFFMENU_KUBE_CA_FILE) : undefined;
  const open = (
    path: string,
    { method = "GET", headers = {}, body, timeout = 30_000 }: { method?: string; headers?: Record<string, string>; body?: string; timeout?: number } = {},
  ) => {
    const u = new URL(api + path);
    // Either module's request takes these options; plain http ignores the TLS field `ca`.
    const lib: Pick<typeof https, "request"> = u.protocol === "https:" ? https : http;
    // Read every time: the kubelet rotates the projected token.
    const token = readFileSync(env.OFFMENU_KUBE_TOKEN_FILE!, "utf8").trim();
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = lib.request(u, { method, headers: { authorization: `Bearer ${token}`, ...headers }, ca, timeout }, resolve);
      req.on("timeout", () => req.destroy(new Error(`timeout: ${method} ${u.pathname}`)));
      req.on("error", reject);
      req.end(body);
    });
  };
  const call = async (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const res = await open(path, init);
    const chunks: Buffer[] = [];
    for await (const c of res) chunks.push(c);
    const text = Buffer.concat(chunks).toString("utf8");
    // A response to a client request always has a status code.
    if (res.statusCode! < 200 || res.statusCode! > 299)
      throw new Error(`${init?.method ?? "GET"} ${path.split("?")[0]}: ${res.statusCode} ${text.slice(0, 300)}`);
    return text;
  };
  return {
    async listDeployments() {
      const q = new URLSearchParams({ labelSelector: "app.kubernetes.io/part-of=offmenu" });
      return (JSON.parse(await call(`/apis/apps/v1/deployments?${q}`)) as { items: Deployment[] }).items;
    },
    async apply(app, body) {
      const q = new URLSearchParams({ fieldManager: MANAGER, fieldValidation: "Strict" });
      // No force: if anyone else (Flux) still owns replicas, the conflict is reported, not overridden.
      await call(`/apis/apps/v1/namespaces/${app}/deployments/${app}?${q}`, {
        method: "PATCH",
        headers: { "content-type": "application/apply-patch+yaml" },
        body: JSON.stringify(body),
      });
    },
    async listEnvoyPods() {
      return (JSON.parse(await call(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(selector)}`)) as { items: EnvoyPod[] }).items;
    },
    async followLog(pod, sinceTime, onLine) {
      const q = new URLSearchParams({ container: "envoy", timestamps: "true", follow: "true", sinceTime: sinceTime.replace(/\.\d+Z$/, "Z") });
      // The stream stays open while Envoy runs; the API server ends it after a while, and the
      // next tick reopens it from the last line read.
      const res = await open(`/api/v1/namespaces/${ns}/pods/${pod.metadata.name}/log?${q}`, { timeout: 0 });
      if (res.statusCode !== 200) {
        res.resume();
        throw new Error(`log ${pod.metadata.name}: ${res.statusCode}`);
      }
      let rest = "";
      for await (const chunk of res) {
        const lines = (rest + chunk.toString("utf8")).split("\n");
        rest = lines.pop()!;
        for (const line of lines) onLine(line);
      }
    },
  };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const keys = env.OFFMENU_ANNOTATION_PREFIX === undefined ? DEFAULT_KEYS : keysFor(env.OFFMENU_ANNOTATION_PREFIX);
  const controller = new SleepController({ kube: kubeClient(env), keys, lookbackSeconds: Number(env.OFFMENU_LOOKBACK_SECONDS ?? 900) });
  const every = Number(env.OFFMENU_RECONCILE_SECONDS ?? 10) * 1000;
  const stuck = Number(env.OFFMENU_STUCK_SECONDS ?? 300) * 1000;
  controller.log({ event: "started", reconcileSeconds: every / 1000, asleepKey: keys.asleep });
  const tick = async () => {
    try {
      await controller.follow();
    } catch (error) {
      controller.log({ event: "follow-list-failed", error: error.message.slice(0, 300) });
    }
    controller.soon();
    await controller.pending;
    if (Date.now() - controller.lastOk > stuck) {
      controller.log({ event: "stuck", seconds: stuck / 1000 });
      process.exit(1);
    }
  };
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, every));
  }
}

if (process.argv[1]?.endsWith("/sleep.ts")) main();
