// The stages of migrate.ts against a fake cluster that plays Flux's part (the index creates one app
// Kustomization per folder, each takes over its objects' owner labels). The rehearsal in kind is
// platform/flux/test/per-app-rehearsal.sh; these tests hold each stage's checks.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { folderOf, handOverProblems, main, parseEntry, readCluster, runStage } from "./migrate.ts";
import type { Kustomization, Options } from "./migrate.ts";
import type { Kubectl } from "../../../../reaper/cluster.ts";

const REV = `sha256:${"a".repeat(64)}`;
const KEYS = { maintenance: "offmenu.dev/maintenance", hold: "offmenu.dev/flux-move" };
const NAME = "kustomize.toolkit.fluxcd.io/name";
const NS = "kustomize.toolkit.fluxcd.io/namespace";

interface FakeObject {
  kind: string;
  apiVersion: string;
  metadata: { name: string; namespace?: string; uid: string; labels: Record<string, string> };
  spec?: { resourceRef?: { name: string } };
}

interface World {
  kustomizations: Map<string, Kustomization>;
  objects: FakeObject[];
  prerequisites: boolean;
  /** The index was applied; the next read plays Flux. */
  indexApplied: boolean;
  /** Patches the fake ignores, by Kustomization name (a patch that does not take). */
  ignorePatches?: Set<string>;
  /** Objects that are not in the bucket: Flux's play neither lists nor relabels them. */
  outside?: Set<FakeObject>;
  /** Objects Flux's play keeps in offmenu-apps's inventory but does not relabel. */
  noRelabel?: Set<FakeObject>;
  /** Runs after a patch the fake applied, with the Kustomization's name (a change racing the tool). */
  afterPatch?: (name: string) => void;
  calls: string[];
}

const id = (o: FakeObject) => `${o.metadata.namespace ?? ""}_${o.metadata.name}_${o.apiVersion.includes("/") ? o.apiVersion.split("/")[0] : ""}_${o.kind}`;
const object = (kind: string, apiVersion: string, name: string, namespace: string | undefined, owner: string, extra: Partial<FakeObject> = {}): FakeObject => ({
  kind,
  apiVersion,
  metadata: { name, namespace, uid: `uid-${kind}-${namespace ?? ""}-${name}`, labels: { [NAME]: owner, [NS]: "flux-system" } },
  ...extra,
});

function kustomization(name: string, entries: FakeObject[], spec: Kustomization["spec"] = {}): Kustomization {
  return {
    metadata: { name, labels: name.startsWith("offmenu-app-") ? { [NAME]: "offmenu-index", [NS]: "flux-system" } : {} },
    spec: { prune: true, deletionPolicy: name === "offmenu-apps" || name === "offmenu-index" ? "Orphan" : "MirrorPrune", ...spec },
    status: {
      conditions: [{ type: "Ready", status: "True", reason: "ReconciliationSucceeded", message: `Applied revision: ${REV}` }],
      lastAppliedRevision: REV,
      inventory: { entries: entries.map((o) => ({ id: id(o), v: "v1" })) },
    },
  };
}

/** Two apps (notes with a volume, site) and one wildcard grant, all applied by offmenu-apps. */
function singleWorld(): World {
  const objects = [
    object("Namespace", "v1", "notes", undefined, "offmenu-apps"),
    object("Deployment", "apps/v1", "notes", "notes", "offmenu-apps"),
    object("PersistentVolumeClaim", "v1", "data", "notes", "offmenu-apps"),
    object("Namespace", "v1", "site", undefined, "offmenu-apps"),
    object("Deployment", "apps/v1", "site", "site", "offmenu-apps"),
    object("TwingateResourceAccess", "twingate.com/v1beta", "wildcard-group-team-1234abcd", "twingate-gateway", "offmenu-apps", {
      spec: { resourceRef: { name: "offmenu-wildcard" } },
    }),
  ];
  return {
    kustomizations: new Map([["offmenu-apps", kustomization("offmenu-apps", objects)]]),
    objects,
    prerequisites: true,
    indexApplied: false,
    calls: [],
  };
}

const ok = (stdout: string) => ({ stdout, stderr: "", code: 0 });
const notFound = (what: string) => ({ stdout: "", stderr: `Error from server (NotFound): ${what} not found`, code: 1 });

/** Plays Flux after the index is applied: one app Kustomization per folder of offmenu-apps's inventory, labels moved. */
function playFlux(world: World) {
  if (!world.indexApplied || world.kustomizations.has("offmenu-index")) return;
  world.kustomizations.set("offmenu-index", kustomization("offmenu-index", []));
  const legacy = world.kustomizations.get("offmenu-apps")!;
  const byFolder = new Map<string, FakeObject[]>();
  for (const e of legacy.status!.inventory!.entries!) {
    const o = world.objects.find((x) => id(x) === e.id);
    if (!o) continue;
    const folder = folderOf(parseEntry(e.id), { uid: "", labels: {}, resourceRef: o.spec?.resourceRef?.name ?? null });
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), o]);
  }
  for (const [folder, list] of byFolder) {
    world.kustomizations.set(`offmenu-app-${folder}`, kustomization(`offmenu-app-${folder}`, list));
    for (const o of list) o.metadata.labels[NAME] = `offmenu-app-${folder}`;
  }
}

/** Plays Flux for the way back: offmenu-apps (resumed) takes every object back. */
function playLegacy(world: World) {
  const legacy = world.kustomizations.get("offmenu-apps");
  if (!legacy || legacy.spec.suspend || ![...world.kustomizations.keys()].some((k) => k.startsWith("offmenu-app-"))) return;
  const inBucket = world.objects.filter((o) => !world.outside?.has(o));
  legacy.status!.inventory = { entries: inBucket.map((o) => ({ id: id(o), v: "v1" })) };
  legacy.status!.lastAppliedRevision = REV;
  legacy.status!.conditions = [{ type: "Ready", status: "True", reason: "ReconciliationSucceeded", message: "" }];
  for (const o of inBucket) if (!world.noRelabel?.has(o)) o.metadata.labels[NAME] = "offmenu-apps";
}

function fakeKubectl(world: World): Kubectl {
  return async (args, options) => {
    world.calls.push(args.join(" "));
    const a = args.join(" ");
    if (a === "-n flux-system get kustomizations.kustomize.toolkit.fluxcd.io -o json") {
      playFlux(world);
      playLegacy(world);
      return ok(JSON.stringify({ items: [...world.kustomizations.values()] }));
    }
    if (a.startsWith("-n flux-system get buckets.source.toolkit.fluxcd.io offmenu-manifests")) return ok(REV);
    if (args[0] === "get" && args.includes("--all-namespaces")) {
      // A type as kubectl takes it: <kind or plural>[.<group>].
      const [resource, ...group] = args[1].split(".");
      const items = world.objects.filter((o) => {
        const kind = o.kind.toLowerCase();
        const ownGroup = o.apiVersion.includes("/") ? o.apiVersion.split("/")[0] : "";
        return group.join(".") === ownGroup && [kind, `${kind}s`, `${kind}es`].includes(resource);
      });
      return ok(JSON.stringify({ items }));
    }
    if (args[0] === "label") {
      assert.ok(args.includes("--field-manager=offmenu-migrate"));
      const ns = args.includes("-n") ? args[args.indexOf("-n") + 1] : undefined;
      const o = world.objects.find((x) => x.metadata.name === args[2] && x.metadata.namespace === ns);
      if (!o) return notFound(args[2]);
      const [key, value] = args.find((x) => x.startsWith(`${NAME}=`))!.split("=");
      o.metadata.labels[key] = value;
      return ok("labeled");
    }
    if (a.endsWith("-o name")) return world.prerequisites ? ok("x") : notFound(a);
    if (a.startsWith("get validatingadmissionpolicy offmenu-applier"))
      return ok(world.prerequisites ? "domain registry owner owners oldOwned" : "domain registry oldOwned");
    if (a.startsWith("-n flux-system get role kustomize-controller-impersonate-applier"))
      return ok(world.prerequisites ? "offmenu-applier offmenu-index" : "offmenu-applier");
    if (args[0] === "apply" && args.includes("--dry-run=client")) return ok(options!.input as string);
    if (args[0] === "apply" && args[1] === "-f" && args[2] === "-") {
      const k = JSON.parse(options!.input as string);
      assert.equal(k.kind, "Kustomization", "only the Kustomization document is applied");
      if (k.metadata.name === "offmenu-index") world.indexApplied = true;
      else world.kustomizations.set(k.metadata.name, { ...kustomization(k.metadata.name, []), spec: k.spec });
      return ok("applied");
    }
    if (args[2] === "patch") {
      const k = world.kustomizations.get(args[4]);
      if (!k) return notFound(args[4]);
      assert.equal(args[5], "--field-manager=offmenu-migrate");
      if (world.ignorePatches?.has(args[4])) return ok("patched (ignored)");
      const patch = JSON.parse(args[8]) as { spec: Record<string, unknown>; metadata?: { annotations?: Record<string, string | null> } };
      for (const [key, value] of Object.entries(patch.spec)) {
        if (value === null) delete (k.spec as Record<string, unknown>)[key];
        else (k.spec as Record<string, unknown>)[key] = value;
      }
      for (const [key, value] of Object.entries(patch.metadata?.annotations ?? {})) {
        k.metadata.annotations ??= {};
        if (value === null) delete k.metadata.annotations[key];
        else k.metadata.annotations[key] = value;
      }
      world.afterPatch?.(args[4]);
      return ok("patched");
    }
    if (args[2] === "delete") {
      world.kustomizations.delete(args[4]);
      if (args[4] === "offmenu-index") world.indexApplied = false;
      return ok("deleted");
    }
    throw new Error(`fake kubectl: unexpected ${a}`);
  };
}

const options = (apply: boolean, sync?: string): Options & { lines: string[] } => {
  const lines: string[] = [];
  return { apply, keys: KEYS, sync, timeoutSeconds: 30, pollMs: 1, print: (l) => lines.push(l), sleep: async () => {}, lines };
};

const syncFile = (names: string[]) => {
  const file = join(mkdtempSync(join(tmpdir(), "migrate-")), "sync.yaml");
  writeFileSync(
    file,
    JSON.stringify({
      kind: "List",
      items: names.map((n) =>
        n === "Bucket"
          ? { kind: "Bucket", metadata: { name: "offmenu-manifests" } }
          : { kind: "Kustomization", metadata: { name: n }, spec: { path: "./offmenu", prune: true } },
      ),
    }),
  );
  return file;
};

const changes = (world: World) => world.calls.filter((c) => / (patch|delete) |^apply -f/.test(c));

test("an inventory entry: namespace, name, group and kind; anything else is refused", () => {
  assert.deepEqual(parseEntry("notes_notes_apps_Deployment"), {
    id: "notes_notes_apps_Deployment",
    namespace: "notes",
    name: "notes",
    group: "apps",
    kind: "Deployment",
  });
  assert.deepEqual(parseEntry("_notes__Namespace"), { id: "_notes__Namespace", namespace: "", name: "notes", group: "", kind: "Namespace" });
  assert.throws(() => parseEntry("notes_notes_apps"), /is not <namespace>_<name>_<group>_<kind>/);
});

test("the folder of an object: a Namespace's name, a Twingate app object's app, a wildcard grant's platform, else its namespace", () => {
  assert.equal(folderOf(parseEntry("_notes__Namespace"), undefined), "notes");
  assert.equal(folderOf(parseEntry("notes_data__PersistentVolumeClaim"), undefined), "notes");
  assert.equal(folderOf(parseEntry("twingate-gateway_app-notes_twingate.com_TwingateResource"), undefined), "notes");
  const live = (resourceRef: string) => ({ uid: "u", labels: {}, resourceRef });
  assert.equal(folderOf(parseEntry("twingate-gateway_app-notes-group-x_twingate.com_TwingateResourceAccess"), live("app-notes")), "notes");
  assert.equal(folderOf(parseEntry("twingate-gateway_wildcard-group-x_twingate.com_TwingateResourceAccess"), live("offmenu-wildcard")), "platform");
});

test("check: the plan, one app Kustomization per folder; a missing prerequisite stops it", async () => {
  const world = singleWorld();
  const result = await runStage("check", fakeKubectl(world), options(false));
  assert.ok(result.ok, result.lines.join("\n"));
  assert.ok(result.lines.includes("6 of 6 objects of offmenu-apps's inventory carry its labels"));
  assert.ok(result.lines.includes("plan: 3 app Kustomizations take over 6 objects"));
  assert.ok(result.lines.includes("  offmenu-app-notes: 3 objects"));
  assert.ok(result.lines.includes("  offmenu-app-platform: 1 objects"));
  assert.deepEqual(changes(world), []);
  world.prerequisites = false;
  const refused = await runStage("check", fakeKubectl(world), options(false));
  assert.equal(refused.ok, false);
  assert.ok(refused.lines.some((l) => l.includes("ServiceAccount flux-system/offmenu-index does not exist")));
  assert.ok(refused.lines.some((l) => l.includes("is not the per-app render")));
});

test("hold: a dry run prints the one patch and changes nothing; --apply suspends offmenu-apps with prune false", async () => {
  const world = singleWorld();
  const dry = options(false);
  assert.ok((await runStage("hold", fakeKubectl(world), dry)).ok);
  assert.ok(
    dry.lines.some((l) =>
      l.startsWith(
        "would run: kubectl -n flux-system patch kustomizations.kustomize.toolkit.fluxcd.io offmenu-apps --field-manager=offmenu-migrate --type=merge -p",
      ),
    ),
  );
  assert.deepEqual(changes(world), []);
  assert.ok((await runStage("hold", fakeKubectl(world), options(true))).ok);
  assert.deepEqual(world.kustomizations.get("offmenu-apps")!.spec, { prune: false, deletionPolicy: "Orphan", suspend: true });
});

test("hold refuses a offmenu-apps that has not applied the Bucket's revision, or without the per-app platform files", async () => {
  const world = singleWorld();
  world.kustomizations.get("offmenu-apps")!.status!.lastAppliedRevision = `sha256:${"b".repeat(64)}`;
  const stale = await runStage("hold", fakeKubectl(world), options(true));
  assert.equal(stale.ok, false);
  assert.match(stale.lines.join("\n"), /offmenu-apps: applied sha256:b+, the Bucket has sha256:a+/);
  const missing = singleWorld();
  missing.prerequisites = false;
  assert.equal((await runStage("hold", fakeKubectl(missing), options(true))).ok, false);
  assert.deepEqual(changes(world), []);
  assert.deepEqual(changes(missing), []);
});

test("adopt refuses before hold, and a sync file that is not the per-app render", async () => {
  const world = singleWorld();
  const notHeld = await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-index"])));
  assert.match(notHeld.lines.join("\n"), /not held by this tool \(suspended, prune false, marked hold\): run hold first/);
  await runStage("hold", fakeKubectl(world), options(true));
  const wrong = await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  assert.match(wrong.lines.join("\n"), /not exactly the Bucket and offmenu-index: is it the per-app render\?/);
  assert.equal(world.indexApplied, false);
});

test("the move: hold, adopt, finish; every object moves, offmenu-apps goes, no uid changes", async () => {
  const world = singleWorld();
  const uids = world.objects.map((o) => o.metadata.uid);
  assert.ok((await runStage("hold", fakeKubectl(world), options(true))).ok);
  const adopt = options(true, syncFile(["Bucket", "offmenu-index"]));
  const adopted = await runStage("adopt", fakeKubectl(world), adopt);
  assert.ok(adopted.ok, adopted.lines.join("\n"));
  assert.ok(adopt.lines.includes("hand-over complete: 6 of 6 objects in their app Kustomization's inventory, with its labels"));
  const finish = options(true);
  const finished = await runStage("finish", fakeKubectl(world), finish);
  assert.ok(finished.ok, finished.lines.join("\n"));
  assert.ok(finish.lines.includes("offmenu-apps deleted; 6 of 6 objects it had applied exist with the same uid"));
  assert.equal(world.kustomizations.has("offmenu-apps"), false);
  assert.deepEqual(
    world.objects.map((o) => o.metadata.uid),
    uids,
  );
  assert.deepEqual([...world.kustomizations.keys()].sort(), ["offmenu-app-notes", "offmenu-app-platform", "offmenu-app-site", "offmenu-index"]);
});

test("finish refuses while one object still carries offmenu-apps's labels: its finalizer could delete that one", async () => {
  const world = singleWorld();
  await runStage("hold", fakeKubectl(world), options(true));
  await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-index"])));
  world.objects.find((o) => o.kind === "PersistentVolumeClaim")!.metadata.labels[NAME] = "offmenu-apps";
  const refused = await runStage("finish", fakeKubectl(world), options(true));
  assert.equal(refused.ok, false);
  assert.match(refused.lines.join("\n"), /notes_data__PersistentVolumeClaim: still carries offmenu-apps's owner label/);
  assert.ok(world.kustomizations.has("offmenu-apps"));
  assert.ok(!changes(world).some((c) => c.includes(" delete ")));
});

test("handOverProblems: an object missing from its app Kustomization's inventory is one line", async () => {
  const world = singleWorld();
  await runStage("hold", fakeKubectl(world), options(true));
  await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-index"])));
  world.kustomizations.get("offmenu-app-site")!.status!.inventory = { entries: [] };
  const cluster = await readCluster(fakeKubectl(world));
  const entries = world.objects.filter((o) => o.metadata.namespace === "site" || o.metadata.name === "site").map((o) => parseEntry(id(o)));
  assert.deepEqual(
    handOverProblems(cluster, entries, (f) => `offmenu-app-${f}`),
    ["_site__Namespace: not in offmenu-app-site's inventory", "site_site_apps_Deployment: not in offmenu-app-site's inventory"],
  );
});

test("the way back: back-hold suspends the index first, back-adopt brings offmenu-apps back with prune false, back-finish deletes the rest", async () => {
  const world = singleWorld();
  await runStage("hold", fakeKubectl(world), options(true));
  await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-index"])));
  await runStage("finish", fakeKubectl(world), options(true));
  const uids = world.objects.map((o) => o.metadata.uid);
  const hold = options(true);
  const from = world.calls.length;
  assert.ok((await runStage("back-hold", fakeKubectl(world), hold)).ok);
  const patched = world.calls.slice(from).filter((c) => c.includes(" patch "));
  assert.match(patched[0], / offmenu-index /);
  assert.ok([...world.kustomizations.values()].every((k) => k.spec.suspend));
  // Before back-adopt: back-finish has nothing to finish with, and runs nothing.
  assert.equal((await runStage("back-finish", fakeKubectl(world), options(true))).ok, false);
  const adopt = options(true, syncFile(["Bucket", "offmenu-apps"]));
  const adopted = await runStage("back-adopt", fakeKubectl(world), adopt);
  assert.ok(adopted.ok, adopted.lines.join("\n"));
  assert.equal(world.kustomizations.get("offmenu-apps")!.spec.prune, false);
  assert.ok(adopt.lines.includes("hand-over complete: 6 of 6 objects in offmenu-apps's inventory, with its labels"));
  const finish = options(true);
  const finished = await runStage("back-finish", fakeKubectl(world), finish);
  assert.ok(finished.ok, finished.lines.join("\n"));
  assert.deepEqual([...world.kustomizations.keys()], ["offmenu-apps"]);
  assert.equal(world.kustomizations.get("offmenu-apps")!.spec.prune, true);
  assert.deepEqual(
    world.objects.map((o) => o.metadata.uid),
    uids,
  );
});

test("back-finish refuses while an app Kustomization runs: deleting it would garbage-collect its objects", async () => {
  const world = singleWorld();
  await runStage("hold", fakeKubectl(world), options(true));
  await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-index"])));
  await runStage("back-hold", fakeKubectl(world), options(true));
  await runStage("back-adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  delete world.kustomizations.get("offmenu-app-site")!.spec.suspend;
  const refused = await runStage("back-finish", fakeKubectl(world), options(true));
  assert.equal(refused.ok, false);
  assert.match(refused.lines.join("\n"), /not held by back-hold: offmenu-app-site/);
  assert.ok(world.kustomizations.has("offmenu-app-site"));
});

test("release backs out of hold only before adopt", async () => {
  const world = singleWorld();
  await runStage("hold", fakeKubectl(world), options(true));
  assert.ok((await runStage("release", fakeKubectl(world), options(true))).ok);
  assert.deepEqual(world.kustomizations.get("offmenu-apps")!.spec, { prune: true, deletionPolicy: "Orphan" });
  await runStage("hold", fakeKubectl(world), options(true));
  await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-index"])));
  const late = await runStage("release", fakeKubectl(world), options(true));
  assert.match(late.lines.join("\n"), /adopt ran; go back with the way back/);
});

test("the CLI: a stage name is required, and nothing runs without one", async () => {
  const lines: string[] = [];
  assert.equal(await main([], (l) => lines.push(l), fakeKubectl(singleWorld())), 2);
  assert.equal(await main(["nosuch"], (l) => lines.push(l), fakeKubectl(singleWorld())), 2);
  assert.equal(await main(["check", "--timeout", "3"], (l) => lines.push(l), fakeKubectl(singleWorld())), 2);
  assert.equal(await main(["check"], (l) => lines.push(l), fakeKubectl(singleWorld())), 0);
});

// ----

const MAINTENANCE = KEYS.maintenance;
const moved = async (world: World) => {
  await runStage("hold", fakeKubectl(world), options(true));
  await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-index"])));
};

test("F2: hold refuses while a maintenance command holds offmenu-apps; hold marks what it suspends; release removes the mark", async () => {
  const world = singleWorld();
  const legacy = world.kustomizations.get("offmenu-apps")!;
  legacy.metadata.annotations = { [MAINTENANCE]: "notes restore since 2026-12-04T10:00:00.000Z" };
  const refused = await runStage("hold", fakeKubectl(world), options(true));
  assert.match(refused.lines.join("\n"), /carries a maintenance note \(notes restore since .*\): finish or undo that first/);
  assert.equal(legacy.spec.suspend, undefined);
  delete legacy.metadata.annotations;
  assert.ok((await runStage("hold", fakeKubectl(world), options(true))).ok);
  assert.equal(legacy.metadata.annotations?.[KEYS.hold], "hold");
  assert.ok((await runStage("release", fakeKubectl(world), options(true))).ok);
  assert.equal(legacy.metadata.annotations?.[KEYS.hold], undefined);
});

test("F2: adopt refuses a offmenu-apps suspended by someone else (no mark of the move)", async () => {
  const world = singleWorld();
  Object.assign(world.kustomizations.get("offmenu-apps")!.spec, { suspend: true, prune: false });
  const refused = await runStage("adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-index"])));
  assert.match(refused.lines.join("\n"), /not held by this tool/);
  assert.equal(world.indexApplied, false);
});

test("F2: back-hold refuses while an app Kustomization is under maintenance; G3: and while one is suspended by hand", async () => {
  const world = singleWorld();
  await moved(world);
  await runStage("finish", fakeKubectl(world), options(true));
  const site = world.kustomizations.get("offmenu-app-site")!;
  site.metadata.annotations = { [MAINTENANCE]: "site restore since 2026-12-04T10:00:00.000Z" };
  site.spec.suspend = true;
  const refused = await runStage("back-hold", fakeKubectl(world), options(true));
  assert.match(refused.lines.join("\n"), /under maintenance: offmenu-app-site \(site restore since .*\): finish or undo that first/);
  assert.equal(world.kustomizations.get("offmenu-index")!.spec.suspend, undefined, "nothing was suspended");
  // The note is gone but the suspension stays, with no note: someone's own, so back-hold refuses
  // (back-release would otherwise resume it).
  delete site.metadata.annotations;
  const byHand = await runStage("back-hold", fakeKubectl(world), options(true));
  assert.match(byHand.lines.join("\n"), /suspended by hand, no note: offmenu-app-site: finish or undo that first/);
  assert.equal(world.kustomizations.get("offmenu-index")!.spec.suspend, undefined, "nothing was suspended");
  // Undone: back-hold suspends and marks every one.
  delete site.spec.suspend;
  assert.ok((await runStage("back-hold", fakeKubectl(world), options(true))).ok);
  for (const k of world.kustomizations.values()) assert.equal(k.metadata.annotations?.[KEYS.hold], "back-hold", k.metadata.name);
});

test("F2: back-adopt refuses an app Kustomization suspended without back-hold's mark", async () => {
  const world = singleWorld();
  await moved(world);
  await runStage("finish", fakeKubectl(world), options(true));
  await runStage("back-hold", fakeKubectl(world), options(true));
  delete world.kustomizations.get("offmenu-app-notes")!.metadata.annotations![KEYS.hold];
  const refused = await runStage("back-adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  assert.match(refused.lines.join("\n"), /not held by back-hold: offmenu-app-notes: run back-hold first/);
  assert.equal(world.kustomizations.has("offmenu-apps"), false);
});

test("F2: back-finish sets prune false and deletionPolicy Orphan on each Kustomization and checks them before deleting it", async () => {
  const world = singleWorld();
  await moved(world);
  await runStage("finish", fakeKubectl(world), options(true));
  await runStage("back-hold", fakeKubectl(world), options(true));
  await runStage("back-adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  // A patch that does not take: the guard reads it back and deletes nothing.
  world.ignorePatches = new Set(["offmenu-app-notes"]);
  const from = world.calls.length;
  const refused = await runStage("back-finish", fakeKubectl(world), options(true));
  assert.match(refused.lines.join("\n"), /offmenu-app-notes is not suspended with prune false and deletionPolicy Orphan after the patch: not deleted/);
  assert.ok(world.kustomizations.has("offmenu-app-notes"));
  assert.ok(!world.calls.slice(from).some((c) => c.includes(" delete ") && c.includes("offmenu-app-notes")));
  world.ignorePatches = undefined;
  const done = await runStage("back-finish", fakeKubectl(world), options(true));
  assert.ok(done.ok, done.lines.join("\n"));
  const order = world.calls.slice(from).filter((c) => / (patch|delete) .*offmenu-app-site/.test(c));
  assert.match(order.at(-2)!, /patch .*offmenu-app-site .*"deletionPolicy":"Orphan","prune":false/);
  assert.match(order.at(-1)!, /delete .*offmenu-app-site/);
});

test("F2: back-finish refuses to delete an app Kustomization whose object carries its labels again just before the delete", async () => {
  const world = singleWorld();
  await moved(world);
  await runStage("finish", fakeKubectl(world), options(true));
  await runStage("back-hold", fakeKubectl(world), options(true));
  await runStage("back-adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  // The hand-over held when back-finish began; then site's Deployment names offmenu-app-site again (a change racing the
  // tool): the check just before site's delete sees it.
  const deployment = world.objects.find((o) => o.kind === "Deployment" && o.metadata.name === "site")!;
  world.afterPatch = (name) => {
    if (name !== "offmenu-app-site") return;
    world.noRelabel = new Set([deployment]);
    deployment.metadata.labels[NAME] = "offmenu-app-site";
  };
  const refused = await runStage("back-finish", fakeKubectl(world), options(true));
  assert.match(refused.lines.join("\n"), /offmenu-app-site is not deleted:\n {2}site_site_apps_Deployment: still carries offmenu-app-site's owner label/);
  assert.ok(world.kustomizations.has("offmenu-app-site"));
});

test("F3: finish completes after an app was removed between adopt and finish; adopt stays strict about a missing object", async () => {
  const world = singleWorld();
  await moved(world);
  // site removed in the per-app layout: its Kustomization and its objects are gone.
  world.kustomizations.delete("offmenu-app-site");
  world.objects = world.objects.filter((o) => o.metadata.name !== "site" && o.metadata.namespace !== "site");
  const finish = options(true);
  const done = await runStage("finish", fakeKubectl(world), finish);
  assert.ok(done.ok, done.lines.join("\n"));
  assert.ok(finish.lines.includes("2 of 6 objects of its inventory no longer exist (removed since adopt): nothing of them to keep"));
  assert.ok(finish.lines.includes("offmenu-apps deleted; 4 of 4 objects it had applied exist with the same uid"));
  // adopt: an object of the inventory missing is a stop.
  const strict = singleWorld();
  await runStage("hold", fakeKubectl(strict), options(true));
  strict.objects = strict.objects.filter((o) => o.kind !== "PersistentVolumeClaim");
  const refused = await runStage("adopt", fakeKubectl(strict), options(true, syncFile(["Bucket", "offmenu-index"])));
  assert.match(refused.lines.join("\n"), /notes_data__PersistentVolumeClaim: not found in the cluster/);
});

test("F4: a namespace kept from a removal in the per-app layout is listed by back-finish and relabelled by back-relabel", async () => {
  const world = singleWorld();
  await moved(world);
  await runStage("finish", fakeKubectl(world), options(true));
  // keep was removed in the per-app layout: its namespace and claim stayed (prune disabled), in no inventory.
  const ns = object("Namespace", "v1", "keep", undefined, "offmenu-app-keep");
  const claim = object("PersistentVolumeClaim", "v1", "data", "keep", "offmenu-app-keep");
  world.objects.push(ns, claim);
  world.outside = new Set([ns, claim]);
  await runStage("back-hold", fakeKubectl(world), options(true));
  await runStage("back-adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  const finish = options(true);
  assert.ok((await runStage("back-finish", fakeKubectl(world), finish)).ok, finish.lines.join("\n"));
  assert.ok(finish.lines.includes("kept from the per-app layout: namespaces keep (owner offmenu-app-keep)"));
  assert.ok(finish.lines.includes("kept from the per-app layout: persistentvolumeclaims keep/data (owner offmenu-app-keep)"));
  assert.ok(finish.lines.includes("2 object(s) still name an app Kustomization: run back-relabel before applying the single admission render"));
  const dry = options(false);
  assert.ok((await runStage("back-relabel", fakeKubectl(world), dry)).ok);
  assert.ok(dry.lines.some((l) => l.startsWith("would run: kubectl label namespaces keep kustomize.toolkit.fluxcd.io/name=offmenu-apps --overwrite")));
  assert.equal(ns.metadata.labels[NAME], "offmenu-app-keep");
  assert.ok((await runStage("back-relabel", fakeKubectl(world), options(true))).ok);
  assert.equal(ns.metadata.labels[NAME], "offmenu-apps");
  assert.equal(claim.metadata.labels[NAME], "offmenu-apps");
});

test("back-relabel refuses before back-finish", async () => {
  const world = singleWorld();
  await moved(world);
  const refused = await runStage("back-relabel", fakeKubectl(world), options(true));
  assert.equal(refused.ok, false);
});

// ----

test("G2: back-finish lists what the per-app layout kept before deleting, never lists Secrets, and a listing failure does not stop it", async () => {
  const world = singleWorld();
  await moved(world);
  await runStage("finish", fakeKubectl(world), options(true));
  await runStage("back-hold", fakeKubectl(world), options(true));
  await runStage("back-adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  const base = fakeKubectl(world);
  const seen: string[] = [];
  const events: string[] = [];
  // An operator who may not list PersistentVolumeClaims cluster-wide.
  const kubectl: Kubectl = async (args, input) => {
    if (args[0] === "get" && args.includes("--all-namespaces") && args.includes("-l")) seen.push(args[1]);
    if (args[0] === "get" && args[1] === "namespaces" && args.includes("-l")) events.push("listing");
    if (args[2] === "delete") events.push("delete");
    if (args[0] === "get" && args[1] === "persistentvolumeclaims")
      return { stdout: "", stderr: 'Error from server (Forbidden): persistentvolumeclaims is forbidden: User "x" cannot list resource', code: 1 };
    return base(args, input);
  };
  const finish = options(true);
  const done = await runStage("back-finish", kubectl, finish);
  assert.ok(done.ok, done.lines.join("\n"));
  assert.ok(
    finish.lines.some((l) =>
      /^the objects kept from the per-app layout could not be listed \(listing persistentvolumeclaims: .*forbidden.*\): run back-relabel, which lists them again$/.test(
        l,
      ),
    ),
  );
  assert.ok(finish.lines.some((l) => l.includes("app Kustomizations and the index deleted")));
  assert.ok(!seen.includes("secrets"), seen.join(", "));
  // The leftovers listing ran before the first delete.
  assert.ok(events.indexOf("listing") >= 0 && events.indexOf("listing") < events.indexOf("delete"), events.join(","));
  // A listing that succeeds (back-relabel lists again) never asks for Secrets either.
  const listed: string[] = [];
  const recording: Kubectl = async (args, input) => {
    if (args[0] === "get" && args.includes("--all-namespaces")) listed.push(args[1]);
    return base(args, input);
  };
  const relabel = await runStage("back-relabel", recording, options(false));
  assert.ok(relabel.ok, relabel.lines.join("\n"));
  assert.ok(listed.includes("persistentvolumeclaims") && listed.includes("deployments.apps"), listed.join(", "));
  assert.ok(!listed.includes("secrets"), listed.join(", "));
});

test("G4: back-relabel without --apply says would be relabelled", async () => {
  const world = singleWorld();
  await moved(world);
  await runStage("finish", fakeKubectl(world), options(true));
  const ns = object("Namespace", "v1", "keep", undefined, "offmenu-app-keep");
  world.objects.push(ns);
  world.outside = new Set([ns]);
  await runStage("back-hold", fakeKubectl(world), options(true));
  await runStage("back-adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  await runStage("back-finish", fakeKubectl(world), options(true));
  const dry = options(false);
  await runStage("back-relabel", fakeKubectl(world), dry);
  assert.ok(dry.lines.includes("1 object(s) would be relabelled for offmenu-apps"), dry.lines.join("\n"));
  const real = options(true);
  await runStage("back-relabel", fakeKubectl(world), real);
  assert.ok(real.lines.includes("1 object(s) relabelled for offmenu-apps"));
});

test("H2: back-finish without --apply prints what it would leave, or that the listing failed; a refusal after the deletes prints the kept objects too", async () => {
  const world = singleWorld();
  await moved(world);
  await runStage("finish", fakeKubectl(world), options(true));
  const ns = object("Namespace", "v1", "keep", undefined, "offmenu-app-keep");
  world.objects.push(ns);
  world.outside = new Set([ns]);
  await runStage("back-hold", fakeKubectl(world), options(true));
  await runStage("back-adopt", fakeKubectl(world), options(true, syncFile(["Bucket", "offmenu-apps"])));
  // A dry run lists, changes nothing, and says what back-finish would leave.
  const dry = options(false);
  assert.ok((await runStage("back-finish", fakeKubectl(world), dry)).ok);
  assert.ok(dry.lines.includes("would be left from the per-app layout: namespaces keep (owner offmenu-app-keep)"), dry.lines.join("\n"));
  assert.ok(dry.lines.some((l) => l.startsWith("1 object(s) would still name an app Kustomization: after back-finish, run back-relabel")));
  assert.ok(world.kustomizations.has("offmenu-index"), "a dry run deletes nothing");
  // A dry run whose listing fails says so.
  const base = fakeKubectl(world);
  const forbidden: Kubectl = async (args, input) =>
    args[0] === "get" && args[1] === "persistentvolumeclaims"
      ? { stdout: "", stderr: "Error from server (Forbidden): cannot list", code: 1 }
      : base(args, input);
  const dryFailing = options(false);
  assert.ok((await runStage("back-finish", forbidden, dryFailing)).ok);
  assert.ok(
    dryFailing.lines.some((l) =>
      /^the objects kept from the per-app layout could not be listed \(listing persistentvolumeclaims: .*\): back-finish would go on/.test(l),
    ),
    dryFailing.lines.join("\n"),
  );
  // The index's delete does not take: back-finish refuses ("still there") and still prints what was kept.
  const stuck: Kubectl = async (args, input) =>
    args[2] === "delete" && args[4] === "offmenu-index" ? { stdout: "deleted", stderr: "", code: 0 } : base(args, input);
  const refused = options(true);
  const result = await runStage("back-finish", stuck, refused);
  assert.ok(!result.ok);
  assert.ok(
    refused.lines.some((l) => l.includes("still there: offmenu-index")),
    refused.lines.join("\n"),
  );
  assert.ok(refused.lines.includes("kept from the per-app layout: namespaces keep (owner offmenu-app-keep)"), refused.lines.join("\n"));
});
