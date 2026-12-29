// The pure half of a publish: compare the generated files with the bucket's objects, decide
// whether publishing is safe, and find apps whose cloud resources Terraform has not created yet.
// Shared by infra/scripts/publish.ts (laptop, `offmenu publish`) and
// infra/scripts/publish-ci.ts (the manifest repository's publish workflow), so both refuse the
// same things. Only node: modules and the generator, so it can be exported to the manifest
// repository with no install step (infra/scripts/manifest-repo-build.ts).
import { createHash } from "node:crypto";

import { MARKER } from "../../generator/cli.ts";
import { annotationKey, PLATFORM_DIR, previewParentProblem } from "../../generator/generate.ts";
import { FLUX_DIR, FLUX_INDEX_FILE, FLUX_MARKER, fluxFiles, fluxIndexText, kustomizationFile } from "../../generator/flux.ts";
import { previewKey, previewName, siteUrl, slotOf } from "../../generator/records.ts";
import { holdersOf } from "../../generator/slots.ts";
import type { ClaimRef, ClaimsRead } from "../../generator/slots.ts";
import { previewSourceProblem } from "../../manifest/validate.ts";
import { syncOrder } from "../../providers/storage/sync.ts";
import type { ArchiveRecord, PlatformConfig, PreviewRecord } from "../../generator/records.ts";
import type { Manifest, NormalizedManifest } from "../../manifest/manifest-types.ts";

/** One listed bucket object, as gcloud prints it (md5_hash) or publish-ci.ts storageClient returns it. */
export interface RemoteObject {
  name: string;
  md5_hash?: string | null;
}

/** planPublish()'s arguments. */
export interface PlanOptions {
  local: Map<string, string>;
  remote: RemoteObject[];
  prefix: string;
  allowPrune?: boolean;
  maxPrune?: number;
  allowEmpty?: boolean;
  /**
   * A publish may change Flux's layout (add or remove flux/ while apps exist), or
   * remove an app Kustomization's file while its folder stays, only with this flag: after migrate.ts hold or back-hold.
   * The manifest repository's publisher never passes it.
   */
  allowLayoutChange?: boolean;
  archived?: string[];
  /** What the publisher read of the preview records and the slot folders' namespace files. */
  previews?: PreviewState;
}

/**
 * What decides whether a slot folder in the bucket
 * that this publish does not generate is pruned or left as it is.
 */
export interface PreviewState {
  /**
   * Every object previews/<app>/<n>.json the publisher listed, readable or not: `slot` is the record's when it is a
   * valid record, null when it could not be read or is not one (it then counts for every slot of that app).
   */
  records: { app: string; number: number; slot: number | null }[];
  /** For each slot folder whose namespace file is in the bucket: the parent its preview-of names, or null when it names none. */
  namespaces: Record<string, string | null>;
}

/** A slot folder left as it is, and why. */
export interface KeptFolder {
  folder: string;
  why: string;
}

/** planPublish()'s result: the file and app differences and every reason to refuse. */
export interface Plan {
  added: string[];
  changed: string[];
  removed: string[];
  appsAdded: string[];
  appsChanged: string[];
  appsRemoved: string[];
  deploymentsRemoved: string[];
  archivedRemovals: string[];
  /** Slot folders written for the first time, changed, pruned, and left as they are. */
  previewsAdded: string[];
  previewsChanged: string[];
  previewsRemoved: string[];
  previewsKept: KeptFolder[];
  unchanged: boolean;
  refusals: string[];
  /**
   * Present only when not empty: files of flux/ whose text the planner set in place
   * of the generator's (the list naming the kept slot folders too; a kept slot folder's Kustomization on a layout change
   * to per-app, or in place of a stale one). The publishers upload `effectiveLocal(local, plan)`.
   */
  fluxWrites?: Record<string, string>;
  /** Present only when not empty: the current Kustomization files of kept slot folders, left as they are. */
  fluxKept?: string[];
}

/** What a publisher uploads: the generator's files with the planner's flux/ writes. */
export const effectiveLocal = (local: Map<string, string>, plan: Pick<Plan, "fluxWrites">): Map<string, string> =>
  new Map([...local, ...Object.entries(plan.fluxWrites ?? {})].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** The first-level folders of these paths, flux/ aside. */
const foldersOf = (paths: Iterable<string>): Set<string> =>
  new Set([...paths].filter((path) => path.includes("/") && !path.startsWith(`${FLUX_DIR}/`)).map((path) => path.split("/")[0]));

/** The fields of a manifest the grant checks read. */
export type GrantManifest = Pick<Manifest, "name" | "database" | "type" | "platform" | "tier" | "secrets">;

/** tier 1 secrets with their secret and grant: { <app>: [<NAME>, ...] }. */
export type Tier1Grants = Record<string, string[]>;

/**
 * The apps that have their cloud resources: granted.json (publish-ci.ts readGranted) or Terraform's
 * inputs (publish.ts). tier1Secrets may be absent: then no tier 1 secret is granted.
 */
export interface Grants {
  sqliteApps: string[];
  staticApps: string[];
  platformReaders: string[];
  tier1Secrets?: Tier1Grants;
  /**
   * The slot folders <app>-pv<k> whose fetcher has its read grant (the previews Terraform; granted.json
   * `previewSlots`, preview-apps.auto.tfvars.json `preview_static_slots`). Absent: none. A static preview in an
   * ungranted slot is left out of the publish; unlike a GRANTS row, it never holds or refuses its parent.
   */
  previewSlots?: string[];
}

/** One row of GRANTS. */
export interface Grant {
  /** The apps among `manifests` that lack the resources; `grants` is the Grants entry named by `granted`. */
  without(manifests: GrantManifest[], grants: Grants[keyof Grants]): string[];
  granted: keyof Grants;
  script: string;
  tf: string;
  what: string;
  refusal: string;
  readme: string;
  until: string;
}

/** Base64 MD5, the form Cloud Storage reports as md5_hash (gcloud) or md5Hash (JSON API). */
export const md5 = (content: string | Buffer): string => createHash("md5").update(content).digest("base64");

export const appOf = (path: string): string | null => {
  const [dir, rest] = path.split(/\/(.*)/s);
  // flux/ holds the per-app layout's Kustomizations, which come and go with their folders.
  return rest !== undefined && dir !== PLATFORM_DIR && dir !== FLUX_DIR ? dir : null;
};
export const appsIn = (paths: Iterable<string>): Set<string> => new Set([...paths].map(appOf).filter(Boolean) as string[]);

/**
 * True for a slot folder <app>-pv<1-5>. No app can have such a name (manifest/schema.json reserves
 * -pv<digit>), so the name alone keeps a folder out of the publishers' apps (live, held, broken, kept); it is never a
 * reason to refuse a publish. Pruning one takes more (slotDecision).
 */
export const isSlotFolder = (dir: string): boolean => slotOf(dir) !== null;
/** The folders of these paths that are apps' (not the platform's, not a slot's). */
export const realAppsIn = (paths: Iterable<string>): Set<string> => new Set([...appsIn(paths)].filter((dir) => !isSlotFolder(dir)));
/** The slot folders of these paths. */
export const slotFoldersIn = (paths: Iterable<string>): Set<string> => new Set([...appsIn(paths)].filter(isSlotFolder));
/** A slot folder's namespace file, relative to the prefix. */
export const namespaceFileOf = (folder: string): string => `${folder}/namespace-${folder}.yaml`;

/**
 * What happens to a slot folder <app>-pv<k> in the
 * bucket that no valid live record generates in this publish. `hasNamespace`: its namespace file is listed.
 * - Pruned when its namespace file's preview-of names <app>, whatever the records say.
 * - Pruned when it has no namespace file, or one that names no parent, and an object previews/<app>/<n>.json
 *   exists for that slot (an object that could not be read, or is not a valid record, counts for every slot).
 * - Otherwise left as it is and reported: its namespace names another parent, or it has no record object and no
 *   preview-of naming <app>. Its files are neither changed nor removed.
 */
export function slotDecision(folder: string, hasNamespace: boolean, state: PreviewState): { prune: true; why: string } | { prune: false; why: string } {
  const slot = slotOf(folder);
  if (!slot) throw new Error(`${folder} is not a slot folder`);
  const previewOf = hasNamespace ? (Object.hasOwn(state.namespaces, folder) ? state.namespaces[folder] : undefined) : null;
  if (previewOf === undefined) return { prune: false, why: `slot folder ${folder}: its namespace file was not read: left as it is` };
  if (previewOf === slot.app)
    return { prune: true, why: `slot folder ${folder}: its namespace is a preview of ${slot.app} and no live preview record generates it` };
  if (previewOf !== null) return { prune: false, why: `slot folder ${folder}: its namespace names ${previewOf}, not ${slot.app}: left as it is` };
  const record = state.records.some((r) => r.app === slot.app && (r.slot === null || r.slot === slot.slot));
  if (record)
    return {
      prune: true,
      why: `slot folder ${folder}: ${hasNamespace ? "its namespace names no parent" : "no namespace file"}, and a preview record of ${slot.app} exists`,
    };
  return {
    prune: false,
    why: `slot folder ${folder} has no preview record${hasNamespace ? " and its namespace names no parent" : " and no namespace file"}: left as it is`,
  };
}

/** The parent named by a namespace file's text: its <prefix>preview-of annotation, or null (none, or not a namespace). */
export function previewOfNamespace(text: string, config: Pick<PlatformConfig, "annotationPrefix">): string | null {
  try {
    const object = JSON.parse(text) as { kind?: unknown; metadata?: { annotations?: Record<string, unknown> } };
    const value = object?.kind === "Namespace" ? object.metadata?.annotations?.[annotationKey(config, "previewOf")] : undefined;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * The order a publisher writes and deletes in. Writes: the namespace files of slot folders first,
 * then the rest as planned (added, then changed, each sorted). Deletes: as planned (sorted), the namespace files of
 * slot folders last. So a preview folder is never half there without its namespace for longer than a run that stops,
 * and with no slot folder the order is exactly the plan's.
 */
export function publishOrder(plan: Pick<Plan, "added" | "changed" | "removed">): { writes: string[]; deletes: string[] } {
  // The order itself is providers/storage/sync.ts syncOrder, shared with runSync.
  // flux/kustomization.yaml goes with them, written first and deleted last, so while app
  // Kustomization files come or go the index's build fails rather than prunes (generator/flux.ts FLUX_INDEX_FILE).
  return syncOrder(plan, (path) => {
    if (path === FLUX_INDEX_FILE) return true;
    const dir = appOf(path);
    return dir !== null && isSlotFolder(dir) && path === namespaceFileOf(dir);
  });
}

/**
 * What a publisher read under previews/ (the laptop's reaper-records.ts readPreviewRecords, the CI
 * publisher's readPreviewObjects). `records` and `generations` hold the valid records, live or tombstone, by
 * "<app>/<n>"; `objects` every object named previews/<app>/<n>.json, readable or not (PreviewState.records);
 * `problems` one line per object left out (unreadable, invalid, or oddly named).
 * With previews on (generator/slots.ts previewsOn) also `created`, each record's creation time as
 * the store set it, and `claims`, what preview-slots/ holds (read before the records); with previews off both are
 * absent and nothing reads preview-slots/.
 */
export interface PreviewsRead {
  records: Record<string, PreviewRecord>;
  generations: Record<string, string>;
  objects: { app: string; number: number; slot: number | null }[];
  problems: string[];
  created?: Record<string, string>;
  claims?: ClaimsRead;
}
export const NO_PREVIEWS: PreviewsRead = { records: {}, generations: {}, objects: [], problems: [] };

/** Parses one listed name under previews/: { app, number } when it is previews/<app>/<n>.json, else null. */
export function previewObjectName(name: string): { app: string; number: number } | null {
  const match = /^previews\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/([1-9][0-9]{0,5})\.json$/.exec(name);
  return match ? { app: match[1], number: Number(match[2]) } : null;
}

/** One preview record read from the bucket, with what reaches the generator. */
export interface PreviewsChosen {
  /** { "<app>/<n>": live record } for generate(). */
  previews: Record<string, PreviewRecord>;
  /** The store's creation times of those records (generate()'s previewCreated). */
  created: Record<string, string>;
  /** One line per live record left out. */
  leftOut: string[];
}

/**
 * The live records the generator gets. A record is left out (one line each) when
 * its parent is not in `manifests` (the manifests of apps/: a parent kept from git history does not count), may not
 * have previews (previewParentProblem: previews off, not tier 0, a worker, the portal, archived, another type), or,
 * for a static preview in the cloud profile, its slot folder's fetcher has no read grant (`grants.previewSlots`).
 * Also when a preview from a pull request no longer matches its parent's repository, or that
 * repository is shared (previewSourceProblem). And when it does not hold its slot
 * (generator/slots.ts slotHolders, from the slot claims and the records' creation times): only live holders reach the
 * generator.
 */
export function choosePreviews(
  records: Record<string, PreviewRecord>,
  manifests: NormalizedManifest[],
  archived: Record<string, ArchiveRecord>,
  config: Pick<PlatformConfig, "profile">,
  grants: Pick<Grants, "previewSlots"> = {},
  created: Record<string, string> = {},
  claims: Iterable<ClaimRef> = [],
): PreviewsChosen {
  const byName = new Map(manifests.map((m) => [m.name, m]));
  const previews: Record<string, PreviewRecord> = {};
  const leftOut: string[] = [];
  const granted = new Set(grants.previewSlots ?? []);
  const holders = holdersOf(records, claims, created);
  const chosenCreated: Record<string, string> = {};
  for (const key of Object.keys(records).sort()) {
    const record = records[key];
    if (record.deletedAt !== null) continue;
    const problem = previewParentProblem(record, byName.get(record.app), archived) ?? previewSourceProblem(record, byName.get(record.app), manifests);
    if (problem) {
      leftOut.push(`preview ${key} left out: ${problem.message}`);
      continue;
    }
    const holder = holders.get(previewName(record.app, record.slot));
    if (holder !== key) {
      leftOut.push(
        `preview ${key} left out: slot ${previewName(record.app, record.slot)} is held by ${holder ?? "no record yet (another deploy's claim)"}${holder && records[holder]?.deletedAt ? " (being removed)" : ""}`,
      );
      continue;
    }
    const folder = previewName(record.app, record.slot);
    if (record.kind === "static" && config.profile !== "local" && !granted.has(folder)) {
      leftOut.push(`preview ${key} left out: slot folder ${folder} has no read grant yet (the previews Terraform, preview-apps.auto.tfvars.json)`);
      continue;
    }
    previews[previewKey(record.app, record.number)] = record;
    if (Object.hasOwn(created, key)) chosenCreated[key] = created[key];
  }
  return { previews, created: chosenCreated, leftOut };
}

/**
 * The tombstones whose preview is gone after a publish that succeeded: no
 * prunedAt yet, and their slot folder is neither in the published output nor left as it is in the bucket. Returns
 * their keys. Also a tombstone whose
 * slot folder this publish generates for another record (`generatedFor`: folder -> "<app>/<n>"): its own route and
 * objects are replaced by that record's, so it is gone too. Without this a backed-out record's tombstone would wait
 * for the other preview to end before its slot and its number are free.
 */
export function prunedTombstones(
  records: Record<string, PreviewRecord>,
  plan: Pick<Plan, "previewsKept">,
  published: Set<string>,
  generatedFor: Map<string, string> = new Map(),
): string[] {
  const kept = new Set(plan.previewsKept.map((k) => k.folder));
  return Object.keys(records)
    .sort()
    .filter((key) => {
      const r = records[key];
      const folder = previewName(r.app, r.slot);
      const gone = !published.has(folder) || (generatedFor.has(folder) && generatedFor.get(folder) !== key);
      return r.deletedAt !== null && (r.prunedAt ?? null) === null && gone && !kept.has(folder);
    });
}

/** The record each generated slot folder holds, from a generator summary: folder -> "<app>/<n>". */
export const generatedPreviews = (summary: { apps: { name: string; preview?: { app: string; number: number } }[] }): Map<string, string> =>
  new Map(summary.apps.filter((a) => a.preview).map((a) => [a.name, previewKey(a.preview!.app, a.preview!.number)]));

/**
 * Compares the generated files with the bucket's objects and decides whether to publish.
 *
 * local: Map of relative path -> content (generator output plus its marker file).
 * remote: [{ name, md5_hash }] as `gcloud storage objects list --format=json` prints them, names
 *   including "<prefix>/".
 * Returns the file and app differences and every reason to refuse.
 */
export function planPublish({
  local,
  remote,
  prefix,
  allowPrune = false,
  maxPrune = 1,
  allowEmpty = false,
  allowLayoutChange = false,
  archived = [],
  previews = { records: [], namespaces: {} },
}: PlanOptions): Plan {
  const listed = new Map<string, string | null>();
  const foreign: string[] = [];
  for (const object of remote) {
    if (!object.name.startsWith(`${prefix}/`)) {
      foreign.push(object.name);
      continue;
    }
    listed.set(object.name.slice(prefix.length + 1), object.md5_hash ?? null);
  }
  // Slot folders this publish does not generate are pruned or left as they are (slotDecision).
  // A folder left as it is drops out of the comparison: none of its files is written or removed.
  const localSlots = slotFoldersIn(local.keys());
  const previewsKept: KeptFolder[] = [];
  const previewsRemoved: string[] = [];
  for (const folder of [...slotFoldersIn(listed.keys())].sort()) {
    if (localSlots.has(folder)) continue;
    const decision = slotDecision(folder, listed.has(namespaceFileOf(folder)), previews);
    if (decision.prune) previewsRemoved.push(folder);
    else previewsKept.push({ folder, why: decision.why });
  }
  const keptFolders = new Set(previewsKept.map((k) => k.folder));
  // In a per-app output a kept slot folder keeps its app Kustomization, or the
  // index would prune that Kustomization and its finalizer would delete the slot's objects. The generator writes
  // Kustomizations only for the folders it generates, so the planner keeps a kept folder's file and names it in the list
  // (rebuilt with fluxIndexText; what the generator wrote and checkKustomizations held is unchanged otherwise).
  // The file's text is set by the folder name alone, so a file that differs from the generator's
  // text for that folder (written by an older release) is rewritten to it: the offmenu-index policy would refuse a stale
  // one and stop the index for every app. A current file is left as it is. The file is never removed while the folder is
  // kept. On a layout change to per-app (the bucket has no flux/ yet) a kept folder gets its Kustomization like every
  // folder, so the move hands its objects over too. In a single output nothing is kept in flux/: it goes with the rest.
  const fluxKept: string[] = [];
  const fluxWrites: Record<string, string> = {};
  if (local.has(FLUX_MARKER) && keptFolders.size) {
    const toPerApp = !listed.has(FLUX_MARKER);
    const named: string[] = [];
    for (const kept of previewsKept) {
      const file = kustomizationFile(kept.folder);
      const current = fluxFiles([kept.folder]).get(file)!;
      if (listed.has(file) && listed.get(file) === md5(current)) {
        fluxKept.push(file);
        named.push(kept.folder);
        kept.why += "; its app Kustomization stays (its file is current, left as it is and named in the list)";
      } else if (listed.has(file)) {
        fluxWrites[file] = current;
        named.push(kept.folder);
        kept.why += "; its app Kustomization stays (its file is rewritten to this release's text and named in the list)";
      } else if (toPerApp) {
        fluxWrites[file] = current;
        named.push(kept.folder);
        kept.why += "; it gets its app Kustomization, as every folder does on the move to the per-app layout";
      } else kept.why += "; its app Kustomization's file is not in the bucket, so no Kustomization applies it (left so)";
    }
    if (named.length) fluxWrites[FLUX_INDEX_FILE] = fluxIndexText([...foldersOf(local.keys()), ...named]);
  }
  const keptFlux = new Set(fluxKept);
  const remoteFiles = new Map([...listed].filter(([path]) => !keptFolders.has(appOf(path) ?? "") && !keptFlux.has(path)));
  const uploaded = effectiveLocal(local, { fluxWrites });
  const added: string[] = [];
  const changed: string[] = [];
  for (const [path, content] of uploaded) {
    if (!remoteFiles.has(path)) added.push(path);
    else if (remoteFiles.get(path) !== md5(content)) changed.push(path);
  }
  const removed = [...remoteFiles.keys()].filter((path) => !uploaded.has(path));
  for (const list of [added, changed, removed]) list.sort();

  const localApps = realAppsIn(local.keys());
  const remoteApps = realAppsIn(remoteFiles.keys());
  const remoteSlots = slotFoldersIn(remoteFiles.keys());
  const previewsAdded = [...localSlots].filter((f) => !remoteSlots.has(f)).sort();
  const appsAdded = [...localApps].filter((a) => !remoteApps.has(a)).sort();
  const appsRemoved = [...remoteApps].filter((a) => !localApps.has(a)).sort();
  const touched = new Set([...added, ...changed, ...removed].map(appOf).filter(Boolean) as string[]);
  const appsChanged = [...touched].filter((a) => localApps.has(a) && remoteApps.has(a)).sort();
  const previewsChanged = [...touched].filter((f) => localSlots.has(f) && remoteSlots.has(f)).sort();
  // An app that stays but loses its Deployment: its release is missing from this publish (for
  // example a local release folder instead of the bucket's records). Flux would delete the
  // running Deployment.
  // An archived app (a current archive record, read by every publisher) loses its
  // Deployment on purpose; that is the one removal a publish makes without --allow-prune. Its
  // namespace and claim are never pruned by Flux (PRUNE_ANNOTATION), and the app stays.
  const archivedApps = new Set(archived);
  const deploymentsRemoved = [...remoteApps].filter((a) => localApps.has(a) && removed.includes(`${a}/deployment-${a}.yaml`) && !archivedApps.has(a)).sort();
  const archivedRemovals = [...remoteApps].filter((a) => localApps.has(a) && archivedApps.has(a) && removed.some((p) => appOf(p) === a)).sort();

  const refusals: string[] = [];
  if (foreign.length) {
    refusals.push(`the listing returned objects outside ${prefix}/: ${foreign.join(", ")}`);
  }
  if (!local.has(MARKER)) {
    refusals.push(`the generated folder has no ${MARKER}; Flux needs it to tell an empty app set apart from a wiped bucket`);
  }
  if (localApps.size === 0 && !allowEmpty) {
    refusals.push("the output holds no app; pass --allow-empty to publish an empty set on purpose");
  }
  if (appsRemoved.length && !allowPrune) {
    refusals.push(
      `${appsRemoved.length} app(s) would be removed and Flux would delete their objects: ` +
        `${appsRemoved.join(", ")}; pass --allow-prune if that is intended`,
    );
  }
  if (deploymentsRemoved.length && !allowPrune) {
    refusals.push(
      `${deploymentsRemoved.length} app(s) would lose their running Deployment (no release in this publish): ` +
        `${deploymentsRemoved.join(", ")}; pass --allow-prune if that is intended`,
    );
  }
  if (appsRemoved.length > maxPrune) {
    refusals.push(`${appsRemoved.length} app(s) would be removed, more than --max-prune ${maxPrune}: ${appsRemoved.join(", ")}`);
  }
  // Flux's layout changes only on purpose. flux/ (its marker) present on one side
  // and not on the other, while the bucket holds an app or a kept slot folder, is a layout change: with the per-app layout running, removing
  // flux/ makes the index prune app Kustomizations, whose finalizers delete their apps, unless migrate.ts back-hold
  // suspended them first. An app Kustomization's file going while its folder stays deletes that app the same way.
  if (!allowLayoutChange) {
    const remotePerApp = remoteFiles.has(FLUX_MARKER);
    const localPerApp = local.has(FLUX_MARKER);
    // A slot folder left as it is counts like an app: its objects run under the bucket's layout.
    if (remotePerApp !== localPerApp && remoteApps.size + keptFolders.size > 0)
      refusals.push(
        `this publish changes Flux's layout (the bucket is ${remotePerApp ? "per-app" : "single"}, this output ${localPerApp ? "per-app" : "single"}); ` +
          "pass --allow-layout-change only while moving between layouts with platform/flux/migration/per-app/migrate.ts (after migrate.ts hold or back-hold)",
      );
    // A folder stays when this output writes it, or when the bucket keeps any of its files (a slot
    // folder left as it is).
    const removedSet = new Set(removed);
    const staying = new Set([...foldersOf(uploaded.keys()), ...foldersOf([...listed.keys()].filter((path) => !removedSet.has(path)))]);
    const orphaned = removed
      .filter((path) => path.startsWith(`${FLUX_DIR}/kustomization-`) && path !== FLUX_INDEX_FILE)
      .map((path) => path.slice(`${FLUX_DIR}/kustomization-`.length, -".yaml".length))
      .filter((folder) => staying.has(folder));
    if (orphaned.length)
      refusals.push(
        `the Kustomization file of ${orphaned.join(", ")} would go while the folder stays, and Flux would delete what it applied; ` +
          "pass --allow-layout-change only while moving between layouts with platform/flux/migration/per-app/migrate.ts",
      );
  }
  return {
    added,
    changed,
    removed,
    appsAdded,
    appsChanged,
    appsRemoved,
    deploymentsRemoved,
    archivedRemovals,
    previewsAdded,
    previewsChanged,
    previewsRemoved,
    previewsKept,
    unchanged: !added.length && !changed.length && !removed.length,
    refusals,
    ...(Object.keys(fluxWrites).length ? { fluxWrites } : {}),
    ...(fluxKept.length ? { fluxKept } : {}),
  };
}

export function formatPlan(plan: Plan, target: string): string {
  const lines = [`target: ${target}`];
  const list = (label: string, items: string[]) => lines.push(`${label} (${items.length})${items.length ? `: ${items.join(", ")}` : ""}`);
  list("apps added", plan.appsAdded);
  list("apps changed", plan.appsChanged);
  list("apps removed", plan.appsRemoved);
  if (plan.deploymentsRemoved?.length) list("Deployments removed", plan.deploymentsRemoved);
  if (plan.archivedRemovals?.length) list("archived (live objects removed)", plan.archivedRemovals);
  // Only when there is a slot folder, so a publish without previews prints as before.
  if (plan.previewsAdded?.length) list("previews added", plan.previewsAdded);
  if (plan.previewsChanged?.length) list("previews changed", plan.previewsChanged);
  if (plan.previewsRemoved?.length) list("previews removed", plan.previewsRemoved);
  for (const { why } of plan.previewsKept ?? []) lines.push(`left as it is: ${why}`);
  for (const [label, items] of [
    ["+", plan.added],
    ["~", plan.changed],
    ["-", plan.removed],
  ]) {
    for (const item of items) lines.push(`  ${label} ${item}`);
  }
  if (plan.unchanged) lines.push("no file differs from the bucket");
  return lines.join("\n");
}

/**
 * Every `database: sqlite` app needs its backup grant (infra/terraform/main/sqlite.tf,
 * from sqlite-apps.auto.tfvars.json). Without it the pod never starts (its backup-check fails),
 * so publishing it first only produces a pod that waits. Returns the apps that lack one.
 */
export function sqliteWithoutGrant(manifests: Pick<Manifest, "name" | "database">[], grants: string[] | undefined): string[] {
  const granted = new Set(grants ?? []);
  return manifests
    .filter((m) => m.database === "sqlite" && !granted.has(m.name))
    .map((m) => m.name)
    .sort();
}

/**
 * Every static app's pod needs read on its folder in the static bucket
 * (infra/terraform/main/static.tf, from static-apps.auto.tfvars.json). Without it the pod never
 * becomes ready. Returns the apps that lack one.
 */
export function staticWithoutGrant(manifests: Pick<Manifest, "name" | "type">[], grants: string[] | undefined): string[] {
  const granted = new Set(grants ?? []);
  return manifests
    .filter((m) => m.type === "static" && !granted.has(m.name))
    .map((m) => m.name)
    .sort();
}

/**
 * Every app with declared platform read access (manifest `platform.read`, only the
 * portal) needs its grants (infra/terraform/main/platform-readers.tf, from
 * platform-readers.auto.tfvars.json). Without them its pod starts but reads nothing. Returns the
 * apps that lack them.
 */
export function platformWithoutGrant(manifests: Pick<Manifest, "name" | "platform">[], grants: string[] | undefined): string[] {
  const granted = new Set(grants ?? []);
  return manifests
    .filter((m) => m.platform?.read && !granted.has(m.name))
    .map((m) => m.name)
    .sort();
}

/**
 * Every secret a tier 1 app declares needs its secret and grant (infra/terraform/main/tier1.tf,
 * from tier1-apps.auto.tfvars.json `tier1_secrets`). Without them the pod's secrets fetcher fails and
 * the app never starts. `grants` is { <app>: [<NAME>, ...] }. Returns the apps that lack one.
 */
export function tier1WithoutGrant(manifests: Pick<Manifest, "name" | "tier" | "secrets">[], grants: Tier1Grants | undefined): string[] {
  const granted: Tier1Grants = grants && typeof grants === "object" ? grants : {};
  return manifests
    .filter((m) => m.tier === 1 && Array.isArray(m.secrets) && !m.secrets.every((n) => Array.isArray(granted[m.name]) && granted[m.name].includes(n)))
    .map((m) => m.name)
    .sort();
}

/**
 * The cloud resources an app may need before it is published, checked in this order. `granted`
 * names the key of granted.json (publish-ci.ts); `script` writes infra/terraform/main/<script
 * name>.auto.tfvars.json for `tf`. publish.ts refuses with `refusal`, `readme` and `until`;
 * publish-ci.ts holds a new app that needs `what`.
 */
export const GRANTS: Grant[] = [
  {
    without: sqliteWithoutGrant,
    granted: "sqliteApps",
    script: "sqlite-apps",
    tf: "sqlite.tf",
    what: "its sqlite backup grant",
    refusal: "database: sqlite without a backup grant",
    readme: "infra/terraform/main/sqlite.tf",
    until: "its pod would not start",
  },
  {
    without: staticWithoutGrant,
    granted: "staticApps",
    script: "static-apps",
    tf: "static.tf",
    what: "its static folder grant",
    refusal: "type: static without a folder grant",
    readme: "infra/terraform/main/static.tf",
    until: "its pod would never be ready",
  },
  {
    without: platformWithoutGrant,
    granted: "platformReaders",
    script: "platform-readers",
    tf: "platform-readers.tf",
    what: "its platform read grants",
    refusal: "platform read access without its grants",
    readme: "infra/terraform/main/platform-readers.tf",
    until: "the app could read nothing",
  },
  {
    without: tier1WithoutGrant,
    granted: "tier1Secrets",
    script: "tier1-apps",
    tf: "tier1.tf",
    what: "its tier 1 secrets and their grants",
    refusal: "tier 1 secrets without their secret and grant",
    readme: "infra/terraform/main/tier1.tf",
    until: "its pod would not start",
  },
];

// The app index the portal reads. One object beside the
// generated objects, outside the prefix Flux reads, so it never reaches the cluster:
// gs://<manifests bucket>/portal/apps.json. Written by every publish, from the manifests it
// published; the publisher may write portal/ and only the portal's identity may read it
// (infra/terraform/main/platform-readers.tf).
export const PORTAL_PREFIX = "portal";
export const PORTAL_INDEX = `${PORTAL_PREFIX}/apps.json`;
export const PORTAL_INDEX_VERSION = 1;

/** One app of portal/apps.json (portalIndex). */
export interface PortalIndexApp {
  name: string;
  description: string;
  owner: string;
  coOwner: string | null;
  type: "static" | "container";
  kind: "web" | "worker";
  url: string | null;
  access: { everyone: boolean; groups: string[]; users: string[] } | null;
  asleepSince: string | null;
  /** The data tier and the tier 1 outbound allowlist (empty for tier 0), for the portal's security pages. */
  tier: 0 | 1;
  egressHosts: string[];
}

/** portal/apps.json, parsed. */
export interface PortalIndex {
  v: typeof PORTAL_INDEX_VERSION;
  apps: PortalIndexApp[];
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const sortedCopy = (list: string[] | undefined) => [...(list ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * The index for these normalized manifests, as file content. Deterministic and with no time in
 * it, so a publish that changes nothing rewrites nothing. Holds what the manifests already say
 * (no release, deploy or visit data, no `platform` block) and each app's sleep record time.
 *
 *   {"v":1,"apps":[{"name","description","owner","coOwner"|null,"type","kind","url"|null,
 *                   "access":{"everyone",groups:[],users:[]}|null,"asleepSince"|null,
 *                   "tier":0|1,"egressHosts":[]}]}
 */
export function portalIndex(
  manifests: NormalizedManifest[],
  config: Pick<PlatformConfig, "domain" | "profile" | "local">,
  sleeping: Record<string, { asleepSince: string }> = {},
): string {
  const apps = [...manifests].sort(byName).map((m): PortalIndexApp => {
    const web = m.kind === "web";
    return {
      name: m.name,
      description: m.description,
      owner: m.owner,
      coOwner: m.coOwner ?? null,
      type: m.type,
      kind: m.kind,
      url: web ? siteUrl(config, `${m.name}.${config.domain}`) : null,
      access: web ? { everyone: m.access!.everyone === true, groups: sortedCopy(m.access!.groups), users: sortedCopy(m.access!.users) } : null,
      asleepSince: web && Object.hasOwn(sleeping, m.name) ? sleeping[m.name].asleepSince : null,
      tier: m.tier,
      egressHosts: sortedCopy(m.egress?.hosts),
    };
  });
  return `${JSON.stringify({ v: PORTAL_INDEX_VERSION, apps }, null, 1)}\n`;
}
