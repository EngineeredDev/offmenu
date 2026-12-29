// What the generator makes of a
// preview record, every refusal, the invariants, the golden set `previews/` and invariant 2.
//
//   mise exec -- npx vitest run generator/previews.test.ts
//   UPDATE_GOLDEN=1 mise exec -- npx vitest run generator/previews.test.ts   rewrites testdata/golden/previews/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { settingsFrom } from "../manifest/settings.ts";
import { normalize, validateAll } from "../manifest/validate.ts";
import { readReleases } from "./cli.ts";
import { annotationKey, checkInvariants, generate, LITESTREAM, PRUNE_ANNOTATION, previewParentProblem } from "./generate.ts";
import type { GenerateResult, InvariantEntry, PreviewFolder } from "./generate.ts";
import { checkPreviewRecord, PREVIEW, previewHost, previewName, slotOf } from "./records.ts";
import type { PreviewRecord } from "./records.ts";
import { asUpWrites } from "./testdata/local/outputs.ts";

// Parsed output objects, changed in place by the tampering cases.
type Json = any;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const GOLDEN = here("./testdata/golden");
const CHECKED_IN = JSON.parse(readFileSync(here("./platform.json"), "utf8"));
const REGISTRY = CHECKED_IN.registry;
const CONFIG = {
  ...CHECKED_IN,
  static: { ...CHECKED_IN.static, image: `${REGISTRY}/static-base@sha256:${"5".repeat(64)}`, imageIsPlaceholder: false },
  dnsForwarder: { ...CHECKED_IN.dnsForwarder, enabled: false },
};
const FORWARDER = { ...CONFIG, dnsForwarder: { ...CONFIG.dnsForwarder, enabled: true } };
const KEY = { previewOf: annotationKey(CONFIG, "previewOf"), idle: annotationKey(CONFIG, "idleMinutes"), asleep: annotationKey(CONFIG, "asleepSince") };
const T0 = "2026-12-02T10:00:00.000Z";

/** The edit without its undefined values: `{ port: undefined }` removes the field. */
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const app = (edit: Record<string, unknown> = {}) =>
  normalize(
    defined({
      name: "notes",
      description: "A test app.",
      owner: "jane.doe@example.org",
      coOwner: "john.roe@example.org",
      tier: 0,
      source: { laptop: true },
      type: "container",
      port: 8080,
      database: "sqlite",
      access: { groups: ["offmenu-users"], users: ["alice@example.org"] },
      identity: { id: true },
      previews: true,
      ...edit,
    }),
  );
const site = (edit: Record<string, unknown> = {}) =>
  normalize(
    defined({
      name: "site",
      description: "A static site.",
      owner: "jane.doe@example.org",
      tier: 0,
      source: { laptop: true },
      type: "static",
      access: { everyone: true },
      previews: true,
      ...edit,
    }),
  );
const pg = (edit: Record<string, unknown> = {}) =>
  normalize(
    defined({
      name: "pgapp",
      description: "An app with Postgres.",
      owner: "jane.doe@example.org",
      tier: 0,
      source: { laptop: true },
      type: "container",
      port: 8080,
      services: { postgres: 18 },
      release: { command: ["/app/migrate"] },
      access: { groups: ["offmenu-users"] },
      previews: true,
      ...edit,
    }),
  );
const release = (name: string, c = "d") => ({ image: `${REGISTRY}/${name}@sha256:${c.repeat(64)}` });

/** A live record of `parent` number `number` in `slot`. */
function record(parent: string, number: number, slot: number, kind: "container" | "static", edit: Partial<PreviewRecord> = {}): PreviewRecord {
  return {
    v: 1,
    app: parent,
    number,
    slot,
    kind,
    image: kind === "container" ? `${REGISTRY}/${previewName(parent, slot)}@sha256:${"e".repeat(64)}` : null,
    site: kind === "static" ? `sha256:${"f".repeat(64)}` : null,
    updatedAt: T0,
    deletedAt: null,
    prunedAt: null,
    meta: { createdAt: T0, tool: "offmenu-cli/1", reason: null, source: { kind: "laptop", deployer: "jane.doe@example.org", revision: null, dirty: null } },
    ...edit,
  };
}
const previewsOf = (...records: PreviewRecord[]) => Object.fromEntries(records.map((r) => [`${r.app}/${r.number}`, r]));
const parse = (result: GenerateResult, path: string): Json => {
  const content = result.files.get(path);
  assert.ok(content, `${path} is generated`);
  return JSON.parse(content!);
};
const folderOf = (result: GenerateResult, dir: string) => [...result.files.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1));
const entriesOf = (result: GenerateResult): InvariantEntry[] =>
  [...result.files].map(([path, content]) => ({ dir: path.split("/")[0], object: JSON.parse(content) }));
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d).sort()) {
      const path = join(d, entry);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(relative(dir, path));
    }
  };
  walk(dir);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Names.

test("previewName and previewHost: one slot namespace and one DNS label per preview; slotOf reads a slot folder back", () => {
  assert.equal(previewName("notes", 2), "notes-pv2");
  assert.equal(previewHost("notes", 12, CONFIG), "notes-pr-12.offmenu.int");
  assert.equal(previewName("sixteen-chars-ok", 5).length, 20);
  assert.ok(`${"a".repeat(16)}-pr-999999`.length <= 63);
  assert.deepEqual(slotOf("notes-pv2"), { app: "notes", slot: 2 });
  assert.deepEqual(slotOf("a-pv1-pv3"), { app: "a-pv1", slot: 3 });
  for (const name of ["notes", "notes-pv0", "notes-pv6", "notes-pv10", "notes-pr-1", "x-pv1", "seventeen-chars-x-pv1", "Notes-pv1", "-pv1"]) {
    assert.equal(slotOf(name), null, name);
  }
});

test("property: previewName never equals a legal app name, and a legal app name is never a slot folder", () => {
  // Legal app names: the schema's pattern and reserved endings, every shape up to four segments over a small alphabet.
  const segments = ["a", "b1", "pv1", "pr", "pv", "0", "12", "x9", "pv5", "pr1"];
  const names = new Set<string>();
  const grow = (prefix: string, depth: number) => {
    if (depth === 0) return;
    for (const s of segments) {
      const name = prefix ? `${prefix}-${s}` : s;
      if (/^[a-z]/.test(name) && name.length <= 20) names.add(name);
      grow(name, depth - 1);
    }
  };
  grow("", 4);
  const legal = [...names].filter((name) => {
    try {
      normalize(site({ name, previews: undefined, access: { everyone: true } }));
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(legal.length > 1000, `${legal.length} legal names`);
  const legalSet = new Set(legal);
  for (const name of legal) {
    assert.equal(slotOf(name), null, `${name} is legal, so never a slot folder`);
    if (name.length > PREVIEW.maxParentName) continue;
    for (let slot = 1; slot <= PREVIEW.maxPerApp; slot += 1) assert.ok(!legalSet.has(previewName(name, slot)), `${previewName(name, slot)} is not legal`);
  }
});

// ---------------------------------------------------------------------------------------------
// Invariant 2: no record, no difference.

test("invariant 2: generate(m, c, r, s, a) equals generate(m, c, r, s, a, {}) for every golden set and the real apps/", () => {
  const sets: [string, Json[], Json, Json][] = [];
  const examples = validateAll(here("../manifest/examples/valid")).apps.map((a) => a.manifest);
  const exampleReleases = readReleases(here("./testdata/releases")).releases;
  sets.push(["examples", examples, CONFIG, exampleReleases], ["examples forwarder", examples, FORWARDER, exampleReleases]);
  sets.push(["examples operator", examples, { ...CONFIG, operatorMode: true }, exampleReleases]);
  const real = validateAll(here("../apps")).apps.map((a) => a.manifest);
  sets.push(["apps/", real, CHECKED_IN, { atlas: release("atlas"), notes: release("notes"), portal: release("portal") }]);
  const services = validateAll(here("../platform/services/acceptance/apps")).apps.map((a) => a.manifest);
  sets.push(["services", services, FORWARDER, { "throwaway-pg": release("throwaway-pg"), "throwaway-svc": release("throwaway-svc") }]);
  for (const [label, manifests, config, releases] of sets) {
    const sleeping = { [manifests[0].name]: { v: 1, asleepSince: T0, reason: "idle", idleDays: 75 } };
    const without = generate(manifests, config, releases, sleeping, {});
    const withEmpty = generate(manifests, config, releases, sleeping, {}, {});
    assert.deepEqual([...withEmpty.files], [...without.files], label);
    assert.deepEqual(withEmpty.summary, without.summary, label);
  }
});

test("a parent with previews: true and no record is generated exactly as without the field (the field reaches no object)", () => {
  const withField = generate([app(), site(), pg()], CONFIG, { notes: release("notes"), pgapp: release("pgapp") });
  const strip = (m: Json) => {
    const copy = structuredClone(m);
    delete copy.previews;
    return copy;
  };
  const without = generate([strip(app()), strip(site()), strip(pg())], CONFIG, { notes: release("notes"), pgapp: release("pgapp") });
  assert.deepEqual([...withField.files], [...without.files]);
});

// ---------------------------------------------------------------------------------------------
// What a preview gets.

test("a container preview with SQLite: slot namespace, preview host, the parent's access, a fresh claim, no Litestream, asleep-since and idle-minutes", () => {
  const result = generate([app()], CONFIG, { notes: release("notes") }, {}, {}, previewsOf(record("notes", 12, 2, "container")));
  assert.deepEqual(folderOf(result, "notes-pv2"), [
    "backendtrafficpolicy-notes-pv2.yaml",
    "deployment-notes-pv2.yaml",
    "httproute-notes-pv2.yaml",
    "limitrange-baseline.yaml",
    "namespace-notes-pv2.yaml",
    "networkpolicy-allow-dns-egress.yaml",
    "networkpolicy-allow-ingress-from-envoy.yaml",
    "networkpolicy-allow-public-egress.yaml",
    "networkpolicy-default-deny.yaml",
    "persistentvolumeclaim-data.yaml",
    "resourcequota-baseline.yaml",
    "securitypolicy-notes-pv2.yaml",
    "service-notes-pv2.yaml",
    "serviceaccount-default.yaml",
  ]);
  const ns = parse(result, "notes-pv2/namespace-notes-pv2.yaml");
  assert.deepEqual(ns.metadata.annotations, { [KEY.previewOf]: "notes" });
  const route = parse(result, "notes-pv2/httproute-notes-pv2.yaml");
  assert.deepEqual(route.spec.hostnames, ["notes-pr-12.offmenu.int"]);
  assert.deepEqual(route.spec.rules[0].backendRefs, [{ kind: "Service", name: "notes-pv2", port: 80 }]);
  // The parent's access and identity headers, exactly (only the route it targets differs).
  const policy = parse(result, "notes-pv2/securitypolicy-notes-pv2.yaml");
  const parentPolicy = parse(result, "notes/securitypolicy-notes.yaml");
  assert.deepEqual(policy.spec.jwt, parentPolicy.spec.jwt);
  assert.deepEqual(policy.spec.authorization, parentPolicy.spec.authorization);
  assert.deepEqual(policy.spec.targetRefs, [{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "notes-pv2" }]);
  assert.deepEqual(policy.metadata.annotations, parentPolicy.metadata.annotations, "the parent's owners");
  const d = parse(result, "notes-pv2/deployment-notes-pv2.yaml");
  assert.equal("replicas" in d.spec, false);
  assert.equal(d.metadata.annotations[KEY.asleep], T0);
  assert.equal(d.metadata.annotations[KEY.idle], "60");
  const pod = d.spec.template.spec;
  assert.equal(pod.initContainers, undefined, "no Litestream");
  assert.equal(pod.serviceAccountName, undefined, "no Google identity");
  assert.equal(pod.containers[0].image, `${REGISTRY}/notes-pv2@sha256:${"e".repeat(64)}`);
  assert.deepEqual(pod.containers[0].env, [
    { name: "DATABASE_URL", value: "file:/data/app.db" },
    { name: "DATABASE_PATH", value: "/data/app.db" },
  ]);
  assert.ok(!pod.volumes.some((v: Json) => v.projected || v.name === LITESTREAM.gcpVolume));
  assert.equal(d.spec.strategy.type, "Recreate");
  const claim = parse(result, "notes-pv2/persistentvolumeclaim-data.yaml");
  assert.equal(claim.metadata.annotations[PRUNE_ANNOTATION], undefined);
  assert.equal(claim.spec.dataSource, undefined);
  assert.equal(claim.spec.resources.requests.storage, "1Gi");
  // The parent is untouched: its Litestream, its claim's protection, its host.
  assert.equal(parse(result, "notes/deployment-notes.yaml").spec.template.spec.initContainers.length, 3);
  assert.equal(parse(result, "notes/persistentvolumeclaim-data.yaml").metadata.annotations[PRUNE_ANNOTATION], "disabled");
  // The waking page on the preview's own route.
  assert.deepEqual(parse(result, "notes-pv2/backendtrafficpolicy-notes-pv2.yaml").spec.targetRefs[0].name, "notes-pv2");
  const entry = result.summary.apps.find((a) => a.name === "notes-pv2")!;
  assert.deepEqual(entry.preview, { app: "notes", number: 12, host: "notes-pr-12.offmenu.int" });
  assert.match(entry.notes.join("\n"), /a fresh volume, no backup, no snapshot; sleeps after 60 idle minutes/);
});

test("the parent's output is byte-identical with and without its previews", () => {
  const releases = { notes: release("notes"), pgapp: release("pgapp") };
  const without = generate([app(), site(), pg()], FORWARDER, releases);
  const withPreviews = generate(
    [app(), site(), pg()],
    FORWARDER,
    releases,
    {},
    {},
    previewsOf(record("notes", 1, 1, "container"), record("site", 7, 3, "static"), record("pgapp", 4, 1, "container")),
  );
  for (const [path, content] of without.files) assert.equal(withPreviews.files.get(path), content, path);
  assert.deepEqual([...new Set([...withPreviews.files.keys()].filter((p) => !without.files.has(p)).map((p) => p.split("/")[0]))].sort(), [
    "notes-pv1",
    "pgapp-pv1",
    "site-pv3",
  ]);
});

test("a static preview: the fetcher on the slot's own folder; a services preview: the sidecars on a fresh claim without the snapshot label", () => {
  const result = generate(
    [site(), pg()],
    CONFIG,
    { pgapp: release("pgapp") },
    {},
    {},
    previewsOf(record("site", 7, 3, "static"), record("pgapp", 4, 1, "container")),
  );
  const s = parse(result, "site-pv3/deployment-site-pv3.yaml").spec.template.spec;
  // The fetcher is pinned to the record's site (the expectation was the unpinned [bucket, slot]).
  assert.deepEqual(s.initContainers[0].args, [CONFIG.static.bucket, "site-pv3", `sha256:${"f".repeat(64)}`]);
  assert.equal(s.serviceAccountName, "fetcher");
  assert.ok(result.files.has("site-pv3/serviceaccount-fetcher.yaml"));
  assert.deepEqual(parse(result, "site-pv3/httproute-site-pv3.yaml").spec.hostnames, ["site-pr-7.offmenu.int"]);
  assert.equal(parse(result, "site-pv3/securitypolicy-site-pv3.yaml").spec.authorization, undefined, "everyone: true, as the parent");
  const p = parse(result, "pgapp-pv1/deployment-pgapp-pv1.yaml").spec.template.spec;
  assert.deepEqual(
    p.initContainers.map((c: Json) => c.name),
    ["postgres", "release"],
  );
  const claim = parse(result, "pgapp-pv1/persistentvolumeclaim-data.yaml");
  assert.deepEqual(claim.metadata.labels, { "app.kubernetes.io/name": "pgapp-pv1", "app.kubernetes.io/part-of": "offmenu" });
  assert.equal(claim.metadata.annotations[PRUNE_ANNOTATION], undefined);
  assert.equal(claim.spec.resources.requests.storage, "2Gi");
  assert.equal(parse(result, "pgapp/persistentvolumeclaim-data.yaml").metadata.labels[annotationKey(CONFIG, "backup")], "daily");
});

test("operator mode: a preview gets no Twingate object and no new wildcard grant", () => {
  const operator = { ...CONFIG, operatorMode: true };
  const without = generate([app()], operator, { notes: release("notes") });
  const result = generate([app()], operator, { notes: release("notes") }, {}, {}, previewsOf(record("notes", 3, 1, "container")));
  assert.ok(!folderOf(result, "notes-pv1").some((f) => f.startsWith("twingate")));
  assert.deepEqual(
    [...result.files.keys()].filter((p) => p.startsWith("platform/")),
    [...without.files.keys()].filter((p) => p.startsWith("platform/")),
  );
  assert.ok(result.files.has("notes/twingateresource-app-notes.yaml"), "the parent keeps its own resource");
});

test("access follows the parent at every generation: a change to the parent's access changes the preview's policy in the same output", () => {
  const previews = previewsOf(record("notes", 3, 1, "container"));
  const before = generate([app()], CONFIG, { notes: release("notes") }, {}, {}, previews);
  const after = generate([app({ access: { users: ["bob@example.org"] }, identity: { groups: true } })], CONFIG, { notes: release("notes") }, {}, {}, previews);
  const policy = (r: GenerateResult, dir: string) => parse(r, `${dir}/securitypolicy-${dir}.yaml`).spec;
  assert.notDeepEqual(policy(before, "notes-pv1").authorization, policy(after, "notes-pv1").authorization);
  assert.deepEqual(policy(after, "notes-pv1").authorization, policy(after, "notes").authorization);
  assert.deepEqual(policy(after, "notes-pv1").jwt, policy(after, "notes").jwt);
  assert.deepEqual(policy(after, "notes-pv1").authorization.rules[0].principal.jwt.claims[0].values, ["bob@example.org"]);
});

test("the local profile: the stand-in's provider, no Litestream, storage egress only for a static preview", () => {
  const local = asUpWrites();
  const settings = settingsFrom(local);
  const strip = (m: Json, edit: Record<string, unknown>) => normalize(defined({ ...m, ...edit }), { settings });
  const notes = strip(app(), { owner: "alice@example.com", coOwner: undefined, access: { groups: ["team-a"] }, identity: undefined });
  const localSite = strip(site(), { owner: "alice@example.com" });
  const records = previewsOf(
    record("notes", 1, 1, "container", { image: `${local.registry}/notes-pv1@sha256:${"e".repeat(64)}` }),
    record("site", 2, 1, "static"),
  );
  const result = generate([notes, localSite], local, { notes: { image: `${local.registry}/notes@sha256:${"d".repeat(64)}` } }, {}, {}, records);
  assert.deepEqual(parse(result, "notes-pv1/httproute-notes-pv1.yaml").spec.hostnames, ["notes-pr-1.offmenu.localhost"]);
  assert.equal(result.files.has("notes-pv1/networkpolicy-allow-storage-egress.yaml"), false);
  assert.equal(result.files.has("site-pv1/networkpolicy-allow-storage-egress.yaml"), true);
  assert.equal(parse(result, "notes-pv1/securitypolicy-notes-pv1.yaml").spec.jwt.providers[0].issuer, "offmenu-local");
  // Then the pin of the record's site (after the S3 read mode of the local profile).
  assert.deepEqual(parse(result, "site-pv1/deployment-site-pv1.yaml").spec.template.spec.initContainers[0].args, [
    local.static.bucket,
    "site-pv1",
    local.storage.endpoint,
    "s3",
    `sha256:${"f".repeat(64)}`,
  ]);
});

// ---------------------------------------------------------------------------------------------
// Refusals and limits.

test("the generator refuses a record whose parent may not have it: missing, archived, previews off, tier 1, worker, type changed, a tombstone", () => {
  const container = previewsOf(record("notes", 3, 1, "container"));
  const run =
    (manifests: Json[], previews: Json, archived: Json = {}) =>
    () =>
      generate(manifests, CONFIG, {}, {}, archived, previews);
  assert.throws(run([site()], container), /preview record notes\/3: notes has no valid manifest/);
  const archive = {
    v: 1,
    app: "notes",
    reason: "idle",
    archivedAt: T0,
    kind: "web",
    type: "container",
    manifest: { sha256: createHash("sha256").update("x").digest("hex"), text: "x" },
    release: null,
    volume: null,
    restoredAt: null,
    deletedAt: null,
  };
  assert.throws(run([app()], container, { notes: archive }), /notes is archived/);
  const off = structuredClone(app());
  delete off.previews;
  assert.throws(run([off], container), /notes does not set previews: true/);
  assert.throws(run([app({ type: "static", port: undefined, database: "none" })], container), /notes is type static; the preview is container/);
  assert.throws(
    run([app()], previewsOf(record("notes", 3, 1, "container", { deletedAt: T0, meta: { ...record("notes", 3, 1, "container").meta, reason: "deleted" } }))),
    /a tombstone .* never reaches the generator/,
  );
  // The schema refuses previews on a tier 1 app, a worker and the portal; previewParentProblem refuses them again
  // for a manifest that did not pass through it.
  const t1: Json = { ...app(), tier: 1, database: "none" };
  assert.deepEqual(previewParentProblem({ app: "notes", kind: "container" }, t1)?.reason, "tier");
  assert.match(previewParentProblem({ app: "notes", kind: "container" }, { ...app(), kind: "worker" })!.message, /a worker/);
  assert.match(previewParentProblem({ app: "notes", kind: "container" }, { ...app(), platform: { read: ["apps"] } })!.message, /platform access/);
  assert.match(previewParentProblem({ app: "notes", kind: "container" }, { ...app(), secrets: ["A"] })!.message, /tier 1 field secrets/);
  assert.equal(previewParentProblem({ app: "notes", kind: "container" }, app()), null);
});

test("limits: a second record on one slot is left out, and every record after the first 10 by (app, slot)", () => {
  const parents = ["aa", "bb", "cc"].map((name) => app({ name }));
  const releases = Object.fromEntries(parents.map((p) => [p.name, release(p.name)]));
  const records: PreviewRecord[] = [];
  for (const parent of ["aa", "bb", "cc"]) for (let slot = 1; slot <= 4; slot += 1) records.push(record(parent, slot * 10, slot, "container"));
  records.push(record("aa", 99, 2, "container"));
  const result = generate(parents, CONFIG, releases, {}, {}, previewsOf(...records));
  const made = result.summary.apps.filter((a) => a.preview).map((a) => a.name);
  assert.equal(made.length, 10);
  assert.deepEqual(made.slice(-2), ["cc-pv1", "cc-pv2"]);
  assert.deepEqual(result.summary.previewsIgnored, [
    "aa/99: slot 2 is held by aa/20",
    "cc/30: over the limit of 10 previews in all",
    "cc/40: over the limit of 10 previews in all",
  ]);
});

test("checkPreviewRecord: closed shape, the image bound to the slot, times in order, reasons only on tombstones, GitHub only static", () => {
  const ok = record("notes", 12, 2, "container");
  checkPreviewRecord("notes", 12, ok, CONFIG);
  checkPreviewRecord("site", 7, record("site", 7, 1, "static"), CONFIG);
  const bad = (edit: Json, pattern: RegExp, app = "notes", number = 12) =>
    assert.throws(() => checkPreviewRecord(app, number, { ...ok, ...edit }, CONFIG), pattern);
  bad({ extra: 1 }, /extra is not an allowed field/);
  bad({ app: "other" }, /app must be notes/);
  bad({ number: 13 }, /number must be 12/);
  bad({ slot: 6 }, /slot must be 1 to 5/);
  bad({ image: `${REGISTRY}/notes-pv1@sha256:${"e".repeat(64)}` }, /image must be .*notes-pv2@sha256:/);
  bad({ image: `${REGISTRY}/notes@sha256:${"e".repeat(64)}` }, /image must be/);
  bad({ image: `${REGISTRY}/notes-pv2:latest` }, /image must be/);
  bad({ site: `sha256:${"f".repeat(64)}` }, /site null/);
  bad({ kind: "worker" }, /kind must be/);
  bad({ updatedAt: "yesterday" }, /updatedAt/);
  bad({ deletedAt: "2026-12-01T00:00:00.000Z", meta: { ...ok.meta, reason: "deleted" } }, /deletedAt must be null or .* not before updatedAt/);
  bad({ prunedAt: "2026-12-03T00:00:00.000Z" }, /prunedAt must be null, or .* only with it/);
  bad({ meta: { ...ok.meta, reason: "closed" } }, /meta.reason must be null on a live preview/);
  bad({ deletedAt: "2026-12-03T00:00:00.000Z" }, /meta.reason must be .* one of closed/);
  bad({ meta: { ...ok.meta, createdAt: "2026-12-03T00:00:00.000Z" } }, /createdAt must be .* not after updatedAt/);
  bad({ meta: { ...ok.meta, tool: "other/1" } }, /meta.tool/);
  bad({ meta: { ...ok.meta, source: { kind: "laptop", deployer: "Jane Doe", revision: null, dirty: null } } }, /deployer/);
  bad({ meta: { ...ok.meta, source: { kind: "github" } } }, /meta.source.repositoryId is required/);
  assert.throws(() => checkPreviewRecord("seventeen-chars-x", 1, ok, CONFIG), /not a parent app name/);
  assert.throws(() => checkPreviewRecord("notes", 0, ok, CONFIG), /not a preview number/);
  assert.throws(() => checkPreviewRecord("notes", 1000000, ok, CONFIG), /not a preview number/);
  const github = {
    ...record("site", 7, 1, "static"),
    meta: {
      createdAt: T0,
      tool: "offmenu-previews/1",
      reason: null,
      source: {
        kind: "github",
        repositoryId: "123456789",
        pullRequest: 7,
        sha: "a".repeat(40),
        runId: "1234567890",
        runAttempt: "1",
        authorId: "4567890",
        request: { name: "preview-requests/site/7/1234567890-1-deploy.json", generation: "1764669481512000", timeCreated: T0 },
      },
    },
  };
  checkPreviewRecord("site", 7, github, CONFIG);
  assert.throws(
    () => checkPreviewRecord("site", 7, { ...github, meta: { ...github.meta, source: { ...github.meta.source, pullRequest: 8 } } }, CONFIG),
    /pullRequest must be 7/,
  );
  assert.throws(
    () =>
      checkPreviewRecord(
        "site",
        7,
        {
          ...github,
          meta: {
            ...github.meta,
            source: { ...github.meta.source, request: { ...github.meta.source.request, name: "preview-requests/other/7/1-1-deploy.json" } },
          },
        },
        CONFIG,
      ),
    /request.name must be preview-requests\/site\/7\//,
  );
  const githubContainer = { ...github, kind: "container", site: null, image: `${REGISTRY}/site-pv1@sha256:${"e".repeat(64)}` };
  assert.throws(() => checkPreviewRecord("site", 7, githubContainer, CONFIG), /a preview from GitHub is a static preview/);
});

// The request's revision is the storage provider's (an S3 ETag on s3); the field keeps its name.
test("checkPreviewRecord: meta.source.request.generation is a generation with gcs and an ETag with s3, each refusing the other", async () => {
  const { REVISION_PATTERN } = await import("./records.ts");
  const { CLOUD_STORAGE_GUARANTEES } = await import("../providers/storage/gcs.ts");
  const { S3_GUARANTEES } = await import("../providers/storage/s3.ts");
  assert.equal(String(REVISION_PATTERN.gcs), String(CLOUD_STORAGE_GUARANTEES.revisionPattern));
  assert.equal(String(REVISION_PATTERN.s3), String(S3_GUARANTEES.revisionPattern));
  const github = (generation: string) => ({
    ...record("site", 7, 1, "static"),
    meta: {
      createdAt: T0,
      tool: "offmenu-previews/1",
      reason: null,
      source: {
        kind: "github",
        repositoryId: "123456789",
        pullRequest: 7,
        sha: "a".repeat(40),
        runId: "1234567890",
        runAttempt: "1",
        authorId: "4567890",
        request: { name: "preview-requests/site/7/1234567890-1-deploy.json", generation, timeCreated: T0 },
      },
    },
  });
  const etag = `"${"0123456789abcdef".repeat(2)}"`;
  const s3 = { ...CONFIG, providers: { ...CONFIG.providers, storage: "s3" as const } };
  checkPreviewRecord("site", 7, github("1764669481512000"), CONFIG);
  checkPreviewRecord("site", 7, github(etag), s3);
  assert.throws(() => checkPreviewRecord("site", 7, github(etag), CONFIG), /must be a revision of the storage provider/);
  assert.throws(() => checkPreviewRecord("site", 7, github("1764669481512000"), s3), /must be a revision of the storage provider/);
});

// ---------------------------------------------------------------------------------------------
// checkInvariants: every new rule, by tampering with a generated output.

test("checkInvariants refuses each breach of the preview rules", () => {
  const result = generate(
    [app(), site()],
    CONFIG,
    { notes: release("notes") },
    {},
    {},
    previewsOf(record("notes", 12, 2, "container"), record("site", 7, 1, "static")),
  );
  const folders = new Map<string, PreviewFolder>([
    ["notes-pv2", { app: "notes", number: 12 }],
    ["site-pv1", { app: "site", number: 7 }],
  ]);
  const names = new Set(["notes", "site", "notes-pv2", "site-pv1"]);
  checkInvariants(entriesOf(result), CONFIG, names, new Set(["notes", "site", "site-pv1"]), folders);
  const breaks = (dir: string, file: string, tamper: (o: Json) => unknown, pattern: RegExp, map = folders) => {
    const entries = entriesOf(result);
    const at = entries.find((e) => e.dir === dir && `${e.object.kind.toLowerCase()}-${e.object.metadata.name}.yaml` === file)!;
    assert.ok(at, `${dir}/${file}`);
    tamper(at.object);
    // The tampered object first, so its own rule is the one that fails.
    entries.splice(entries.indexOf(at), 1);
    entries.unshift(at);
    assert.throws(() => checkInvariants(entries, CONFIG, names, new Set(["notes", "site", "site-pv1"]), map), pattern);
  };
  const ns = "namespace-notes-pv2.yaml";
  breaks("notes-pv2", ns, (o) => (o.metadata.annotations[KEY.previewOf] = "site"), /carries .*preview-of: notes/);
  breaks("notes-pv2", ns, (o) => delete o.metadata.annotations, /carries .*preview-of: notes/);
  breaks("notes-pv2", ns, (o) => (o.metadata.labels[annotationKey(CONFIG, "tier")] = "1"), /no tier label/);
  breaks("notes-pv2", ns, (o) => (o.metadata.annotations[PRUNE_ANNOTATION] = "disabled"), /pruned with its record/);
  breaks("notes", "namespace-notes.yaml", (o) => (o.metadata.annotations[KEY.previewOf] = "notes"), /only a preview namespace carries/);
  breaks("notes-pv2", "httproute-notes-pv2.yaml", (o) => (o.spec.hostnames = ["notes-pv2.offmenu.int"]), /hostnames must be \[notes-pr-12\.offmenu\.int\]/);
  breaks("notes-pv2", "httproute-notes-pv2.yaml", (o) => (o.spec.hostnames = ["notes.offmenu.int"]), /hostnames must be/);
  breaks("notes-pv2", "httproute-notes-pv2.yaml", (o) => (o.spec.hostnames = ["site-pr-12.offmenu.int"]), /hostnames must be/);
  breaks("notes", "httproute-notes.yaml", (o) => (o.spec.hostnames = ["notes-pr-12.offmenu.int"]), /hostnames must be \[notes\.offmenu\.int\]/);
  const dep = "deployment-notes-pv2.yaml";
  breaks("notes-pv2", dep, (o) => (o.metadata.annotations[KEY.idle] = "600"), /idle-minutes: "60"/);
  breaks("notes-pv2", dep, (o) => delete o.metadata.annotations[KEY.idle], /idle-minutes: "60"/);
  breaks("notes-pv2", dep, (o) => (o.spec.replicas = 1), /states no replicas/);
  breaks("notes", "deployment-notes.yaml", (o) => (o.metadata.annotations[KEY.idle] = "60"), /Deployment annotation .*idle-minutes/);
  // Litestream, its identity and the gcp volume in a preview.
  const parentPod = JSON.parse(result.files.get("notes/deployment-notes.yaml")!).spec.template;
  breaks(
    "notes-pv2",
    dep,
    (o) => {
      const keepImage = o.spec.template.spec.containers[0].image;
      o.spec.template = structuredClone(parentPod);
      o.spec.template.metadata.labels["app.kubernetes.io/name"] = "notes-pv2";
      o.spec.template.spec.containers[0].image = keepImage;
      for (const c of o.spec.template.spec.initContainers) c.args = c.args.map((a: string) => a.replace("/notes/", "/notes-pv2/"));
    },
    /a preview has no Litestream container/,
  );
  breaks("notes-pv2", dep, (o) => (o.spec.template.spec.serviceAccountName = "litestream"), /runs as fetcher or no ServiceAccount|serviceAccountName/);
  breaks("notes-pv2", "serviceaccount-default.yaml", (o) => (o.metadata.name = "litestream"), /only ServiceAccounts are default and fetcher/);
  breaks("notes-pv2", "persistentvolumeclaim-data.yaml", (o) => (o.metadata.labels[annotationKey(CONFIG, "backup")] = "daily"), /never snapshotted/);
  breaks("notes-pv2", "persistentvolumeclaim-data.yaml", (o) => (o.metadata.annotations[PRUNE_ANNOTATION] = "disabled"), /pruned with its record/);
  breaks("notes-pv2", "persistentvolumeclaim-data.yaml", (o) => (o.spec.dataSource = { kind: "VolumeSnapshot", name: "x" }), /starts empty/);
  // Elsewhere, a pod that mounts data at /data keeps its Litestream containers: a real app cannot lose its backup.
  breaks(
    "notes",
    "deployment-notes.yaml",
    (o) => {
      const pod = o.spec.template.spec;
      pod.initContainers = pod.initContainers.filter((c: Json) => c.name !== "litestream");
    },
    /has the three Litestream containers beside it/,
  );
  // The previews as a whole.
  const map = (entries: [string, PreviewFolder][]) => new Map(entries);
  assert.throws(
    () =>
      checkInvariants(
        entriesOf(result),
        CONFIG,
        names,
        new Set(["notes", "site", "site-pv1"]),
        map([
          ["notes-pv2", { app: "site", number: 12 }],
          ["site-pv1", { app: "site", number: 7 }],
        ]),
      ),
    /not a slot <app>-pv<1-5> of site/,
  );
  assert.throws(
    () =>
      checkInvariants(
        entriesOf(result),
        CONFIG,
        names,
        new Set(["notes", "site", "site-pv1"]),
        map([
          ["notes-pv2", { app: "notes", number: 0 }],
          ["site-pv1", { app: "site", number: 7 }],
        ]),
      ),
    /number 0/,
  );
  // Without the folder map, a preview's folder is an app's, and its namespace's annotation is refused.
  assert.throws(
    () => checkInvariants(entriesOf(result), CONFIG, names, new Set(["notes", "site", "site-pv1"])),
    /only a preview namespace carries|slot form|Deployment annotation .*idle-minutes/,
  );
  // A slot folder with names that previews never use.
  const six = map([["notes-pv6", { app: "notes", number: 12 }]]);
  assert.throws(() => checkInvariants([], CONFIG, new Set(["notes", "notes-pv6"]), new Set(), six), /not a slot/);
  // Two previews on one host, more than five per parent, more than ten in all.
  const hostTwice = map([
    ["notes-pv1", { app: "notes", number: 12 }],
    ["notes-pv2", { app: "notes", number: 12 }],
  ]);
  assert.throws(() => checkInvariants([], CONFIG, new Set(["notes"]), new Set(), hostTwice), /two previews share the host notes-pr-12/);
  const parents = Array.from({ length: 11 }, (_, i) => `p${i}`);
  const eleven = map(parents.map((p, i): [string, PreviewFolder] => [`${p}-pv1`, { app: p, number: i + 1 }]));
  assert.throws(() => checkInvariants([], CONFIG, new Set(parents), new Set(), eleven), /11 previews, more than 10/);
});

// ---------------------------------------------------------------------------------------------
// Golden set.

test("golden files: previews (a static, a sqlite and a services parent, each with one preview, forwarder on)", () => {
  const { files } = generate(
    [site(), app(), pg()],
    FORWARDER,
    { notes: release("notes"), pgapp: release("pgapp") },
    {},
    {},
    previewsOf(record("site", 7, 1, "static"), record("notes", 12, 2, "container"), record("pgapp", 3, 1, "container")),
  );
  const dir = join(GOLDEN, "previews");
  if (process.env.UPDATE_GOLDEN === "1") {
    rmSync(dir, { recursive: true, force: true });
    for (const [path, content] of files) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  }
  // listFiles walks folders in name order, so site comes before site-pv1; the generator's paths sort by code unit.
  assert.deepEqual(listFiles(dir).sort(), [...files.keys()].sort());
  for (const [path, content] of files)
    assert.equal(content, readFileSync(join(dir, path), "utf8"), `previews/${path} differs; rerun with UPDATE_GOLDEN=1 and review`);
});

test("the preview admission cases are fresh (platform/flux/test/previews-cases.ts), and the policy holds every preview rule", async () => {
  const { check } = await import("../platform/flux/test/previews-cases.ts");
  assert.deepEqual(check(), []);
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  for (const rule of ["[preview-namespace]", "[preview-pod]", "[preview-volume]", "[idle-minutes]", "[sqlite-backup]"]) assert.ok(policy.includes(rule), rule);
  assert.ok(policy.includes(`'${KEY.previewOf}'`), "the policy names the preview-of annotation");
  assert.ok(policy.includes(`'${KEY.idle}'`), "the policy names the idle-minutes annotation");
  assert.ok(policy.includes(`orValue('') == '${PREVIEW.idleMinutes}'`), "the policy pins the idle time");
});

test("property: for every legal parent name the schema allows with previews, each <name>-pv1 to -pv5 passes the admission policy's appNameOk (M1)", () => {
  // A JavaScript copy of appNameOk, read from the rendered policy: its reserved names and its reserved prefixes.
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  const block = /- name: reservedNames\n\s+expression: >-\n([\s\S]*?)\n\s+(?:#|- name:)/.exec(policy)![1];
  const reservedNames = [...block.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]);
  const prefixes = new RegExp(/!variables\.app\.matches\('(\^\([^']+\))'\)/.exec(policy)![1]);
  assert.ok(reservedNames.includes("cert-manager") && reservedNames.length > 20, reservedNames.join(","));
  // The validator derives the preview rule from schema.json: the policy's reserved names must be the schema's.
  const schemaReserved = (
    JSON.parse(readFileSync(here("../manifest/schema.json"), "utf8")) as { $defs: { appName: { allOf: { not: { enum?: string[] } }[] } } }
  ).$defs.appName.allOf.find((rule) => rule.not.enum)!.not.enum!;
  assert.deepEqual([...reservedNames].sort(), [...schemaReserved].sort());
  const appNameOk = (app: string) =>
    app.length <= 20 &&
    /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(app) &&
    !prefixes.test(app) &&
    !reservedNames.includes(app) &&
    !/-pr-[0-9]+$/.test(app) &&
    (!/-pv[0-9]$/.test(app) || /-pv[1-5]$/.test(app));
  assert.equal(appNameOk("gke-pv1"), false, "the copy refuses what the policy refuses");
  const segments = ["a", "gke", "kube", "gmp", "flux", "envoy", "offmenu", "twingate", "pv1", "pr", "12", "x9", "static", "base", "cert", "manager"];
  const names = new Set<string>(["gke", "kube", "gmp", "gk", "kub", "gm"]);
  const grow = (prefix: string, depth: number) => {
    if (depth === 0) return;
    for (const segment of segments) {
      const name = prefix ? `${prefix}-${segment}` : segment;
      if (name.length <= 16) names.add(name);
      grow(name, depth - 1);
    }
  };
  grow("", 3);
  let legal = 0;
  for (const name of names) {
    try {
      normalize(site({ name }));
    } catch {
      continue;
    }
    legal += 1;
    for (let slot = 1; slot <= 5; slot += 1)
      assert.ok(appNameOk(previewName(name, slot)), `${name} may have previews, so ${previewName(name, slot)} must pass appNameOk`);
  }
  assert.ok(legal > 500, `${legal} legal parents`);
  // The generator and previewParentProblem refuse such a parent too, whatever reaches them.
  const gke = { ...site(), name: "gke" };
  assert.match(previewParentProblem({ app: "gke", kind: "static" }, gke)!.message, /gke-pv1 would be reserved/);
  assert.throws(
    () => checkInvariants([], CONFIG, new Set(["gke", "gke-pv1"]), new Set(), new Map([["gke-pv1", { app: "gke", number: 1 }]])),
    /not a namespace the admission policy admits: gke-pv1: Names starting with kube-, gke-/,
  );
});

test("A static preview's fetcher serves only its record's site; checkInvariants refuses it unpinned, pinned to another site, and an app's fetcher with a pin", () => {
  const site7 = record("site", 7, 1, "static", { site: `sha256:${"a".repeat(64)}` });
  const result = generate([site()], CONFIG, {}, {}, {}, previewsOf(site7));
  const args = parse(result, "site-pv1/deployment-site-pv1.yaml").spec.template.spec.initContainers[0].args;
  assert.deepEqual(args, [CONFIG.static.bucket, "site-pv1", `sha256:${"a".repeat(64)}`]);
  assert.deepEqual(parse(result, "site/deployment-site.yaml").spec.template.spec.initContainers[0].args, [CONFIG.static.bucket, "site"]);
  const folders = new Map<string, PreviewFolder>([["site-pv1", { app: "site", number: 7, site: site7.site }]]);
  const names = new Set(["site", "site-pv1"]);
  const storage = new Set(["site", "site-pv1"]);
  checkInvariants(entriesOf(result), CONFIG, names, storage, folders);
  const tampered = (dir: string, edit: (args: string[]) => string[]) => {
    const entries = entriesOf(result);
    const at = entries.find((e) => e.dir === dir && e.object.kind === "Deployment")!;
    const fetch = (at.object as Json).spec.template.spec.initContainers[0];
    fetch.args = edit(fetch.args);
    return () => checkInvariants(entries, CONFIG, names, storage, folders);
  };
  assert.throws(
    tampered("site-pv1", (a) => a.slice(0, 2)),
    /the fetch sidecar's arguments are exactly .*sha256:a{64}/,
  );
  assert.throws(
    tampered("site-pv1", (a) => [...a.slice(0, 2), `sha256:${"b".repeat(64)}`]),
    /the fetch sidecar's arguments are exactly .*sha256:a{64}/,
  );
  assert.throws(
    tampered("site", (a) => [...a, `sha256:${"a".repeat(64)}`]),
    /the fetch sidecar's arguments are exactly \["offmenu-static-not-a-google-project","site"\]/,
  );
  // With no site named for the folder, any pin of the shape passes and none other does.
  const loose = new Map<string, PreviewFolder>([["site-pv1", { app: "site", number: 7 }]]);
  checkInvariants(entriesOf(result), CONFIG, names, storage, loose);
  const entries = entriesOf(result);
  (entries.find((e) => e.dir === "site-pv1" && e.object.kind === "Deployment")!.object as Json).spec.template.spec.initContainers[0].args.pop();
  assert.throws(() => checkInvariants(entries, CONFIG, names, storage, loose), /the fetch sidecar's arguments are exactly/);
});
