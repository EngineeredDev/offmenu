// offmenu access-log collector.
//
// Reads Envoy's access log through the Kubernetes API (pods/log of the Envoy proxy pods in
// envoy-gateway-system, the same lines `kubectl logs` shows), keeps the records that have a
// route, and writes them to the access log bucket:
//
//   records/<app>/<YYYY-MM-DD>/<flush time>-<4 hex>.ndjson   one Envoy record per line, plus "app"
//   state/summary.json                                       heartbeat, cursors, gaps, last visit per app
//
// The cursor (the kubelet timestamp of the last line read, per Envoy pod) is saved in the summary
// only after the records before it are in the bucket, so a restart re-reads from there: at least
// once, never silently skipped. What the kubelet no longer holds is recorded as a gap.
//
// No dependencies: Node's https for the API server (cluster CA), and the platform's Cloud Storage store
// (providers/storage/gcs.ts, node: only; the image copies it) for the bucket. Google access is keyless, as in
// the projected ServiceAccount token is exchanged at sts.googleapis.com
// for a federated access token, used directly on the bucket.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

import { jsonApiStore } from "../../../providers/storage/gcs.ts";
import { s3Store } from "../../../providers/storage/s3.ts";
import { podCredentials } from "../../../providers/storage/sts.ts";
import type { ApiFetch } from "../../../providers/storage/gcs.ts";
import { StoreError, asRevision } from "../../../providers/storage/types.ts";

export const VERSION = 1;
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ROUTE = /^httproute\/([^/]+)\//;
const KUBELET_TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/;
const DAY = /^\d{4}-\d\d-\d\d$/;
const MAX_GAPS = 100;

/** A stored record: Envoy's access log fields as Envoy wrote them, plus the app. */
export interface AccessRecord {
  app: string;
  [field: string]: unknown;
}

/** A stretch of log that could not be read, and why. */
export interface Gap {
  from: string;
  to: string;
  reason: string;
}

/** How far one Envoy pod (by uid) was read, and the container instance that was read. */
export interface Cursor {
  pod: string;
  ts: string | null;
  restarts: number;
  startedAt: string;
  polled: string | null;
}

/** The days of refusal counts the summary keeps per app. */
export const REFUSED_DAYS = 14;

/** state/summary.json: heartbeat, cursors, gaps, the last visit per app and the refused requests per app and day. */
export interface Summary {
  v: number;
  started: string;
  updated: string | null;
  readThrough: string | null;
  historySince: string | null;
  gaps: Gap[];
  lastVisit: Record<string, string>;
  /** { <app>: { <UTC day>: <count> } }, the last REFUSED_DAYS days, counts only. */
  refused?: Record<string, Record<string, number>>;
  /** When counting began: a summary written by an older collector has neither field. */
  refusedSince?: string;
  cursors: Record<string, Cursor>;
}

/** The fields of an Envoy pod the collector reads. */
export interface Pod {
  metadata: { name: string; uid: string };
  status?: { containerStatuses?: { name: string; restartCount?: number; state?: { running?: { startedAt?: string }; terminated?: { startedAt?: string } } }[] };
}

/** What the collector calls on the Kubernetes API (kubeClient below, or a fake in the tests). */
export interface Kube {
  listPods(): Promise<Pod[]>;
  readLog(pod: Pod, options: { sinceTime?: string; previous?: boolean; limitBytes?: number }): Promise<string>;
}

/** What the collector calls on the bucket (storeClient below, or a fake in the tests). */
export interface Store {
  get(name: string): Promise<string | null>;
  put(name: string, body: string, options?: { ifGenerationMatch?: number }): Promise<void>;
}

type Log = (event: string, fields: Record<string, unknown>) => void;

// ---- pure helpers ---------------------------------------------------------------------------

/** A kubelet RFC 3339 timestamp with 9 fraction digits, so timestamps compare as strings. */
export function normTs(ts: unknown): string | null {
  const m = typeof ts === "string" ? KUBELET_TS.exec(ts) : null;
  return m ? `${m[1]}.${(m[2] ?? "").padEnd(9, "0")}Z` : null;
}

/** `kubectl logs --timestamps` line -> { ts, text }, or null. */
export function parseLine(line: string): { ts: string; text: string } | null {
  const space = line.indexOf(" ");
  const ts = space > 0 ? normTs(line.slice(0, space)) : null;
  return ts ? { ts, text: line.slice(space + 1) } : null;
}

/** The app of a route name: its namespace (every app's route lives in a namespace named after it). */
export function appOf(route: unknown): string | null {
  const ns = typeof route === "string" ? ROUTE.exec(route)?.[1] : null;
  return ns && ns.length <= 63 && APP.test(ns) ? ns : null;
}

/** An Envoy line -> the stored record ({ app, ...Envoy's fields }), or null if it is not one we keep. */
export function toRecord(text: string): AccessRecord | null {
  if (text[0] !== "{") return null;
  let entry: { log_type?: unknown; route?: unknown } | null;
  try {
    entry = JSON.parse(text);
  } catch {
    return null;
  }
  if (!entry || entry.log_type !== "offmenu-access") return null;
  const app = appOf(entry.route);
  return app ? { app, ...entry } : null;
}

/**
 * What counts as a visit for the reaper: a route, a verified user, and a status below 400,
 * or Envoy's own 503 for a route with no ready endpoint (status_details "direct_response", or
 * response flag UH). That 503 is a permitted visitor waking a sleeping app (the JWT and
 * RBAC filters ran before it, so a denied visitor gets 401 or 403 instead), and it must count as
 * activity even if the visitor leaves before the app is up. The app's own 503 does not count.
 */
export function isVisit(record: Record<string, unknown>): boolean {
  const status = Number(record.status);
  if (typeof record.user !== "string" || record.user === "" || !Number.isInteger(status)) return false;
  const noEndpoint =
    status === 503 &&
    (record.status_details === "direct_response" ||
      String(record.response_flags ?? "")
        .split(",")
        .includes("UH"));
  return status < 400 || noEndpoint;
}

/**
 * A refused request is Envoy's own 401 or 403 on an app's route (the JWT filter or the RBAC rule),
 * not the app's answer (status_details "via_upstream"). Judged by status and route only: the count keeps no user,
 * address or path.
 */
export function isRefusal(record: Record<string, unknown>): boolean {
  const status = Number(record.status);
  return (status === 401 || status === 403) && record.status_details !== "via_upstream";
}

/** `refused` without the days older than REFUSED_DAYS before `today` (a UTC day), and without an app left with none. */
export function pruneRefused(refused: Record<string, Record<string, number>>, today: string): Record<string, Record<string, number>> {
  const oldest = new Date(Date.parse(`${today}T00:00:00Z`) - (REFUSED_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const kept: Record<string, Record<string, number>> = {};
  for (const [app, days] of Object.entries(refused)) {
    const recent = Object.fromEntries(Object.entries(days).filter(([day]) => day >= oldest));
    if (Object.keys(recent).length) kept[app] = recent;
  }
  return kept;
}

/** The UTC day a record belongs to: its start_time, else the kubelet's time. */
export function dayOf(record: Record<string, unknown>, ts: string): string {
  const day = typeof record.start_time === "string" ? record.start_time.slice(0, 10) : "";
  return DAY.test(day) ? day : ts.slice(0, 10);
}

export const objectName = (app: string, day: string, stamp: string): string => `records/${app}/${day}/${stamp}.ndjson`;
const compact = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export function newSummary(now: string): Summary {
  return {
    v: VERSION,
    started: now,
    updated: null,
    readThrough: null,
    historySince: null,
    gaps: [],
    lastVisit: {},
    refused: {},
    refusedSince: now,
    cursors: {},
  };
}

// ---- the collector --------------------------------------------------------------------------

/**
 * kube:  { listPods(): [pod], readLog(pod, { sinceTime, previous, limitBytes }): string }
 * store: { get(name): string | null, put(name, body, { ifGenerationMatch }) }
 */
export class Collector {
  declare kube: Kube;
  declare store: Store;
  declare now: () => string;
  declare log: Log;
  declare maxBytes: number;
  declare buffer: Map<string, string[]>;
  declare buffered: number;
  /** null until load(). */
  declare summary: Summary | null;

  constructor({
    kube,
    store,
    now = () => new Date().toISOString(),
    log = () => {},
    maxBytes = 2 * 1024 * 1024,
  }: {
    kube: Kube;
    store: Store;
    now?: () => string;
    log?: Log;
    maxBytes?: number;
  }) {
    Object.assign(this, { kube, store, now, log, maxBytes });
    this.buffer = new Map(); // "<app>\n<day>" -> [line]
    this.buffered = 0;
    this.summary = null;
  }

  async load() {
    const text = await this.store.get("state/summary.json");
    this.summary = text ? (JSON.parse(text) as Summary) : newSummary(this.now());
    if (this.summary.v !== VERSION) throw new Error(`state/summary.json has version ${this.summary.v}, expected ${VERSION}`);
    this.summary.started = this.now();
    // An older summary has no counts: counting starts now.
    this.summary.refused ??= {};
    this.summary.refusedSince ??= this.now();
  }

  gap(from: string | null, to: string | null, reason: string) {
    const s = this.summary!;
    if (!from || !to || to <= from) return;
    s.gaps.push({ from, to, reason });
    this.log("gap", { from, to, reason });
    while (s.gaps.length > MAX_GAPS) {
      const dropped = s.gaps.shift()!;
      if (!s.historySince || s.historySince < dropped.to) s.historySince = dropped.to;
    }
  }

  add(ts: string, text: string) {
    const record = toRecord(text);
    if (!record) return;
    const key = `${record.app}\n${dayOf(record, ts)}`;
    const line = JSON.stringify(record);
    if (!this.buffer.has(key)) this.buffer.set(key, []);
    this.buffer.get(key)!.push(line);
    this.buffered += line.length + 1;
    if (isRefusal(record)) this.countRefusal(record.app, dayOf(record, ts));
    if (isVisit(record)) {
      const last = this.summary!.lastVisit[record.app];
      const time = typeof record.start_time === "string" ? record.start_time : ts;
      if (!last || last < time) this.summary!.lastVisit[record.app] = time;
    }
  }

  /** One more refused request for `app` on `day`. Own-property reads: `constructor` is a valid app name. */
  countRefusal(app: string, day: string) {
    const refused = (this.summary!.refused ??= {});
    const days = Object.hasOwn(refused, app) ? refused[app] : (refused[app] = {});
    days[day] = (Object.hasOwn(days, day) ? days[day] : 0) + 1;
  }

  /** Reads one container's log after `cursor`; returns { last, full }. Partial last lines are left for next time. */
  async read(pod: Pod, cursor: string | null, { previous = false } = {}): Promise<{ last: string | null; full: boolean }> {
    const sinceTime = cursor ? cursor.slice(0, 19) + "Z" : undefined;
    const body = await this.kube.readLog(pod, { sinceTime, previous, limitBytes: this.maxBytes });
    // The last element is "" after a final newline, or a line cut by limitBytes: read it next time.
    const complete = body.split("\n").slice(0, -1);
    let last = cursor;
    for (const line of complete) {
      const parsed = parseLine(line);
      if (!parsed || (last && parsed.ts <= last)) continue;
      this.add(parsed.ts, parsed.text);
      last = parsed.ts;
    }
    return { last, full: Buffer.byteLength(body) >= this.maxBytes };
  }

  async oldest(pod: Pod): Promise<string | null> {
    const body = await this.kube.readLog(pod, { limitBytes: 64 });
    return parseLine(body.split("\n")[0] ?? "")?.ts ?? null;
  }

  /** One pass over every Envoy pod. Returns true when a pod has more to read right away. */
  async poll(): Promise<boolean> {
    const s = this.summary!;
    const pods = await this.kube.listPods();
    const now = this.now();
    let more = false;
    const live = new Set();
    // First run ever: the history starts where every pod's available log starts.
    const first = !s.historySince;
    const since: string[] = [];
    for (const pod of pods) {
      const uid = pod.metadata.uid;
      const status = (pod.status?.containerStatuses ?? []).find((c) => c.name === "envoy");
      const startedAt = normTs(status?.state?.running?.startedAt ?? status?.state?.terminated?.startedAt ?? null);
      if (!status || !startedAt) continue; // not started yet; nothing to read
      live.add(uid);
      const restarts = status.restartCount ?? 0;
      let cur = s.cursors[uid];
      if (!cur) {
        cur = s.cursors[uid] = { pod: pod.metadata.name, ts: null, restarts, startedAt, polled: null };
      }
      if (restarts > cur.restarts) {
        // The kubelet keeps exactly one previous instance of a container.
        if (restarts === cur.restarts + 1 && cur.ts) {
          let r: { last: string | null; full: boolean };
          do ((r = await this.read(pod, cur.ts, { previous: true })), (cur.ts = r.last));
          while (r.full);
        } else {
          this.gap(cur.ts ?? cur.startedAt, startedAt, "envoy restarted more than once while unread");
        }
        Object.assign(cur, { ts: null, restarts, startedAt });
      }
      // The API serves only the kubelet's current log file. If its first line is newer than the
      // cursor, the file was rotated: lines between the two may be lost (or there were none).
      // A container seen for the first time is read from its first line; Envoy logs nothing at
      // start at its default level, so a late first line proves nothing there.
      if (cur.ts || first) {
        const oldest = await this.oldest(pod);
        if (cur.ts && oldest && oldest > cur.ts) this.gap(cur.ts, oldest, "rotated away by the kubelet before it was read");
        if (first) since.push(oldest ?? startedAt);
      }
      const r = await this.read(pod, cur.ts);
      cur.ts = r.last;
      cur.polled = now;
      more ||= r.full;
    }
    for (const [uid, cur] of Object.entries(s.cursors)) {
      if (live.has(uid)) continue;
      // Lines written after the last read of a pod that is gone cannot be read any more.
      this.gap(cur.polled ?? cur.ts ?? cur.startedAt, now, `envoy pod ${cur.pod} gone`);
      delete s.cursors[uid];
    }
    if (first) s.historySince = since.length ? since.sort().at(-1)! : now;
    s.readThrough = now;
    return more;
  }

  /** Writes every buffered group, then the summary (the heartbeat and the cursors). */
  async flush(): Promise<number> {
    const stamp = `${compact(this.now())}-${randomBytes(2).toString("hex")}`;
    let objects = 0;
    for (const [key, lines] of [...this.buffer]) {
      const [app, day] = key.split("\n");
      await this.store.put(objectName(app, day, stamp), lines.join("\n") + "\n", { ifGenerationMatch: 0 });
      this.buffer.delete(key);
      this.buffered -= lines.reduce((n, l) => n + l.length + 1, 0);
      objects++;
    }
    this.buffered = Math.max(0, this.buffered);
    this.summary!.updated = this.now();
    this.summary!.refused = pruneRefused(this.summary!.refused ?? {}, this.now().slice(0, 10));
    await this.store.put("state/summary.json", JSON.stringify(this.summary, null, 1) + "\n", {});
    return objects;
  }
}

// ---- real clients ---------------------------------------------------------------------------

function request(
  url: string,
  { method = "GET", headers = {}, body, ca }: { method?: string; headers?: Record<string, string>; body?: string; ca?: Buffer } = {},
): Promise<{ status: number | undefined; body: string }> {
  const u = new URL(url);
  // Either module's request takes these options; plain http ignores the TLS field `ca`.
  const lib: Pick<typeof https, "request"> = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers, ca, timeout: 60_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`timeout: ${u.host}`)));
    req.on("error", reject);
    req.end(body);
  });
}

export function kubeClient(env: NodeJS.ProcessEnv): Kube {
  const api = env.OFFMENU_KUBE_API ?? `https://${env.KUBERNETES_SERVICE_HOST}:${env.KUBERNETES_SERVICE_PORT}`;
  const ns = env.OFFMENU_ENVOY_NAMESPACE ?? "envoy-gateway-system";
  const selector =
    env.OFFMENU_ENVOY_SELECTOR ?? "app.kubernetes.io/name=envoy,app.kubernetes.io/component=proxy,gateway.envoyproxy.io/owning-gateway-name=offmenu";
  const ca = env.OFFMENU_KUBE_CA_FILE ? readFileSync(env.OFFMENU_KUBE_CA_FILE) : undefined;
  const get = async (path: string) => {
    // Read every time: the kubelet rotates the projected token.
    const token = readFileSync(env.OFFMENU_KUBE_TOKEN_FILE!, "utf8").trim();
    const res = await request(api + path, { headers: { authorization: `Bearer ${token}` }, ca });
    if (res.status !== 200) throw new Error(`GET ${path.split("?")[0]}: ${res.status} ${res.body.slice(0, 200)}`);
    return res.body;
  };
  return {
    async listPods() {
      return (JSON.parse(await get(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(selector)}`)) as { items: Pod[] }).items;
    },
    async readLog(pod, { sinceTime, previous, limitBytes }) {
      const q = new URLSearchParams({ container: "envoy", timestamps: "true" });
      if (sinceTime) q.set("sinceTime", sinceTime);
      if (previous) q.set("previous", "true");
      if (limitBytes) q.set("limitBytes", String(limitBytes));
      return get(`/api/v1/namespaces/${ns}/pods/${pod.metadata.name}/log?${q}`);
    },
  };
}

/** storeClient's seam for tests: the fetch both the token exchange and the bucket calls use. */
export interface StoreDeps {
  fetchImpl?: typeof fetch;
}

export function storeClient(env: NodeJS.ProcessEnv, { fetchImpl = fetch }: StoreDeps = {}): Store {
  const bucket = String(env.OFFMENU_BUCKET);
  const sts = env.OFFMENU_STS_URL ?? "https://sts.googleapis.com/v1/token";
  let cached: { token: string; until: number } | null = null;
  const token = async () => {
    if (cached && cached.until > Date.now()) return cached.token;
    const res = await fetchImpl(sts, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        audience: env.OFFMENU_STS_AUDIENCE,
        grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
        requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
        scope: "https://www.googleapis.com/auth/cloud-platform",
        subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
        subjectToken: readFileSync(env.OFFMENU_GCP_TOKEN_FILE!, "utf8").trim(),
      }),
      signal: AbortSignal.timeout(30_000),
      // Never follow a redirect: it would send the projected token to another host.
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) throw new Error(`token exchange: ${res.status} a redirect, refused`);
    const body = await res.text();
    if (!res.ok) throw new Error(`token exchange: ${res.status} ${body.slice(0, 200)}`);
    const { access_token: t, expires_in: ttl = 3600 }: { access_token?: string; expires_in?: number } = JSON.parse(body);
    if (!t) throw new Error("token exchange returned no access token");
    cached = { token: t, until: Date.now() + Math.max(60, ttl - 300) * 1000 };
    return t;
  };
  const store = jsonApiStore({
    base: env.OFFMENU_STORAGE_URL ?? "https://storage.googleapis.com",
    token,
    fetchImpl: fetchImpl as unknown as ApiFetch,
    timeout: 60_000,
    errorTextLength: 200,
  });
  /** A 401 drops the cached token, so the next call exchanges again. */
  const forget = (error: unknown) => {
    if (error instanceof StoreError && error.status === 401) cached = null;
    return error;
  };
  return {
    async get(name) {
      try {
        const read = await store.get(bucket, name);
        return read ? read.body.toString("utf8") : null;
      } catch (error) {
        throw forget(error);
      }
    },
    async put(name, body, { ifGenerationMatch } = {}) {
      const precondition =
        ifGenerationMatch === undefined ? {} : ifGenerationMatch === 0 ? { ifAbsent: true as const } : { ifRevision: asRevision(String(ifGenerationMatch)) };
      try {
        await store.put(bucket, name, Buffer.from(body), {
          ...precondition,
          contentType: name.endsWith(".json") ? "application/json" : "application/x-ndjson",
        });
      } catch (error) {
        throw forget(error);
      }
    },
  };
}

/**
 * The same calls on S3 (providers.storage s3, cloud profile), signed with the collector's role from its
 * web-identity token (providers/storage/sts.ts; the four AWS_* variables of the s3 collector-env part). OFFMENU_STORAGE_URL
 * is the S3 endpoint and OFFMENU_S3_PATH_STYLE says how buckets are addressed. A pod's store writes only to its bucket
 * and reads no probe record. A record is create-only (If-None-Match: *); the
 * summary is overwritten.
 */
export function s3StoreClient(env: NodeJS.ProcessEnv, { fetchImpl = fetch }: StoreDeps = {}): Store {
  const bucket = String(env.OFFMENU_BUCKET);
  if (!env.OFFMENU_STORAGE_URL || !env.AWS_REGION) throw new Error("the S3 collector needs OFFMENU_STORAGE_URL and AWS_REGION");
  const store = s3Store({
    endpoint: env.OFFMENU_STORAGE_URL,
    region: env.AWS_REGION,
    pathStyle: env.OFFMENU_S3_PATH_STYLE === "true",
    credentials: podCredentials(env, "offmenu-access-log-collector", fetchImpl as unknown as ApiFetch),
    writes: { pod: { bucket } },
    fetchImpl: fetchImpl as unknown as ApiFetch,
    timeout: 60_000,
    errorTextLength: 200,
  });
  return {
    async get(name) {
      const read = await store.get(bucket, name);
      return read ? read.body.toString("utf8") : null;
    },
    async put(name, body, { ifGenerationMatch } = {}) {
      if (ifGenerationMatch !== undefined && ifGenerationMatch !== 0) throw new Error("the S3 collector writes create-only or unconditionally");
      const contentType = name.endsWith(".json") ? "application/json" : "application/x-ndjson";
      await store.put(bucket, name, Buffer.from(body), ifGenerationMatch === 0 ? { ifAbsent: true, contentType } : { contentType });
    },
  };
}

// ---- main loop ------------------------------------------------------------------------------

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const log = (event: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
  const pollMs = Number(env.OFFMENU_POLL_SECONDS ?? 30) * 1000;
  const flushMs = Number(env.OFFMENU_FLUSH_SECONDS ?? 600) * 1000;
  // No successful flush for this long: exit, so the kubelet restarts the container and it shows.
  const stuckMs = Number(env.OFFMENU_STUCK_SECONDS ?? 1800) * 1000;
  const once = env.OFFMENU_ONCE === "1";
  const c = new Collector({ kube: kubeClient(env), store: env.AWS_ROLE_ARN ? s3StoreClient(env) : storeClient(env), log });

  for (let attempt = 1; ; attempt++) {
    try {
      await c.load();
      break;
    } catch (error) {
      // Never start from scratch over an unreadable summary: that would re-read and duplicate.
      log("load-failed", { attempt, error: error.message });
      if (once || attempt >= 20) throw error;
      await new Promise((r) => setTimeout(r, Math.min(60_000, 2000 * attempt)));
    }
  }
  log("started", { version: VERSION, readThrough: c.summary!.readThrough, cursors: Object.keys(c.summary!.cursors).length });

  let stopping = false;
  let wake: ((value?: unknown) => void) | null = null;
  const stop = () => {
    stopping = true;
    wake?.();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  let lastFlush = Date.now();
  let lastOk = Date.now();
  // The summary is written only after a poll that read every Envoy pod, so a fresh summary always
  // means "reading works", and its cursors match what is in the bucket.
  let pollOk = false;
  while (true) {
    let more = false;
    if (!stopping) {
      try {
        more = await c.poll();
        pollOk = true;
      } catch (error) {
        pollOk = false;
        log("poll-failed", { error: error.message });
      }
    }
    if (pollOk && (stopping || once || more || c.buffered >= c.maxBytes || Date.now() - lastFlush >= flushMs)) {
      try {
        const objects = await c.flush();
        lastFlush = lastOk = Date.now();
        log("flushed", { objects, readThrough: c.summary!.readThrough });
      } catch (error) {
        log("flush-failed", { error: error.message, buffered: c.buffered });
        if (c.buffered > 8 * c.maxBytes) throw new Error("buffer too large; restarting re-reads from the saved cursor");
      }
    }
    if (stopping || once) return;
    if (Date.now() - lastOk > stuckMs) throw new Error(`no successful flush for ${stuckMs / 1000} s`);
    if (!more)
      await new Promise((r) => {
        wake = r;
        setTimeout(r, pollMs);
      });
  }
}

if (process.argv[1]?.endsWith("/collector.ts")) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.log(JSON.stringify({ time: new Date().toISOString(), event: "exit", error: error.message }));
      process.exit(1);
    },
  );
}
