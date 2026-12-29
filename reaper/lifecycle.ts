// Archive, restore and delete of one app.
// Called by reaper/act.ts after it has decided the app may be acted on (a real run: the reaper's
// decision under every safeguard; a test run: a throwaway app). Each step is idempotent: run the
// same command again after a publish or a failure and it continues where it stopped. Without
// `apply` nothing is written or deleted; the lines say what would be.
//
// Archive, run twice with a publish between:
//   A. write archive/<app>.json: the manifest text and its sha256, what ran (image digest or static
//      upload sha256), `volume` pending for a sqlite app. The next publish removes the Deployment
//      and the pod ServiceAccounts and puts the archived page on the route (generator ARCHIVE).
//   B. once the cluster has no Deployment and no pod: snapshot claim `data` (VolumeSnapshot,
//      class snapshots.archiveClass, which must be Retain: read before the snapshot), wait until ready, note the newest Litestream object, delete
//      the claim (its disk goes; the snapshot stays), then delete the snapshots of earlier archives
//      (`earlierSnapshots`), record all of it.
// Restore: claim `data` from the snapshot (or, with fromBackup, an empty claim that Litestream's
//   restore container fills), then `restoredAt` in the record and the sleep record removed; the next
//   publish brings the app back, awake. The snapshot stays as a fallback and stays in the record;
//   a later archive's step A carries it into `earlierSnapshots`, so it is never untracked.
// Delete (after the final notice): the snapshot and its disk snapshot, any earlier snapshots, the
//   Litestream objects, the static uploads, the images (the registry provider: Artifact Registry's package, or the
//   digests the app's release log names); then `deletedAt`. Freeing the name (manifest, namespace,
//   Terraform grants) stays a person's step: removals are never published automatically.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { hasVolume, persistentVolumeClaim } from "../generator/generate.ts";
import { ownerLabelsOf } from "../generator/flux.ts";
import { servicesOf } from "../manifest/services.ts";
import { deleteVolumeSnapshot, listBackups } from "../platform/services/cluster.ts";
import { maintenanceKeys } from "../platform/services/maintenance.ts";
import {
  archiveClassProblem,
  createClaimFromSnapshot,
  createSnapshot,
  deleteClaim,
  deleteSnapshot,
  deploymentExists,
  podCount,
  readClaim,
  readSnapshot,
  readSnapshotContent,
} from "./cluster.ts";
import { THROWAWAY_PREFIX } from "./decide.ts";
import { gcloudStore } from "../infra/scripts/storage-gcloud.ts";
import { StoreError } from "../providers/storage/types.ts";
import { bucketsOf } from "./sources.ts";
import type { ArchiveRecord, EarlierSnapshot, PlatformConfig, SleepRecord } from "../generator/records.ts";
import type { Kubectl, Snapshot } from "./cluster.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import type { ReaperApp } from "./sources.ts";
import { RegistryError, registryProvider } from "../providers/registry/index.ts";
import type { RegistryTools } from "../providers/registry/index.ts";
import { personDockerConfig } from "../providers/registry/oci.ts";
import { releaseLogDigests } from "../infra/scripts/release-log.ts";

/** The record folders act.ts writes to and deletes from. */
export type RecordPrefix = "sleep" | "warnings" | "archive";
/**
 * An archive record as archive, restore and remove read it: `release` with image and staticSha256
 * each optional (a record has one of them), so either can be read without narrowing.
 */
export type ArchiveRecordRead = Omit<ArchiveRecord, "release"> & { release: { image?: string; staticSha256?: string } | null };
/** What act.ts passes to archive, restore and remove (archive's doc names each field). */
export interface LifecycleContext {
  /** The installation: its buckets, registry, manifest repository, snapshot class and kube context. */
  config: PlatformConfig;
  app: ReaperApp;
  archive: ArchiveRecordRead | null;
  archiveGeneration: string;
  sleep: SleepRecord | null;
  sleepGeneration: string;
  test: boolean;
  apply: boolean;
  now: number;
  gcloud: Gcloud;
  kubectl: Kubectl;
  print: (line: string) => void;
  // The record is checked by infra/scripts/reaper-records.ts before it is written.
  writeRecord: (prefix: RecordPrefix, app: string, record: unknown, generation: string) => Promise<void>;
  deleteRecord: (prefix: RecordPrefix, app: string, generation: string) => Promise<void>;
  wait: (ms: number) => Promise<unknown>;
  pollMs?: number;
  timeoutMs?: number;
  fromBackup?: boolean;
  /** How the registry is reached (tests); by default gcloud, the HTTP client and the app's release log. */
  registryTools?: RegistryTools;
}
/** ok false: stopped with an error line; done: nothing left to do. */
export interface LifecycleResult {
  ok: boolean;
  done?: boolean;
}
/** The field read of gs://<static bucket>/<app>/current.json (catJson does not check it). */
interface StaticPointer {
  digest: string;
}
/** The field read of releases/<app>.json (catJson does not check it). */
interface ReleaseJson {
  image?: string;
}

// The registry steps go through the registry provider (providers/registry/).
export { registryOf } from "../providers/registry/artifact-registry.ts";

/** How archive, restore and remove reach the registry: the context's own tools, else the configuration's defaults. */
function registryTools(ctx: LifecycleContext): RegistryTools {
  return (
    ctx.registryTools ?? { gcloud: ctx.gcloud, fetch, dockerConfig: personDockerConfig(), releaseLog: (app) => releaseLogDigests(ctx.config, app, ctx.gcloud) }
  );
}
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** The command that runs the manifest repository's publish workflow on its configured branch. */
export const publishCommand = (config: Pick<PlatformConfig, "manifests">): string =>
  `gh workflow run 'manifest publish' --repo ${config.manifests.repository} --ref ${config.manifests.branch}`;

/** The VolumeSnapshot name of an archive: fixed by archivedAt, so a rerun finds the same one. */
export const snapshotName = (archivedAt: string): string =>
  `archive-${archivedAt
    .replace(/\.\d+Z$/, "Z")
    .replace(/[^0-9TZ]/g, "")
    .toLowerCase()}`;

/** Every destructive path re-checks this in test mode, whatever the caller checked. */
function guard(app: string, test: boolean) {
  if (!APP.test(app)) throw new Error(`not an app name: ${app}`);
  if (test && !app.startsWith(THROWAWAY_PREFIX)) throw new Error(`test mode acts only on ${THROWAWAY_PREFIX}* apps, not ${app}`);
}

async function catJson<T>(gcloud: Gcloud, bucket: string, key: string): Promise<T | null> {
  let read;
  try {
    read = await gcloudStore(gcloud).get(bucket, key);
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    if (/not found|No URLs matched|matched no objects|404/i.test(error.detail)) return null;
    throw new Error(`gs://${bucket}/${key}: ${error.detail.trim().split("\n").pop()}`, { cause: error });
  }
  return read ? JSON.parse(read.body.toString("utf8")) : null;
}

/** The newest object of the app's Litestream backup, as gs://<bucket>/<name>#<generation>, or null. */
export async function newestBackup(gcloud: Gcloud, app: string, bucket: string): Promise<string | null> {
  const url = `gs://${bucket}/${app}/**`;
  const r = await gcloud(["storage", "objects", "list", url, "--format=json(name,generation,update_time)"], { allowFailure: true });
  if (r.code !== 0) {
    if (/matched no objects|No URLs matched/i.test(r.stderr)) return null;
    throw new Error(`${url}: ${r.stderr.trim().split("\n").pop()}`);
  }
  const objects: Record<string, unknown>[] = JSON.parse(r.stdout || "[]");
  if (!objects.length) return null;
  const newest = objects.reduce((a, b) => (String(b.update_time) > String(a.update_time) ? b : a));
  const name = String(newest.name).replace(/^gs:\/\/[^/]+\//, "");
  return `gs://${bucket}/${name}#${newest.generation}`;
}

/** What ran: the release's image digest, the static upload's sha256, or null if never deployed. */
async function whatRan(gcloud: Gcloud, app: ReaperApp, config: PlatformConfig): Promise<ArchiveRecord["release"]> {
  const buckets = bucketsOf(config);
  if (app.type === "static") {
    const pointer = await catJson<StaticPointer>(gcloud, buckets.static, `${app.name}/current.json`);
    return pointer && typeof pointer.digest === "string" && /^[0-9a-f]{64}$/.test(pointer.digest) ? { staticSha256: pointer.digest } : null;
  }
  const release = await catJson<ReleaseJson>(gcloud, buckets.manifests, `releases/${app.name}.json`);
  return release?.image ? { image: release.image } : null;
}

/**
 * The snapshots a new archive must keep tracking after `previous` (a restored archive record, or
 * null): its own earlierSnapshots plus the snapshot it made. A step B that stopped before recording
 * may still have made one, under the name fixed by archivedAt; it is listed too and dropped later if
 * it is not there.
 */
export function carriedSnapshots(previous: ArchiveRecordRead | null): EarlierSnapshot[] {
  if (!previous) return [];
  const list = [...(previous.earlierSnapshots ?? [])];
  const v = previous.volume;
  const snapshot = v ? (v.snapshot ?? snapshotName(previous.archivedAt)) : null;
  if (snapshot && !list.some((e) => e.snapshot === snapshot)) {
    list.push({
      snapshot,
      snapshotContent: v!.snapshotContent,
      snapshotHandle: v!.snapshotHandle,
      archivedAt: previous.archivedAt,
      restoredAt: previous.restoredAt!,
    });
  }
  return list;
}

/** Deletes each earlier snapshot (never `keep`), with its disk snapshot. Idempotent. */
async function removeEarlier(ctx: LifecycleContext, list: EarlierSnapshot[], keep: string | null = null): Promise<void> {
  const name = ctx.app.name;
  for (const e of list) {
    if (e.snapshot === keep) continue;
    let content = e.snapshotContent;
    if (content === null) {
      const s = await readSnapshot(ctx.kubectl, name, e.snapshot);
      if (!s) {
        ctx.print(`earlier snapshot ${name}/${e.snapshot} (archive of ${e.archivedAt}) does not exist: nothing to delete`);
        continue;
      }
      content = s.content;
    }
    await deleteSnapshot(ctx.kubectl, name, e.snapshot, content);
    ctx.print(
      `deleted earlier snapshot ${name}/${e.snapshot} (archive of ${e.archivedAt}, restored ${e.restoredAt})${e.snapshotHandle ? ` and its disk snapshot ${e.snapshotHandle}` : ""}`,
    );
  }
}

// oxlint-disable-next-line no-unused-vars -- named only so the rest copy leaves it out
const withoutEarlier = ({ earlierSnapshots, ...record }: ArchiveRecordRead) => record;

/** The archive record a first archive step writes (pure but for reading the manifest file). */
export function archiveRecord({
  app,
  manifestText,
  release,
  now,
  test,
  earlierSnapshots = [],
}: {
  app: ReaperApp;
  manifestText: string;
  release: ArchiveRecord["release"];
  now: number;
  test: boolean;
  earlierSnapshots?: EarlierSnapshot[];
}): ArchiveRecord {
  return {
    v: 1,
    app: app.name,
    reason: test ? "test" : "idle",
    archivedAt: new Date(now).toISOString(),
    kind: app.kind,
    type: app.type,
    manifest: { sha256: createHash("sha256").update(manifestText, "utf8").digest("hex"), text: manifestText },
    release,
    // A sqlite app's or a services app's claim `data`.
    volume: hasVolume(app.manifest ?? app)
      ? {
          claim: "data",
          snapshot: null,
          snapshotContent: null,
          snapshotHandle: null,
          restoreSize: null,
          snapshotReadyAt: null,
          backupNewest: null,
          claimDeletedAt: null,
        }
      : null,
    restoredAt: null,
    deletedAt: null,
    ...(earlierSnapshots.length ? { earlierSnapshots } : {}),
  };
}

/**
 * ctx: { app (sources.loadApps entry), archive, archiveGeneration, sleep, sleepGeneration, test, apply,
 *        now, gcloud, kubectl, print, writeRecord(prefix, app, record, generation), deleteRecord(prefix, app, generation),
 *        wait(ms), pollMs, timeoutMs }
 * Returns { ok, done } (ok false: stopped with an error line; done: nothing left to do).
 */
export async function archive(ctx: LifecycleContext): Promise<LifecycleResult> {
  const { app, archive: current, apply, print } = ctx;
  guard(app.name, ctx.test);
  const buckets = bucketsOf(ctx.config);
  const PUBLISH = publishCommand(ctx.config);
  if (!current || current.restoredAt !== null) {
    const manifestText = readFileSync(app.file, "utf8");
    const earlierSnapshots = carriedSnapshots(current);
    const record = archiveRecord({ app, manifestText, release: await whatRan(ctx.gcloud, app, ctx.config), now: ctx.now, test: ctx.test, earlierSnapshots });
    const generation = current ? ctx.archiveGeneration : "0";
    print(
      `${apply ? "writing" : "would write"} gs://${buckets.manifests}/archive/${app.name}.json (step A): archivedAt ${record.archivedAt}, ` +
        `manifest sha256 ${record.manifest.sha256.slice(0, 12)}…, release ${JSON.stringify(record.release)}, volume ${record.volume ? "pending" : "none"}` +
        (earlierSnapshots.length ? `, keeps tracking the earlier snapshot(s) ${earlierSnapshots.map((e) => e.snapshot).join(", ")} (step B deletes them)` : ""),
    );
    if (!apply) return { ok: true, done: false };
    await ctx.writeRecord("archive", app.name, record, generation);
    print(`written. Next: publish (Flux removes the Deployment and puts the archived page on the route):\n  ${PUBLISH}`);
    if (record.volume)
      print(`then, once kubectl -n ${app.name} get deploy,pods shows nothing, run this same command again: it snapshots and removes the volume`);
    return { ok: true, done: false };
  }
  if (current.deletedAt !== null) {
    print(`ERROR: ${app.name} was deleted on ${current.deletedAt}; nothing to archive`);
    return { ok: false };
  }
  // Step B: only once the live objects are gone.
  if (await deploymentExists(ctx.kubectl, app.name)) {
    print(`ERROR: ${app.name}'s Deployment is still there: publish first (${PUBLISH}), wait for Flux (about 2 min), then run again`);
    return { ok: false };
  }
  const pods = await podCount(ctx.kubectl, app.name);
  if (pods) {
    print(`ERROR: ${app.name} still has ${pods} pod(s); wait until they are gone, then run again`);
    return { ok: false };
  }
  const earlier = current.earlierSnapshots ?? [];
  if (!current.volume || current.volume.claimDeletedAt !== null) {
    if (earlier.length) {
      // Step B recorded its volume but stopped before the earlier snapshots were gone (or there is no volume).
      if (!apply) {
        print(`would delete the earlier snapshot(s) ${earlier.map((e) => e.snapshot).join(", ")} with their disk snapshots`);
        return { ok: true, done: false };
      }
      await removeEarlier(ctx, earlier, current.volume?.snapshot ?? null);
      await ctx.writeRecord("archive", app.name, withoutEarlier(current), ctx.archiveGeneration);
      print(`recorded in gs://${buckets.manifests}/archive/${app.name}.json: no earlier snapshot left`);
    }
    print(
      `${app.name} is archived since ${current.archivedAt}: no Deployment, no pod${current.volume ? `, volume removed (snapshot ${current.volume.snapshot})` : ", no volume"}. Nothing left to do`,
    );
    return { ok: true, done: true };
  }
  const snapshot = snapshotName(current.archivedAt);
  const claim = await readClaim(ctx.kubectl, app.name);
  // The class must keep its disk snapshots when a VolumeSnapshot or the namespace goes.
  const classProblem = await archiveClassProblem(ctx.kubectl, ctx.config.snapshots.archiveClass);
  if (classProblem) {
    print(`ERROR: ${classProblem}; nothing snapshotted, the claim is kept`);
    return { ok: false };
  }
  if (!apply) {
    // A snapshot an earlier run left is judged by its own content, not the class.
    const left = await readSnapshot(ctx.kubectl, app.name, snapshot);
    const leftContent = left?.content ? await readSnapshotContent(ctx.kubectl, left.content) : null;
    if (left?.content && leftContent && leftContent.deletionPolicy !== "Retain") {
      print(`ERROR: ${notRetained(snapshot, left.content, leftContent.deletionPolicy, Boolean(claim))}`);
      return { ok: false };
    }
    print(
      `would snapshot ${app.name}/data as VolumeSnapshot ${snapshot} (class ${ctx.config.snapshots.archiveClass}), wait until it is ready, delete the claim (claim: ${claim ? claim.phase : "absent"})` +
        `${earlier.length ? `, delete the earlier snapshot(s) ${earlier.map((e) => e.snapshot).join(", ")}` : ""}, and record it`,
    );
    return { ok: true, done: false };
  }
  let state: Snapshot | null = await readSnapshot(ctx.kubectl, app.name, snapshot);
  if (!claim && !state) {
    print(
      `ERROR: ${app.name}/data is gone and there is no snapshot ${snapshot}: stop and investigate (the Litestream backup in gs://${buckets.sqliteBackup}/${app.name}/ is the only copy)`,
    );
    return { ok: false };
  }
  if (claim) {
    print(`snapshot: ${await createSnapshot(ctx.kubectl, app.name, snapshot, ctx.config)} ${app.name}/${snapshot}`);
    const deadline = ctx.now + (ctx.timeoutMs ?? 600_000);
    let waited = 0;
    for (;;) {
      state = await readSnapshot(ctx.kubectl, app.name, snapshot);
      if (state?.error) {
        print(`ERROR: snapshot ${snapshot}: ${state.error}; the claim is kept`);
        return { ok: false };
      }
      if (state?.ready) break;
      if (ctx.now + waited >= deadline) {
        print(`ERROR: snapshot ${snapshot} not ready after ${Math.round(waited / 1000)} s; the claim is kept. Run again to keep waiting`);
        return { ok: false };
      }
      await ctx.wait(ctx.pollMs ?? 10_000);
      waited += ctx.pollMs ?? 10_000;
    }
  }
  if (!state?.ready || !state.content) {
    print(`ERROR: snapshot ${snapshot} is not ready; the claim is kept`);
    return { ok: false };
  }
  const content = await readSnapshotContent(ctx.kubectl, state.content);
  if (!content?.handle) {
    print(`ERROR: snapshot ${snapshot} has no snapshot handle yet; the claim is kept`);
    return { ok: false };
  }
  // The snapshot this run would leave as the only copy keeps its disk snapshot
  // only if its own content says Retain; a snapshot an earlier run made in another class, or a class changed since the
  // check above, is refused here, before the claim or any earlier snapshot is deleted.
  if (content.deletionPolicy !== "Retain") {
    print(`ERROR: ${notRetained(snapshot, state.content, content.deletionPolicy, Boolean(claim))}`);
    return { ok: false };
  }
  print(`snapshot ${snapshot} ready: ${content.handle}, ${state.restoreSize}`);
  const backupNewest = await newestBackup(ctx.gcloud, app.name, buckets.sqliteBackup);
  if (claim) {
    await deleteClaim(ctx.kubectl, app.name);
    print(`deleted ${app.name}/data (its disk goes with it; the snapshot stays)`);
  }
  // Only now, with the new snapshot ready and no claim made from an earlier one left.
  await removeEarlier(ctx, earlier, snapshot);
  const at = new Date(ctx.now).toISOString();
  const record = {
    ...withoutEarlier(current),
    volume: {
      claim: "data",
      snapshot,
      snapshotContent: state.content,
      snapshotHandle: content.handle,
      restoreSize: state.restoreSize,
      snapshotReadyAt: current.volume.snapshotReadyAt ?? at,
      backupNewest,
      claimDeletedAt: at,
    },
  };
  await ctx.writeRecord("archive", app.name, record, ctx.archiveGeneration);
  print(`recorded in gs://${buckets.manifests}/archive/${app.name}.json: ${app.name} is archived, nothing of it runs or holds a disk`);
  return { ok: true, done: true };
}

/** The one line that refuses an archive whose snapshot content would not keep its disk snapshot. */
function notRetained(snapshot: string, content: string, policy: string | null, claim: boolean): string {
  const what = `snapshot ${snapshot}'s content ${content} has deletionPolicy ${JSON.stringify(policy)}, not Retain: it would go with the app's namespace`;
  return claim
    ? `${what}; the claim is kept. Delete that VolumeSnapshot (the claim still holds the data) and run again`
    : `${what}, and the claim is already gone, so it is the only copy: set its deletionPolicy to Retain (kubectl patch volumesnapshotcontent ${content} --type=merge -p '{"spec":{"deletionPolicy":"Retain"}}') and run again; nothing recorded or deleted`;
}

/** Restore from an archive: see the header. `fromBackup`: an empty claim that Litestream fills. */
export async function restore(ctx: LifecycleContext): Promise<LifecycleResult> {
  const buckets = bucketsOf(ctx.config);
  const PUBLISH = publishCommand(ctx.config);
  const { app, archive: current, apply, print } = ctx;
  guard(app.name, ctx.test);
  if (!current || current.restoredAt !== null) {
    print(`ERROR: ${app.name} is not archived${current ? ` (restored on ${current.restoredAt})` : ""}`);
    return { ok: false };
  }
  if (current.deletedAt !== null) {
    print(`ERROR: ${app.name} was deleted on ${current.deletedAt}: its data is gone; deploy it as a new app`);
    return { ok: false };
  }
  // What ran must still be there.
  if (current.release?.image) {
    let why: string | null = null;
    try {
      if ((await registryProvider(ctx.config).digestOf(current.release.image, ctx.config, registryTools(ctx))) === null) why = "not found";
    } catch (error) {
      why = (error instanceof RegistryError ? error.detail || error.message : error.message).trim().split("\n").pop() ?? "";
    }
    if (why !== null) {
      print(`ERROR: the archived image ${current.release.image} cannot be read (${why}); deploy the app again before restoring`);
      return { ok: false };
    }
    const release = await catJson<ReleaseJson>(ctx.gcloud, buckets.manifests, `releases/${app.name}.json`);
    if (release?.image !== current.release.image)
      print(
        `note: releases/${app.name}.json now names ${release?.image ?? "nothing"}, not the archived ${current.release.image}; the publish runs what the release record names`,
      );
  } else if (current.release?.staticSha256) {
    const pointer = await catJson<StaticPointer>(ctx.gcloud, buckets.static, `${app.name}/current.json`);
    if (pointer?.digest !== current.release.staticSha256) {
      print(
        `ERROR: gs://${buckets.static}/${app.name}/current.json names ${pointer?.digest ?? "nothing"}, not the archived upload ${current.release.staticSha256}`,
      );
      return { ok: false };
    }
  }
  const v = current.volume;
  if (v && v.claimDeletedAt !== null) {
    if (ctx.fromBackup && servicesOf(app.manifest).length) {
      print(
        `ERROR: ${app.name} has services, not a Litestream backup: restore from the archive snapshot (without --from-backup), or from a daily snapshot after the restore (platform/services/act.ts --restore)`,
      );
      return { ok: false };
    }
    const claim = await readClaim(ctx.kubectl, app.name);
    if (ctx.fromBackup) {
      const newest = await newestBackup(ctx.gcloud, app.name, buckets.sqliteBackup);
      if (!newest) {
        print(`ERROR: gs://${buckets.sqliteBackup}/${app.name}/ holds no backup; restore from the snapshot instead (without --from-backup)`);
        return { ok: false };
      }
      if (newest !== v.backupNewest) {
        print(
          `ERROR: the backup changed since the archive (newest ${newest}, archived ${v.backupNewest}); restore from the snapshot instead (without --from-backup)`,
        );
        return { ok: false };
      }
      if (claim) {
        print(`ERROR: ${app.name}/data exists already; a restore from the backup needs no claim (Flux creates an empty one and Litestream fills it)`);
        return { ok: false };
      }
      print(`source: the Litestream backup (newest ${newest}); Flux creates an empty claim and the restore container fills it`);
    } else {
      if (!v.snapshot) {
        print(`ERROR: the archive record of ${app.name} names no VolumeSnapshot; try --from-backup`);
        return { ok: false };
      }
      const snap = await readSnapshot(ctx.kubectl, app.name, v.snapshot);
      if (!snap?.ready) {
        print(`ERROR: VolumeSnapshot ${app.name}/${v.snapshot} is ${snap ? "not ready" : "missing"}; try --from-backup`);
        return { ok: false };
      }
      if (claim && claim.dataSource?.name !== v.snapshot) {
        print(`ERROR: ${app.name}/data exists and was not made from ${v.snapshot}; remove it by hand first, or investigate`);
        return { ok: false };
      }
      if (!claim) {
        print(`${apply ? "creating" : "would create"} ${app.name}/data from VolumeSnapshot ${v.snapshot} (${v.snapshotHandle}), with Flux's labels`);
        if (apply) {
          await createClaimFromSnapshot(
            ctx.kubectl,
            app.name,
            persistentVolumeClaim(app.manifest, ctx.config),
            v.snapshot,
            ownerLabelsOf(ctx.config, app.name),
          );
        }
      } else {
        print(`${app.name}/data already exists from ${v.snapshot}`);
      }
    }
  }
  const record = { ...current, restoredAt: new Date(ctx.now).toISOString() };
  print(
    `${apply ? "writing" : "would write"} restoredAt ${record.restoredAt} to gs://${buckets.manifests}/archive/${app.name}.json` +
      (ctx.sleep ? `, and delete sleep/${app.name}.json (the app comes back awake)` : ""),
  );
  if (!apply) return { ok: true, done: false };
  await ctx.writeRecord("archive", app.name, record, ctx.archiveGeneration);
  if (ctx.sleep) await ctx.deleteRecord("sleep", app.name, ctx.sleepGeneration);
  print(`written. Next: publish; Flux brings back the Deployment${v ? " and adopts the claim" : ""}:\n  ${PUBLISH}`);
  if (v)
    print(`check: kubectl -n ${app.name} logs deploy/${app.name} -c restore shows the restore skipped (the database is there) or restored from the backup`);
  if (v?.snapshot)
    print(
      `VolumeSnapshot ${app.name}/${v.snapshot} stays as a fallback and stays in this record; the next archive of ${app.name} deletes it once its own snapshot is ready`,
    );
  return { ok: true, done: true };
}

/** Delete the data of an archived app after its final notice; see the header. */
export async function remove(ctx: LifecycleContext): Promise<LifecycleResult> {
  const buckets = bucketsOf(ctx.config);
  const registry = registryProvider(ctx.config);
  const repoName = ctx.config.manifests.repository.split("/")[1];
  const { app, archive: current, apply, print } = ctx;
  guard(app.name, ctx.test);
  if (!current || current.restoredAt !== null || current.deletedAt !== null) {
    print(`ERROR: ${app.name} is not archived${current?.deletedAt ? ` (already deleted on ${current.deletedAt})` : ""}`);
    return { ok: false };
  }
  if (current.volume && current.volume.claimDeletedAt === null) {
    print(`ERROR: ${app.name}'s archive is not finished (its volume is still there): run act.ts --archive again first`);
    return { ok: false };
  }
  const steps: [string, () => Promise<void>][] = [];
  if (current.volume?.snapshot) {
    steps.push([
      `delete VolumeSnapshot ${app.name}/${current.volume.snapshot} and its disk snapshot ${current.volume.snapshotHandle}`,
      () => deleteSnapshot(ctx.kubectl, app.name, current.volume!.snapshot!, current.volume!.snapshotContent),
    ]);
  }
  for (const e of current.earlierSnapshots ?? []) {
    steps.push([
      `delete the earlier VolumeSnapshot ${app.name}/${e.snapshot}${e.snapshotHandle ? ` and its disk snapshot ${e.snapshotHandle}` : ""} (archive of ${e.archivedAt})`,
      () => removeEarlier({ ...ctx, print: () => {} }, [e], current.volume?.snapshot ?? null),
    ]);
  }
  if (current.volume && app.database === "sqlite")
    steps.push([
      `delete the Litestream backup gs://${buckets.sqliteBackup}/${app.name}/**`,
      () => rm(ctx.gcloud, [`gs://${buckets.sqliteBackup}/${app.name}/**`]),
    ]);
  if (servicesOf(app.manifest).length) {
    // The daily, manual and pre-upgrade snapshots (the backup class, Delete: the disk
    // snapshots go with them).
    steps.push([
      `delete every backup snapshot in namespace ${app.name} (daily, manual, pre-upgrade) with their disk snapshots`,
      async () => {
        for (const s of await listBackups(ctx.kubectl, app.name, maintenanceKeys(ctx.config))) await deleteVolumeSnapshot(ctx.kubectl, app.name, s.name);
      },
    ]);
  }
  if (app.type === "static") {
    steps.push([
      `delete the static uploads gs://${buckets.static}/${app.name}/releases/** and current.json (the release log stays)`,
      () => rm(ctx.gcloud, [`gs://${buckets.static}/${app.name}/releases/**`, `gs://${buckets.static}/${app.name}/current.json`]),
    ]);
  } else {
    // An OCI registry deletes exactly the digests the app's release log names; Artifact Registry deletes the app's package.
    steps.push([
      `delete ${registry.imagesLabel(app.name, ctx.config)}`,
      async () => {
        const tools = registryTools(ctx);
        const digests = registry.deletesByDigest ? await tools.releaseLog!(app.name) : [];
        const { problems } = await registry.deleteImages(app.name, digests, ctx.config, tools);
        if (problems.length) throw new Error(problems.join("; "));
      },
    ]);
  }
  for (const [what, step] of steps) {
    print(`${apply ? "" : "would "}${what}`);
    if (apply) await step();
  }
  const record = { ...withoutEarlier(current), deletedAt: new Date(ctx.now).toISOString() };
  print(`${apply ? "writing" : "would write"} deletedAt ${record.deletedAt} to gs://${buckets.manifests}/archive/${app.name}.json`);
  if (!apply) return { ok: true, done: false };
  await ctx.writeRecord("archive", app.name, record, ctx.archiveGeneration);
  print(`deleted ${app.name}'s data. To free the name (a person's step; removals are never published automatically):`);
  print(`  1. remove apps/${app.name}.yaml in a pull request to the manifest repository and merge it (the publisher keeps the app until step 2)`);
  print(`  2. mise exec -- node infra/scripts/publish.ts --apps <checkout of ${repoName}>/apps --bucket-releases --allow-prune`);
  print(`  3. mise exec -- kubectl --context ${ctx.config.cluster.context} delete namespace ${app.name}   (Flux never prunes it when it held a volume)`);
  print("  4. node infra/scripts/sqlite-apps.ts and node infra/scripts/static-apps.ts, then node infra/scripts/terraform.ts main plan (the grants go)");
  print(
    `  5. gcloud storage rm gs://${buckets.manifests}/sleep/${app.name}.json gs://${buckets.manifests}/releases/${app.name}.json if present; archive/ and warnings/ stay as the record`,
  );
  return { ok: true, done: true };
}

async function rm(gcloud: Gcloud, urls: string[]) {
  for (const url of urls) {
    const r = await gcloud(["storage", "rm", url], { allowFailure: true, timeout: 600_000 });
    if (r.code !== 0 && !/matched no objects|No URLs matched|not found/i.test(r.stderr))
      throw new Error(`deleting ${url}: ${r.stderr.trim().split("\n").pop()}`);
  }
}
