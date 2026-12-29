// The cluster calls of archive, restore and delete (reaper/lifecycle.ts). Every call goes
// through an injectable `kubectl(args, { input })` that returns { code, stdout, stderr }; the real
// one (realKubectl, also used by platform/services/act.ts) pins the context (the configured one, or
// one that contains the cluster's name) and the kubeconfig, all from one platform configuration.
// Each function names exactly one namespace, the app's own, which its caller has checked.
import { expandHome, loadConfig, refuseExample } from "../config/load.ts";
import { annotationKey } from "../generator/generate.ts";
import { contextAllowed, run } from "../infra/scripts/lib.ts";
import type { KubeObject } from "../generator/generate.ts";
import type { PlatformConfig } from "../generator/records.ts";
import type { RunResult } from "../infra/scripts/lib.ts";

/** The injectable kubectl: realKubectl's runner or a test's fake. */
export type Kubectl = (args: string[], options?: { input?: string }) => Promise<RunResult>;
/** A claim's data source (a VolumeSnapshot for a claim made from an archive). */
export interface DataSource {
  apiGroup?: string;
  kind?: string;
  name?: string;
}
/** readClaim's result. */
export interface Claim {
  phase: string | null;
  volumeName: string | null;
  dataSource: DataSource | null;
  labels: Record<string, string>;
  deleting: boolean;
}
/** readSnapshot's result. */
export interface Snapshot {
  ready: boolean;
  content: string | null;
  restoreSize: string | null;
  source: string | null;
  error: string | null;
}
/** readSnapshotContent's result. */
export interface SnapshotContent {
  handle: string | null;
  deletionPolicy: string | null;
  namespace: string | null;
}
/** The fields read of a PersistentVolumeClaim. */
interface ClaimJson {
  status?: { phase?: string };
  spec?: { volumeName?: string; dataSource?: DataSource };
  metadata?: { labels?: Record<string, string>; deletionTimestamp?: string };
}
/** The fields read of a VolumeSnapshot. */
interface SnapshotJson {
  status?: { readyToUse?: boolean; boundVolumeSnapshotContentName?: string; restoreSize?: string; error?: { message?: string } };
  spec?: { source?: { persistentVolumeClaimName?: string } };
}
/** The fields read of a VolumeSnapshotContent. */
interface SnapshotContentJson {
  status?: { snapshotHandle?: string };
  spec?: { deletionPolicy?: string; volumeSnapshotRef?: { namespace?: string } };
}

// The snapshot class is snapshots.archiveClass: platform/archive/volumesnapshotclass.yaml, GKE's PD
// CSI driver, deletionPolicy Retain (deleting the VolumeSnapshot or the namespace keeps the disk
// snapshot), the project's labels.
export const SNAPSHOT_GROUP = "snapshot.storage.k8s.io";
// Flux's ownership labels (platform/flux/admission/policy.yaml [owned]): a claim created by a
// restore carries them, so Flux's next apply adopts it instead of being refused.
export const FLUX_LABELS = { "kustomize.toolkit.fluxcd.io/name": "offmenu-apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system" };
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/**
 * `request` is kubectl's --request-timeout, `timeout` (ms) ends the process. `config` is the installation
 * (leaving it out is the configuration the loader finds): the context must be its `cluster.context` or
 * contain its `cluster.name`, and its `cluster.kubeconfig` is used when $KUBECONFIG is not set.
 */
export function realKubectl(
  context?: string,
  {
    request = "30s",
    timeout = 90_000,
    config = loadConfig(),
  }: { request?: string; timeout?: number; config?: Pick<PlatformConfig, "cluster" | "profile" | "example"> } = {},
): Kubectl {
  if (config.profile === "cloud") refuseExample(config, "kubectl");
  context ??= config.cluster.context;
  if (!contextAllowed(context, config.cluster, config.profile)) {
    throw new Error(
      `refusing kube context ${context}: it must be ${config.cluster.context} or contain "${config.cluster.name}"${context.startsWith("kind-") ? ", and not be a kind cluster's" : ""}`,
    );
  }
  const kubeconfig = expandHome(config.cluster.kubeconfig);
  return (args, { input } = {}) =>
    run("kubectl", ["--context", context, `--request-timeout=${request}`, ...args], {
      env: { KUBECONFIG: process.env.KUBECONFIG || kubeconfig },
      allowFailure: true,
      timeout,
      input,
    });
}

export const app = (name: string): string => {
  if (!APP.test(name)) throw new Error(`not an app name: ${name}`);
  return name;
};
export const notFound = (r: RunResult): boolean => r.code !== 0 && /NotFound|not found/i.test(r.stderr);
export const failed = (what: string, r: RunResult): Error => new Error(`${what}: ${r.stderr.trim().split("\n").pop() || `exit ${r.code}`}`);

/**
 * Why the archive class `name` may not take
 * an archive, or null when its deletionPolicy is Retain. A class with Delete would delete the disk snapshot with the
 * VolumeSnapshot, and so with the app's namespace: the archive would be the only copy of the data, and it would go.
 */
export async function archiveClassProblem(kubectl: Kubectl, name: string): Promise<string | null> {
  if (!NAME.test(name)) return `snapshots.archiveClass ${JSON.stringify(name)} is not a Kubernetes name`;
  const r = await kubectl(["get", "volumesnapshotclass", name, "-o", "json"]);
  if (notFound(r)) return `the VolumeSnapshotClass ${name} (snapshots.archiveClass) does not exist: apply platform/archive/volumesnapshotclass.yaml first`;
  if (r.code !== 0) throw failed(`reading volumesnapshotclass ${name}`, r);
  const policy = (JSON.parse(r.stdout) as { deletionPolicy?: unknown }).deletionPolicy;
  if (policy === "Retain") return null;
  return `the VolumeSnapshotClass ${name} (snapshots.archiveClass) has deletionPolicy ${JSON.stringify(policy ?? null)}, not Retain: its snapshots go with the app's namespace, so it may not hold an archive`;
}

/** The app's Deployment exists? Throws on any error other than NotFound. */
export async function deploymentExists(kubectl: Kubectl, name: string): Promise<boolean> {
  const r = await kubectl(["-n", app(name), "get", "deployment", name, "-o", "name"]);
  if (notFound(r)) return false;
  if (r.code !== 0) throw failed(`reading deployment ${name}/${name}`, r);
  return true;
}

/** Pods of the app (any phase, not being deleted). */
export async function podCount(kubectl: Kubectl, name: string): Promise<number> {
  const r = await kubectl(["-n", app(name), "get", "pods", "-o", "json"]);
  if (r.code !== 0) throw failed(`listing pods in ${name}`, r);
  return JSON.parse(r.stdout).items.length;
}

/** The claim `data`: null when absent, else { phase, volumeName, dataSource, labels }. */
export async function readClaim(kubectl: Kubectl, name: string): Promise<Claim | null> {
  const r = await kubectl(["-n", app(name), "get", "pvc", "data", "-o", "json"]);
  if (notFound(r)) return null;
  if (r.code !== 0) throw failed(`reading pvc ${name}/data`, r);
  const c: ClaimJson = JSON.parse(r.stdout);
  return {
    phase: c.status?.phase ?? null,
    volumeName: c.spec?.volumeName ?? null,
    dataSource: c.spec?.dataSource ?? null,
    labels: c.metadata?.labels ?? {},
    deleting: Boolean(c.metadata?.deletionTimestamp),
  };
}

/**
 * Creates the VolumeSnapshot `snapshot` of claim `data`; an existing one of the same claim is fine.
 * The class is `snapshots.archiveClass` of `config`; the label key is `annotationKey(config, "archive")`.
 */
export async function createSnapshot(
  kubectl: Kubectl,
  name: string,
  snapshot: string,
  config: Pick<PlatformConfig, "annotationPrefix" | "snapshots">,
): Promise<"created" | "exists"> {
  if (!NAME.test(snapshot)) throw new Error(`not a snapshot name: ${snapshot}`);
  const object = {
    apiVersion: `${SNAPSHOT_GROUP}/v1`,
    kind: "VolumeSnapshot",
    metadata: { name: snapshot, namespace: app(name), labels: { "app.kubernetes.io/part-of": "offmenu", [annotationKey(config, "archive")]: "true" } },
    spec: { volumeSnapshotClassName: config.snapshots.archiveClass, source: { persistentVolumeClaimName: "data" } },
  };
  const r = await kubectl(["create", "-f", "-", "-o", "name"], { input: JSON.stringify(object) });
  if (r.code === 0) return "created";
  if (!/AlreadyExists|already exists/i.test(r.stderr)) throw failed(`creating volumesnapshot ${name}/${snapshot}`, r);
  const existing = await readSnapshot(kubectl, name, snapshot);
  if (existing?.source !== "data") throw new Error(`volumesnapshot ${name}/${snapshot} exists but is not of claim data`);
  return "exists";
}

/** null when absent, else { ready, content, restoreSize, source, error }. */
export async function readSnapshot(kubectl: Kubectl, name: string, snapshot: string): Promise<Snapshot | null> {
  const r = await kubectl(["-n", app(name), "get", "volumesnapshot", snapshot, "-o", "json"]);
  if (notFound(r)) return null;
  if (r.code !== 0) throw failed(`reading volumesnapshot ${name}/${snapshot}`, r);
  const s: SnapshotJson = JSON.parse(r.stdout);
  return {
    ready: s.status?.readyToUse === true,
    content: s.status?.boundVolumeSnapshotContentName ?? null,
    restoreSize: s.status?.restoreSize ?? null,
    source: s.spec?.source?.persistentVolumeClaimName ?? null,
    error: s.status?.error?.message ?? null,
  };
}

/** The bound VolumeSnapshotContent: { handle, deletionPolicy } or null. */
export async function readSnapshotContent(kubectl: Kubectl, content: string): Promise<SnapshotContent | null> {
  if (!NAME.test(content)) throw new Error(`not a snapshot content name: ${content}`);
  const r = await kubectl(["get", "volumesnapshotcontent", content, "-o", "json"]);
  if (notFound(r)) return null;
  if (r.code !== 0) throw failed(`reading volumesnapshotcontent ${content}`, r);
  const c: SnapshotContentJson = JSON.parse(r.stdout);
  return { handle: c.status?.snapshotHandle ?? null, deletionPolicy: c.spec?.deletionPolicy ?? null, namespace: c.spec?.volumeSnapshotRef?.namespace ?? null };
}

/** Deletes claim `data` of the app. */
export async function deleteClaim(kubectl: Kubectl, name: string): Promise<void> {
  const r = await kubectl(["-n", app(name), "delete", "pvc", "data", "--wait=true", "--timeout=120s"]);
  if (r.code !== 0 && !notFound(r)) throw failed(`deleting pvc ${name}/data`, r);
}

/**
 * Creates claim `data` from a snapshot: exactly `claim` (the generator's object) plus Flux's labels and the data source.
 * `owner` is the owner labels of the app's Kustomization in the configured layout
 * (generator/flux.ts ownerLabelsOf); the single layout's are FLUX_LABELS.
 */
export async function createClaimFromSnapshot(
  kubectl: Kubectl,
  name: string,
  claim: KubeObject,
  snapshot: string,
  owner: Record<string, string> = FLUX_LABELS,
): Promise<void> {
  if (claim.metadata.namespace !== app(name) || claim.metadata.name !== "data") throw new Error("the claim must be data in the app's namespace");
  const object = structuredClone(claim);
  object.metadata.labels = { ...object.metadata.labels, ...owner };
  object.spec!.dataSource = { apiGroup: SNAPSHOT_GROUP, kind: "VolumeSnapshot", name: snapshot };
  const r = await kubectl(["create", "-f", "-", "-o", "name"], { input: JSON.stringify(object) });
  if (r.code !== 0) throw failed(`creating pvc ${name}/data from ${snapshot}`, r);
}

/**
 * Deletes the archive snapshot and, with it, the disk snapshot: the content's deletionPolicy is set
 * to Delete first (the class keeps it otherwise), then the VolumeSnapshot is deleted. `content`
 * null: the snapshot was never bound to a content (never ready), so there is no disk snapshot.
 */
export async function deleteSnapshot(kubectl: Kubectl, name: string, snapshot: string, content: string | null): Promise<void> {
  if (!NAME.test(snapshot) || (content !== null && !NAME.test(content))) throw new Error("bad snapshot names");
  const c = content === null ? null : await readSnapshotContent(kubectl, content);
  if (c && c.namespace !== name) throw new Error(`volumesnapshotcontent ${content} belongs to namespace ${c.namespace}, not ${name}`);
  if (c && c.deletionPolicy !== "Delete") {
    const p = await kubectl(["patch", "volumesnapshotcontent", content!, "--type=merge", "-p", JSON.stringify({ spec: { deletionPolicy: "Delete" } })]);
    if (p.code !== 0) throw failed(`setting deletionPolicy Delete on ${content}`, p);
  }
  const r = await kubectl(["-n", app(name), "delete", "volumesnapshot", snapshot, "--wait=true", "--timeout=300s"]);
  if (r.code !== 0 && !notFound(r)) throw failed(`deleting volumesnapshot ${name}/${snapshot}`, r);
  if (c) {
    const gone = await readSnapshotContent(kubectl, content!);
    if (gone) throw new Error(`volumesnapshotcontent ${content} still exists after its snapshot was deleted`);
  }
}
