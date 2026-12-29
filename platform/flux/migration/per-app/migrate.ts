// The move between Flux's two layouts.
// It acts only on Flux's Kustomizations in
// flux-system, never on an app's object, and it deletes a Kustomization only once none of the objects it applied carries
// its owner labels any more. Every stage checks before it acts and after; a stage that finds anything off stops.
//
//   node platform/flux/migration/per-app/migrate.ts <stage> [--apply] [--sync <rendered sync.yaml>]
//        [--config <platform configuration>] [--kube-context <context>] [--timeout <seconds>]
//
// Without --apply a stage runs its checks and prints exactly the commands it would run, and changes nothing.
//
// The move (single to per-app):  check, hold, (publish per-app), adopt --sync <per-app sync.yaml>, finish
//   back out of hold:            release
// The way back (per-app to single): back-hold, (publish single), back-adopt --sync <single sync.yaml>, back-finish,
//                                 back-relabel (before the single admission render)
//   back out of back-hold:       back-release
//
// Hold and back-hold write their own mark (the annotation <prefix>flux-move) on
// every Kustomization they suspend, refuse while one carries the maintenance commands' note, and every later stage
// requires that mark, so a suspension by someone else is never taken for the move's.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { loadConfig } from "../../../../config/load.ts";
import type { PlatformConfig } from "../../../../config/load.ts";
import {
  APPLIER,
  BUCKET_SOURCE,
  FLUX_NAMESPACE,
  INDEX_KUSTOMIZATION,
  INDEX_SERVICE_ACCOUNT,
  LEGACY_KUSTOMIZATION,
  OWNER_NAME_LABEL,
  OWNER_NAMESPACE_LABEL,
  APP_KUSTOMIZATION_PREFIX as APP_PREFIX,
  appKustomization,
  folderOfKustomization,
} from "../../../../generator/flux.ts";
import { PLATFORM_DIR, annotationKey } from "../../../../generator/objects.ts";
import { oneLine } from "../../../../cli/lib/cluster.ts";
import { realKubectl } from "../../../../reaper/cluster.ts";
import type { Kubectl } from "../../../../reaper/cluster.ts";

/** The field manager of every patch this tool makes (never one Flux's field manager clean-up takes back). */
export const FIELD_MANAGER = "offmenu-migrate";
export const STAGES = ["check", "hold", "release", "adopt", "finish", "back-hold", "back-release", "back-adopt", "back-finish", "back-relabel"] as const;
/** The values of the mark (MigrateKeys.hold) each holding stage writes. */
export const HOLD = "hold";
export const BACK_HOLD = "back-hold";
/** The annotation keys the tool reads and writes: the maintenance commands' note, and its own mark. */
export interface MigrateKeys {
  maintenance: string;
  hold: string;
}
export const keysOf = (config: Pick<PlatformConfig, "annotationPrefix">): MigrateKeys => ({
  maintenance: annotationKey(config, "maintenance"),
  hold: annotationKey(config, "fluxMove"),
});
export type Stage = (typeof STAGES)[number];

/** One entry of a Kustomization's status.inventory, parsed: `<namespace>_<name>_<group>_<kind>`. */
export interface InventoryEntry {
  id: string;
  namespace: string;
  name: string;
  group: string;
  kind: string;
}

interface Condition {
  type: string;
  status: string;
  reason?: string;
  message?: string;
}

/** The fields of a Kustomization read here. */
export interface Kustomization {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string>; deletionTimestamp?: string };
  spec: { suspend?: boolean; prune?: boolean; path?: string; deletionPolicy?: string; serviceAccountName?: string };
  status?: { conditions?: Condition[]; lastAppliedRevision?: string; inventory?: { entries?: { id: string; v: string }[] } };
}

/** A live object, as far as this tool reads it. */
export interface LiveObject {
  uid: string;
  labels: Record<string, string>;
  resourceRef: string | null;
}

/** What one stage found and did, for the caller and the tests. */
export interface StageResult {
  ok: boolean;
  lines: string[];
}

export class Refused extends Error {}

export function parseEntry(id: string): InventoryEntry {
  const parts = id.split("_");
  if (parts.length !== 4 || !parts[1] || !parts[3]) throw new Refused(`inventory entry ${JSON.stringify(id)} is not <namespace>_<name>_<group>_<kind>`);
  return { id, namespace: parts[0], name: parts[1], group: parts[2], kind: parts[3] };
}

export const entriesOf = (k: Kustomization | null): InventoryEntry[] => (k?.status?.inventory?.entries ?? []).map((e) => parseEntry(e.id));

const ready = (k: Kustomization | null): Condition | undefined => k?.status?.conditions?.find((c) => c.type === "Ready");
const isReady = (k: Kustomization | null): boolean => ready(k)?.status === "True";
// The cluster's words are data: one line of printable text.
const why = (k: Kustomization | null): string => `${oneLine(ready(k)?.reason ?? "no Ready condition", 100)}: ${oneLine(ready(k)?.message ?? "", 300)}`;

/**
 * The folder an inventory entry belongs to: a Namespace's own name; a TwingateResource app-<app>
 * and an access on app-<app>: <app>; any other access (the wildcard grants): platform; anything else, its namespace.
 */
export function folderOf(entry: InventoryEntry, live: LiveObject | undefined): string {
  if (entry.kind === "Namespace" && entry.group === "") return entry.name;
  if (entry.kind === "TwingateResource") return entry.name.startsWith("app-") ? entry.name.slice(4) : "";
  if (entry.kind === "TwingateResourceAccess") return live?.resourceRef?.startsWith("app-") ? live.resourceRef.slice(4) : PLATFORM_DIR;
  return entry.namespace;
}

/** The kubectl type of an entry: <kind>.<group>, lower case (kubectl resolves a kind's singular name). */
const typeOf = (entry: Pick<InventoryEntry, "kind" | "group">) => (entry.group ? `${entry.kind.toLowerCase()}.${entry.group}` : entry.kind.toLowerCase());
const keyOf = (entry: Pick<InventoryEntry, "namespace" | "name" | "group" | "kind">) => `${entry.namespace}_${entry.name}_${entry.group}_${entry.kind}`;

export interface Cluster {
  kustomizations: Map<string, Kustomization>;
  bucketRevision: string | null;
  /** Live objects by inventory id. */
  objects: Map<string, LiveObject>;
}

/** Reads flux-system's Kustomizations, the Bucket's revision, and every object any of them lists (read-only). */
export async function readCluster(kubectl: Kubectl): Promise<Cluster> {
  const get = async (args: string[], what: string) => {
    const r = await kubectl([...args, "-o", "json"]);
    if (r.code !== 0) throw new Refused(`${what}: ${r.stderr.trim().split("\n").pop()}`);
    return JSON.parse(r.stdout);
  };
  const list = (await get(["-n", FLUX_NAMESPACE, "get", "kustomizations.kustomize.toolkit.fluxcd.io"], "reading flux-system's Kustomizations")) as {
    items: Kustomization[];
  };
  const kustomizations = new Map(list.items.map((k) => [k.metadata.name, k]));
  const bucket = await kubectl(["-n", FLUX_NAMESPACE, "get", "buckets.source.toolkit.fluxcd.io", BUCKET_SOURCE, "-o", "jsonpath={.status.artifact.revision}"]);
  const objects = new Map<string, LiveObject>();
  const types = new Map<string, InventoryEntry>();
  for (const k of kustomizations.values()) for (const e of entriesOf(k)) types.set(typeOf(e), e);
  for (const [type] of [...types].sort()) {
    const items = (await get(["get", type, "--all-namespaces", "-l", `${OWNER_NAMESPACE_LABEL}=${FLUX_NAMESPACE}`], `listing ${type}`)) as {
      items: {
        kind: string;
        apiVersion: string;
        metadata: { name: string; namespace?: string; uid: string; labels?: Record<string, string> };
        spec?: { resourceRef?: { name?: string } };
      }[];
    };
    for (const o of items.items) {
      const group = o.apiVersion.includes("/") ? o.apiVersion.split("/")[0] : "";
      objects.set(keyOf({ namespace: o.metadata.namespace ?? "", name: o.metadata.name, group, kind: o.kind }), {
        uid: o.metadata.uid,
        labels: o.metadata.labels ?? {},
        resourceRef: o.spec?.resourceRef?.name ?? null,
      });
    }
  }
  return { kustomizations, bucketRevision: bucket.code === 0 ? bucket.stdout.trim() || null : null, objects };
}

/** The app Kustomizations among `kustomizations` (offmenu-app-<folder>), by folder. */
export const appKustomizations = (kustomizations: Map<string, Kustomization>): Map<string, Kustomization> =>
  new Map(
    [...kustomizations]
      .map(([name, k]): [string | null, Kustomization] => [folderOfKustomization(name), k])
      .filter((pair): pair is [string, Kustomization] => pair[0] !== null)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );

/**
 * The comparison after adopt: every entry `from` applied is in the inventory of the Kustomization that
 * must hold it now (`to(folder)`), and the live object carries that one's owner labels. One line per entry that is not.
 */
export function handOverProblems(cluster: Cluster, from: InventoryEntry[], to: (folder: string) => string): string[] {
  const problems: string[] = [];
  for (const entry of from) {
    const live = cluster.objects.get(entry.id);
    if (!live) {
      problems.push(`${entry.id}: not found in the cluster`);
      continue;
    }
    const folder = folderOf(entry, live);
    const owner = to(folder);
    const holder = cluster.kustomizations.get(owner);
    if (!holder) problems.push(`${entry.id}: its Kustomization ${owner} does not exist`);
    else if (!entriesOf(holder).some((e) => e.id === entry.id)) problems.push(`${entry.id}: not in ${owner}'s inventory`);
    if (live.labels[OWNER_NAME_LABEL] !== owner || live.labels[OWNER_NAMESPACE_LABEL] !== FLUX_NAMESPACE)
      problems.push(`${entry.id}: carries ${live.labels[OWNER_NAME_LABEL] ?? "no"} owner label, not ${owner}`);
  }
  return problems;
}

/** The objects `from` lists by folder, for the plan. */
function partition(cluster: Cluster, from: InventoryEntry[]): Map<string, InventoryEntry[]> {
  const byFolder = new Map<string, InventoryEntry[]>();
  for (const entry of from) {
    const folder = folderOf(entry, cluster.objects.get(entry.id));
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), entry]);
  }
  return new Map([...byFolder].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The platform files the per-app layout needs before anything moves, each a problem line. */
async function prerequisiteProblems(kubectl: Kubectl): Promise<string[]> {
  const problems: string[] = [];
  const exists = async (args: string[], what: string) => {
    const r = await kubectl([...args, "-o", "name"]);
    if (r.code !== 0) problems.push(`${what} does not exist (apply the per-app platform files first)`);
  };
  await exists(["-n", FLUX_NAMESPACE, "get", "serviceaccount", INDEX_SERVICE_ACCOUNT], `ServiceAccount flux-system/${INDEX_SERVICE_ACCOUNT}`);
  await exists(["-n", FLUX_NAMESPACE, "get", "role", INDEX_SERVICE_ACCOUNT], `Role flux-system/${INDEX_SERVICE_ACCOUNT}`);
  await exists(["get", "validatingadmissionpolicy", INDEX_KUSTOMIZATION], `ValidatingAdmissionPolicy ${INDEX_KUSTOMIZATION}`);
  await exists(["get", "validatingadmissionpolicybinding", INDEX_KUSTOMIZATION], `ValidatingAdmissionPolicyBinding ${INDEX_KUSTOMIZATION}`);
  const policy = await kubectl(["get", "validatingadmissionpolicy", APPLIER, "-o", "jsonpath={.spec.variables[*].name}"]);
  if (policy.code !== 0 || !policy.stdout.split(/\s+/).includes("owners"))
    problems.push(`ValidatingAdmissionPolicy ${APPLIER} is not the per-app render (it has no variable "owners"): apply it first`);
  const impersonate = await kubectl([
    "-n",
    FLUX_NAMESPACE,
    "get",
    "role",
    "kustomize-controller-impersonate-applier",
    "-o",
    "jsonpath={.rules[*].resourceNames[*]}",
  ]);
  if (impersonate.code !== 0 || !impersonate.stdout.split(/\s+/).includes(INDEX_SERVICE_ACCOUNT))
    problems.push(`kustomize-controller may not impersonate ${INDEX_SERVICE_ACCOUNT}: apply the per-app applier.yaml first`);
  return problems;
}

/** The objects of a rendered sync.yaml (kubectl's client-side reading; nothing is sent to the cluster). */
async function syncObjects(
  kubectl: Kubectl,
  file: string,
): Promise<{ kind: string; metadata: { name: string; namespace?: string; annotations?: Record<string, string> }; spec?: Record<string, unknown> }[]> {
  const r = await kubectl(["apply", "--dry-run=client", "-o", "json", "-f", "-"], { input: readFileSync(file, "utf8") });
  if (r.code !== 0) throw new Refused(`${file}: kubectl cannot read it: ${r.stderr.trim().split("\n").pop()}`);
  const parsed = JSON.parse(r.stdout);
  return parsed.kind === "List" ? parsed.items : [parsed];
}

/**
 * The one Kustomization document of a rendered sync.yaml, which must hold exactly the Bucket and `name`; only that
 * document is applied, without kubectl's last-applied annotation.
 */
async function syncKustomization(kubectl: Kubectl, file: string, name: string, layout: string) {
  const objects = await syncObjects(kubectl, file);
  const names = objects.map((o) => `${o.kind}/${o.metadata.name}`).sort();
  if (JSON.stringify(names) !== JSON.stringify([`Bucket/${BUCKET_SOURCE}`, `Kustomization/${name}`].sort()))
    throw new Refused(`${file} holds ${names.join(", ")}, not exactly the Bucket and ${name}: is it the ${layout} render?`);
  const object = structuredClone(objects.find((o) => o.kind === "Kustomization")!);
  delete object.metadata.annotations?.["kubectl.kubernetes.io/last-applied-configuration"];
  return object;
}

export interface Options {
  apply: boolean;
  keys: MigrateKeys;
  sync?: string;
  timeoutSeconds: number;
  pollMs: number;
  print: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const patchArgs = (name: string, patch: unknown) => [
  "-n",
  FLUX_NAMESPACE,
  "patch",
  "kustomizations.kustomize.toolkit.fluxcd.io",
  name,
  `--field-manager=${FIELD_MANAGER}`,
  "--type=merge",
  "-p",
  JSON.stringify(patch),
];

/** Runs `args` with --apply, prints it either way. */
async function change(kubectl: Kubectl, args: string[], options: Options, input?: string): Promise<void> {
  options.print(`${options.apply ? "run" : "would run"}: kubectl ${args.map((a) => (/[\s'"{}]/.test(a) ? `'${a}'` : a)).join(" ")}`);
  if (!options.apply) return;
  const r = await kubectl(args, input === undefined ? undefined : { input });
  if (r.code !== 0) throw new Refused(`kubectl ${args.slice(0, 5).join(" ")} failed: ${r.stderr.trim().split("\n").pop()}`);
}

/** Polls `ready` until it returns no problem, or the timeout. */
async function until(kubectl: Kubectl, options: Options, what: string, problemsOf: (cluster: Cluster) => string[]): Promise<Cluster> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const started = now();
  let last: string[] = [];
  for (;;) {
    const cluster = await readCluster(kubectl);
    last = problemsOf(cluster);
    if (!last.length) {
      options.print(`${what}: after ${Math.round((now() - started) / 1000)} s`);
      return cluster;
    }
    if (now() - started > options.timeoutSeconds * 1000)
      throw new Refused(
        `${what}: not after ${options.timeoutSeconds} s:\n  ${last.slice(0, 20).join("\n  ")}${last.length > 20 ? `\n  (${last.length - 20} more)` : ""}`,
      );
    await sleep(options.pollMs);
  }
}

/** Every Kustomization of `names` is Ready, not suspended, at the Bucket's revision; one line per one that is not. */
function readyProblems(cluster: Cluster, names: string[]): string[] {
  return names.flatMap((name) => {
    const k = cluster.kustomizations.get(name) ?? null;
    if (!k) return [`${name}: does not exist yet`];
    if (k.spec.suspend) return [`${name}: suspended`];
    if (!isReady(k)) return [`${name}: not Ready (${why(k)})`];
    if (cluster.bucketRevision && k.status?.lastAppliedRevision !== cluster.bucketRevision)
      return [`${name}: applied ${k.status?.lastAppliedRevision ?? "nothing"}, the Bucket has ${cluster.bucketRevision}`];
    return [];
  });
}

/** The uid of each object `entries` names, to compare after a delete. */
const uidsOf = (cluster: Cluster, entries: InventoryEntry[]) => new Map(entries.map((e) => [e.id, cluster.objects.get(e.id)?.uid ?? null]));

function sameUids(before: Map<string, string | null>, after: Cluster): string[] {
  return [...before]
    .filter(([id, uid]) => after.objects.get(id)?.uid !== uid)
    .map(([id, uid]) => `${id}: uid ${uid} before, ${after.objects.get(id)?.uid ?? "gone"} now`);
}

export async function runStage(stage: Stage, kubectl: Kubectl, options: Options): Promise<StageResult> {
  const lines: string[] = [];
  const say = (line: string) => {
    lines.push(line);
    options.print(line);
  };
  const opts = { ...options, print: say };
  try {
    await stages[stage](kubectl, opts);
    say(`${stage}: ${options.apply || stage === "check" ? "done" : "dry run: nothing changed (add --apply)"}`);
    return { ok: true, lines };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    say(`${stage}: STOPPED: ${error.message}`);
    say("every 'run:' line above ran, nothing after the stop did");
    return { ok: false, lines };
  }
}

/** The mark this tool wrote on a Kustomization, or null. */
const markOf = (k: Kustomization | null, keys: MigrateKeys): string | null => k?.metadata.annotations?.[keys.hold] ?? null;
/** A maintenance command's note on a Kustomization, or null (platform/services/act.ts). */
const maintenanceOf = (k: Kustomization | null, keys: MigrateKeys): string | null => k?.metadata.annotations?.[keys.maintenance] ?? null;
const heldBy = (k: Kustomization | null, keys: MigrateKeys, mark: string): boolean => k !== null && k.spec.suspend === true && markOf(k, keys) === mark;

/** The entries whose object still exists (one removed by a later publish is gone, not moved). */
const live = (cluster: Cluster, entries: InventoryEntry[]) => entries.filter((e) => cluster.objects.has(e.id));

/**
 * What a Kustomization's finalizer could delete is only an object of its inventory that still carries
 * its owner labels (fluxcd/pkg ssa Delete, Inclusions). One line per existing object of `entries` that carries `name`.
 */
export function carriesLabelsOf(cluster: Cluster, entries: InventoryEntry[], name: string): string[] {
  return live(cluster, entries)
    .filter((e) => cluster.objects.get(e.id)!.labels[OWNER_NAME_LABEL] === name)
    .map((e) => `${e.id}: still carries ${name}'s owner label`);
}

/** Every type the applier may write (platform/flux/applier.yaml), for the objects that belong to no Kustomization. */
export const APPLIER_TYPES = [
  "namespaces",
  "serviceaccounts",
  "resourcequotas",
  "limitranges",
  "services",
  "persistentvolumeclaims",
  // Not secrets: the applier may not write a Secret (applier.yaml), so none is Flux's, and a listing
  // with -o json would read every Secret's value and needs a cluster-wide list right an operator may lack.
  "networkpolicies.networking.k8s.io",
  "deployments.apps",
  "httproutes.gateway.networking.k8s.io",
  "securitypolicies.gateway.envoyproxy.io",
  "backendtrafficpolicies.gateway.envoyproxy.io",
  "twingateresources.twingate.com",
  "twingateresourceaccesses.twingate.com",
];

/** An object labelled for an app Kustomization that no Kustomization lists any more. */
export interface Leftover {
  type: string;
  namespace: string;
  name: string;
  owner: string;
}

/**
 * Objects whose owner label names an app Kustomization (offmenu-app-*) and that are in no inventory
 * of `inventories`: what a removal in the per-app layout kept (a namespace and volume with prune disabled). The single
 * render of the admission policy accepts only offmenu-apps on them, so offmenu-apps could not adopt one again.
 * A type the cluster does not serve (the Twingate kinds in kind) is skipped.
 */
export async function leftovers(kubectl: Kubectl, inventories: InventoryEntry[]): Promise<Leftover[]> {
  const listed = new Set(inventories.map((e) => e.id));
  const found: Leftover[] = [];
  for (const type of APPLIER_TYPES) {
    const r = await kubectl(["get", type, "--all-namespaces", "-l", `${OWNER_NAMESPACE_LABEL}=${FLUX_NAMESPACE}`, "-o", "json"]);
    if (r.code !== 0) {
      if (/doesn't have a resource type|the server could not find the requested resource/.test(r.stderr)) continue;
      throw new Refused(`listing ${type}: ${r.stderr.trim().split("\n").pop()}`);
    }
    const items = (
      JSON.parse(r.stdout) as { items: { kind: string; apiVersion: string; metadata: { name: string; namespace?: string; labels?: Record<string, string> } }[] }
    ).items;
    for (const o of items) {
      const owner = o.metadata.labels?.[OWNER_NAME_LABEL] ?? "";
      if (!owner.startsWith(APP_PREFIX)) continue;
      const group = o.apiVersion.includes("/") ? o.apiVersion.split("/")[0] : "";
      if (listed.has(keyOf({ namespace: o.metadata.namespace ?? "", name: o.metadata.name, group, kind: o.kind }))) continue;
      found.push({ type, namespace: o.metadata.namespace ?? "", name: o.metadata.name, owner });
    }
  }
  return found;
}

const deleteArgs = (name: string) => ["-n", FLUX_NAMESPACE, "delete", "kustomizations.kustomize.toolkit.fluxcd.io", name, "--wait=true", "--timeout=120s"];

const legacyOf = (cluster: Cluster) => cluster.kustomizations.get(LEGACY_KUSTOMIZATION) ?? null;
const indexOf = (cluster: Cluster) => cluster.kustomizations.get(INDEX_KUSTOMIZATION) ?? null;

const stages: Record<Stage, (kubectl: Kubectl, options: Options) => Promise<void>> = {
  // ---- read-only: what exists, the plan, the prerequisites --------------------------------------------------------
  async check(kubectl, { print }) {
    const cluster = await readCluster(kubectl);
    const legacy = legacyOf(cluster);
    const index = indexOf(cluster);
    const apps = appKustomizations(cluster.kustomizations);
    print(`Bucket ${BUCKET_SOURCE}: revision ${cluster.bucketRevision ?? "unknown"}`);
    print(
      `${LEGACY_KUSTOMIZATION}: ${legacy ? `${isReady(legacy) ? "Ready" : `NOT Ready (${why(legacy)})`}, suspend ${legacy.spec.suspend === true}, prune ${legacy.spec.prune}, deletionPolicy ${legacy.spec.deletionPolicy ?? "default"}, applied ${legacy.status?.lastAppliedRevision ?? "nothing"}, ${entriesOf(legacy).length} objects` : "absent"}`,
    );
    print(`${INDEX_KUSTOMIZATION}: ${index ? `${isReady(index) ? "Ready" : `NOT Ready (${why(index)})`}, suspend ${index.spec.suspend === true}` : "absent"}`);
    print(
      `app Kustomizations: ${apps.size}${apps.size ? ` (${[...apps].filter(([, k]) => isReady(k)).length} Ready, ${[...apps].filter(([, k]) => k.spec.suspend).length} suspended)` : ""}`,
    );
    const problems = await prerequisiteProblems(kubectl);
    for (const line of problems) print(`prerequisite: ${line}`);
    if (legacy) {
      const entries = entriesOf(legacy);
      const missing = entries.filter((e) => !cluster.objects.has(e.id));
      for (const e of missing) print(`not found in the cluster: ${e.id}`);
      const foreign = entries.filter((e) => cluster.objects.has(e.id) && cluster.objects.get(e.id)!.labels[OWNER_NAME_LABEL] !== LEGACY_KUSTOMIZATION);
      print(`${entries.length - foreign.length} of ${entries.length} objects of ${LEGACY_KUSTOMIZATION}'s inventory carry its labels`);
      const plan = partition(cluster, entries);
      const unplaced = plan.get("") ?? [];
      for (const e of unplaced) print(`belongs to no folder: ${e.id}`);
      print(`plan: ${plan.size} app Kustomizations take over ${entries.length} objects`);
      for (const [folder, list] of plan) if (folder) print(`  ${appKustomization(folder)}: ${list.length} objects`);
      if (missing.length || unplaced.length) throw new Refused(`${missing.length} missing, ${unplaced.length} with no folder`);
    }
    if (problems.length) throw new Refused(`${problems.length} prerequisite(s) missing`);
  },

  // ---- the move ------------------------------------------------------------------------------------------------
  async hold(kubectl, options) {
    const { keys } = options;
    const cluster = await readCluster(kubectl);
    const legacy = legacyOf(cluster);
    if (!legacy) throw new Refused(`${LEGACY_KUSTOMIZATION} does not exist`);
    if (indexOf(cluster)) throw new Refused(`${INDEX_KUSTOMIZATION} exists already: this is the way back's ground, not the move's`);
    if (maintenanceOf(legacy, keys))
      throw new Refused(`${LEGACY_KUSTOMIZATION} carries a maintenance note (${oneLine(maintenanceOf(legacy, keys), 200)}): finish or undo that first`);
    const problems = await prerequisiteProblems(kubectl);
    if (problems.length) throw new Refused(problems.join("; "));
    if (heldBy(legacy, keys, HOLD) && legacy.spec.prune === false) {
      options.print(`${LEGACY_KUSTOMIZATION} is held already (suspended, prune false, marked ${HOLD})`);
      return;
    }
    // Only a Kustomization that applied the Bucket's current revision is held, so the objects the app Kustomizations take
    // over are exactly the ones in its inventory.
    const stale = readyProblems(cluster, [LEGACY_KUSTOMIZATION]);
    if (stale.length) throw new Refused(stale.join("; "));
    // Suspended: kustomize-controller's reconcile returns before building anything. prune false: its prune step returns
    // before deleting. Either alone keeps it from deleting; both, in one patch, with the move's mark.
    await change(
      kubectl,
      patchArgs(LEGACY_KUSTOMIZATION, { metadata: { annotations: { [keys.hold]: HOLD } }, spec: { suspend: true, prune: false } }),
      options,
    );
    if (!options.apply) return;
    const after = legacyOf(await readCluster(kubectl));
    if (!heldBy(after, keys, HOLD) || after!.spec.prune !== false) throw new Refused(`${LEGACY_KUSTOMIZATION} is not held after the patch`);
    options.print(`${LEGACY_KUSTOMIZATION}: suspended, prune false; ${entriesOf(after).length} objects in its inventory, none of them changed`);
  },

  async release(kubectl, options) {
    const cluster = await readCluster(kubectl);
    const legacy = legacyOf(cluster);
    if (!legacy) throw new Refused(`${LEGACY_KUSTOMIZATION} does not exist`);
    if (indexOf(cluster) || appKustomizations(cluster.kustomizations).size)
      throw new Refused(`${INDEX_KUSTOMIZATION} or app Kustomizations exist: adopt ran; go back with the way back (back-hold) instead`);
    if (markOf(legacy, options.keys) !== HOLD) throw new Refused(`${LEGACY_KUSTOMIZATION} is not held by this tool: nothing to release`);
    await change(
      kubectl,
      patchArgs(LEGACY_KUSTOMIZATION, { metadata: { annotations: { [options.keys.hold]: null } }, spec: { suspend: null, prune: true } }),
      options,
    );
  },

  async adopt(kubectl, options) {
    if (!options.sync) throw new Refused("adopt needs --sync <the per-app render of platform/flux/sync.yaml>");
    const index = await syncKustomization(kubectl, options.sync, INDEX_KUSTOMIZATION, "per-app");
    const cluster = await readCluster(kubectl);
    const legacy = legacyOf(cluster);
    if (!legacy) throw new Refused(`${LEGACY_KUSTOMIZATION} does not exist`);
    if (!heldBy(legacy, options.keys, HOLD) || legacy.spec.prune !== false)
      throw new Refused(`${LEGACY_KUSTOMIZATION} is not held by this tool (suspended, prune false, marked ${HOLD}): run hold first`);
    const problems = await prerequisiteProblems(kubectl);
    if (problems.length) throw new Refused(problems.join("; "));
    const entries = entriesOf(legacy);
    const plan = partition(cluster, entries);
    if (plan.has(""))
      throw new Refused(
        `objects with no folder: ${plan
          .get("")!
          .map((e) => e.id)
          .join(", ")}`,
      );
    const expected = [...plan.keys()].map(appKustomization);
    options.print(`the index will create ${expected.length} app Kustomizations; ${entries.length} objects change owner labels only`);
    // A new Kustomization's inventory is empty, and prune deletes only inventory entries that left the output: neither the
    // index nor an app Kustomization can delete anything on its first apply. Only the index's document is applied:
    // the live Bucket stays as it is.
    await change(kubectl, ["apply", "-f", "-"], options, JSON.stringify(index));
    if (!options.apply) {
      options.print(`would wait up to ${options.timeoutSeconds} s for ${INDEX_KUSTOMIZATION} and ${expected.join(", ")} to be Ready at the Bucket's revision,`);
      options.print(
        `then compare: each of the ${entries.length} objects of ${LEGACY_KUSTOMIZATION}'s inventory in its app Kustomization's inventory, with its labels`,
      );
      return;
    }
    const done = await until(kubectl, options, "the index and every app Kustomization are Ready at the Bucket's revision", (c) => {
      const applied = indexOf(c);
      if (applied && !isReady(applied) && /path not found/.test(ready(applied)?.message ?? ""))
        throw new Refused(`${INDEX_KUSTOMIZATION}: ${why(applied)}: publish the per-app layout first (the bucket has no offmenu/flux/)`);
      return readyProblems(c, [INDEX_KUSTOMIZATION, ...expected]);
    });
    // Strict: every object moved, none missing.
    const handOver = handOverProblems(done, entries, appKustomization);
    if (handOver.length) throw new Refused(`the hand-over is not complete:\n  ${handOver.join("\n  ")}`);
    options.print(`hand-over complete: ${entries.length} of ${entries.length} objects in their app Kustomization's inventory, with its labels`);
  },

  async finish(kubectl, options) {
    const cluster = await readCluster(kubectl);
    const legacy = legacyOf(cluster);
    if (!legacy) {
      options.print(`${LEGACY_KUSTOMIZATION} does not exist: nothing to finish`);
      return;
    }
    if (!heldBy(legacy, options.keys, HOLD) || legacy.spec.prune !== false)
      throw new Refused(`${LEGACY_KUSTOMIZATION} is not held by this tool (suspended, prune false, marked ${HOLD})`);
    // Publishes go on after adopt, so an object of its inventory may be gone (an app or a preview
    // removed since): that is fine. What must hold is that no existing one carries its labels, and that the index and the
    // app Kustomizations that exist are Ready.
    const stale = readyProblems(cluster, [INDEX_KUSTOMIZATION, ...[...appKustomizations(cluster.kustomizations).values()].map((k) => k.metadata.name)]);
    if (stale.length) throw new Refused(stale.join("; "));
    const entries = entriesOf(legacy);
    const labelled = carriesLabelsOf(cluster, entries, LEGACY_KUSTOMIZATION);
    if (labelled.length) throw new Refused(`not every object moved:\n  ${labelled.join("\n  ")}`);
    const gone = entries.length - live(cluster, entries).length;
    if (gone) options.print(`${gone} of ${entries.length} objects of its inventory no longer exist (removed since adopt): nothing of them to keep`);
    if (legacy.spec.deletionPolicy !== "Orphan") await change(kubectl, patchArgs(LEGACY_KUSTOMIZATION, { spec: { deletionPolicy: "Orphan" } }), options);
    const before = uidsOf(cluster, live(cluster, entries));
    await change(kubectl, deleteArgs(LEGACY_KUSTOMIZATION), options);
    if (!options.apply) return;
    const after = await readCluster(kubectl);
    if (legacyOf(after)) throw new Refused(`${LEGACY_KUSTOMIZATION} still exists`);
    const changed = sameUids(before, after);
    if (changed.length) throw new Refused(`objects changed:\n  ${changed.join("\n  ")}`);
    options.print(`${LEGACY_KUSTOMIZATION} deleted; ${before.size} of ${before.size} objects it had applied exist with the same uid`);
  },

  // ---- the way back --------------------------------------------------------------------------------------------
  async "back-hold"(kubectl, options) {
    const { keys } = options;
    const cluster = await readCluster(kubectl);
    const index = indexOf(cluster);
    if (!index) throw new Refused(`${INDEX_KUSTOMIZATION} does not exist: nothing to go back from`);
    const apps = [...appKustomizations(cluster.kustomizations).values()];
    // A maintenance command resumes what it suspended; while one runs the move must not start.
    const busy = [index, ...apps].filter((k) => maintenanceOf(k, keys));
    if (busy.length)
      throw new Refused(
        `under maintenance: ${busy.map((k) => `${k.metadata.name} (${oneLine(maintenanceOf(k, keys), 200)})`).join(", ")}: finish or undo that first`,
      );
    // A suspension someone made by hand, with no note, is theirs: back-release would resume it. As
    // the maintenance commands do (platform/services/act.ts), the move refuses until that person finishes or undoes it.
    const byHand = [index, ...apps].filter((k) => k.spec.suspend && !markOf(k, keys));
    if (byHand.length) throw new Refused(`suspended by hand, no note: ${byHand.map((k) => k.metadata.name).join(", ")}: finish or undo that first`);
    // The index first, so it cannot take the app Kustomizations' suspension back; then every app Kustomization, each with
    // the move's mark. A suspended Kustomization does nothing, and if it is
    // deleted its finalizer deletes nothing.
    for (const k of [index, ...apps])
      if (!heldBy(k, keys, BACK_HOLD))
        await change(kubectl, patchArgs(k.metadata.name, { metadata: { annotations: { [keys.hold]: BACK_HOLD } }, spec: { suspend: true } }), options);
    if (!options.apply) return;
    const after = await readCluster(kubectl);
    const loose = [indexOf(after), ...appKustomizations(after.kustomizations).values()].filter((k) => !heldBy(k, keys, BACK_HOLD));
    if (loose.length) throw new Refused(`not held: ${loose.map((k) => k?.metadata.name).join(", ")}`);
    options.print(`${INDEX_KUSTOMIZATION} and ${appKustomizations(after.kustomizations).size} app Kustomizations suspended and marked ${BACK_HOLD}`);
  },

  async "back-release"(kubectl, options) {
    const { keys } = options;
    const cluster = await readCluster(kubectl);
    const legacy = legacyOf(cluster);
    if (legacy && !legacy.spec.suspend) throw new Refused(`${LEGACY_KUSTOMIZATION} runs: back-adopt ran; finish the way back instead`);
    // Only what back-hold held: the app Kustomizations first, the index last.
    for (const [, k] of appKustomizations(cluster.kustomizations))
      if (markOf(k, keys) === BACK_HOLD)
        await change(kubectl, patchArgs(k.metadata.name, { metadata: { annotations: { [keys.hold]: null } }, spec: { suspend: null } }), options);
    const index = indexOf(cluster);
    if (markOf(index, keys) === BACK_HOLD)
      await change(kubectl, patchArgs(INDEX_KUSTOMIZATION, { metadata: { annotations: { [keys.hold]: null } }, spec: { suspend: null } }), options);
  },

  async "back-adopt"(kubectl, options) {
    const { keys } = options;
    if (!options.sync) throw new Refused("back-adopt needs --sync <the single render of platform/flux/sync.yaml>");
    const single = await syncKustomization(kubectl, options.sync, LEGACY_KUSTOMIZATION, "single");
    const cluster = await readCluster(kubectl);
    const apps = appKustomizations(cluster.kustomizations);
    const loose = [indexOf(cluster), ...apps.values()].filter((k) => !heldBy(k, keys, BACK_HOLD));
    if (loose.length) throw new Refused(`not held by back-hold: ${loose.map((k) => k?.metadata.name ?? INDEX_KUSTOMIZATION).join(", ")}: run back-hold first`);
    const entries = [...apps.values()].flatMap(entriesOf);
    const legacy = legacyOf(cluster);
    // prune false throughout: a Kustomization with prune false deletes nothing, and a new one's inventory is empty anyway.
    if (legacy)
      await change(
        kubectl,
        patchArgs(LEGACY_KUSTOMIZATION, { metadata: { annotations: { [keys.hold]: null } }, spec: { suspend: null, prune: false } }),
        options,
      );
    else {
      single.spec = { ...single.spec, prune: false, suspend: true };
      await change(kubectl, ["apply", "-f", "-"], options, JSON.stringify(single));
      await change(kubectl, patchArgs(LEGACY_KUSTOMIZATION, { spec: { suspend: null } }), options);
    }
    if (!options.apply) {
      options.print(
        `would wait up to ${options.timeoutSeconds} s for ${LEGACY_KUSTOMIZATION} to be Ready at the Bucket's revision, then compare its inventory`,
      );
      options.print(`with the ${entries.length} objects of the ${apps.size} app Kustomizations`);
      return;
    }
    const done = await until(kubectl, options, `${LEGACY_KUSTOMIZATION} is Ready at the Bucket's revision`, (c) => readyProblems(c, [LEGACY_KUSTOMIZATION]));
    const handOver = handOverProblems(done, entries, () => LEGACY_KUSTOMIZATION);
    if (handOver.length) throw new Refused(`the hand-over is not complete:\n  ${handOver.join("\n  ")}`);
    options.print(`hand-over complete: ${entries.length} of ${entries.length} objects in ${LEGACY_KUSTOMIZATION}'s inventory, with its labels`);
  },

  async "back-finish"(kubectl, options) {
    const { keys } = options;
    const cluster = await readCluster(kubectl);
    const legacy = legacyOf(cluster);
    if (!legacy) throw new Refused(`${LEGACY_KUSTOMIZATION} does not exist: run back-adopt first`);
    const apps = appKustomizations(cluster.kustomizations);
    const index = indexOf(cluster);
    const loose = [...(index ? [index] : []), ...apps.values()].filter((k) => !heldBy(k, keys, BACK_HOLD));
    if (loose.length) throw new Refused(`not held by back-hold: ${loose.map((k) => k.metadata.name).join(", ")}`);
    const stale = readyProblems(cluster, [LEGACY_KUSTOMIZATION]);
    if (stale.length) throw new Refused(stale.join("; "));
    const entries = live(cluster, [...apps.values()].flatMap(entriesOf));
    const handOver = handOverProblems(cluster, entries, () => LEGACY_KUSTOMIZATION);
    if (handOver.length) throw new Refused(`not every object moved back:\n  ${handOver.join("\n  ")}`);
    const before = uidsOf(cluster, live(cluster, entriesOf(legacy)));
    // What a removal in the per-app layout kept is listed before the first delete (offmenu-apps has
    // taken back everything else, so the listing is final), and a listing that fails never stops a stage that deleted:
    // it says so, and back-relabel lists again.
    let kept: Leftover[] | null = null;
    let keptError = "";
    try {
      kept = await leftovers(kubectl, entriesOf(legacy));
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      keptError = error.message;
    }
    // The same three guards as finish, for each Kustomization just before its delete: it is
    // suspended, with prune false and deletionPolicy Orphan (each alone makes its finalizer delete nothing,
    // kustomize-controller finalizerShouldDeleteResources), and no existing object of its inventory carries its labels.
    // The index is suspended, so it cannot take the patch back.
    for (const name of [...[...apps.values()].map((k) => k.metadata.name), ...(index ? [INDEX_KUSTOMIZATION] : [])]) {
      await change(kubectl, patchArgs(name, { spec: { deletionPolicy: "Orphan", prune: false } }), options);
      if (options.apply) {
        const now = await readCluster(kubectl);
        const k = now.kustomizations.get(name) ?? null;
        if (!heldBy(k, keys, BACK_HOLD) || k!.spec.prune !== false || k!.spec.deletionPolicy !== "Orphan")
          throw new Refused(`${name} is not suspended with prune false and deletionPolicy Orphan after the patch: not deleted`);
        const own =
          name === INDEX_KUSTOMIZATION
            ? [...now.kustomizations.values()]
                .filter((x) => x.metadata.labels?.[OWNER_NAME_LABEL] === INDEX_KUSTOMIZATION)
                .map((x) => `${x.metadata.name}: still carries ${name}'s owner label`)
            : carriesLabelsOf(now, entriesOf(k), name);
        if (own.length) throw new Refused(`${name} is not deleted:\n  ${own.join("\n  ")}`);
      }
      await change(kubectl, deleteArgs(name), options);
    }
    await change(kubectl, patchArgs(LEGACY_KUSTOMIZATION, { spec: { prune: true } }), options);
    // What a removal in the per-app layout kept still names its app Kustomization:
    // printed in a dry run too (worded as what back-finish would leave), and before a refusal after the deletes.
    const printKept = (dry: boolean) => {
      if (!kept) {
        options.print(
          dry
            ? `the objects kept from the per-app layout could not be listed (${keptError}): back-finish would go on; run back-relabel after it, which lists them again`
            : `the objects kept from the per-app layout could not be listed (${keptError}): run back-relabel, which lists them again`,
        );
        return;
      }
      const where = (o: Leftover) => `${o.type} ${o.namespace ? `${o.namespace}/` : ""}${o.name} (owner ${o.owner})`;
      for (const o of kept) options.print(dry ? `would be left from the per-app layout: ${where(o)}` : `kept from the per-app layout: ${where(o)}`);
      if (dry)
        options.print(
          kept.length
            ? `${kept.length} object(s) would still name an app Kustomization: after back-finish, run back-relabel before applying the single admission render`
            : "no object would name an app Kustomization any more: after back-finish the single admission render may be applied",
        );
      else
        options.print(
          kept.length
            ? `${kept.length} object(s) still name an app Kustomization: run back-relabel before applying the single admission render`
            : "no object names an app Kustomization any more: the single admission render may be applied",
        );
    };
    if (!options.apply) {
      printKept(true);
      return;
    }
    const after = await readCluster(kubectl);
    const left = [indexOf(after), ...appKustomizations(after.kustomizations).values()].filter(Boolean);
    const changed = sameUids(before, after);
    if (left.length || changed.length) printKept(false);
    if (left.length) throw new Refused(`still there: ${left.map((k) => k!.metadata.name).join(", ")}`);
    if (changed.length) throw new Refused(`objects changed:\n  ${changed.join("\n  ")}`);
    options.print(
      `${apps.size} app Kustomizations and the index deleted; ${before.size} of ${before.size} objects exist with the same uid; ${LEGACY_KUSTOMIZATION} prunes again`,
    );
    printKept(false);
  },

  async "back-relabel"(kubectl, options) {
    const cluster = await readCluster(kubectl);
    const legacy = legacyOf(cluster);
    if (!legacy || legacy.spec.suspend) throw new Refused(`${LEGACY_KUSTOMIZATION} does not run: finish the way back first`);
    if (indexOf(cluster) || appKustomizations(cluster.kustomizations).size)
      throw new Refused(`${INDEX_KUSTOMIZATION} or app Kustomizations still exist: run back-finish first`);
    // These objects are in no inventory, so nothing prunes them; the owner offmenu-apps is what the single layout would
    // have left on them (a namespace and volume kept after a removal), and lets offmenu-apps adopt them if the app returns.
    const kept = await leftovers(kubectl, entriesOf(legacy));
    for (const o of kept)
      await change(
        kubectl,
        [
          "label",
          o.type,
          o.name,
          ...(o.namespace ? ["-n", o.namespace] : []),
          `${OWNER_NAME_LABEL}=${LEGACY_KUSTOMIZATION}`,
          "--overwrite",
          `--field-manager=${FIELD_MANAGER}`,
        ],
        options,
      );
    options.print(`${kept.length} object(s) ${options.apply ? "relabelled" : "would be relabelled"} for ${LEGACY_KUSTOMIZATION}`);
    if (!options.apply || !kept.length) return;
    const still = await leftovers(kubectl, entriesOf(legacy));
    if (still.length) throw new Refused(`still naming an app Kustomization: ${still.map((o) => `${o.type}/${o.name}`).join(", ")}`);
  },
};

const USAGE = `usage: node platform/flux/migration/per-app/migrate.ts <${STAGES.join("|")}> [--apply] [--sync <rendered sync.yaml>]
       [--config <platform configuration>] [--kube-context <context>] [--timeout <seconds, default 600>]`;

export async function main(argv: string[], print: (line: string) => void = console.log, kubectlIn?: Kubectl): Promise<number> {
  let values: { apply?: boolean; sync?: string; config?: string; "kube-context"?: string; timeout?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        apply: { type: "boolean" },
        sync: { type: "string" },
        config: { type: "string" },
        "kube-context": { type: "string" },
        timeout: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (error) {
    print(`${error.message}\n${USAGE}`);
    return 2;
  }
  const stage = positionals[0] as Stage;
  if (positionals.length !== 1 || !STAGES.includes(stage)) {
    print(USAGE);
    return 2;
  }
  const timeoutSeconds = Number(values.timeout ?? 600);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10) {
    print(`--timeout: a whole number of seconds, at least 10\n${USAGE}`);
    return 2;
  }
  const config: PlatformConfig = loadConfig({ path: values.config });
  let kubectl = kubectlIn;
  if (!kubectl) {
    try {
      kubectl = realKubectl(values["kube-context"], { config, timeout: 180_000 });
    } catch (error) {
      print(error.message);
      return 2;
    }
    print(`context ${values["kube-context"] ?? config.cluster.context}; ${values.apply ? "APPLY" : "dry run"}`);
  }
  const result = await runStage(stage, kubectl, { apply: values.apply === true, keys: keysOf(config), sync: values.sync, timeoutSeconds, pollMs: 5000, print });
  return result.ok ? 0 : 1;
}

if (process.argv[1]?.endsWith("/migrate.ts")) process.exitCode = await main(process.argv.slice(2));
