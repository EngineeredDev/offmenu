// Flux's names in each layout (configuration key
// flux.layout), the app Kustomizations the per-app layout writes into the folder flux/, and checkKustomizations, the
// generator's copy of the admission policy `offmenu-index` (platform/flux/layouts/per-app/admission-index).
// Imports nothing but the generator's own leaf modules, so every tool that reads owner labels can use it.
import { MARKER, MARKER_TEXT, PLATFORM_DIR, emit } from "./objects.ts";
import { fluxLayout } from "./records.ts";
import type { FluxLayout, PlatformConfig } from "./records.ts";

export const FLUX_NAMESPACE = "flux-system";
/** The one Kustomization of the single layout, and of every installation before its move. */
export const LEGACY_KUSTOMIZATION = "offmenu-apps";
/** The per-app layout's one platform-applied Kustomization: it applies the folder flux/. */
export const INDEX_KUSTOMIZATION = "offmenu-index";
/** The identity the index applies as (platform/flux/layouts/per-app/applier-index). */
export const INDEX_SERVICE_ACCOUNT = "offmenu-index";
/** The identity every app is applied as, in both layouts (platform/flux/applier.yaml). */
export const APPLIER = "offmenu-applier";
/** The Bucket source every Kustomization reads (platform/flux/sync.yaml). */
export const BUCKET_SOURCE = "offmenu-manifests";
/** The output folder of the app Kustomizations. `flux` is no app's name (the manifest schema reserves the prefix). */
export const FLUX_DIR = "flux";
export const APP_KUSTOMIZATION_PREFIX = "offmenu-app-";
/** Flux's owner labels: kustomize-controller writes them on every object it applies (fluxcd/pkg ssa SetOwnerLabels). */
export const OWNER_NAME_LABEL = "kustomize.toolkit.fluxcd.io/name";
export const OWNER_NAMESPACE_LABEL = "kustomize.toolkit.fluxcd.io/namespace";
/** The marker of flux/: an empty app set is an empty folder, never a missing one. */
export const FLUX_MARKER = `${FLUX_DIR}/${MARKER}`;
export { MARKER_TEXT as FLUX_MARKER_TEXT };

/**
 * The spec of every app Kustomization but its path, exactly. The admission policy's
 * `[index-spec]` holds the same values; a generator test compares them.
 */
export const APP_KUSTOMIZATION_SPEC = Object.freeze({
  sourceRef: Object.freeze({ kind: "Bucket", name: BUCKET_SOURCE }),
  serviceAccountName: APPLIER,
  prune: true,
  deletionPolicy: "MirrorPrune",
  wait: false,
  interval: "1m0s",
  retryInterval: "1m0s",
  timeout: "2m0s",
});

/** The app Kustomization of a folder (an app, a preview slot or the platform's grants). */
export const appKustomization = (folder: string): string => `${APP_KUSTOMIZATION_PREFIX}${folder}`;

/** The folder an app Kustomization applies, or null for any other name. */
export const folderOfKustomization = (name: string): string | null =>
  name.startsWith(APP_KUSTOMIZATION_PREFIX) && name.length > APP_KUSTOMIZATION_PREFIX.length ? name.slice(APP_KUSTOMIZATION_PREFIX.length) : null;

/** The Kustomization that applies `folder` in this configuration's layout. */
export const kustomizationOf = (config: { flux?: { layout?: FluxLayout } }, folder: string): string =>
  fluxLayout(config) === "per-app" ? appKustomization(folder) : LEGACY_KUSTOMIZATION;

/** The owner labels Flux writes on the objects of `folder` in this configuration's layout. */
export const ownerLabelsOf = (config: { flux?: { layout?: FluxLayout } }, folder: string): Record<string, string> => ({
  [OWNER_NAME_LABEL]: kustomizationOf(config, folder),
  [OWNER_NAMESPACE_LABEL]: FLUX_NAMESPACE,
});

/**
 * Whether labels say Flux applied an object of `folder`, in either layout: the legacy Kustomization or the folder's
 * own. Readers (offmenu status, the owner checks of the tools) accept both, as the per-app admission policy does, so a
 * move between layouts never makes an app look foreign.
 */
export function fluxOwned(labels: Record<string, string> | undefined, folder: string): boolean {
  const name = labels?.[OWNER_NAME_LABEL];
  return labels?.[OWNER_NAMESPACE_LABEL] === FLUX_NAMESPACE && (name === LEGACY_KUSTOMIZATION || name === appKustomization(folder));
}

/** The app Kustomization object of `folder`, as flux/kustomization-<folder>.yaml holds it. */
export function appKustomizationObject(folder: string) {
  return {
    apiVersion: "kustomize.toolkit.fluxcd.io/v1",
    kind: "Kustomization",
    metadata: { name: appKustomization(folder), namespace: FLUX_NAMESPACE },
    spec: { ...APP_KUSTOMIZATION_SPEC, sourceRef: { ...APP_KUSTOMIZATION_SPEC.sourceRef }, path: `./offmenu/${folder}` },
  };
}

export const kustomizationFile = (folder: string): string => `${FLUX_DIR}/kustomization-${folder}.yaml`;

/**
 * Flux/kustomization.yaml, kustomize's own file, which lists every app Kustomization
 * file by name. With it, Flux builds exactly the files it lists (fluxcd/pkg kustomize v1.44.0
 * findOrGenerateKustomization uses an existing file and scans nothing), so a listing of the bucket taken while
 * Kustomization files are being deleted makes the index's build fail ("no such file"), before it applies or prunes
 * anything. The publishers write it before every other file of a publish and delete it after every other
 * (publish-plan.ts publishOrder, publish.ts slotSteps). An output with no folder has none: the marker alone is the
 * empty app set, which the index then prunes (the publishers refuse that without --allow-empty and --allow-prune).
 */
export const FLUX_INDEX_FILE = `${FLUX_DIR}/kustomization.yaml`;

/** The text of flux/kustomization.yaml for these folders. */
export const fluxIndexText = (folders: string[]): string =>
  emit({
    apiVersion: "kustomize.config.k8s.io/v1beta1",
    kind: "Kustomization",
    resources: [...new Set(folders)].sort().map((folder) => kustomizationFile(folder).slice(FLUX_DIR.length + 1)),
  });

/** The files the per-app layout adds to the output for these folders: the marker, the list, and one Kustomization each. */
export function fluxFiles(folders: Iterable<string>): Map<string, string> {
  const sorted = [...new Set(folders)].sort();
  const files = new Map<string, string>([[FLUX_MARKER, MARKER_TEXT]]);
  for (const folder of sorted) files.set(kustomizationFile(folder), emit(appKustomizationObject(folder)));
  if (sorted.length) files.set(FLUX_INDEX_FILE, fluxIndexText(sorted));
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * Throws unless the flux/ files of `files` are exactly the per-app layout's for the other folders of `files`: the
 * marker, and for each folder one Kustomization `offmenu-app-<folder>` that applies `./offmenu/<folder>` with exactly
 * APP_KUSTOMIZATION_SPEC; nothing else. With the single layout, flux/ must not exist. The admission policy
 * `offmenu-index` holds the same rules in the cluster.
 */
export function checkKustomizations(files: Map<string, string>, config: Pick<PlatformConfig, "flux"> | { flux?: { layout?: FluxLayout } }): void {
  const fail = (message: string): never => {
    throw new Error(`invariant: ${FLUX_DIR}/: ${message}`);
  };
  const inFlux = [...files.keys()].filter((path) => path.startsWith(`${FLUX_DIR}/`));
  if (fluxLayout(config) === "single") {
    if (inFlux.length) fail(`the single layout writes no ${FLUX_DIR}/ folder (found ${inFlux[0]})`);
    return;
  }
  const folders = new Set(
    [...files.keys()].filter((path) => !path.startsWith(`${FLUX_DIR}/`) && path.includes("/")).map((path) => path.slice(0, path.indexOf("/"))),
  );
  const expected = fluxFiles(folders);
  for (const path of inFlux) {
    if (!expected.has(path)) fail(`${path}: not an app Kustomization of a folder of this output`);
    const text = files.get(path)!;
    if (path === FLUX_MARKER || path === FLUX_INDEX_FILE) {
      if (text !== expected.get(path)) fail(`${path}: not the generator's ${path === FLUX_MARKER ? "marker" : "list of the app Kustomizations"}`);
      continue;
    }
    let object: unknown;
    try {
      object = JSON.parse(text);
    } catch {
      fail(`${path}: not JSON`);
    }
    if (emit(object) !== expected.get(path)) fail(`${path}: not exactly the app Kustomization of its folder (name, path, spec)`);
  }
  for (const path of expected.keys()) if (!files.has(path)) fail(`${path} is missing: every folder has its Kustomization`);
  if (folders.has(FLUX_DIR)) fail(`${FLUX_DIR} is the Kustomizations' folder, never an app's`);
  for (const folder of folders) if (folder !== PLATFORM_DIR && !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(folder)) fail(`${folder}: not a folder name`);
}
