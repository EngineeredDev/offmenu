// Fake bucket world and fake cluster for the reaper's lifecycle tests: lifecycle.test.ts runs them on
// the default configuration, acme.test.ts on another (the buckets and the project are arguments).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Kubectl } from "../cluster.ts";
import type { Buckets } from "../sources.ts";
import type { Gcloud } from "../../infra/scripts/lib.ts";
import { BUCKETS } from "./today.ts";

// any: the fake cluster keeps the objects kubectl create was given as parsed JSON, and the tests
// read into them (and into lookups that must find them) without checks; a missing one fails the test.
export type Json = any;
/** One object of the fake bucket: its text, generation and update time. */
export interface StoredObject {
  body: string;
  generation: string;
  updated: string;
}

export const OWNER = "jane.doe@example.org";
// 2027-03-01: after 2027-01-25, with 200 days of history.
export const NOW = Date.parse("2027-03-01T12:00:00.000Z");
export const iso = (ms: number) => new Date(ms).toISOString();
export const daysAgo = (d: number) => iso(NOW - d * 86400e3);
export const healthy = (lastVisit: Record<string, string> = {}) => ({
  v: 1,
  readThrough: iso(NOW - 5 * 60e3),
  historySince: "2026-08-01T00:00:00.000Z",
  gaps: [],
  lastVisit,
});

export function appsDir(owner: string = OWNER) {
  const dir = mkdtempSync(join(tmpdir(), "reaper-lifecycle-"));
  const head = (name: string, description: string) => `name: ${name}\ndescription: ${description}\nowner: ${owner}\ntier: 0\nsource:\n  laptop: true\n`;
  writeFileSync(
    join(dir, "throwaway-data.yaml"),
    `${head("throwaway-data", "Throwaway test app for the reaper, with data.")}type: container\naccess:\n  everyone: true\nport: 8080\ndatabase: sqlite\n`,
  );
  writeFileSync(
    join(dir, "throwaway-gone.yaml"),
    `${head("throwaway-gone", "Throwaway test app for the reaper, deleted.")}type: static\naccess:\n  everyone: true\n`,
  );
  writeFileSync(join(dir, "throwaway-fake.yaml"), `${head("throwaway-fake", "Looks disposable but is a real app.")}type: static\naccess:\n  everyone: true\n`);
  writeFileSync(
    join(dir, "notes.yaml"),
    `${head("notes", "Throwaway notes, but a real name.")}type: container\naccess:\n  everyone: true\nport: 8080\ndatabase: sqlite\n`,
  );
  writeFileSync(join(dir, "manuals.yaml"), `${head("manuals", "A static site.")}type: static\naccess:\n  everyone: true\n`);
  return dir;
}

/** A fake bucket world behind gcloud: objects by URL with generations; every write checks its precondition. */
export function fakeGcloud({
  summary = healthy(),
  objects = {},
  imageMissing = false,
  buckets = BUCKETS,
}: { summary?: unknown; objects?: Record<string, unknown>; imageMissing?: boolean; buckets?: Buckets } = {}) {
  const M = `gs://${buckets.manifests}`;
  const store = new Map<string, StoredObject>();
  let gen = 100;
  const put = (url: string, body: unknown) =>
    store.set(url, { body: typeof body === "string" ? body : JSON.stringify(body), generation: String(++gen), updated: iso(NOW - 1000 * gen) });
  for (const [url, body] of Object.entries(objects)) put(url, body);
  const calls: string[] = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
  const gcloud: Gcloud = async (args) => {
    calls.push(args.join(" "));
    const [a, b, c] = args;
    if (a === "storage" && b === "cat") {
      if (c === `gs://${buckets.accessLog}/state/summary.json`) return typeof summary === "string" ? fail(summary) : ok(JSON.stringify(summary));
      const [url, generation] = c.split("#");
      const o = store.get(url);
      if (!o || (generation && o.generation !== generation)) return fail(`ERROR: ${url}: not found: 404`);
      return ok(o.body);
    }
    if (a === "storage" && b === "objects" && args[2] === "list") {
      const pattern = args[3];
      if (pattern === `gs://${buckets.deployLog}/**` || pattern === `${M}/releases/*.json`) return ok("[]");
      const prefix = pattern.replace(/\*+$/, "");
      const found = [...store].filter(([url]) => url.startsWith(prefix) && (pattern.endsWith("**") || !url.slice(prefix.length).includes("/")));
      if (!found.length && pattern.endsWith("**")) return fail("ERROR: One or more URLs matched no objects.");
      return ok(JSON.stringify(found.map(([url, o]) => ({ name: url.replace(/^gs:\/\/[^/]+\//, ""), generation: o.generation, update_time: o.updated }))));
    }
    if (a === "storage" && b === "cp") {
      const url = args[3];
      const want = args[4].split("=")[1];
      const current = store.get(url);
      if ((want === "0" && current) || (want !== "0" && current?.generation !== want)) return fail("ERROR: HTTPError 412: Precondition Failed");
      put(url, readFileSync(args[2], "utf8"));
      return ok();
    }
    if (a === "storage" && b === "rm") {
      const url = args[2];
      if (args[3]?.startsWith("--if-generation-match=")) {
        if (store.get(url)?.generation !== args[3].split("=")[1]) return fail("ERROR: 412");
        store.delete(url);
        return ok();
      }
      const prefix = url.replace(/\*+$/, "");
      const hit = [...store.keys()].filter((u) => (url.endsWith("**") ? u.startsWith(prefix) : u === url));
      for (const u of hit) store.delete(u);
      return hit.length ? ok() : fail("ERROR: One or more URLs matched no objects.");
    }
    if (a === "artifacts" && b === "docker") return imageMissing ? fail("NOT_FOUND") : ok("sha256:x\n");
    if (a === "artifacts" && b === "packages") return ok();
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  const record = (prefix: string, app: string) => {
    const o = store.get(`${M}/${prefix}/${app}.json`);
    return o ? JSON.parse(o.body) : null;
  };
  return { gcloud, calls, store, record, put };
}

/**
 * A fake cluster: the app's Deployment, pods, claim `data`, snapshots and their contents, and the archive class
 * (its deletionPolicy, `archiveClassPolicy`, or null for no class).
 */
export function fakeCluster({
  deployment = true,
  pods = 0,
  claim = true,
  readyAfter = 1,
  project = "not-a-google-project",
  archiveClassPolicy = "Retain" as string | null,
} = {}) {
  const state: {
    deployment: boolean;
    pods: number;
    claim: Json;
    snapshots: Map<string, { spec: Json; polls: number }>;
    contents: Map<string, Json>;
    created: Json[];
  } = {
    deployment,
    pods,
    claim: claim ? { spec: { volumeName: "pv-1" }, status: { phase: "Bound" }, metadata: { labels: {} } } : null,
    snapshots: new Map(),
    contents: new Map(),
    created: [],
  };
  const calls: string[] = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const nf = (what: string) => ({ code: 1, stdout: "", stderr: `Error from server (NotFound): ${what} not found` });
  const kubectl: Kubectl = async (args, { input } = {}) => {
    calls.push(args.join(" "));
    const ns = args[0] === "-n" ? args[1] : null;
    const rest = ns ? args.slice(2) : args;
    const [verb, kind, name] = rest;
    if (verb === "get" && kind === "volumesnapshotclass")
      return archiveClassPolicy === null ? nf("volumesnapshotclasses") : ok(JSON.stringify({ metadata: { name }, deletionPolicy: archiveClassPolicy }));
    if (verb === "get" && kind === "deployment") return state.deployment ? ok(`deployment.apps/${name}`) : nf("deployments");
    if (verb === "get" && kind === "pods") return ok(JSON.stringify({ items: Array.from({ length: state.pods }, () => ({})) }));
    if (verb === "get" && kind === "pvc") return state.claim ? ok(JSON.stringify(state.claim)) : nf("persistentvolumeclaims");
    if (verb === "create") {
      const o = JSON.parse(input!);
      state.created.push(o);
      if (o.kind === "VolumeSnapshot") {
        if (state.snapshots.has(o.metadata.name)) return { code: 1, stdout: "", stderr: "AlreadyExists" };
        state.snapshots.set(o.metadata.name, { spec: o.spec, polls: 0 });
      } else if (o.kind === "PersistentVolumeClaim") {
        state.claim = { ...o, status: { phase: "Pending" } };
      }
      return ok(`${o.kind}/${o.metadata.name}`);
    }
    if (verb === "get" && kind === "volumesnapshot") {
      const s = state.snapshots.get(name);
      if (!s) return nf("volumesnapshots");
      s.polls += 1;
      const ready = s.polls > readyAfter;
      if (ready && !state.contents.has(`content-${name}`))
        state.contents.set(`content-${name}`, { deletionPolicy: "Retain", ns, handle: `projects/${project}/global/snapshots/snapshot-${name}` });
      return ok(
        JSON.stringify({
          spec: s.spec,
          status: ready ? { readyToUse: true, boundVolumeSnapshotContentName: `content-${name}`, restoreSize: "1Gi" } : { readyToUse: false },
        }),
      );
    }
    if (verb === "get" && kind === "volumesnapshotcontent") {
      const c = state.contents.get(name);
      return c
        ? ok(JSON.stringify({ spec: { deletionPolicy: c.deletionPolicy, volumeSnapshotRef: { namespace: c.ns } }, status: { snapshotHandle: c.handle } }))
        : nf("volumesnapshotcontents");
    }
    if (verb === "delete" && kind === "pvc") {
      state.claim = null;
      return ok();
    }
    if (verb === "patch" && kind === "volumesnapshotcontent") {
      state.contents.get(name).deletionPolicy = JSON.parse(rest[4].slice(3) || rest.at(-1)!).spec?.deletionPolicy ?? "Delete";
      return ok();
    }
    if (verb === "delete" && kind === "volumesnapshot") {
      state.snapshots.delete(name);
      const content = `content-${name}`;
      if (state.contents.get(content)?.deletionPolicy === "Delete") state.contents.delete(content);
      return ok();
    }
    throw new Error(`unexpected kubectl ${args.join(" ")}`);
  };
  return { kubectl, calls, state };
}
