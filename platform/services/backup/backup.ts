// The daily snapshot of every app with services.
// Run once per day by the CronJob offmenu-backup/backup; one dependency-free Node program, mounted
// from a ConfigMap into the pinned Node image.
//
// 1. Lists the claims labelled <key>=<value> (snapshots.backupLabel; today offmenu.dev/backup=daily: the
//    generator puts it on the claim `data` of every app with services, and on no other claim) and creates one
//    VolumeSnapshot `backup-<UTC time>` of each bound one, class snapshots.backupClass (deletionPolicy Delete).
//    Cronjob.yaml gives the job the key, the value and the class (OFFMENU_BACKUP_LABEL,
//    OFFMENU_BACKUP_VALUE, OFFMENU_BACKUP_CLASS), rendered from the configuration; it refuses to run without them.
// 2. Retention, per namespace, among the snapshots labelled with the key:
//    scheduled: the KEEP newest READY ones stay; older ones go. A snapshot that is not ready stays
//      for a day (it may still finish), then goes. So a failing snapshot never pushes out a good one.
//    manual: (act.ts --backup-now, and the safety snapshot a restore takes) older than MANUAL_DAYS go.
//    Anything else (pre-upgrade, archive snapshots, unlabelled) is never touched; the admission
//    policy (admission.yaml) refuses any other delete anyway.
// 3. Waits up to WAIT_SECONDS for the new snapshots and exits 1 if any is not ready, so the Job is
//    marked failed (kubectl -n offmenu-backup get jobs).
// Logs are one JSON line per event, with the app's namespace and the snapshot's name only.
import { readFileSync } from "node:fs";
import https from "node:https";

export const LABEL = "offmenu.dev/backup";

/** The label the job selects claims by (key and value) and the class of its snapshots. */
export interface BackupKeys {
  label: string;
  value: string;
  backupClass: string;
}

/** Today's configuration's values (generator/platform.json), which the tests use. */
export const TODAY_KEYS: BackupKeys = Object.freeze({ label: LABEL, value: "daily", backupClass: "offmenu-backup" });

const LABEL_KEY = /^([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/[a-z0-9]([-a-z0-9_.]{0,61}[a-z0-9])?$/;
const LABEL_VALUE = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const CLASS = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** The job's keys from its environment; throws naming the variable that is missing or malformed. */
export function keysFrom(env: NodeJS.ProcessEnv): BackupKeys {
  const read = (name: string, pattern: RegExp) => {
    const value = env[name];
    if (!value || !pattern.test(value)) throw new Error(`${name} is ${value ? "malformed" : "not set"} (cronjob.yaml sets it from the configuration)`);
    return value;
  };
  return { label: read("OFFMENU_BACKUP_LABEL", LABEL_KEY), value: read("OFFMENU_BACKUP_VALUE", LABEL_VALUE), backupClass: read("OFFMENU_BACKUP_CLASS", CLASS) };
}
const DAY = 86_400_000;
const NS = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The fields of a PersistentVolumeClaim the job reads. */
export interface Claim {
  metadata: { name: string; namespace: string; labels?: Record<string, string>; deletionTimestamp?: string };
  status?: { phase?: string };
}

/** The status fields of a VolumeSnapshot the job reads. */
export interface SnapshotStatus {
  readyToUse?: boolean;
  restoreSize?: string;
  error?: { message?: string };
}

/** The fields of a VolumeSnapshot the job reads. */
export interface Snapshot {
  metadata: { name: string; namespace: string; labels?: Record<string, string>; creationTimestamp?: string };
  spec?: { volumeSnapshotClassName?: string };
  status?: SnapshotStatus;
}

/** What the job calls on the Kubernetes API (kubeClient below, or a fake in the tests). */
export interface BackupKube {
  claims(): Promise<Claim[]>;
  snapshots(): Promise<Snapshot[]>;
  create(namespace: string, name: string): Promise<unknown>;
  remove(namespace: string, name: string): Promise<unknown>;
  read(namespace: string, name: string): Promise<{ status?: SnapshotStatus } | null>;
}

/** One snapshot, by namespace and name. */
export interface SnapshotRef {
  namespace: string;
  name: string;
}

/** The snapshot name of a run at `now`: backup-YYYYMMDDtHHMMz. */
export const snapshotName = (now: number): string => `backup-${new Date(now).toISOString().slice(0, 16).replace(/[-:]/g, "").toLowerCase()}z`;

/**
 * Pure: what to create and delete. claims: PVC objects; snapshots: VolumeSnapshot objects with the
 * label (any value). Returns { create: [{ namespace, name }], remove: [{ namespace, name, why }] }.
 */
export function plan({
  claims,
  snapshots,
  now,
  keep = 7,
  manualDays = 30,
  keys = TODAY_KEYS,
}: {
  claims: Claim[];
  snapshots: Snapshot[];
  now: number;
  keep?: number;
  manualDays?: number;
  keys?: BackupKeys;
}): { create: SnapshotRef[]; remove: (SnapshotRef & { why: string })[] } {
  const create: SnapshotRef[] = [];
  for (const c of claims) {
    const namespace = c.metadata?.namespace;
    if (c.metadata?.name !== "data" || !NS.test(namespace ?? "") || c.metadata?.labels?.[keys.label] !== keys.value) continue;
    if (c.status?.phase !== "Bound" || c.metadata?.deletionTimestamp) continue;
    create.push({ namespace, name: snapshotName(now) });
  }
  const remove: (SnapshotRef & { why: string })[] = [];
  const byNamespace = new Map<string, Snapshot[]>();
  for (const s of snapshots) {
    const ns = s.metadata?.namespace;
    if (!NS.test(ns ?? "") || s.spec?.volumeSnapshotClassName !== keys.backupClass) continue;
    byNamespace.set(ns, [...(byNamespace.get(ns) ?? []), s]);
  }
  for (const [namespace, list] of byNamespace) {
    const created = (s: Snapshot) => Date.parse(s.metadata?.creationTimestamp ?? "") || 0;
    const scheduled = list.filter((s) => s.metadata.labels?.[keys.label] === "scheduled").sort((a, b) => created(b) - created(a));
    let ready = 0;
    for (const s of scheduled) {
      const age = now - created(s);
      if (s.status?.readyToUse === true) {
        ready += 1;
        if (ready > keep) remove.push({ namespace, name: s.metadata.name, why: `older than the ${keep} newest ready` });
      } else if (age > DAY) {
        remove.push({ namespace, name: s.metadata.name, why: "not ready after a day" });
      }
    }
    for (const s of list.filter((x) => x.metadata.labels?.[keys.label] === "manual")) {
      if (now - created(s) > manualDays * DAY) remove.push({ namespace, name: s.metadata.name, why: `manual, older than ${manualDays} days` });
    }
  }
  return { create, remove };
}

export function kubeClient(env: NodeJS.ProcessEnv, keys: BackupKeys = TODAY_KEYS): BackupKube {
  const api = env.OFFMENU_KUBE_API ?? `https://${env.KUBERNETES_SERVICE_HOST}:${env.KUBERNETES_SERVICE_PORT}`;
  const ca = env.OFFMENU_KUBE_CA_FILE ? readFileSync(env.OFFMENU_KUBE_CA_FILE) : undefined;
  const call = (path: string, { method = "GET", body }: { method?: string; body?: object } = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const token = readFileSync(env.OFFMENU_KUBE_TOKEN_FILE!, "utf8").trim();
      const req = https.request(
        new URL(api + path),
        {
          method,
          ca,
          timeout: 30_000,
          headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        },
        async (res) => {
          const chunks: Buffer[] = [];
          for await (const c of res) chunks.push(c);
          const text = Buffer.concat(chunks).toString("utf8");
          // A response to a client request always has a status code.
          if (res.statusCode! < 200 || res.statusCode! > 299)
            reject(Object.assign(new Error(`${method} ${path.split("?")[0]}: ${res.statusCode} ${text.slice(0, 300)}`), { status: res.statusCode }));
          else resolve(text ? JSON.parse(text) : null);
        },
      );
      req.on("timeout", () => req.destroy(new Error(`timeout: ${method} ${path}`)));
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const snapshots = "/apis/snapshot.storage.k8s.io/v1";
  return {
    claims: async () =>
      ((await call(`/api/v1/persistentvolumeclaims?labelSelector=${encodeURIComponent(`${keys.label}=${keys.value}`)}`)) as { items: Claim[] }).items,
    snapshots: async () => ((await call(`${snapshots}/volumesnapshots?labelSelector=${encodeURIComponent(keys.label)}`)) as { items: Snapshot[] }).items,
    create: (namespace, name) =>
      call(`${snapshots}/namespaces/${namespace}/volumesnapshots`, {
        method: "POST",
        body: {
          apiVersion: "snapshot.storage.k8s.io/v1",
          kind: "VolumeSnapshot",
          metadata: { name, namespace, labels: { "app.kubernetes.io/part-of": "offmenu", [keys.label]: "scheduled" } },
          spec: { volumeSnapshotClassName: keys.backupClass, source: { persistentVolumeClaimName: "data" } },
        },
      }),
    remove: (namespace, name) => call(`${snapshots}/namespaces/${namespace}/volumesnapshots/${name}`, { method: "DELETE" }),
    read: (namespace, name) => call(`${snapshots}/namespaces/${namespace}/volumesnapshots/${name}`) as Promise<Snapshot | null>,
  };
}

export async function run({
  kube,
  now = Date.now(),
  keep = 7,
  manualDays = 30,
  waitMs = 600_000,
  pollMs = 10_000,
  keys = TODAY_KEYS,
  log = (o) => console.log(JSON.stringify(o)),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}: {
  kube: BackupKube;
  now?: number;
  keep?: number;
  manualDays?: number;
  keys?: BackupKeys;
  waitMs?: number;
  pollMs?: number;
  log?: (event: Record<string, unknown>) => void;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<number> {
  const { create, remove } = plan({ claims: await kube.claims(), snapshots: await kube.snapshots(), now, keep, manualDays, keys });
  let failed = 0;
  const made: SnapshotRef[] = [];
  for (const { namespace, name } of create) {
    try {
      await kube.create(namespace, name);
      made.push({ namespace, name });
      log({ event: "snapshot", namespace, name });
    } catch (error) {
      if (error.status === 409) {
        made.push({ namespace, name });
        log({ event: "snapshot-exists", namespace, name });
      } else {
        failed += 1;
        log({ event: "snapshot-failed", namespace, name, error: error.message.slice(0, 300) });
      }
    }
  }
  for (const { namespace, name, why } of remove) {
    try {
      await kube.remove(namespace, name);
      log({ event: "deleted", namespace, name, why });
    } catch (error) {
      failed += 1;
      log({ event: "delete-failed", namespace, name, error: error.message.slice(0, 300) });
    }
  }
  const pending = new Map<string, SnapshotRef>(made.map((m) => [`${m.namespace}/${m.name}`, m]));
  for (let waited = 0; pending.size && waited <= waitMs; waited += pollMs) {
    for (const [key, { namespace, name }] of pending) {
      const s = await kube.read(namespace, name).catch(() => null);
      if (s?.status?.readyToUse === true) {
        pending.delete(key);
        log({ event: "ready", namespace, name, size: s.status.restoreSize ?? null });
      } else if (s?.status?.error) {
        pending.delete(key);
        failed += 1;
        log({ event: "snapshot-error", namespace, name, error: String(s.status.error.message ?? "").slice(0, 300) });
      }
    }
    if (pending.size) await sleep(pollMs);
  }
  for (const { namespace, name } of pending.values()) {
    failed += 1;
    log({ event: "not-ready", namespace, name, waitedSeconds: waitMs / 1000 });
  }
  log({ event: "done", snapshots: made.length, deleted: remove.length, failed });
  return failed ? 1 : 0;
}

if (process.argv[1]?.endsWith("/backup.ts")) {
  const env = process.env;
  Promise.resolve()
    .then(() => {
      const keys = keysFrom(env);
      return run({
        kube: kubeClient(env, keys),
        keep: Number(env.OFFMENU_KEEP ?? 7),
        manualDays: Number(env.OFFMENU_MANUAL_DAYS ?? 30),
        waitMs: Number(env.OFFMENU_WAIT_SECONDS ?? 600) * 1000,
        keys,
      });
    })
    .then(
      (code) => (process.exitCode = code),
      (error) => {
        console.log(JSON.stringify({ event: "failed", error: error.message.slice(0, 300) }));
        process.exitCode = 1;
      },
    );
}
