// `offmenu status` for `database: sqlite` apps: is the Litestream replica current?
// Read-only: one object listing of the app's backup folder, the pod's container statuses and, when nothing was
// written for a day, the sidecar's own list of recorded transactions.
import { gcloud as realGcloud } from "../../infra/scripts/lib.ts";
import type { Gcloud } from "../../infra/scripts/lib.ts";
import { gcloudStore } from "../../infra/scripts/storage-gcloud.ts";
import { StoreError } from "../../providers/storage/types.ts";
import type { KubePod } from "./cluster.ts";

/** One live object of the backup folder, from `gcloud storage objects list --format=json(...)`. */
export interface BackupObject {
  name: string;
  size?: string | number;
  update_time: string;
}

/** The Litestream containers' state: the sidecar's readiness, and the init containers that fail. */
export interface LitestreamState {
  sidecar: { ready: boolean; restarts: number } | null;
  failing: { name: string; detail: string }[];
}

// Litestream writes a level-9 snapshot daily (snapshot.interval 24h, the v0.5.18 default), but only while the
// database changes. After this long without a new object, the age alone cannot tell an idle database from a stopped
// replica, so the transactions are compared.
export const STALE_AFTER_MS = 25 * 60 * 60 * 1000;

/** The last transaction in the replica, from its file names (<level>/<min txid>-<max txid>.ltx, 16 hex digits), or null. */
export function replicaTxid(objects: Pick<BackupObject, "name">[]): string | null {
  const txids = objects.map((o) => /\/ltx\/\d+\/[0-9a-f]{16}-([0-9a-f]{16})\.ltx$/.exec(o.name)?.[1]).filter((t) => t !== undefined);
  return txids.sort().at(-1) ?? null;
}

/** Whether the newest object is so old that `describeBackup` needs the sidecar's position (`localTxid`). */
export function needsPosition(objects: BackupObject[] | null, now = Date.now()): boolean {
  return Boolean(objects?.length) && objects!.every((o) => now - Date.parse(o.update_time) > STALE_AFTER_MS);
}

const age = (ms: number) =>
  ms < 120_000 ? `${Math.round(ms / 1000)} s` : ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`;

/**
 * Pure. objects: live objects of gs://<bucket>/<app>/ ({ name, size, update_time }), or null if the
 * listing failed. pod: { sidecar: { ready, restarts } | null, failing: [{ name, detail }] } or
 * null (no pod). localTxid: the last transaction the sidecar recorded (readLitestreamTxid), or null when it was not
 * asked or did not answer. Returns the lines to print and one verdict.
 */
export function describeBackup({
  url,
  objects,
  pod,
  localTxid = null,
  now = Date.now(),
}: {
  url: string;
  objects: BackupObject[] | null;
  pod: LitestreamState | null;
  localTxid?: string | null;
  now?: number;
}): { lines: string[]; verdict: string | null } {
  const lines: string[] = [];
  let verdict: string | undefined;
  let idle: string | undefined;
  if (objects === null) {
    lines.push(`backup:    ${url}: could not list (see the warning above)`);
  } else if (!objects.length) {
    lines.push(`backup:    ${url}: empty (no replica yet)`);
  } else {
    const newest = objects.reduce((a, b) => (Date.parse(a.update_time) >= Date.parse(b.update_time) ? a : b));
    const bytes = objects.reduce((total, o) => total + Number(o.size ?? 0), 0);
    const snapshots = objects.filter((o) => /\/ltx\/9\//.test(o.name)).length;
    const ms = now - Date.parse(newest.update_time);
    lines.push(`backup:    ${url}: ${objects.length} objects, ${bytes} bytes, ${snapshots} snapshot(s); newest ${newest.update_time} (${age(ms)} ago)`);
    if (needsPosition(objects, now)) {
      const replica = replicaTxid(objects);
      if (localTxid === null || replica === null)
        verdict = `backup STALE: nothing written for ${age(ms)}, and its last transaction could not be compared with the database's (an idle database looks the same)`;
      else if (localTxid !== replica)
        verdict = `backup STALE: nothing written for ${age(ms)}; it ends at transaction ${BigInt(`0x${replica}`)}, the database is at ${BigInt(`0x${localTxid}`)}`;
      else idle = `backup current: no write to copy for ${age(ms)}; it holds the last recorded transaction (${BigInt(`0x${replica}`)})`;
    }
  }
  if (pod?.failing.length) {
    for (const f of pod.failing) lines.push(`           ${f.name}: ${f.detail}`);
    verdict = `backup BROKEN: ${pod.failing.map((f) => f.name).join(", ")} failing; the pod does not start without a working backup (kubectl logs -c backup-check; is the app's grant applied?)`;
  } else if (pod?.sidecar) {
    lines.push(`           sidecar litestream: ${pod.sidecar.ready ? "running" : "NOT running"}, ${pod.sidecar.restarts} restart(s)`);
    if (!pod.sidecar.ready && !verdict) verdict = "backup NOT running: the litestream sidecar is down";
  }
  return { lines, verdict: verdict ?? idle ?? (objects?.length ? "backup current" : null) };
}

/** Pure: the Litestream containers' state from a pod object (kubectl get pod -o json). */
export function litestreamPodState(pod: Pick<KubePod, "status"> | null): LitestreamState {
  const statuses = pod?.status?.initContainerStatuses ?? [];
  const failing: LitestreamState["failing"] = [];
  let sidecar: LitestreamState["sidecar"] = null;
  for (const s of statuses) {
    const waiting = s.state?.waiting;
    const last = s.lastState?.terminated ?? s.state?.terminated;
    if (s.name === "litestream") {
      sidecar = { ready: Boolean(s.ready), restarts: s.restartCount ?? 0 };
      if (waiting?.reason === "CrashLoopBackOff") failing.push({ name: s.name, detail: `CrashLoopBackOff, last exit ${last?.exitCode ?? "?"}` });
    } else if (waiting && last && last.exitCode !== 0) {
      failing.push({
        name: s.name,
        detail: `${waiting.reason ?? "waiting"}, last exit ${last.exitCode}${last.message ? `: ${last.message.trim().split("\n").pop()}` : ""}`,
      });
    } else if (s.state?.terminated && s.state.terminated.exitCode !== 0) {
      failing.push({ name: s.name, detail: `exit ${s.state.terminated.exitCode}` });
    }
  }
  return { sidecar, failing };
}

/** Lists gs://<bucket>/<app>/ (live objects only); null if the listing failed. Read-only. */
export async function listBackup(
  bucket: string,
  app: string,
  { gcloud = realGcloud, log = console.log }: { gcloud?: Gcloud; log?: (line: string) => void } = {},
): Promise<BackupObject[] | null> {
  try {
    const listed = await gcloudStore(gcloud).list(bucket, `${app}/`, { recursive: true, fields: ["size", "updated"] });
    return listed.map(({ key, size, updated }) => ({ name: key, ...(size === undefined ? {} : { size }), update_time: updated! }));
  } catch (error) {
    // An empty prefix lists as []; a 404 names the bucket itself (BucketMissing): Terraform has not created it.
    if (!(error instanceof StoreError)) throw error;
    log(`warning: listing gs://${bucket}/${app}/ failed: ${error.detail.trim().split("\n").pop()}`);
    return null;
  }
}
