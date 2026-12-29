// The cluster calls of the services maintenance commands (act.ts). Every call goes
// through an injectable `kubectl(args, { input })` returning { code, stdout, stderr } (the real one
// is reaper/cluster.ts realKubectl: a context containing "offmenu", the platform kubeconfig).
// Each function names exactly one app namespace, which its caller has checked, except the Flux
// Kustomization calls, which name one Kustomization in flux-system: offmenu-apps in the single layout, the app's own
// offmenu-app-<app> in the per-app layout.
import { LEGACY_KUSTOMIZATION } from "../../generator/flux.ts";
import { NAME, app, failed, notFound } from "../../reaper/cluster.ts";
import type { Kubectl } from "../../reaper/cluster.ts";
import type { MaintenanceKeys, VolumeSnapshot } from "./maintenance.ts";

/** fluxState(): whether Flux's apply of the apps is suspended, and the maintenance note on it. */
export interface FluxState {
  suspended: boolean;
  maintenance: string | null;
}

/** readDeployment(): images maps each container name to its image. */
export interface AppDeployment {
  replicas: number | null;
  ready: number;
  asleep: boolean;
  images: Partial<Record<string, string>>;
}

/** listBackups(): one backup VolumeSnapshot of an app. */
export interface Backup {
  name: string;
  kind: string | null;
  created: string | null;
  ready: boolean;
  restoreSize: string | null;
  error: string | null;
  labels: Record<string, string>;
}

/** What createPod() reads of the object it creates. */
export interface NamespacedObject {
  metadata: { name: string; namespace: string };
}

type Labels = Record<string, string>;
type ContainerStatus = { state?: { waiting?: { reason?: string } } };

const named = (name: string) => {
  if (!NAME.test(name)) throw new Error(`not a Kubernetes name: ${name}`);
  return name;
};
/** The kubectl words that name the Kustomization `name` in flux-system. */
export const fluxKustomization = (name: string): string[] => ["-n", "flux-system", "kustomization.kustomize.toolkit.fluxcd.io", named(name)];
export const FLUX_KUSTOMIZATION = fluxKustomization(LEGACY_KUSTOMIZATION);
/**
 * An app Kustomization is applied by the index,
 * which takes back every field a manager whose name starts with `kubectl` wrote (Flux's field manager clean-up), so its
 * suspension and note are written by this manager. offmenu-apps is applied by a person, so its patches stay as they were.
 */
export const MAINTENANCE_FIELD_MANAGER = "offmenu-maintenance";
const managerOf = (name: string): string[] => (name === LEGACY_KUSTOMIZATION ? [] : [`--field-manager=${MAINTENANCE_FIELD_MANAGER}`]);

const json = async (kubectl: Kubectl, args: string[], what: string): Promise<unknown> => {
  const r = await kubectl([...args, "-o", "json"]);
  if (notFound(r)) return null;
  if (r.code !== 0) throw failed(what, r);
  return JSON.parse(r.stdout);
};

/** The Kustomization `name` that applies the app: { suspended, maintenance } (maintenance: our annotation or null). */
export async function fluxState(kubectl: Kubectl, keys: MaintenanceKeys, name: string = LEGACY_KUSTOMIZATION): Promise<FluxState> {
  const k = (await json(kubectl, ["get", ...fluxKustomization(name)], `reading flux-system/${name}`)) as {
    spec?: { suspend?: boolean };
    metadata?: { annotations?: Labels };
  } | null;
  if (!k) throw new Error(`flux-system/${name} does not exist`);
  return { suspended: k.spec?.suspend === true, maintenance: k.metadata?.annotations?.[keys.maintenance] ?? null };
}

/** Suspends Flux's apply of the app (of every app in the single layout) and records why (the note names the app and the action). */
export async function suspendFlux(kubectl: Kubectl, note: string, keys: MaintenanceKeys, name: string = LEGACY_KUSTOMIZATION): Promise<void> {
  const patch = { metadata: { annotations: { [keys.maintenance]: note } }, spec: { suspend: true } };
  const r = await kubectl(["patch", ...fluxKustomization(name), ...managerOf(name), "--type=merge", "-p", JSON.stringify(patch)]);
  if (r.code !== 0) throw failed(`suspending flux-system/${name}`, r);
}

/** Resumes it and removes the note; Flux then applies the bucket's objects again within a minute. */
export async function resumeFlux(kubectl: Kubectl, keys: MaintenanceKeys, name: string = LEGACY_KUSTOMIZATION): Promise<void> {
  const patch = { metadata: { annotations: { [keys.maintenance]: null } }, spec: { suspend: null } };
  const r = await kubectl(["patch", ...fluxKustomization(name), ...managerOf(name), "--type=merge", "-p", JSON.stringify(patch)]);
  if (r.code !== 0) throw failed(`resuming flux-system/${name}`, r);
}

/** The app's Deployment: null, or { replicas, ready, asleep, images: { <container>: image } }. */
export async function readDeployment(kubectl: Kubectl, name: string, keys: MaintenanceKeys): Promise<AppDeployment | null> {
  const d = (await json(kubectl, ["-n", app(name), "get", "deployment", name], `reading deployment ${name}/${name}`)) as {
    metadata?: { annotations?: Labels };
    spec?: { replicas?: number; template?: { spec?: { initContainers?: { name: string; image: string }[]; containers?: { name: string; image: string }[] } } };
    status?: { readyReplicas?: number };
  } | null;
  if (!d) return null;
  const pod = d.spec?.template?.spec ?? {};
  const images = Object.fromEntries([...(pod.initContainers ?? []), ...(pod.containers ?? [])].map((c) => [c.name, c.image]));
  return {
    replicas: d.spec?.replicas ?? null,
    ready: d.status?.readyReplicas ?? 0,
    asleep: Boolean(d.metadata?.annotations?.[keys.asleepSince]),
    images,
  };
}

export async function scaleDeployment(kubectl: Kubectl, name: string, replicas: number): Promise<void> {
  const r = await kubectl(["-n", app(name), "scale", "deployment", name, `--replicas=${Number(replicas)}`]);
  if (r.code !== 0) throw failed(`scaling ${name}/${name} to ${replicas}`, r);
}

/** The app's own pods (the Deployment's label), any phase. */
export async function appPods(kubectl: Kubectl, name: string): Promise<{ name: string; phase: string | null }[]> {
  const list = (await json(kubectl, ["-n", app(name), "get", "pods", "-l", `app.kubernetes.io/name=${name}`], `listing pods of ${name}`)) as {
    items?: { metadata: { name: string }; status?: { phase?: string } }[];
  } | null;
  return (list?.items ?? []).map((p) => ({ name: p.metadata.name, phase: p.status?.phase ?? null }));
}

/** The snapshots of the app's claim made for backups, newest first. */
export async function listBackups(kubectl: Kubectl, name: string, keys: MaintenanceKeys): Promise<Backup[]> {
  const list = (await json(kubectl, ["-n", app(name), "get", "volumesnapshots", "-l", keys.backup], `listing volumesnapshots in ${name}`)) as {
    items?: {
      metadata: { name: string; labels?: Labels; creationTimestamp?: string };
      status?: { readyToUse?: boolean; restoreSize?: string; error?: { message?: string } };
    }[];
  } | null;
  return (
    (list?.items ?? [])
      .map((s): Backup => ({
        name: s.metadata.name,
        kind: s.metadata.labels?.[keys.backup] ?? null,
        created: s.metadata.creationTimestamp ?? null,
        ready: s.status?.readyToUse === true,
        restoreSize: s.status?.restoreSize ?? null,
        error: s.status?.error?.message ?? null,
        labels: s.metadata.labels ?? {},
      }))
      // The API server sets creationTimestamp on every object.
      .sort((a, b) => (a.created! < b.created! ? 1 : -1))
  );
}

/** Creates the VolumeSnapshot object (maintenance.ts backupSnapshot); an existing one of the same name is kept. */
export async function createVolumeSnapshot(kubectl: Kubectl, object: VolumeSnapshot): Promise<"created" | "exists"> {
  named(object.metadata.name);
  app(object.metadata.namespace);
  const r = await kubectl(["create", "-f", "-", "-o", "name"], { input: JSON.stringify(object) });
  if (r.code === 0) return "created";
  if (/AlreadyExists|already exists/i.test(r.stderr)) return "exists";
  throw failed(`creating volumesnapshot ${object.metadata.namespace}/${object.metadata.name}`, r);
}

/** Deletes a backup VolumeSnapshot (in the backup class its disk snapshot goes with it). */
export async function deleteVolumeSnapshot(kubectl: Kubectl, name: string, snapshot: string): Promise<void> {
  const r = await kubectl(["-n", app(name), "delete", "volumesnapshot", named(snapshot), "--wait=true", "--timeout=300s"]);
  if (r.code !== 0 && !notFound(r)) throw failed(`deleting volumesnapshot ${name}/${snapshot}`, r);
}

export async function createPod(kubectl: Kubectl, object: NamespacedObject): Promise<"created" | "exists"> {
  app(object.metadata.namespace);
  const r = await kubectl(["create", "-f", "-", "-o", "name"], { input: JSON.stringify(object) });
  if (r.code === 0) return "created";
  if (/AlreadyExists|already exists/i.test(r.stderr)) return "exists";
  throw failed(`creating pod ${object.metadata.namespace}/${object.metadata.name}`, r);
}

/** null, or { phase, reason } of a pod. */
export async function readPod(kubectl: Kubectl, name: string, pod: string): Promise<{ phase: string | null; reason: string | null } | null> {
  const p = (await json(kubectl, ["-n", app(name), "get", "pod", named(pod)], `reading pod ${name}/${pod}`)) as {
    status?: { phase?: string; initContainerStatuses?: ContainerStatus[]; containerStatuses?: ContainerStatus[] };
  } | null;
  if (!p) return null;
  const waiting = [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])].map((s) => s.state?.waiting?.reason).find(Boolean);
  return { phase: p.status?.phase ?? null, reason: waiting ?? null };
}

export async function podLogs(kubectl: Kubectl, name: string, pod: string, container: string): Promise<string> {
  const r = await kubectl(["-n", app(name), "logs", named(pod), "-c", named(container), "--tail=50"]);
  return r.code === 0 ? r.stdout.trim() : `(no log: ${r.stderr.trim().split("\n").pop()})`;
}

export async function deletePod(kubectl: Kubectl, name: string, pod: string): Promise<void> {
  const r = await kubectl(["-n", app(name), "delete", "pod", named(pod), "--wait=true", "--timeout=120s"]);
  if (r.code !== 0 && !notFound(r)) throw failed(`deleting pod ${name}/${pod}`, r);
}

/** Runs a command in a container of the app's running pod (kubectl exec deployment/<app>). */
export async function execInApp(kubectl: Kubectl, name: string, container: string, command: string[]): Promise<string> {
  const r = await kubectl(["-n", app(name), "exec", `deployment/${name}`, "-c", named(container), "--", ...command]);
  if (r.code !== 0) throw failed(`running ${command[0]} in ${name}/${container}`, r);
  return r.stdout;
}
