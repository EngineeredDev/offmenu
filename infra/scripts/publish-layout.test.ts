// The publishers and Flux's layout. A publish that changes the layout (flux/
// appears or goes while apps exist), or that removes an app Kustomization's file while its folder stays, is refused
// without --allow-layout-change; and flux/kustomization.yaml is written first and deleted last, so a listing taken in the
// middle of a publish makes the index's build fail instead of pruning.
import assert from "node:assert/strict";
import { test } from "vitest";

import { FLUX_INDEX_FILE, FLUX_MARKER, fluxFiles } from "../../generator/flux.ts";
import { MARKER, MARKER_TEXT } from "../../generator/objects.ts";
import { effectiveLocal, md5, planPublish, publishOrder } from "./publish-plan.ts";
import { slotSteps } from "./publish.ts";

const app = (name: string): [string, string][] => [
  [`${name}/namespace-${name}.yaml`, `{"kind":"Namespace","name":"${name}"}\n`],
  [`${name}/deployment-${name}.yaml`, `{"kind":"Deployment","name":"${name}"}\n`],
];
const single = (...apps: string[]) => new Map<string, string>([[MARKER, MARKER_TEXT], ...apps.flatMap(app)]);
const perApp = (...apps: string[]) => new Map<string, string>([...single(...apps), ...fluxFiles(apps)]);
const remoteOf = (map: Map<string, string>) => [...map].map(([path, content]) => ({ name: `offmenu/${path}`, md5_hash: md5(content) }));
const LAYOUT = /changes Flux's layout/;

test("per-app to single without the flag is refused: flux/ would go while app Kustomizations run", () => {
  const plan = planPublish({ local: single("notes", "site"), remote: remoteOf(perApp("notes", "site")), prefix: "offmenu" });
  assert.match(plan.refusals.join("\n"), LAYOUT);
  assert.match(plan.refusals.join("\n"), /the bucket is per-app, this output single/);
  assert.deepEqual(plan.appsRemoved, []);
  assert.deepEqual(plan.removed, [...fluxFiles(["notes", "site"]).keys()].sort());
  const allowed = planPublish({ local: single("notes", "site"), remote: remoteOf(perApp("notes", "site")), prefix: "offmenu", allowLayoutChange: true });
  assert.deepEqual(allowed.refusals, []);
});

test("single to per-app without the flag is refused too; with it the publish only adds flux/ files", () => {
  const plan = planPublish({ local: perApp("notes", "site"), remote: remoteOf(single("notes", "site")), prefix: "offmenu" });
  assert.match(plan.refusals.join("\n"), /the bucket is single, this output per-app/);
  const allowed = planPublish({ local: perApp("notes", "site"), remote: remoteOf(single("notes", "site")), prefix: "offmenu", allowLayoutChange: true });
  assert.deepEqual(allowed.refusals, []);
  assert.ok(allowed.added.length > 0 && allowed.added.every((path) => path.startsWith("flux/")), allowed.added.join(", "));
  assert.deepEqual([allowed.changed, allowed.removed, allowed.appsAdded, allowed.appsChanged, allowed.appsRemoved], [[], [], [], [], []]);
});

test("a new installation's first publish (no app in the bucket yet) needs no flag in either layout", () => {
  assert.deepEqual(
    planPublish({
      local: perApp("notes"),
      remote: remoteOf(
        new Map([
          [MARKER, MARKER_TEXT],
          [FLUX_MARKER, MARKER_TEXT],
        ]),
      ),
      prefix: "offmenu",
    }).refusals,
    [],
  );
  assert.deepEqual(planPublish({ local: perApp("notes"), remote: [], prefix: "offmenu" }).refusals, []);
});

test("an app Kustomization's file going while its folder stays is refused; an app removed whole stays under --allow-prune", () => {
  const bucket = perApp("notes", "site");
  const broken = new Map(perApp("notes", "site"));
  broken.delete("flux/kustomization-site.yaml");
  const plan = planPublish({ local: broken, remote: remoteOf(bucket), prefix: "offmenu" });
  assert.match(plan.refusals.join("\n"), /the Kustomization file of site would go while the folder stays/);
  const removal = planPublish({ local: perApp("notes"), remote: remoteOf(bucket), prefix: "offmenu" });
  assert.deepEqual(removal.appsRemoved, ["site"]);
  assert.match(removal.refusals.join("\n"), /would be removed .*--allow-prune/);
  assert.doesNotMatch(removal.refusals.join("\n"), /Kustomization file|layout/);
  assert.deepEqual(planPublish({ local: perApp("notes"), remote: remoteOf(bucket), prefix: "offmenu", allowPrune: true }).refusals, []);
});

test("flux/kustomization.yaml is written before and deleted after every other file, by both publishers", () => {
  // Removing flux/ (the way back): the list goes last, so every listing before that fails the index's build.
  const away = planPublish({ local: single("notes", "site"), remote: remoteOf(perApp("notes", "site")), prefix: "offmenu", allowLayoutChange: true });
  assert.equal(publishOrder(away).deletes.at(-1), FLUX_INDEX_FILE);
  assert.ok(slotSteps(away).last.includes(FLUX_INDEX_FILE));
  assert.ok(slotSteps(away).exclude?.includes("flux/kustomization\\.yaml$"));
  // Adding an app: the list (now naming the new file) goes first; until the new file arrives the build fails.
  const added = planPublish({ local: perApp("notes", "site", "new"), remote: remoteOf(perApp("notes", "site")), prefix: "offmenu" });
  assert.equal(publishOrder(added).writes[0], FLUX_INDEX_FILE);
  assert.deepEqual(slotSteps(added).first, [FLUX_INDEX_FILE]);
  // Removing an app: the shorter list first, then the app's files and its Kustomization's file.
  const removed = planPublish({ local: perApp("notes"), remote: remoteOf(perApp("notes", "site")), prefix: "offmenu", allowPrune: true });
  assert.equal(publishOrder(removed).writes[0], FLUX_INDEX_FILE);
  assert.ok(publishOrder(removed).deletes.includes("flux/kustomization-site.yaml"));
});

// ---- a slot folder a publish leaves as it is keeps its app Kustomization ------------------------

/** A slot folder notes-pv2 in the bucket: its objects, and (per-app) its Kustomization file named in the list. */
const slot = (withNamespace: boolean): [string, string][] => [
  ...(withNamespace ? [["notes-pv2/namespace-notes-pv2.yaml", `{"kind":"Namespace","name":"notes-pv2"}\n`] as [string, string]] : []),
  ["notes-pv2/deployment-notes-pv2.yaml", `{"kind":"Deployment","name":"notes-pv2"}\n`],
];
const perAppWithSlot = (withNamespace = false) => new Map<string, string>([...single("notes"), ...slot(withNamespace), ...fluxFiles(["notes", "notes-pv2"])]);
const KEPT_FILE = "flux/kustomization-notes-pv2.yaml";

test("G1: a kept slot folder's Kustomization file is neither removed nor changed, and the list the publish writes names it", () => {
  // No preview record and no namespace file: slotDecision leaves the folder as it is ("a person removes it after checking").
  const plan = planPublish({ local: perApp("notes"), remote: remoteOf(perAppWithSlot()), prefix: "offmenu" });
  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(
    plan.previewsKept.map((k) => k.folder),
    ["notes-pv2"],
  );
  assert.match(plan.previewsKept[0].why, /its app Kustomization stays/);
  assert.ok(!plan.removed.includes(KEPT_FILE) && !plan.changed.includes(KEPT_FILE), JSON.stringify(plan));
  assert.deepEqual(plan.fluxKept, [KEPT_FILE]);
  // The list is the generator's (notes) plus the kept folder: what the bucket holds already, so nothing to write.
  assert.equal(plan.fluxWrites![FLUX_INDEX_FILE], fluxFiles(["notes", "notes-pv2"]).get(FLUX_INDEX_FILE));
  assert.ok(!plan.changed.includes(FLUX_INDEX_FILE) && !plan.removed.includes(FLUX_INDEX_FILE));
  assert.deepEqual(effectiveLocal(perApp("notes"), plan).get(FLUX_INDEX_FILE), fluxFiles(["notes", "notes-pv2"]).get(FLUX_INDEX_FILE));
  // The gcloud path: rsync leaves the kept file alone.
  assert.ok(slotSteps(plan).exclude?.includes("flux/kustomization-notes-pv2\\.yaml$"), slotSteps(plan).exclude ?? "");
  // A new app beside it: the list written first names both the new app and the kept folder.
  const added = planPublish({ local: perApp("notes", "new"), remote: remoteOf(perAppWithSlot()), prefix: "offmenu" });
  assert.equal(effectiveLocal(perApp("notes", "new"), added).get(FLUX_INDEX_FILE), fluxFiles(["new", "notes", "notes-pv2"]).get(FLUX_INDEX_FILE));
  assert.equal(publishOrder(added).writes[0], FLUX_INDEX_FILE);
  assert.ok(!added.removed.includes(KEPT_FILE));
});

test("H1: a kept slot folder's stale Kustomization file is rewritten to this release's text, not excluded, never removed; a current one is left", () => {
  const bucket = perAppWithSlot();
  bucket.set(KEPT_FILE, "kept: an older release's text\n");
  const plan = planPublish({ local: perApp("notes"), remote: remoteOf(bucket), prefix: "offmenu" });
  assert.deepEqual(plan.refusals, []);
  assert.match(plan.previewsKept[0].why, /its app Kustomization stays \(its file is rewritten to this release's text/);
  assert.equal(plan.fluxWrites![KEPT_FILE], fluxFiles(["notes-pv2"]).get(KEPT_FILE));
  assert.deepEqual(plan.changed, [KEPT_FILE]);
  assert.ok(!plan.removed.includes(KEPT_FILE));
  assert.equal(plan.fluxKept, undefined);
  assert.ok(!(slotSteps(plan).exclude ?? "").includes("kustomization-notes-pv2"), "uploaded, so not excluded from the rsync");
  // The same bucket after that publish: nothing to do.
  bucket.set(KEPT_FILE, fluxFiles(["notes-pv2"]).get(KEPT_FILE)!);
  const after = planPublish({ local: perApp("notes"), remote: remoteOf(bucket), prefix: "offmenu" });
  assert.ok(after.unchanged, JSON.stringify(after));
  assert.deepEqual(after.fluxKept, [KEPT_FILE]);
});

test("G1: a kept slot folder whose Kustomization file is already missing is not given one (left as it is) and the list does not name it", () => {
  const bucket = perAppWithSlot();
  bucket.delete(KEPT_FILE);
  bucket.set(FLUX_INDEX_FILE, fluxFiles(["notes"]).get(FLUX_INDEX_FILE)!);
  const plan = planPublish({ local: perApp("notes"), remote: remoteOf(bucket), prefix: "offmenu" });
  assert.deepEqual(plan.refusals, []);
  assert.match(plan.previewsKept[0].why, /its app Kustomization's file is not in the bucket, so no Kustomization applies it/);
  assert.equal(plan.fluxWrites, undefined);
  assert.equal(plan.fluxKept, undefined);
  assert.ok(plan.unchanged, JSON.stringify(plan));
});

test("G1: a slot folder slotDecision prunes loses its Kustomization file and list entry: the shorter list first, the namespace file last", () => {
  const previews = { records: [], namespaces: { "notes-pv2": "notes" } };
  const plan = planPublish({ local: perApp("notes"), remote: remoteOf(perAppWithSlot(true)), prefix: "offmenu", previews });
  assert.deepEqual(plan.previewsRemoved, ["notes-pv2"]);
  assert.deepEqual(plan.refusals, []);
  assert.ok(plan.removed.includes(KEPT_FILE));
  assert.equal(plan.fluxWrites, undefined);
  const order = publishOrder(plan);
  assert.equal(order.writes[0], FLUX_INDEX_FILE);
  assert.equal(order.deletes.at(-1), "notes-pv2/namespace-notes-pv2.yaml");
});

test("G1: on the move to per-app (--allow-layout-change) a kept slot folder gets its Kustomization; on the way back its file goes with the rest", () => {
  const singleBucket = new Map([...single("notes"), ...slot(false)]);
  const toPerApp = planPublish({ local: perApp("notes"), remote: remoteOf(singleBucket), prefix: "offmenu", allowLayoutChange: true });
  assert.deepEqual(toPerApp.refusals, []);
  assert.equal(toPerApp.fluxWrites![KEPT_FILE], fluxFiles(["notes-pv2"]).get(KEPT_FILE));
  assert.equal(toPerApp.fluxWrites![FLUX_INDEX_FILE], fluxFiles(["notes", "notes-pv2"]).get(FLUX_INDEX_FILE));
  assert.ok(toPerApp.added.includes(KEPT_FILE) && toPerApp.added.includes(FLUX_INDEX_FILE));
  assert.match(toPerApp.previewsKept[0].why, /it gets its app Kustomization/);
  const toSingle = planPublish({ local: single("notes"), remote: remoteOf(perAppWithSlot()), prefix: "offmenu", allowLayoutChange: true });
  assert.deepEqual(toSingle.refusals, []);
  assert.ok(toSingle.removed.includes(KEPT_FILE), "the kept folder's Kustomization file goes with flux/");
  assert.equal(publishOrder(toSingle).deletes.at(-1), FLUX_INDEX_FILE);
  assert.equal(toSingle.fluxKept, undefined);
  // The folder's own files stay in both directions.
  for (const plan of [toPerApp, toSingle]) assert.ok(!plan.removed.some((path) => path.startsWith("notes-pv2/")));
});

// ---- a bucket that holds kept slot folders and no app ---------------------------------------------

/** A bucket with the slot folder notes-pv2 only (no app): per-app (its Kustomization file named in the list) or single. */
const slotOnly = (perAppBucket: boolean) => new Map<string, string>([[MARKER, MARKER_TEXT], ...slot(false), ...(perAppBucket ? fluxFiles(["notes-pv2"]) : [])]);
const LAYOUT_CHANGE = /changes Flux's layout/;

test("H3: per-app bucket with kept slot folders only, published as single without the flag: refused (its Kustomization file would go while the folder stays)", () => {
  const plan = planPublish({ local: single("other"), remote: remoteOf(slotOnly(true)), prefix: "offmenu" });
  assert.deepEqual(
    plan.previewsKept.map((k) => k.folder),
    ["notes-pv2"],
  );
  assert.match(plan.refusals.join("\n"), /the Kustomization file of notes-pv2 would go while the folder stays/);
  assert.match(plan.refusals.join("\n"), LAYOUT_CHANGE);
  // With the flag (the way back, after back-hold): the file goes with flux/, the list last.
  const allowed = planPublish({ local: single("other"), remote: remoteOf(slotOnly(true)), prefix: "offmenu", allowLayoutChange: true });
  assert.deepEqual(allowed.refusals, []);
  assert.ok(allowed.removed.includes(KEPT_FILE));
});

test("H3: single bucket with kept slot folders only, published as per-app without the flag: refused; with it the slot gets its Kustomization", () => {
  const plan = planPublish({ local: perApp("other"), remote: remoteOf(slotOnly(false)), prefix: "offmenu" });
  assert.match(plan.refusals.join("\n"), /the bucket is single, this output per-app/);
  const allowed = planPublish({ local: perApp("other"), remote: remoteOf(slotOnly(false)), prefix: "offmenu", allowLayoutChange: true });
  assert.deepEqual(allowed.refusals, []);
  assert.equal(allowed.fluxWrites![KEPT_FILE], fluxFiles(["notes-pv2"]).get(KEPT_FILE));
  // A bucket with nothing in it still needs no flag (a new installation).
  assert.deepEqual(planPublish({ local: perApp("other"), remote: remoteOf(new Map([[MARKER, MARKER_TEXT]])), prefix: "offmenu" }).refusals, []);
});
