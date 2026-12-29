// Read-only cluster access for `offmenu deploy` and `offmenu status`: `kubectl get`, and for
// static apps one `kubectl exec ... cat /site/status.json` in the fetch sidecar (it changes nothing).
// The kubeconfig is $KUBECONFIG or the configuration's cluster.kubeconfig,
// the context the configuration's cluster.context unless --kube-context says otherwise.
import { BUCKET_SOURCE, LEGACY_KUSTOMIZATION, OWNER_NAME_LABEL, appKustomization } from "../../generator/flux.ts";
import { run } from "../../infra/scripts/lib.ts";
import type { RunResult } from "../../infra/scripts/lib.ts";
import type { FetchStatus } from "./static.ts";

/** The cluster kubectl talks to: a kube context in a kubeconfig file (an absolute path). */
export interface Cluster {
  context: string;
  kubeconfig: string;
}

/** The fields of a Deployment (kubectl get deployment -o json) read here. */
interface KubeDeployment {
  metadata: { generation: number; labels?: Record<string, string> };
  spec: { replicas?: number; template: { spec: { containers: { image?: string }[] } } };
  status?: {
    conditions?: { type: string; status: string }[];
    observedGeneration?: number;
    updatedReplicas?: number;
    replicas?: number;
    availableReplicas?: number;
    readyReplicas?: number;
  };
}

/** A container's state in a pod status. */
export interface ContainerState {
  waiting?: { reason?: string };
  running?: object;
  terminated?: { exitCode: number; message?: string };
}

/** One entry of a pod's status.containerStatuses or status.initContainerStatuses. */
export interface ContainerStatus {
  name: string;
  ready?: boolean;
  restartCount?: number;
  imageID?: string;
  state?: ContainerState;
  lastState?: ContainerState;
}

/** The fields of a pod (kubectl get pods -o json) read here and in ./backup.ts. */
export interface KubePod {
  metadata: { name: string; creationTimestamp: string; deletionTimestamp?: string };
  status: { phase?: string; containerStatuses?: ContainerStatus[]; initContainerStatuses?: ContainerStatus[] };
}

/** readDeployment's view of the app's Deployment. */
export type DeploymentState =
  | { found: false; error?: string }
  | { found: true; image: string | null; available: boolean; upToDate: boolean; ready: string; replicas: number; owner: "flux" | "not flux" };

type Log = (line: string) => void;

const kubectl = (cluster: Cluster, args: string[]): Promise<RunResult> =>
  run("kubectl", ["--context", cluster.context, "--request-timeout=20s", ...args], {
    env: { KUBECONFIG: cluster.kubeconfig },
    allowFailure: true,
    timeout: 60_000,
  });

/**
 * The app's Deployment as the cluster has it: { found, image, available, upToDate, ready, error }.
 * `upToDate`: the controller has seen the latest spec and every replica runs it.
 */
export async function readDeployment(cluster: Cluster, app: string): Promise<DeploymentState> {
  const result = await kubectl(cluster, ["-n", app, "get", "deployment", app, "-o", "json"]);
  if (result.code !== 0) {
    if (/NotFound|not found/.test(result.stderr)) return { found: false };
    return { found: false, error: result.stderr.trim().split("\n").pop() };
  }
  const d = JSON.parse(result.stdout) as KubeDeployment;
  const status = d.status ?? {};
  const available = (status.conditions ?? []).some((c) => c.type === "Available" && c.status === "True");
  const replicas = d.spec.replicas ?? 1;
  const upToDate =
    (status.observedGeneration ?? 0) >= d.metadata.generation &&
    (status.updatedReplicas ?? 0) === replicas &&
    (status.replicas ?? 0) === replicas &&
    (status.availableReplicas ?? 0) === replicas;
  return {
    found: true,
    image: d.spec.template.spec.containers[0]?.image ?? null,
    available,
    upToDate,
    ready: `${status.readyReplicas ?? 0}/${replicas}`,
    replicas,
    // The Kustomization of either layout, offmenu-apps or offmenu-app-<app>.
    owner: [LEGACY_KUSTOMIZATION, appKustomization(app)].includes(d.metadata.labels?.[OWNER_NAME_LABEL] ?? "") ? "flux" : "not flux",
  };
}

/**
 * Flux's last sync of an app, as
 * the Kustomization that applies it reports it. `reason` and `message` are the cluster's own text: data, kept to one
 * line of printable characters, never parsed.
 */
export interface FluxSync {
  kustomization: string;
  found: boolean;
  ready: boolean | null;
  reason: string | null;
  message: string | null;
  appliedRevision: string | null;
  attemptedRevision: string | null;
  lastReconciled: string | null;
  suspended: boolean;
}

/** The fields of a Kustomization read here. */
interface KubeKustomization {
  metadata: { name: string };
  spec?: { suspend?: boolean };
  status?: {
    conditions?: { type: string; status: string; reason?: string; message?: string; lastTransitionTime?: string }[];
    lastAppliedRevision?: string;
    lastAttemptedRevision?: string;
    history?: { lastReconciled?: string }[];
  };
}

/** Cluster text as data: one line, control characters replaced, at most `max` characters. */
export function oneLine(text: string | undefined | null, max = 300): string | null {
  if (text === undefined || text === null) return null;
  // oxlint-disable-next-line no-control-regex
  const flat = text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Every Kustomization in flux-system by name, or null when kubectl fails (read-only). */
export async function readKustomizations(cluster: Cluster): Promise<Map<string, KubeKustomization> | null> {
  const result = await kubectl(cluster, ["-n", "flux-system", "get", "kustomizations.kustomize.toolkit.fluxcd.io", "-o", "json"]);
  if (result.code !== 0) return null;
  const items = (JSON.parse(result.stdout) as { items?: KubeKustomization[] }).items ?? [];
  return new Map(items.map((k) => [k.metadata.name, k]));
}

/** What `kustomizations` (readKustomizations) says of the Kustomization `name`; null when they could not be read. */
export function fluxSyncOf(kustomizations: Map<string, KubeKustomization> | null, name: string): FluxSync | null {
  if (!kustomizations) return null;
  const k = kustomizations.get(name);
  const ready = k?.status?.conditions?.find((c) => c.type === "Ready");
  const time = k?.status?.history?.[0]?.lastReconciled ?? ready?.lastTransitionTime;
  return {
    kustomization: name,
    found: k !== undefined,
    ready: ready ? (ready.status === "True" ? true : ready.status === "False" ? false : null) : null,
    reason: oneLine(ready?.reason, 100),
    message: oneLine(ready?.message, 500),
    appliedRevision: oneLine(k?.status?.lastAppliedRevision, 200),
    attemptedRevision: oneLine(k?.status?.lastAttemptedRevision, 200),
    lastReconciled: time && !Number.isNaN(Date.parse(time)) ? new Date(Date.parse(time)).toISOString() : null,
    suspended: k?.spec?.suspend === true,
  };
}

/** The `flux:` line of offmenu status. */
export function describeFluxSync(sync: FluxSync | null): string {
  if (!sync) return "flux:      the cluster's Kustomizations could not be read";
  if (!sync.found) return `flux:      ${sync.kustomization} does not exist`;
  const state = sync.ready === true ? "Ready" : sync.ready === false ? "NOT Ready" : "not reported yet";
  const why = sync.ready === true ? "" : `${sync.reason ? ` (${sync.reason})` : ""}${sync.message ? `: ${sync.message}` : ""}`;
  const applied = sync.appliedRevision
    ? `, applied ${sync.appliedRevision}${sync.lastReconciled ? ` at ${sync.lastReconciled}` : ""}`
    : ", nothing applied yet";
  return `flux:      ${sync.kustomization} ${state}${sync.suspended ? " (suspended)" : ""}${why}${applied}`;
}

/** The fields of Flux's Bucket read here. */
export interface KubeBucket {
  spec?: { interval?: string; suspend?: boolean };
  status?: { artifact?: { revision?: string; lastUpdateTime?: string }; conditions?: { type: string; status: string; message?: string }[] };
}

const readBucket = async (cluster: Cluster): Promise<KubeBucket | null> => {
  const result = await kubectl(cluster, ["-n", "flux-system", "get", "buckets.source.toolkit.fluxcd.io", BUCKET_SOURCE, "-o", "json"]);
  return result.code !== 0 ? null : (JSON.parse(result.stdout) as KubeBucket);
};

/** A Go duration such as `1m0s` in milliseconds; one minute, the platform's interval, when it cannot be read. */
const durationMs = (text = ""): number => {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text);
  return (Number(m?.[1] ?? 0) * 3600 + Number(m?.[2] ?? 0) * 60 + Number(m?.[3] ?? 0)) * 1000 || 60_000;
};
const FETCH_MARGIN_MS = 30_000;

/**
 * Whether the Kustomization `sync` names has applied an upload that ended at `publishedAt`, as a state for poll().
 * Flux's fetch holds the whole upload when it was stored after the upload ended. A fetch stored just before that may
 * hold it too, and then no newer one follows: so once an interval has passed, a Ready Bucket's current fetch counts.
 */
export function appliedState(bucket: KubeBucket | null, sync: FluxSync | null, publishedAt: string, now: number): string {
  if (!bucket || !sync) return "cannot read Flux's state (kubectl failed)";
  if (bucket.spec?.suspend) return `REJECTED: Flux's Bucket ${BUCKET_SOURCE} is suspended, so the publish is not applied`;
  if (sync.suspended) return `REJECTED: Flux's ${sync.kustomization} is suspended, so the publish is not applied`;
  const { revision, lastUpdateTime } = bucket.status?.artifact ?? {};
  const uploaded = Date.parse(publishedAt);
  const ready = bucket.status?.conditions?.find((c) => c.type === "Ready");
  const fetched =
    Date.parse(lastUpdateTime ?? "") >= uploaded || (ready?.status === "True" && now >= uploaded + durationMs(bucket.spec?.interval) + FETCH_MARGIN_MS);
  if (!revision || !fetched) return `Flux has not fetched the publish yet${ready?.status === "False" ? ` (${oneLine(ready.message)})` : ""}`;
  if (!sync.found) return `${sync.kustomization} does not exist yet`;
  if (sync.ready === false) return `${sync.kustomization} is not Ready: ${sync.message ?? sync.reason ?? "no reason given"}`;
  return sync.appliedRevision === revision && sync.ready === true ? "done" : `${sync.kustomization} has not applied the publish yet`;
}

/** Polls every 5 s until the Kustomization `name` has applied the upload that ended at `publishedAt` (appliedState), or the timeout passes. */
export async function waitForApplied(
  cluster: Cluster,
  name: string,
  publishedAt: string,
  { timeoutMs = 300_000, log = console.log }: { timeoutMs?: number; log?: Log } = {},
): Promise<{ ok: boolean; seconds: number }> {
  // The Bucket is read first: a Kustomization read after it is at least as new.
  const read = async () => ({ bucket: await readBucket(cluster), sync: fluxSyncOf(await readKustomizations(cluster), name) });
  const { ok, seconds } = await poll(read, ({ bucket, sync }) => appliedState(bucket, sync, publishedAt, Date.now()), { timeoutMs, log });
  return { ok, seconds };
}

/** The CPU architecture of the cluster's node (`amd64` or `arm64`), which the local profile builds app images for. Throws when the node is not one of those. */
export async function readNodeArchitecture(cluster: Cluster): Promise<"amd64" | "arm64"> {
  const result = await kubectl(cluster, ["get", "nodes", "-o", "jsonpath={.items[*].status.nodeInfo.architecture}"]);
  const archs = [...new Set(result.stdout.trim().split(/\s+/).filter(Boolean))];
  if (result.code !== 0 || archs.length !== 1 || (archs[0] !== "amd64" && archs[0] !== "arm64"))
    throw new Error(`cannot read the node's architecture (${result.code !== 0 ? result.stderr.trim().split("\n").pop() : archs.join(",") || "no node"})`);
  return archs[0];
}

/** The app's pods not being deleted, or null when kubectl fails. */
async function livePods(cluster: Cluster, app: string): Promise<KubePod[] | null> {
  const result = await kubectl(cluster, ["-n", app, "get", "pods", "-l", `app.kubernetes.io/name=${app}`, "-o", "json"]);
  return result.code !== 0 ? null : (JSON.parse(result.stdout) as { items: KubePod[] }).items.filter((pod) => !pod.metadata.deletionTimestamp);
}

/** The image digests the app's running pods report (status.containerStatuses[].imageID). */
export async function runningDigests(cluster: Cluster, app: string): Promise<string[]> {
  const pods = await livePods(cluster, app);
  return (pods ?? [])
    .flatMap((pod) => (pod.status.containerStatuses ?? []).map((c) => c.imageID?.match(/sha256:[0-9a-f]{64}/)?.[0]))
    .filter(Boolean) as string[];
}

/**
 * Every 5 s: value = await read(), logs its state when it changes, until the state is "done" (ok)
 * or starts with "REJECTED" (not ok), or the timeout passes. Returns { ok, seconds, value }.
 */
async function poll<T>(
  read: () => Promise<T>,
  stateOf: (value: T) => string,
  { timeoutMs, log }: { timeoutMs: number; log: Log },
): Promise<{ ok: boolean; seconds: number; value: T | null }> {
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  let value: T | null = null;
  let said = "";
  while (Date.now() - started < timeoutMs) {
    value = await read();
    const state = stateOf(value);
    if (state !== said) {
      log(`  ${seconds()} s: ${state}`);
      said = state;
    }
    if (state === "done") return { ok: true, seconds: seconds(), value };
    if (state.startsWith("REJECTED")) return { ok: false, seconds: seconds(), value };
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5000));
  }
  return { ok: false, seconds: seconds(), value };
}

/**
 * Polls every 5 seconds until the Deployment runs `image`, is Available and fully rolled out, or
 * the timeout passes. Returns { ok, seconds, last }.
 */
export async function waitForRollout(
  cluster: Cluster,
  app: string,
  image: string,
  { timeoutMs = 300_000, log = console.log }: { timeoutMs?: number; log?: Log } = {},
): Promise<{ ok: boolean; seconds: number; last: DeploymentState | null }> {
  const {
    ok,
    seconds,
    value: last,
  } = await poll(
    () => readDeployment(cluster, app),
    (d) =>
      !d.found
        ? `no Deployment yet${d.error ? ` (${d.error})` : ""}`
        : d.image !== image
          ? "Deployment still runs the previous image (Flux has not applied the publish yet)"
          : !d.upToDate || !d.available
            ? `rolling out (${d.ready} ready)`
            : "done",
    { timeoutMs, log },
  );
  return { ok, seconds, last };
}

/** The app's newest live pod as JSON (for its init container states), or null. */
export async function readPod(cluster: Cluster, app: string): Promise<KubePod | null> {
  const pods = await livePods(cluster, app);
  pods?.sort((a, b) => Date.parse(b.metadata.creationTimestamp) - Date.parse(a.metadata.creationTimestamp));
  return pods?.[0] ?? null;
}

/**
 * A static app's fetcher report (/site/status.json, platform/static-base/offmenu-fetch) from its
 * newest running pod, or null: { served, servedSince, pointer, rejected, checkedAt, error }.
 */
export async function readFetchStatus(cluster: Cluster, app: string): Promise<FetchStatus | null> {
  const pod = await readPod(cluster, app);
  if (!pod || pod.status?.phase !== "Running") return null;
  const result = await kubectl(cluster, ["-n", app, "exec", pod.metadata.name, "-c", "fetch", "--", "cat", "/site/status.json"]);
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout) as FetchStatus;
  } catch {
    return null;
  }
}

/**
 * The last transaction the Litestream sidecar of a `database: sqlite` app recorded in the pod (16 hex digits), or null
 * when it cannot be read. Read-only: `litestream ltx` lists the files beside the database (/data/app.db).
 */
export async function readLitestreamTxid(cluster: Cluster, app: string, pod: KubePod): Promise<string | null> {
  const list = ["/usr/local/bin/litestream", "ltx", "-json", "-level", "0", "file:///data/.app.db-litestream"];
  const result = await kubectl(cluster, ["-n", app, "exec", pod.metadata.name, "-c", "litestream", "--", ...list]);
  if (result.code !== 0) return null;
  try {
    const txids = (JSON.parse(result.stdout) as { max_txid: string }[]).map((f) => f.max_txid);
    return txids.every((t) => /^[0-9a-f]{16}$/.test(t)) ? (txids.sort().at(-1) ?? null) : null;
  } catch {
    return null;
  }
}

/** Polls the fetcher every 5 s until it serves `digest`, or the timeout passes. Returns { ok, seconds, status }. */
export async function waitForServed(
  cluster: Cluster,
  app: string,
  digest: string,
  { timeoutMs = 300_000, log = console.log }: { timeoutMs?: number; log?: Log } = {},
): Promise<{ ok: boolean; seconds: number; status: FetchStatus | null }> {
  const {
    ok,
    seconds,
    value: status,
  } = await poll(
    () => readFetchStatus(cluster, app),
    (s) =>
      !s
        ? "no running pod to ask"
        : s.served === digest
          ? "done"
          : s.rejected === digest
            ? `REJECTED: ${s.error}`
            : /404/.test(s.error)
              ? `serving ${s.served ? `${s.served.slice(0, 12)}…` : "nothing yet"} (the pod has not found the ${s.served ? "new " : ""}upload yet; it looks again every 30 s)`
              : `serving ${s.served ? `${s.served.slice(0, 12)}…` : "nothing"}${s.error ? ` (${s.error})` : ""}`,
    { timeoutMs, log },
  );
  return { ok, seconds, status };
}

/** Whether a namespace exists: true, false, or null when kubectl cannot tell. Read-only. */
export async function namespaceExists(cluster: Cluster, name: string): Promise<boolean | null> {
  const result = await kubectl(cluster, ["get", "namespace", name, "-o", "name"]);
  if (result.code === 0) return true;
  return /NotFound|not found/.test(result.stderr) ? false : null;
}

/** Polls every 5 s until the namespace is gone, or the timeout passes. Returns { ok, seconds }. */
export async function waitForNamespaceGone(
  cluster: Cluster,
  name: string,
  { timeoutMs = 300_000, log = console.log }: { timeoutMs?: number; log?: Log } = {},
): Promise<{ ok: boolean; seconds: number }> {
  const { ok, seconds } = await poll(
    () => namespaceExists(cluster, name),
    (exists) =>
      exists === false ? "done" : exists === null ? "cannot tell (kubectl failed)" : `namespace ${name} still there (Flux prunes it after the publish)`,
    { timeoutMs, log },
  );
  return { ok, seconds };
}
