// The reaper's side of the registry and snapshot providers. Before an archive, reaper/act.ts reads
// the archive class and refuses one whose deletionPolicy is not Retain (threat T18). An app's images on an OCI
// registry are deleted digest by digest, only those its release log names (infra/scripts/release-log.ts). A preview
// slot's digests come from its own records only (infra/scripts/preview-cleanup.ts slotDigests).
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import type { PlatformConfig, PreviewRecord } from "../generator/records.ts";
import { slotDigests } from "../infra/scripts/preview-cleanup.ts";
import { releaseLogDigests } from "../infra/scripts/release-log.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import { fakeRegistry, routedFetch } from "../providers/registry/testdata/fake-registry.ts";
import { main } from "./act.ts";
import type { ActDeps } from "./act.ts";
import { archiveClassProblem } from "./cluster.ts";
import { remove, snapshotName } from "./lifecycle.ts";
import type { LifecycleContext } from "./lifecycle.ts";
import type { ReaperApp } from "./sources.ts";
import { appsDir, daysAgo, fakeCluster, fakeGcloud, NOW } from "./testdata/fakes.ts";
import { MANIFESTS_BUCKET, SQLITE_BACKUP_BUCKET } from "./testdata/today.ts";

const TODAY = loadConfig();
const M = `gs://${MANIFESTS_BUCKET}`;
const D = (c: string) => `sha256:${c.repeat(64)}`;
const IMAGE = `${TODAY.registry}/throwaway-data@${D("a")}`;

async function act(argv: string[], deps: ActDeps) {
  const lines: string[] = [];
  const code = await main(argv, {
    now: NOW,
    wait: async () => {},
    pollMs: 1000,
    timeoutMs: 60_000,
    print: (l) => lines.push(...String(l).split("\n")),
    ...deps,
  });
  return { code, text: lines.join("\n") };
}

test("archiveClassProblem: Retain passes; Delete, another policy, no policy or no class is one line, and nothing else is read", async () => {
  for (const [policy, line] of [
    ["Retain", null],
    [
      "Delete",
      'the VolumeSnapshotClass offmenu-archive (snapshots.archiveClass) has deletionPolicy "Delete", not Retain: its snapshots go with the app\'s namespace, so it may not hold an archive',
    ],
    [
      "retain",
      'the VolumeSnapshotClass offmenu-archive (snapshots.archiveClass) has deletionPolicy "retain", not Retain: its snapshots go with the app\'s namespace, so it may not hold an archive',
    ],
    [null, "the VolumeSnapshotClass offmenu-archive (snapshots.archiveClass) does not exist: apply platform/archive/volumesnapshotclass.yaml first"],
  ] as const) {
    const cluster = fakeCluster({ archiveClassPolicy: policy });
    assert.equal(await archiveClassProblem(cluster.kubectl, "offmenu-archive"), line, String(policy));
    assert.deepEqual(cluster.calls, ["get volumesnapshotclass offmenu-archive -o json"]);
  }
  const none = fakeCluster();
  none.kubectl = async (args) => (none.calls.push(args.join(" ")), { code: 0, stdout: "{}", stderr: "" });
  assert.match((await archiveClassProblem(none.kubectl, "offmenu-archive"))!, /has deletionPolicy null, not Retain/);
  assert.equal(await archiveClassProblem(none.kubectl, "Not A Name"), 'snapshots.archiveClass "Not A Name" is not a Kubernetes name');
});

test("reaper/act.ts refuses an archive into a class that is not Retain (threat T18): dry run and real run, before any snapshot, the claim kept", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({
    objects: {
      [`${M}/releases/throwaway-data.json`]: { image: IMAGE },
      [`gs://${SQLITE_BACKUP_BUCKET}/throwaway-data/app.db/ltx/0/1.ltx`]: "x",
      [`${M}/sleep/throwaway-data.json`]: { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 },
    },
  });
  const cluster = fakeCluster({ deployment: false, archiveClassPolicy: "Delete" });
  const run = (apply: boolean) =>
    act(["--apps", dir, "--test-only-archive", "throwaway-data", ...(apply ? ["--apply"] : [])], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
  const stepA = await run(true);
  assert.equal(stepA.code, 3, stepA.text);
  for (const apply of [false, true]) {
    const stepB = await run(apply);
    assert.equal(stepB.code, 1, stepB.text);
    assert.match(
      stepB.text,
      /ERROR: the VolumeSnapshotClass offmenu-archive \(snapshots\.archiveClass\) has deletionPolicy "Delete", not Retain: .*; nothing snapshotted, the claim is kept/,
    );
    assert.ok(!/would snapshot/.test(stepB.text));
  }
  assert.ok(cluster.state.claim, "the claim is kept");
  assert.deepEqual(cluster.state.created, [], "no VolumeSnapshot was created");
  assert.ok(!cluster.calls.some((c) => c.includes("delete")));
  assert.equal(fake.record("archive", "throwaway-data").volume.claimDeletedAt, null);
  // With the class put right, the same command goes on.
  const fixed = fakeCluster({ deployment: false });
  fixed.state.claim = cluster.state.claim;
  const stepB = await act(["--apps", dir, "--test-only-archive", "throwaway-data", "--apply"], { gcloud: fake.gcloud, kubectl: fixed.kubectl });
  assert.equal(stepB.code, 3, stepB.text);
  assert.equal(fixed.calls.filter((c) => c.startsWith("get volumesnapshotclass")).length, 1);
});

test("a snapshot an earlier run left whose content is Delete is refused before the claim goes, with the class now Retain: dry run, real run, retry", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({
    objects: {
      [`${M}/releases/throwaway-data.json`]: { image: IMAGE },
      [`gs://${SQLITE_BACKUP_BUCKET}/throwaway-data/app.db/ltx/0/1.ltx`]: "x",
      [`${M}/sleep/throwaway-data.json`]: { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 },
    },
  });
  const cluster = fakeCluster({ deployment: false });
  const run = (apply: boolean) =>
    act(["--apps", dir, "--test-only-archive", "throwaway-data", ...(apply ? ["--apply"] : [])], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
  assert.equal((await run(true)).code, 3);
  const snapshot = snapshotName(fake.record("archive", "throwaway-data").archivedAt);
  const content = `content-${snapshot}`;
  // Left by an earlier run while the class was Delete; the class is Retain now, so the class check passes.
  cluster.state.snapshots.set(snapshot, { spec: { volumeSnapshotClassName: "offmenu-archive", source: { persistentVolumeClaimName: "data" } }, polls: 5 });
  cluster.state.contents.set(content, {
    deletionPolicy: "Delete",
    ns: "throwaway-data",
    handle: `projects/not-a-google-project/global/snapshots/snapshot-${snapshot}`,
  });
  const line = `ERROR: snapshot ${snapshot}'s content ${content} has deletionPolicy "Delete", not Retain: it would go with the app's namespace; the claim is kept. Delete that VolumeSnapshot (the claim still holds the data) and run again`;
  for (const apply of [false, true]) {
    const r = await run(apply);
    assert.equal(r.code, 1, r.text);
    assert.ok(r.text.split("\n").includes(line), r.text);
  }
  assert.ok(cluster.state.claim, "the claim is kept");
  assert.ok(!cluster.calls.some((c) => c.includes("delete")), "nothing deleted");
  assert.equal(fake.record("archive", "throwaway-data").volume.claimDeletedAt, null, "nothing recorded");
  // Retry once a person set the content to Retain: the archive goes on.
  cluster.state.contents.get(content).deletionPolicy = "Retain";
  const retried = await run(true);
  assert.equal(retried.code, 3, retried.text);
  assert.equal(cluster.state.claim, null);
  assert.ok(fake.record("archive", "throwaway-data").volume.claimDeletedAt);
});

test("with the claim already gone and the snapshot's content Delete, nothing is recorded or deleted and the line says how to keep the only copy", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({
    objects: {
      [`${M}/releases/throwaway-data.json`]: { image: IMAGE },
      [`gs://${SQLITE_BACKUP_BUCKET}/throwaway-data/app.db/ltx/0/1.ltx`]: "x",
      [`${M}/sleep/throwaway-data.json`]: { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 },
    },
  });
  const cluster = fakeCluster({ deployment: false });
  const run = (apply: boolean) =>
    act(["--apps", dir, "--test-only-archive", "throwaway-data", ...(apply ? ["--apply"] : [])], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
  assert.equal((await run(true)).code, 3);
  const snapshot = snapshotName(fake.record("archive", "throwaway-data").archivedAt);
  cluster.state.snapshots.set(snapshot, { spec: { volumeSnapshotClassName: "offmenu-archive", source: { persistentVolumeClaimName: "data" } }, polls: 5 });
  cluster.state.contents.set(`content-${snapshot}`, {
    deletionPolicy: "Delete",
    ns: "throwaway-data",
    handle: "projects/not-a-google-project/global/snapshots/s",
  });
  cluster.state.claim = null;
  for (const apply of [false, true]) {
    const r = await run(apply);
    assert.equal(r.code, 1, r.text);
    assert.match(
      r.text,
      /and the claim is already gone, so it is the only copy: set its deletionPolicy to Retain \(kubectl patch volumesnapshotcontent content-archive-\S+ --type=merge -p '\{"spec":\{"deletionPolicy":"Retain"\}\}'\) and run again; nothing recorded or deleted/,
    );
  }
  assert.equal(fake.record("archive", "throwaway-data").volume.claimDeletedAt, null);
  assert.ok(!cluster.calls.some((c) => c.includes("delete")));
});

/** A gcloud over a map of gs:// objects: the listings and reads releaseLogDigests makes. */
function bucketGcloud(objects: Record<string, string>): { gcloud: Gcloud; calls: string[] } {
  const calls: string[] = [];
  const gcloud: Gcloud = async (args) => {
    calls.push(args.join(" "));
    if (args[1] === "objects" && args[2] === "list") {
      const prefix = args[3].replace(/\*+$/, "");
      const found = Object.keys(objects).filter((url) => url.startsWith(prefix));
      if (!found.length) return { code: 1, stdout: "", stderr: "ERROR: One or more URLs matched no objects." };
      return {
        code: 0,
        stdout: JSON.stringify(found.map((url) => ({ name: url.replace(/^gs:\/\/[^/]+\//, ""), generation: "1", creation_time: "2026-12-01T10:00:00+0000" }))),
        stderr: "",
      };
    }
    if (args[1] === "cat") {
      const body = objects[args[2].split("#")[0]];
      return body === undefined ? { code: 1, stdout: "", stderr: "not found: 404" } : { code: 0, stdout: body, stderr: "" };
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { gcloud, calls };
}

test("an app's release log: its container deploys in the deploy log and the release-log copies, never a preview's or another app's digest", async () => {
  const L = `gs://${TODAY.deployLog.bucket}`;
  const record = (time: string, digest: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ v: 1, app: "notes", kind: "container", digest, revision: null, time, deployer: "a@example.com", source: "laptop", ...extra });
  const { gcloud } = bucketGcloud({
    [`${L}/notes/20261201T100000Z-${"a".repeat(12)}.json`]: record("2026-12-01T10:00:00Z", D("a")),
    [`${L}/notes/20261201T100100Z-${"b".repeat(12)}.json`]: record("2026-12-01T10:01:00Z", D("b"), { source: "preview", preview: 7 }),
    [`${L}/notes/20261201T100200Z-${"c".repeat(12)}.json`]: record("2026-12-01T10:02:00Z", D("c"), { kind: "static" }),
    [`${L}/notes/20261201T100300Z-${"a".repeat(12)}.json`]: record("2026-12-01T10:03:00Z", D("a")),
    [`${L}/notes/broken.json`]: "not json",
    [`${L}/notes-admin/20261201T100000Z-${"e".repeat(12)}.json`]: record("2026-12-01T10:00:00Z", D("e"), { app: "notes-admin" }),
    [`${M}/release-log/notes/20261101-ci.json`]: JSON.stringify({ release: { image: `${TODAY.registry}/notes@${D("f")}` } }),
    [`${M}/release-log/notes/20261001.json`]: JSON.stringify({ image: `${TODAY.registry}/notes@${D("9")}` }),
    [`${M}/release-log/notes/other.json`]: JSON.stringify({ image: `${TODAY.registry}/notes-pv1@${D("8")}` }),
  });
  assert.deepEqual((await releaseLogDigests(TODAY, "notes", gcloud)).sort(), [D("9"), D("a"), D("f")].sort());
  assert.deepEqual(await releaseLogDigests(TODAY, "nothing", bucketGcloud({}).gcloud), []);
});

test("delete of an app on an OCI registry: exactly the digests its release log names, under <registry>/<app> only; a registry that refuses deletes stops it before deletedAt", async (t) => {
  const registry = await fakeRegistry({ publicOrigin: "https://registry.example.com" });
  t.onTestFinished(() => registry.close());
  for (const c of ["a", "b", "c"]) registry.add("team/throwaway-web", D(c));
  registry.add("team/throwaway-web-2", D("a"));
  const config = {
    ...TODAY,
    providers: { ...TODAY.providers, registry: "oci" },
    registry: "registry.example.com/team",
    registryAuth: "docker",
  } as PlatformConfig;
  const app = {
    name: "throwaway-web",
    type: "container",
    database: "none",
    kind: "web",
    manifest: { name: "throwaway-web", type: "container" },
  } as unknown as ReaperApp;
  const lines: string[] = [];
  const written: unknown[] = [];
  const asked: string[] = [];
  const ctx = {
    config,
    app,
    archive: {
      archivedAt: daysAgo(400),
      restoredAt: null,
      deletedAt: null,
      volume: null,
      release: { image: `registry.example.com/team/throwaway-web@${D("a")}` },
    },
    archiveGeneration: "7",
    test: true,
    apply: true,
    now: NOW,
    print: (l: string) => lines.push(l),
    gcloud: (async () => ({ code: 0, stdout: "", stderr: "" })) as Gcloud,
    kubectl: fakeCluster().kubectl,
    writeRecord: async (_p: string, _a: string, record: unknown) => void written.push(record),
    registryTools: {
      fetch: routedFetch("https://registry.example.com", registry.origin),
      releaseLog: async (name: string) => (asked.push(name), [D("a"), D("b")]),
    },
  } as unknown as LifecycleContext;
  const result = await remove(ctx);
  assert.deepEqual(result, { ok: true, done: true }, lines.join("\n"));
  assert.ok(asked.length && asked.every((name) => name === "throwaway-web"), "only this app's release log is read (the caller, then the provider's own check)");
  assert.ok(
    lines.includes(
      "delete the images of registry.example.com/team/throwaway-web that its release log names (one DELETE per digest; the registry's garbage collection frees the layers)",
    ),
  );
  assert.deepEqual(
    registry.received.map((r) => `${r.method} ${r.path}`),
    [`DELETE /v2/team/throwaway-web/manifests/${D("a")}`, `DELETE /v2/team/throwaway-web/manifests/${D("b")}`],
  );
  assert.deepEqual([...registry.manifests.get("team/throwaway-web")!.keys()], [D("c")], "a digest no record names stays for the registry's own clean-up");
  assert.ok(registry.manifests.get("team/throwaway-web-2")!.has(D("a")));
  assert.equal(written.length, 1);
  // A registry that refuses deletes stops the delete before deletedAt is written.
  const off = await fakeRegistry({ deletesDisabled: true });
  t.onTestFinished(() => off.close());
  off.add("team/throwaway-web", D("a"));
  const refused = await remove({
    ...ctx,
    registryTools: { fetch: routedFetch("https://registry.example.com", off.origin), releaseLog: async () => [D("a")] },
  }).catch((e) => e);
  assert.match(String(refused?.message ?? refused), /the registry does not allow deletes \(405\)/);
  assert.equal(written.length, 1);
});

test("a slot's digests are those its own records name in <registry>/<app>-pv<k>, live and tombstones, never another slot's or app's", () => {
  const rec = (app: string, slot: number, image: string | null, deletedAt: string | null = null) =>
    ({ app, slot, image, deletedAt }) as unknown as PreviewRecord;
  const R = TODAY.registry;
  const records = [
    rec("notes", 1, `${R}/notes-pv1@${D("a")}`),
    rec("notes", 1, `${R}/notes-pv1@${D("b")}`, daysAgo(1)),
    rec("notes", 1, `${R}/notes-pv1@${D("a")}`),
    rec("notes", 2, `${R}/notes-pv2@${D("c")}`),
    rec("notes", 1, null),
    rec("notes", 1, `other.example.com/offmenu/notes-pv1@${D("d")}`),
    rec("notes", 1, `${R}/notes@${D("e")}`),
    rec("notes", 1, `${R}/notes-pv1:latest`),
    rec("notes-admin", 1, `${R}/notes-admin-pv1@${D("f")}`),
  ];
  assert.deepEqual(slotDigests(records, "notes-pv1", TODAY), [D("a"), D("b")]);
  assert.throws(() => slotDigests(records, "notes", TODAY), /is not a preview's slot folder/);
});
