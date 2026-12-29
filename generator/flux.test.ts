// The per-app layout's flux/ folder, checkKustomizations,
// and the platform renders of both layouts (the index's policy pins what the generator writes).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import type { PlatformConfig } from "../config/load.ts";
import { render } from "../platform/render.ts";
import { appOf } from "../infra/scripts/publish-plan.ts";
import {
  APP_KUSTOMIZATION_SPEC,
  FLUX_INDEX_FILE,
  FLUX_MARKER,
  appKustomizationObject,
  checkKustomizations,
  fluxFiles,
  fluxIndexText,
  fluxOwned,
  folderOfKustomization,
  kustomizationOf,
  ownerLabelsOf,
} from "./flux.ts";
import { emit } from "./objects.ts";
import { generate, outputFiles } from "./generate.ts";
import { asUpWrites, generateLocal } from "./testdata/local/outputs.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("./platform.json") });
const LOCAL = loadConfig({ path: here("../examples/config/local.json") });
const withLayout = (config: PlatformConfig, layout: "single" | "per-app"): PlatformConfig => ({ ...structuredClone(config), flux: { layout } });

test("the loaded layouts: today's file is per-app, like the local template; acme's is single (the default)", () => {
  assert.equal(TODAY.flux.layout, "per-app");
  assert.equal(loadConfig({ path: here("../examples/config/acme.json") }).flux.layout, "single");
  assert.equal(LOCAL.flux.layout, "per-app");
});

test("the per-app layout adds flux/: the marker and one Kustomization per folder, apps and slots and platform alike", () => {
  const result = generateLocal();
  const folders = new Set([...result.files.keys()].map((p) => p.split("/")[0]));
  assert.deepEqual([...result.flux.keys()], [FLUX_MARKER, ...[...folders].sort().map((f) => `flux/kustomization-${f}.yaml`), FLUX_INDEX_FILE]);
  // Kustomize's own file lists every app Kustomization, so Flux builds exactly those and a missing
  // one fails the build instead of being pruned.
  assert.deepEqual(JSON.parse(result.flux.get(FLUX_INDEX_FILE)!), {
    apiVersion: "kustomize.config.k8s.io/v1beta1",
    kind: "Kustomization",
    resources: [...folders].sort().map((f) => `kustomization-${f}.yaml`),
  });
  // No folder: the marker alone (the empty app set).
  assert.deepEqual([...fluxFiles([]).keys()], [FLUX_MARKER]);
  assert.equal(
    result.flux.get("flux/kustomization-notes.yaml"),
    emit({
      apiVersion: "kustomize.toolkit.fluxcd.io/v1",
      kind: "Kustomization",
      metadata: { name: "offmenu-app-notes", namespace: "flux-system" },
      spec: {
        sourceRef: { kind: "Bucket", name: "offmenu-manifests" },
        path: "./offmenu/notes",
        serviceAccountName: "offmenu-applier",
        prune: true,
        deletionPolicy: "MirrorPrune",
        wait: false,
        interval: "1m0s",
        retryInterval: "1m0s",
        timeout: "2m0s",
      },
    }),
  );
  // outputFiles: every object and flux/, sorted; the objects themselves are the same in both layouts.
  const single = generateLocal(withLayout(asUpWrites(), "single"));
  assert.equal(single.flux.size, 0);
  assert.deepEqual([...single.files], [...result.files]);
  const all = [...outputFiles(result).keys()];
  assert.deepEqual(all, [...all].sort());
});

test("the single layout writes no flux/ folder (invariant 2)", () => {
  const out = generate([], withLayout(TODAY, "single"), {});
  assert.equal(out.flux.size, 0);
  assert.equal(
    [...outputFiles(out).keys()].some((p) => p.startsWith("flux/")),
    false,
  );
});

test("checkKustomizations refuses anything but exactly one platform Kustomization per folder", () => {
  const perApp = withLayout(LOCAL, "per-app");
  const objects = new Map([
    ["notes/namespace-notes.yaml", "{}"],
    ["site/namespace-site.yaml", "{}"],
  ]);
  const good = new Map([...objects, ...fluxFiles(["notes", "site"])]);
  checkKustomizations(good, perApp);
  const variant = (path: string, change: (o: Record<string, any>) => void) => {
    const files = new Map(good);
    const object = JSON.parse(files.get(path)!);
    change(object);
    files.set(path, JSON.stringify(object));
    return files;
  };
  const refusals: [string, Map<string, string>, RegExp][] = [
    ["another folder", variant("flux/kustomization-notes.yaml", (o) => (o.spec.path = "./offmenu/site")), /not exactly the app Kustomization of its folder/],
    ["the whole bucket", variant("flux/kustomization-notes.yaml", (o) => (o.spec.path = "./offmenu")), /not exactly/],
    ["another identity", variant("flux/kustomization-notes.yaml", (o) => (o.spec.serviceAccountName = "offmenu-index")), /not exactly/],
    ["no prune", variant("flux/kustomization-notes.yaml", (o) => (o.spec.prune = false)), /not exactly/],
    ["a target namespace", variant("flux/kustomization-notes.yaml", (o) => (o.spec.targetNamespace = "kube-system")), /not exactly/],
    ["substitutions", variant("flux/kustomization-notes.yaml", (o) => (o.spec.postBuild = { substituteFrom: [{ kind: "Secret", name: "x" }] })), /not exactly/],
    ["another source", variant("flux/kustomization-notes.yaml", (o) => (o.spec.sourceRef.name = "other")), /not exactly/],
    ["another name", variant("flux/kustomization-notes.yaml", (o) => (o.metadata.name = "offmenu-apps")), /not exactly/],
    ["force", variant("flux/kustomization-notes.yaml", (o) => (o.spec.force = true)), /not exactly/],
    ["a missing one", new Map([...good].filter(([p]) => p !== "flux/kustomization-site.yaml")), /flux\/kustomization-site.yaml is missing/],
    ["one for no folder", new Map([...good, ["flux/kustomization-ghost.yaml", emit(appKustomizationObject("ghost"))]]), /not an app Kustomization of a folder/],
    ["another file", new Map([...good, ["flux/extra.yaml", "{}"]]), /not an app Kustomization of a folder/],
    ["no marker", new Map([...good].filter(([p]) => p !== FLUX_MARKER)), /flux\/.offmenu-generated is missing/],
    ["no list", new Map([...good].filter(([p]) => p !== FLUX_INDEX_FILE)), /flux\/kustomization.yaml is missing/],
    ["a list missing one", new Map([...good, [FLUX_INDEX_FILE, fluxIndexText(["notes"])]]), /not the generator's list of the app Kustomizations/],
  ];
  for (const [what, files, pattern] of refusals) assert.throws(() => checkKustomizations(files, perApp), pattern, what);
  assert.throws(() => checkKustomizations(good, withLayout(LOCAL, "single")), /the single layout writes no flux\/ folder/);
});

test("names and labels in each layout; readers accept both owners", () => {
  assert.equal(kustomizationOf(withLayout(TODAY, "single"), "notes"), "offmenu-apps");
  assert.equal(kustomizationOf(LOCAL, "notes"), "offmenu-app-notes");
  assert.deepEqual(ownerLabelsOf(LOCAL, "notes-pv1"), {
    "kustomize.toolkit.fluxcd.io/name": "offmenu-app-notes-pv1",
    "kustomize.toolkit.fluxcd.io/namespace": "flux-system",
  });
  assert.equal(folderOfKustomization("offmenu-app-platform"), "platform");
  assert.equal(folderOfKustomization("offmenu-apps"), null);
  assert.equal(folderOfKustomization("offmenu-index"), null);
  const labels = (name: string, ns = "flux-system") => ({ "kustomize.toolkit.fluxcd.io/name": name, "kustomize.toolkit.fluxcd.io/namespace": ns });
  assert.ok(fluxOwned(labels("offmenu-apps"), "notes"));
  assert.ok(fluxOwned(labels("offmenu-app-notes"), "notes"));
  assert.ok(!fluxOwned(labels("offmenu-app-site"), "notes"));
  assert.ok(!fluxOwned(labels("offmenu-apps", "other"), "notes"));
  // The publishers count flux/ as no app, like platform/.
  assert.equal(appOf("flux/kustomization-notes.yaml"), null);
  assert.equal(appOf("notes/namespace-notes.yaml"), "notes");
});

test("the index's admission policy pins exactly what the generator writes; the single render has none of it", () => {
  const perApp = render(withLayout(TODAY, "per-app"));
  const single = render(withLayout(TODAY, "single"));
  const policy = perApp.get("flux/admission/policy.yaml")!;
  const index = policy.slice(policy.indexOf("name: offmenu-index"));
  for (const [key, value] of Object.entries(APP_KUSTOMIZATION_SPEC)) {
    if (key === "sourceRef") continue;
    const text = typeof value === "string" ? `'${value}'` : String(value);
    assert.ok(index.includes(`object.spec.${key} == ${text}`), `[index-spec] pins ${key} to ${text}`);
  }
  assert.ok(index.includes("object.spec.sourceRef.kind == 'Bucket' && object.spec.sourceRef.name == 'offmenu-manifests'"));
  assert.ok(index.includes("object.spec.path == './offmenu/' + variables.folder"));
  assert.ok(index.includes("'offmenu-app-'") && index.includes("substring(12)") && "offmenu-app-".length === 12);
  // The folder rule is the applier policy's app name rule: the same reserved names, prefixes and slot range.
  const reserved = (text: string) => /- name: reservedNames\n {6}expression: >-\n([\s\S]*?\])\n/.exec(text)![1].replace(/\s+/g, " ");
  assert.equal(reserved(index), reserved(policy));
  assert.ok(index.includes("!variables.folder.matches('^(kube-|gke-|gmp-|twingate|envoy|flux|offmenu)')"));
  assert.ok(policy.includes("!variables.app.matches('^(kube-|gke-|gmp-|twingate|envoy|flux|offmenu)')"));
  assert.ok(perApp.get("flux/applier.yaml")!.includes("resourceNames: [offmenu-applier, offmenu-index]"));
  assert.ok(perApp.get("flux/sync.yaml")!.includes("name: offmenu-index") && !perApp.get("flux/sync.yaml")!.includes("name: offmenu-apps"));
  for (const path of ["flux/admission/policy.yaml", "flux/applier.yaml", "flux/sync.yaml"]) assert.ok(!single.get(path)!.includes("offmenu-index"), path);
  assert.ok(single.get("flux/sync.yaml")!.includes("name: offmenu-apps"));
  // The sleep controller's and the backup job's policies accept either owner of a namespace in the per-app render.
  for (const path of ["sleep/admission.yaml", "services/backup/admission.yaml"]) {
    assert.ok(perApp.get(path)!.includes("['offmenu-apps', 'offmenu-app-' + namespaceObject.metadata.name]"), path);
    assert.ok(single.get(path)!.includes("orValue('') == 'offmenu-apps'"), path);
  }
  // Every other rendered file is the same in both layouts.
  const differ = [...single.keys()].filter((path) => single.get(path) !== perApp.get(path)).sort();
  assert.deepEqual(differ, ["flux/admission/policy.yaml", "flux/applier.yaml", "flux/sync.yaml", "services/backup/admission.yaml", "sleep/admission.yaml"]);
});

test("the checked-in renders are today's layout byte for byte", () => {
  for (const [path, text] of render(TODAY)) assert.equal(readFileSync(here(`../platform/${path}`), "utf8"), text, path);
});
