// Warn, archive, restore and delete through reaper/act.ts, against a fake bucket and a
// fake cluster (nothing is sent anywhere). The acceptance of 5.1 runs the same commands live.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";

import { DEFAULT_CONFIG, loadConfig } from "../config/load.ts";
import { main } from "./act.ts";
import { ownerLabelsOf } from "../generator/flux.ts";
import { archive, carriedSnapshots, snapshotName } from "./lifecycle.ts";
import { checkArchiveRecord } from "../generator/generate.ts";
import { appsDir, daysAgo, fakeCluster, fakeGcloud, healthy, iso, NOW, OWNER } from "./testdata/fakes.ts";
import { checkWarningRecord, warningMessage } from "./records.ts";
import { MANIFESTS_BUCKET, SQLITE_BACKUP_BUCKET, STATIC_BUCKET } from "./testdata/today.ts";
import type { ArchiveRecord, ArchiveVolume } from "../generator/records.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";
import type { ActDeps } from "./act.ts";
import type { Kubectl } from "./cluster.ts";
import type { LifecycleContext } from "./lifecycle.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import type { ReaperApp } from "./sources.ts";

/** Printed lines; a test reads the last one directly, so a run that printed nothing fails there. */
interface Lines extends Array<string> {
  at(index: number): string;
}

const M = `gs://${MANIFESTS_BUCKET}`;
const IMAGE = `us-central1-docker.pkg.dev/not-a-google-project/offmenu/throwaway-data@sha256:${"a".repeat(64)}`;
// Today's installation, as the loader reads generator/platform.json.
const TODAY = loadConfig({ path: DEFAULT_CONFIG });
const SITE = "b".repeat(64);
async function act(
  argv: string[],
  { gcloud, kubectl, now = NOW, realActionsFrom }: { gcloud?: Gcloud; kubectl?: Kubectl; now?: number; realActionsFrom?: string } = {},
) {
  const lines = [] as string[] as Lines;
  const deps: ActDeps = { gcloud, kubectl, now, wait: async () => {}, pollMs: 1000, timeoutMs: 60_000, print: (l) => lines.push(...String(l).split("\n")) };
  if (realActionsFrom) deps.realActionsFrom = realActionsFrom;
  const code = await main(argv, deps);
  return { code, lines, text: lines.join("\n") };
}

test("no real write before 2027-01-25, even on data that passes every safeguard", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const early = Date.parse("2027-01-24T12:00:00.000Z");
  const fake = fakeGcloud({ summary: { ...healthy(), readThrough: iso(early - 60e3), historySince: "2026-06-01T00:00:00.000Z" } });
  const r = await act(["--apps", dir, "--apply"], { gcloud: fake.gcloud, now: early });
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /^NO ACTION for any app: no real action before 2027-01-25T00:00:00.000Z/);
  assert.ok(!fake.calls.some((c) => / cp | rm /.test(` ${c} `)));
  for (const flag of ["--archive", "--restore", "--delete"]) {
    const one = await act(["--apps", dir, flag, "notes", "--apply"], { gcloud: fake.gcloud, now: early, kubectl: fakeCluster().kubectl });
    assert.equal(one.code, 1, flag);
    assert.match(one.text, /no real action before/);
  }
  const dry = await act(["--apps", dir], { gcloud: fake.gcloud, now: early });
  assert.notEqual(dry.code, 2, "a dry run still reports");
});

test("a first day that is not a time never lets a real action through, whatever its source", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const busy = { "throwaway-gone": daysAgo(1), "throwaway-fake": daysAgo(1), manuals: daysAgo(1), notes: daysAgo(1), "throwaway-data": daysAgo(65) };
  for (const bad of ["2027-13-01T00:00:00.000Z", "not a time"]) {
    const fake = fakeGcloud({ summary: healthy(busy) });
    const r = await act(["--apps", dir, "--apply"], { gcloud: fake.gcloud, realActionsFrom: bad });
    assert.equal(r.code, 1, `${JSON.stringify(bad)}: ${r.text}`);
    assert.match(r.lines[0], /^NO ACTION for any app: no real action before .* \(not a time: reaper\.realActionsFrom must be an ISO 8601 UTC time\)/);
    assert.equal(fake.record("warnings", "throwaway-data"), null);
    assert.ok(!fake.calls.some((c) => / cp | rm /.test(` ${c} `)));
    for (const flag of ["--archive", "--restore", "--delete"]) {
      const one = await act(["--apps", dir, flag, "notes", "--apply"], { gcloud: fake.gcloud, kubectl: fakeCluster().kubectl, realActionsFrom: bad });
      assert.equal(one.code, 1, `${flag} ${JSON.stringify(bad)}`);
      assert.match(one.text, /no real action before/);
    }
  }
  // The same through the configuration: a good date lets the real run write the warning.
  const fake = fakeGcloud({ summary: healthy(busy) });
  const ok = await act(["--apps", dir, "--apply"], { gcloud: fake.gcloud, realActionsFrom: "2027-01-25T00:00:00.000Z" });
  assert.equal(ok.code, 0, ok.text);
  assert.ok(fake.record("warnings", "throwaway-data"));
});

test("the daily step writes the day-60 warning (owner, dates, the day it sleeps), never twice, and only names apps due for archive", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const busy = { "throwaway-gone": daysAgo(1), "throwaway-fake": daysAgo(1), manuals: daysAgo(1), notes: daysAgo(1), "throwaway-data": daysAgo(65) };
  const fake = fakeGcloud({ summary: healthy(busy) });
  const r = await act(["--apps", dir, "--apply"], { gcloud: fake.gcloud });
  assert.equal(r.code, 0, r.text);
  const w = fake.record("warnings", "throwaway-data");
  checkWarningRecord("throwaway-data", w);
  assert.deepEqual([w.stage, w.reason, w.owner, w.idleDays, w.lastActivity, w.effectiveOn], ["sleep", "idle", OWNER, 65, daysAgo(65), daysAgo(-10)]);
  assert.match(w.message, /put to sleep on 2027-03-11/);
  const again = await act(["--apps", dir, "--apply"], { gcloud: fake.gcloud });
  assert.match(again.text, /nothing to put to sleep or warn/);

  const asleep = fakeGcloud({
    summary: healthy({ ...busy, "throwaway-data": daysAgo(300) }),
    objects: { [`${M}/sleep/throwaway-data.json`]: { v: 1, asleepSince: daysAgo(200), reason: "idle", idleDays: 80 } },
  });
  const listed = await act(["--apps", dir, "--apply"], { gcloud: asleep.gcloud });
  assert.equal(listed.code, 0, listed.text);
  assert.match(
    listed.text,
    /throwaway-data: archive due: a person runs, after the user's yes:\n {2}mise exec -- node reaper\/act\.ts --apps .* --archive throwaway-data --apply/,
  );
  assert.equal(asleep.record("archive", "throwaway-data"), null, "the daily step never archives");
});

// oxlint-disable-next-line vitest/valid-title -- "test flags" means the --test-only flags; the test name stays unchanged
test("test flags act only on throwaway apps: name and description; nothing is read from the cluster or written otherwise", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const flag of ["--test-only-warn", "--test-only-archive", "--test-only-restore", "--test-only-delete"]) {
    for (const app of ["notes", "manuals", "throwaway-fake"]) {
      const fake = fakeGcloud();
      const cluster = fakeCluster();
      const r = await act(["--apps", dir, flag, app, "--apply"], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
      assert.equal(r.code, 2, `${flag} ${app}`);
      assert.match(r.text, /refused: .* is not a throwaway app/);
      assert.match(r.lines[0], /^TEST ONLY: /);
      assert.match(r.lines.at(-1), /^TEST ONLY: /);
      assert.deepEqual(cluster.calls, []);
      assert.ok(!fake.calls.some((c) => / cp | rm /.test(` ${c} `)));
    }
  }
  // And again inside lifecycle.ts, whatever a caller passes.
  await assert.rejects(archive({ app: { name: "notes" }, test: true } as LifecycleContext), /test mode acts only on throwaway-\* apps, not notes/);
});

test("acceptance (throwaway app with data): warned, archived (snapshot, digest, manifest; live objects gone) and restored from the snapshot", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({
    summary: { ...healthy(), historySince: daysAgo(10) }, // short history: a real run would stop
    objects: {
      [`${M}/releases/throwaway-data.json`]: { image: IMAGE },
      [`gs://${SQLITE_BACKUP_BUCKET}/throwaway-data/app.db/ltx/0/0000000001.ltx`]: "x",
    },
  });
  const cluster = fakeCluster();
  const run = (flag: string, more: string[] = []) =>
    act(["--apps", dir, `--test-only-${flag}`, "throwaway-data", "--apply", ...more], { gcloud: fake.gcloud, kubectl: cluster.kubectl });

  const warned = await run("warn");
  assert.equal(warned.code, 3, warned.text);
  assert.match(warned.text, /overriding \d safeguard\(s\) for throwaway-data:\n {2}- history-short/);
  assert.deepEqual([fake.record("warnings", "throwaway-data").stage, fake.record("warnings", "throwaway-data").reason], ["sleep", "test"]);

  const notAsleep = await run("archive");
  assert.equal(notAsleep.code, 1);
  assert.match(notAsleep.text, /not asleep: put it to sleep first/);

  assert.equal((await run("sleep")).code, 3);
  const stepA = await run("archive");
  assert.equal(stepA.code, 3, stepA.text);
  const a = fake.record("archive", "throwaway-data");
  assert.equal(a.reason, "test");
  assert.deepEqual(a.release, { image: IMAGE });
  assert.equal(a.manifest.text, readFileSync(join(dir, "throwaway-data.yaml"), "utf8"));
  assert.equal(a.volume.claimDeletedAt, null);
  assert.match(stepA.text, /run this same command again/);

  const tooSoon = await run("archive");
  assert.equal(tooSoon.code, 1);
  assert.match(tooSoon.text, /Deployment is still there: publish first/);
  assert.ok(cluster.state.claim, "the claim is untouched while the app could still run");

  cluster.state.deployment = false; // the publish and Flux removed it
  const stepB = await run("archive");
  assert.equal(stepB.code, 3, stepB.text);
  const b = fake.record("archive", "throwaway-data");
  assert.equal(b.volume.snapshot, snapshotName(a.archivedAt));
  assert.equal(b.volume.snapshotHandle, `projects/not-a-google-project/global/snapshots/snapshot-${b.volume.snapshot}`);
  assert.match(b.volume.backupNewest, /^gs:\/\/offmenu-sqlite-backups-not-a-google-project\/throwaway-data\/app\.db\/ltx\/0\/0000000001\.ltx#\d+$/);
  assert.ok(b.volume.claimDeletedAt);
  assert.equal(cluster.state.claim, null, "the claim (and its disk) is gone");
  assert.ok(cluster.state.snapshots.has(b.volume.snapshot), "the snapshot stays");
  const snap = cluster.state.created.find((o) => o.kind === "VolumeSnapshot");
  assert.deepEqual(snap.spec, { volumeSnapshotClassName: "offmenu-archive", source: { persistentVolumeClaimName: "data" } });
  assert.equal(snap.metadata.namespace, "throwaway-data");
  assert.match((await run("archive")).text, /Nothing left to do/);

  const restored = await run("restore");
  assert.equal(restored.code, 3, restored.text);
  const claim = cluster.state.created.find((o) => o.kind === "PersistentVolumeClaim");
  assert.deepEqual(claim.spec.dataSource, { apiGroup: "snapshot.storage.k8s.io", kind: "VolumeSnapshot", name: b.volume.snapshot });
  for (const [k, v] of Object.entries(ownerLabelsOf(TODAY, "throwaway-data"))) assert.equal(claim.metadata.labels[k], v);
  assert.equal(claim.metadata.annotations["kustomize.toolkit.fluxcd.io/prune"], "disabled");
  assert.ok(fake.record("archive", "throwaway-data").restoredAt);
  assert.equal(fake.record("sleep", "throwaway-data"), null, "it comes back awake");
  const again = await run("restore");
  assert.equal(again.code, 1);
  assert.match(again.text, /is not archived \(restored on/);
});

test("restore from the Litestream backup only if the backup is exactly as archived; a missing image refuses", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const text = readFileSync(join(dir, "throwaway-data.yaml"), "utf8");
  const { createHash } = await import("node:crypto");
  const ltx = `gs://${SQLITE_BACKUP_BUCKET}/throwaway-data/app.db/ltx/0/0000000001.ltx`;
  const setup = (backupGen: string | null) => {
    const fake = fakeGcloud({ objects: { [ltx]: "x" } });
    const generation = fake.store.get(ltx)!.generation;
    fake.put(`${M}/archive/throwaway-data.json`, {
      v: 1,
      app: "throwaway-data",
      reason: "test",
      archivedAt: daysAgo(3),
      kind: "web",
      type: "container",
      manifest: { sha256: createHash("sha256").update(text).digest("hex"), text },
      release: { image: IMAGE },
      volume: {
        claim: "data",
        snapshot: "archive-x",
        snapshotContent: "content-archive-x",
        snapshotHandle: "projects/p/global/snapshots/s",
        restoreSize: "1Gi",
        snapshotReadyAt: daysAgo(3),
        backupNewest: `${ltx}#${backupGen ?? generation}`,
        claimDeletedAt: daysAgo(3),
      },
      restoredAt: null,
      deletedAt: null,
    });
    return fake;
  };
  const changed = setup("1");
  const cluster = fakeCluster({ deployment: false, claim: false });
  const refused = await act(["--apps", dir, "--test-only-restore", "throwaway-data", "--from-backup", "--apply"], {
    gcloud: changed.gcloud,
    kubectl: cluster.kubectl,
  });
  assert.equal(refused.code, 1);
  assert.match(refused.text, /the backup changed since the archive/);
  const same = setup(null);
  const fine = await act(["--apps", dir, "--test-only-restore", "throwaway-data", "--from-backup", "--apply"], {
    gcloud: same.gcloud,
    kubectl: cluster.kubectl,
  });
  assert.equal(fine.code, 3, fine.text);
  assert.ok(!cluster.state.created.length, "no claim: Flux creates an empty one and Litestream fills it");
  const missing = fakeGcloud({ imageMissing: true });
  missing.put(`${M}/archive/throwaway-data.json`, JSON.parse(setup(null).store.get(`${M}/archive/throwaway-data.json`)!.body));
  const r = await act(["--apps", dir, "--test-only-restore", "throwaway-data", "--apply"], { gcloud: missing.gcloud, kubectl: fakeCluster().kubectl });
  assert.equal(r.code, 1);
  assert.match(r.text, /the archived image .* cannot be read/);
});

// checkArchiveRecord requires snapshotReadyAt and snapshotHandle once the claim is deleted, not the
// snapshot's name.
test("restore from the snapshot stops with an error when the archive record names no snapshot", async () => {
  const { archiveRecord, restore } = await import("./lifecycle.ts");
  // Only the fields archiveRecord and restore read here.
  const manifest = { name: "throwaway-data", kind: "web", type: "container", database: "sqlite" } as NormalizedManifest;
  const app = { name: "throwaway-data", kind: "web", type: "container", database: "sqlite", manifest } as ReaperApp;
  const pending = archiveRecord({ app, manifestText: "x", release: null, now: NOW, test: true }) as ArchiveRecord & { volume: ArchiveVolume };
  const archived = {
    ...pending,
    volume: { ...pending.volume, snapshotHandle: "projects/p/global/snapshots/s", restoreSize: "1Gi", snapshotReadyAt: iso(NOW), claimDeletedAt: iso(NOW) },
  };
  checkArchiveRecord("throwaway-data", archived);
  const lines: string[] = [];
  const cluster = fakeCluster({ deployment: false, claim: false });
  const r = await restore({
    config: TODAY,
    app,
    archive: archived,
    apply: true,
    test: true,
    now: NOW,
    print: (l) => lines.push(l),
    kubectl: cluster.kubectl,
    gcloud: fakeGcloud().gcloud,
  } as Partial<LifecycleContext> as LifecycleContext);
  assert.equal(r.ok, false);
  assert.match(lines.join("\n"), /^ERROR: the archive record of throwaway-data names no VolumeSnapshot; try --from-backup$/m);
  assert.ok(!cluster.calls.some((c) => c.includes("volumesnapshot")), cluster.calls.join("\n"));
  assert.deepEqual(cluster.state.created, []);
});

test("acceptance (second throwaway app): deleted only after its final notice; data gone, record kept, the name freed by a person", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({
    objects: {
      [`gs://${STATIC_BUCKET}/throwaway-gone/current.json`]: { digest: SITE },
      [`gs://${STATIC_BUCKET}/throwaway-gone/releases/${SITE}.tar.gz`]: "tar",
      [`gs://${STATIC_BUCKET}/throwaway-gone/release-log/x.json`]: "{}",
      [`${M}/sleep/throwaway-gone.json`]: { v: 1, asleepSince: daysAgo(2), reason: "test", idleDays: 0 },
    },
  });
  const cluster = fakeCluster({ deployment: false, claim: false });
  const run = (flag: string) => act(["--apps", dir, `--test-only-${flag}`, "throwaway-gone", "--apply"], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
  assert.equal((await run("archive")).code, 3);
  assert.deepEqual(fake.record("archive", "throwaway-gone").release, { staticSha256: SITE });
  assert.match((await run("archive")).text, /Nothing left to do/);

  const noNotice = await run("delete");
  assert.equal(noNotice.code, 1);
  assert.match(noNotice.text, /no final notice written after its archive/);
  assert.ok(fake.store.has(`gs://${STATIC_BUCKET}/throwaway-gone/current.json`));

  const notice = await run("warn");
  assert.equal(notice.code, 3, notice.text);
  assert.equal(fake.record("warnings", "throwaway-gone").stage, "delete");
  assert.match(fake.record("warnings", "throwaway-gone").message, /^FINAL NOTICE: throwaway-gone was archived and will be deleted/);

  const deleted = await run("delete");
  assert.equal(deleted.code, 3, deleted.text);
  assert.ok(!fake.store.has(`gs://${STATIC_BUCKET}/throwaway-gone/current.json`));
  assert.ok(!fake.store.has(`gs://${STATIC_BUCKET}/throwaway-gone/releases/${SITE}.tar.gz`));
  assert.ok(fake.store.has(`gs://${STATIC_BUCKET}/throwaway-gone/release-log/x.json`), "the release log stays");
  assert.ok(fake.record("archive", "throwaway-gone").deletedAt);
  assert.match(deleted.text, /remove apps\/throwaway-gone\.yaml in a pull request/);
  assert.match(deleted.text, /kubectl --context offmenu delete namespace throwaway-gone/);
  assert.ok(
    fake.calls.every((c) => !c.includes("manuals") && !c.includes("notes")),
    "no call names another app",
  );
  assert.equal((await run("delete")).code, 1, "a second delete finds nothing to delete");
});

test("archive: a current.json digest that is not a string is not recorded as what ran, like a malformed one", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const digest of ["B".repeat(64), [SITE]]) {
    const fake = fakeGcloud({
      objects: {
        [`gs://${STATIC_BUCKET}/throwaway-gone/current.json`]: { digest },
        [`${M}/sleep/throwaway-gone.json`]: { v: 1, asleepSince: daysAgo(2), reason: "test", idleDays: 0 },
      },
    });
    const cluster = fakeCluster({ deployment: false, claim: false });
    const r = await act(["--apps", dir, "--test-only-archive", "throwaway-gone", "--apply"], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
    assert.equal(r.code, 3, r.text);
    assert.equal(fake.record("archive", "throwaway-gone").release, null, JSON.stringify(digest));
  }
});

test("delete removes the snapshot with its disk snapshot (deletionPolicy Delete first) and the Litestream backup of a sqlite app", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({
    objects: { [`${M}/releases/throwaway-data.json`]: { image: IMAGE }, [`gs://${SQLITE_BACKUP_BUCKET}/throwaway-data/app.db/ltx/0/1.ltx`]: "x" },
  });
  const cluster = fakeCluster({ deployment: false });
  const run = (flag: string) => act(["--apps", dir, `--test-only-${flag}`, "throwaway-data", "--apply"], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
  fake.put(`${M}/sleep/throwaway-data.json`, { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 });
  assert.equal((await run("archive")).code, 3);
  assert.equal((await run("archive")).code, 3);
  const { snapshot, snapshotContent } = fake.record("archive", "throwaway-data").volume;
  assert.equal(cluster.state.contents.get(snapshotContent).deletionPolicy, "Retain");
  assert.equal((await run("warn")).code, 3);
  const r = await run("delete");
  assert.equal(r.code, 3, r.text);
  assert.ok(!cluster.state.snapshots.has(snapshot));
  assert.ok(!cluster.state.contents.has(snapshotContent), "the content, and with it the disk snapshot, is gone");
  assert.ok(cluster.calls.some((c) => c.startsWith("patch volumesnapshotcontent") && c.includes('"deletionPolicy":"Delete"')));
  assert.ok(![...fake.store.keys()].some((u) => u.startsWith(`gs://${SQLITE_BACKUP_BUCKET}/throwaway-data/`)));
  assert.ok(fake.calls.some((c) => c.startsWith("artifacts packages delete throwaway-data --repository=offmenu --location=us-central1")));
});

test("a restore leaves the snapshot as a fallback; the next archive tracks it and deletes it, with its disk snapshot, once its own snapshot is ready", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({
    objects: { [`${M}/releases/throwaway-data.json`]: { image: IMAGE }, [`gs://${SQLITE_BACKUP_BUCKET}/throwaway-data/app.db/ltx/0/1.ltx`]: "x" },
  });
  fake.put(`${M}/sleep/throwaway-data.json`, { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 });
  const cluster = fakeCluster({ deployment: false });
  const run = (flag: string, now = NOW) =>
    act(["--apps", dir, `--test-only-${flag}`, "throwaway-data", "--apply"], { gcloud: fake.gcloud, kubectl: cluster.kubectl, now });
  assert.equal((await run("archive")).code, 3);
  assert.equal((await run("archive")).code, 3);
  const first = fake.record("archive", "throwaway-data").volume;
  const restored = await run("restore");
  assert.equal(restored.code, 3, restored.text);
  assert.match(restored.text, new RegExp(`VolumeSnapshot throwaway-data/${first.snapshot} stays as a fallback`));
  assert.ok(cluster.state.snapshots.has(first.snapshot), "the snapshot stays after a restore");
  assert.equal(cluster.state.claim.spec.dataSource.name, first.snapshot);

  const later = NOW + 30 * 86400e3;
  const stepA = await run("archive", later);
  assert.equal(stepA.code, 3, stepA.text);
  const a = fake.record("archive", "throwaway-data");
  assert.equal(a.restoredAt, null);
  assert.deepEqual(a.earlierSnapshots, [
    { snapshot: first.snapshot, snapshotContent: first.snapshotContent, snapshotHandle: first.snapshotHandle, archivedAt: daysAgo(0), restoredAt: daysAgo(0) },
  ]);
  assert.match(stepA.text, /keeps tracking the earlier snapshot\(s\) archive-/);
  assert.ok(cluster.state.snapshots.has(first.snapshot), "step A deletes nothing");

  const dry = await act(["--apps", dir, "--test-only-archive", "throwaway-data"], { gcloud: fake.gcloud, kubectl: cluster.kubectl, now: later });
  assert.match(dry.text, new RegExp(`delete the earlier snapshot\\(s\\) ${first.snapshot}`));
  assert.ok(cluster.state.snapshots.has(first.snapshot));

  const before = cluster.calls.length;
  const stepB = await run("archive", later);
  assert.equal(stepB.code, 3, stepB.text);
  const b = fake.record("archive", "throwaway-data");
  assert.equal(b.volume.snapshot, snapshotName(a.archivedAt));
  assert.notEqual(b.volume.snapshot, first.snapshot);
  assert.ok(!Object.hasOwn(b, "earlierSnapshots"), "nothing earlier left to track");
  assert.ok(cluster.state.snapshots.has(b.volume.snapshot), "the new snapshot stays");
  assert.ok(!cluster.state.snapshots.has(first.snapshot), "the earlier snapshot is gone");
  assert.ok(!cluster.state.contents.has(first.snapshotContent), "and its content, with the disk snapshot");
  assert.equal(cluster.state.contents.get(b.volume.snapshotContent).deletionPolicy, "Retain");
  const order = cluster.calls.slice(before).filter((c) => c.includes("delete pvc") || c.startsWith(`-n throwaway-data delete volumesnapshot`));
  assert.deepEqual(
    order,
    ["-n throwaway-data delete pvc data --wait=true --timeout=120s", `-n throwaway-data delete volumesnapshot ${first.snapshot} --wait=true --timeout=300s`],
    "the claim made from it goes first",
  );
  assert.match(stepB.text, new RegExp(`deleted earlier snapshot throwaway-data/${first.snapshot} .* and its disk snapshot ${first.snapshotHandle}`));
});

test("earlier snapshots: a stopped step B resumes their removal; a delete removes them; a snapshot a restore left unrecorded is tracked by name", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const text = readFileSync(join(dir, "throwaway-data.yaml"), "utf8");
  const { createHash } = await import("node:crypto");
  const handle = (s: string | null) => `projects/not-a-google-project/global/snapshots/snapshot-${s}`;
  const volume = (s: string | null) => ({
    claim: "data",
    snapshot: s,
    snapshotContent: `content-${s}`,
    snapshotHandle: handle(s),
    restoreSize: "1Gi",
    snapshotReadyAt: daysAgo(3),
    backupNewest: null,
    claimDeletedAt: daysAgo(3),
  });
  const earlier = (s: string) => ({
    snapshot: s,
    snapshotContent: `content-${s}`,
    snapshotHandle: handle(s),
    archivedAt: daysAgo(60),
    restoredAt: daysAgo(40),
  });
  const record = {
    v: 1,
    app: "throwaway-data",
    reason: "test",
    archivedAt: daysAgo(3),
    kind: "web",
    type: "container",
    manifest: { sha256: createHash("sha256").update(text).digest("hex"), text },
    release: { image: IMAGE },
    volume: volume("archive-new"),
    restoredAt: null,
    deletedAt: null,
    earlierSnapshots: [earlier("archive-old")],
  };
  checkArchiveRecord("throwaway-data", record);
  const world = () => {
    const fake = fakeGcloud({ objects: { [`${M}/archive/throwaway-data.json`]: record } });
    const cluster = fakeCluster({ deployment: false, claim: false, readyAfter: 0 });
    for (const s of ["archive-old", "archive-new"]) {
      cluster.state.snapshots.set(s, { spec: { source: { persistentVolumeClaimName: "data" } }, polls: 0 });
      cluster.state.contents.set(`content-${s}`, { deletionPolicy: "Retain", ns: "throwaway-data", handle: handle(s) });
    }
    const run = (flag: string) => act(["--apps", dir, `--test-only-${flag}`, "throwaway-data", "--apply"], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
    return { fake, cluster, run };
  };

  const resumed = world();
  const r = await resumed.run("archive");
  assert.equal(r.code, 3, r.text);
  assert.match(r.text, /deleted earlier snapshot throwaway-data\/archive-old/);
  assert.ok(!resumed.cluster.state.snapshots.has("archive-old") && !resumed.cluster.state.contents.has("content-archive-old"));
  assert.ok(resumed.cluster.state.snapshots.has("archive-new"));
  assert.ok(!Object.hasOwn(resumed.fake.record("archive", "throwaway-data"), "earlierSnapshots"));

  const deleted = world();
  assert.equal((await deleted.run("warn")).code, 3);
  const d = await deleted.run("delete");
  assert.equal(d.code, 3, d.text);
  assert.match(d.text, /delete the earlier VolumeSnapshot throwaway-data\/archive-old and its disk snapshot/);
  assert.equal(deleted.cluster.state.snapshots.size, 0);
  assert.equal(deleted.cluster.state.contents.size, 0, "both disk snapshots are gone");
  assert.ok(deleted.fake.record("archive", "throwaway-data").deletedAt);

  // Step B stopped before recording (snapshot not ready in time), then a restore: the snapshot name is fixed by archivedAt.
  const unfinished = {
    ...record,
    volume: { ...volume(null), snapshotContent: null, snapshotHandle: null, snapshotReadyAt: null, claimDeletedAt: null },
    restoredAt: daysAgo(1),
    earlierSnapshots: [earlier("archive-old")],
  };
  checkArchiveRecord("throwaway-data", unfinished);
  assert.deepEqual(carriedSnapshots(unfinished), [
    earlier("archive-old"),
    { snapshot: snapshotName(record.archivedAt), snapshotContent: null, snapshotHandle: null, archivedAt: daysAgo(3), restoredAt: daysAgo(1) },
  ]);
  assert.deepEqual(carriedSnapshots({ ...record, volume: null, earlierSnapshots: undefined }), []);
  assert.deepEqual(carriedSnapshots(null), []);
});

test("real per-app commands act only when the reaper's own decision is that action, under every safeguard, and never on a test archive", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const busy = { "throwaway-gone": daysAgo(1), "throwaway-fake": daysAgo(1), manuals: daysAgo(1), "throwaway-data": daysAgo(1), notes: daysAgo(3) };
  const fake = fakeGcloud({ summary: healthy(busy) });
  const notDue = await act(["--apps", dir, "--archive", "notes", "--apply"], { gcloud: fake.gcloud, kubectl: fakeCluster().kubectl });
  assert.equal(notDue.code, 1);
  assert.match(notDue.text, /notes is active; the reaper's decision for it is none, not archive/);
  const broken = fakeGcloud({ summary: "ERROR: 403" });
  const stopped = await act(["--apps", dir, "--archive", "notes", "--apply"], { gcloud: broken.gcloud, kubectl: fakeCluster().kubectl });
  assert.equal(stopped.code, 1);
  assert.match(stopped.text, /NO ACTION for notes: the access log summary could not be read/);
  // A test archive cannot be restored or deleted by a real command.
  const tested = fakeGcloud({
    summary: healthy(busy),
    objects: { [`${M}/sleep/throwaway-gone.json`]: { v: 1, asleepSince: daysAgo(1), reason: "test", idleDays: 0 } },
  });
  const cluster = fakeCluster({ deployment: false, claim: false });
  await act(["--apps", dir, "--test-only-archive", "throwaway-gone", "--apply"], { gcloud: tested.gcloud, kubectl: cluster.kubectl });
  const realRestore = await act(["--apps", dir, "--restore", "throwaway-gone", "--apply"], { gcloud: tested.gcloud, kubectl: cluster.kubectl });
  assert.equal(realRestore.code, 1);
  assert.match(realRestore.text, /archive record has reason test/);
});

test("acceptance (access log unavailable): a real run writes nothing and acts on nothing; a dry run says so", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGcloud({
    summary: "ERROR: 403 Forbidden",
    objects: { [`${M}/sleep/notes.json`]: { v: 1, asleepSince: "2026-06-01T00:00:00.000Z", reason: "idle", idleDays: 80 } },
  });
  const cluster = fakeCluster();
  for (const argv of [["--apply"], [], ["--archive", "notes", "--apply"], ["--delete", "notes", "--apply"]]) {
    const r = await act(["--apps", dir, ...argv], { gcloud: fake.gcloud, kubectl: cluster.kubectl });
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.text, /NO ACTION for (any app|notes): the access log summary could not be read/);
  }
  assert.deepEqual(cluster.calls, []);
  assert.ok(!fake.calls.some((c) => / cp | rm /.test(` ${c} `)));
});

test("arguments: one action at a time, an app name each, --from-backup only with a restore", async (t) => {
  const dir = appsDir();
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { gcloud } = fakeGcloud();
  for (const argv of [
    ["--test-only-archive", "throwaway-data", "--test-only-delete", "throwaway-data"],
    ["--archive", "notes", "--delete", "notes"],
    ["--test-only-warn"],
    ["--archive", "Not An App"],
    ["--from-backup"],
    ["--archive", "notes", "--from-backup"],
    ["--test-only-delete", "throwaway-data", "--apply", "--archives", "x.json"],
  ]) {
    assert.equal((await act(["--apps", dir, ...argv], { gcloud })).code, 2, argv.join(" "));
  }
});

test("warning records: closed shape and plain messages", () => {
  const good = {
    v: 1,
    app: "x",
    stage: "sleep",
    reason: "idle",
    writtenAt: daysAgo(0),
    owner: OWNER,
    coOwner: null,
    lastActivity: daysAgo(60),
    idleDays: 60,
    effectiveOn: daysAgo(-15),
    message: "m",
  };
  checkWarningRecord("x", good);
  for (const [bad, pattern] of [
    [{ ...good, stage: "nag" }, /stage/],
    [{ ...good, app: "y" }, /app must be x/],
    [{ ...good, owner: "nobody" }, /owner/],
    [{ ...good, visitor: OWNER }, /visitor is not an allowed field/],
    [{ ...good, message: "" }, /message/],
  ])
    assert.throws(() => checkWarningRecord("x", bad), pattern);
  for (const stage of ["sleep", "renewal", "expired", "delete"] as const) {
    assert.match(warningMessage({ app: "x", stage, effectiveOn: "2027-05-01T00:00:00.000Z", lastActivity: null, idleDays: null }), /2027-05-01/);
  }
});

// An app with services keeps its data on the claim `data` too.
test("archive of an app with services: the record's volume is pending like a sqlite app's; --from-backup is refused; delete removes its backup snapshots", async () => {
  const { archiveRecord, remove, restore } = await import("./lifecycle.ts");
  // Only the fields archive, restore and remove read here.
  const manifest = { name: "throwaway-svc", kind: "web", type: "container", database: "none", services: { postgres: 18 } } as NormalizedManifest;
  const app = { name: "throwaway-svc", kind: "web", type: "container", database: "none", manifest } as ReaperApp;
  const record = archiveRecord({ app, manifestText: "x", release: null, now: Date.parse("2027-03-01T00:00:00Z"), test: true }) as ArchiveRecord & {
    volume: ArchiveVolume;
  };
  assert.equal(record.volume.claim, "data");
  assert.equal(record.volume.claimDeletedAt, null);
  checkArchiveRecord("throwaway-svc", record);
  const plain = archiveRecord({ app: { ...app, manifest: { ...manifest, services: undefined } }, manifestText: "x", release: null, now: 0, test: true });
  assert.equal(plain.volume, null);

  const lines: string[] = [];
  const archived = {
    ...record,
    volume: {
      ...record.volume,
      snapshot: "archive-x",
      snapshotContent: "c",
      snapshotHandle: "projects/p/global/snapshots/s",
      restoreSize: "2Gi",
      snapshotReadyAt: record.archivedAt,
      claimDeletedAt: record.archivedAt,
    },
  };
  const r = await restore({
    config: TODAY,
    app,
    archive: archived,
    apply: false,
    test: true,
    now: 0,
    print: (l) => lines.push(l),
    fromBackup: true,
    gcloud: async () => ({ code: 0, stdout: "", stderr: "" }),
  } as Partial<LifecycleContext> as LifecycleContext);
  assert.equal(r.ok, false);
  assert.match(lines.join("\n"), /has services, not a Litestream backup/);

  const calls: string[] = [];
  const kubectl: Kubectl = async (args) => {
    calls.push(args.join(" "));
    if (args.includes("volumesnapshots"))
      return {
        code: 0,
        stdout: JSON.stringify({
          items: [{ metadata: { name: "backup-20270301t0317z", labels: { "offmenu.dev/backup": "scheduled" } }, status: {} }],
        }),
        stderr: "",
      };
    return { code: 0, stdout: "{}", stderr: "" };
  };
  const out: string[] = [];
  await remove({
    config: TODAY,
    app,
    archive: archived,
    apply: false,
    test: true,
    now: 0,
    print: (l) => out.push(l),
    kubectl,
    gcloud: async () => ({ code: 0, stdout: "", stderr: "" }),
  } as Partial<LifecycleContext> as LifecycleContext);
  assert.match(out.join("\n"), /would delete every backup snapshot in namespace throwaway-svc/);
  assert.ok(!out.join("\n").includes("Litestream"), "no Litestream backup for a services app");
});
