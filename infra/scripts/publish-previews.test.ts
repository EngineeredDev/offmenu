// Run: mise exec -- npx vitest run infra/scripts/publish-previews.test.ts
// What the publishers do with previews. The
// pure rules (slotDecision, planPublish, publishOrder, choosePreviews, prunedTombstones); the laptop publisher
// through the real local storage route (storage-local.ts, against an in-process emulator) and through a fake gcloud
// that runs rsync --exclude as the Google Cloud SDK does; the CI publisher against the fake JSON API.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import { MARKER } from "../../generator/cli.ts";
import { fluxFiles } from "../../generator/flux.ts";
import { previewName } from "../../generator/records.ts";
import type { PreviewRecord } from "../../generator/records.ts";
import { fakeBucket as makeFakeBucket } from "./fake-bucket.ts";
import { fakeEmulator } from "./fake-emulator.ts";
import { memoryStore } from "../../providers/storage/testdata/memory-store.ts";
import { storeRunner } from "./storage-gcloud.ts";
import { publish, slotSteps } from "./publish.ts";
import { PublishRefused, publishFromMain, stepSummary } from "./publish-ci.ts";
import type { PublishFromMainOptions } from "./publish-ci.ts";
import { choosePreviews, md5, NO_PREVIEWS, planPublish, previewOfNamespace, prunedTombstones, publishOrder, slotDecision } from "./publish-plan.ts";
import type { PreviewsRead, PreviewState } from "./publish-plan.ts";
import { readPreviewRecords } from "./reaper-records.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CONFIG = loadConfig({ path: here("../../generator/platform.json") });
// These buckets hold the single layout; the per-app cases are at the end of the file.
const SINGLE = { ...CONFIG, flux: { layout: "single" as const } };
const BUCKET = CONFIG.manifests.bucket;
const REGISTRY = CONFIG.registry;
const PREFIX_KEY = "offmenu.dev/preview-of";
const T0 = "2026-12-02T10:00:00.000Z";
const work = mkdtempSync(join(tmpdir(), "offmenu-publish-previews-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function record(app: string, number: number, slot: number, kind: "container" | "static", edit: Partial<PreviewRecord> = {}): PreviewRecord {
  return {
    v: 1,
    app,
    number,
    slot,
    kind,
    image: kind === "container" ? `${REGISTRY}/${previewName(app, slot)}@sha256:${"e".repeat(64)}` : null,
    site: kind === "static" ? `sha256:${"f".repeat(64)}` : null,
    updatedAt: T0,
    deletedAt: null,
    prunedAt: null,
    meta: { createdAt: T0, tool: "offmenu-cli/1", reason: null, source: { kind: "laptop", deployer: "jane.doe@example.org", revision: null, dirty: null } },
    ...edit,
  };
}
const tombstone = (r: PreviewRecord, deletedAt = "2026-12-02T11:00:00.000Z"): PreviewRecord => ({ ...r, deletedAt, meta: { ...r.meta, reason: "deleted" } });
const namespaceText = (folder: string, previewOf: string | null) =>
  `${JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: { name: folder, ...(previewOf ? { annotations: { [PREFIX_KEY]: previewOf } } : {}) } })}\n`;
const remoteOf = (files: Record<string, string>) => Object.entries(files).map(([name, content]) => ({ name: `offmenu/${name}`, md5_hash: md5(content) }));
const localOf = (files: Record<string, string>) => new Map([[MARKER, "m\n"], ...Object.entries(files)]);
const state = (records: PreviewState["records"] = [], namespaces: PreviewState["namespaces"] = {}): PreviewState => ({ records, namespaces });

// ---------------------------------------------------------------------------------------------
// The pure rules.

test("slotDecision: annotated for its own parent is pruned; no namespace (or one naming no parent) and a record is pruned; anything else is left", () => {
  const live = [{ app: "notes", number: 3, slot: 1 }];
  assert.equal(slotDecision("notes-pv1", true, state([], { "notes-pv1": "notes" })).prune, true, "S-E: annotated, no record at all");
  assert.equal(slotDecision("notes-pv1", true, state(live, { "notes-pv1": "notes" })).prune, true);
  assert.equal(slotDecision("notes-pv1", false, state(live)).prune, true, "no namespace file, a record for that slot");
  assert.equal(slotDecision("notes-pv1", false, state([{ app: "notes", number: 3, slot: 2 }])).prune, false, "a record for another slot");
  assert.equal(
    slotDecision("notes-pv1", false, state([{ app: "notes", number: 9, slot: null }])).prune,
    true,
    "S-E: an unreadable record counts for every slot",
  );
  assert.equal(slotDecision("notes-pv1", true, state(live, { "notes-pv1": null })).prune, true, "a namespace naming no parent, with a record");
  const noRecord = slotDecision("notes-pv1", false, state());
  assert.deepEqual(noRecord, { prune: false, why: "slot folder notes-pv1 has no preview record and no namespace file: left as it is" });
  assert.equal(slotDecision("notes-pv1", true, state([], { "notes-pv1": null })).prune, false);
  const other = slotDecision("notes-pv1", true, state(live, { "notes-pv1": "site" }));
  assert.deepEqual(other, { prune: false, why: "slot folder notes-pv1: its namespace names site, not notes: left as it is" });
  assert.equal(slotDecision("notes-pv1", true, state(live)).prune, false, "a namespace file that was not read is never pruned on a guess");
  assert.equal(slotDecision("notes-pv1", false, state([{ app: "site", number: 3, slot: 1 }])).prune, false, "another parent's record");
  assert.throws(() => slotDecision("notes", true, state()), /not a slot folder/);
});

test("previewOfNamespace reads the annotation of a Namespace and nothing else", () => {
  assert.equal(previewOfNamespace(namespaceText("notes-pv1", "notes"), CONFIG), "notes");
  assert.equal(previewOfNamespace(namespaceText("notes-pv1", null), CONFIG), null);
  assert.equal(previewOfNamespace(JSON.stringify({ kind: "ConfigMap", metadata: { annotations: { [PREFIX_KEY]: "notes" } } }), CONFIG), null);
  assert.equal(previewOfNamespace("not json", CONFIG), null);
});

const APP = { "notes/namespace-notes.yaml": "n", "notes/deployment-notes.yaml": "d", "manuals/namespace-manuals.yaml": "f" };
const SLOT = {
  "notes-pv1/namespace-notes-pv1.yaml": namespaceText("notes-pv1", "notes"),
  "notes-pv1/deployment-notes-pv1.yaml": "pd",
  "notes-pv1/service-notes-pv1.yaml": "ps",
};

test("planPublish: a live preview folder and a change to an unrelated app publish; the slot folder is never an app", () => {
  const plan = planPublish({
    local: localOf({ ...APP, ...SLOT, "manuals/namespace-manuals.yaml": "f2" }),
    remote: remoteOf({ [MARKER]: "m\n", ...APP, ...SLOT }),
    prefix: "offmenu",
    allowPrune: false,
    maxPrune: 0,
    previews: state([{ app: "notes", number: 3, slot: 1 }], { "notes-pv1": "notes" }),
  });
  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(plan.appsChanged, ["manuals"]);
  assert.deepEqual([plan.appsAdded, plan.appsRemoved, plan.previewsAdded, plan.previewsRemoved, plan.previewsKept], [[], [], [], [], []]);
});

test("planPublish: a tombstoned preview is pruned alone, without --allow-prune and outside --max-prune 0; the CI publisher's refusals stay for apps", () => {
  const plan = planPublish({
    local: localOf(APP),
    remote: remoteOf({ [MARKER]: "m\n", ...APP, ...SLOT }),
    prefix: "offmenu",
    allowPrune: false,
    maxPrune: 0,
    previews: state([{ app: "notes", number: 3, slot: 1 }], { "notes-pv1": "notes" }),
  });
  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(plan.previewsRemoved, ["notes-pv1"]);
  assert.deepEqual(plan.removed, Object.keys(SLOT).sort());
  assert.deepEqual(plan.appsRemoved, []);
  // An app's removal is still refused beside it.
  const both = planPublish({
    local: localOf({ "manuals/namespace-manuals.yaml": "f" }),
    remote: remoteOf({ [MARKER]: "m\n", ...APP, ...SLOT }),
    prefix: "offmenu",
    allowPrune: false,
    maxPrune: 0,
    previews: state([{ app: "notes", number: 3, slot: 1 }], { "notes-pv1": "notes" }),
  });
  assert.match(both.refusals.join("\n"), /1 app\(s\) would be removed[\s\S]*notes; pass --allow-prune/);
});

test("planPublish: the two half-finished states are completed or pruned only with a record, and never refuse", () => {
  // Stopped upload: a Deployment, no namespace file. A live record regenerates the folder; a tombstone prunes it.
  const stopped = { "notes-pv1/deployment-notes-pv1.yaml": "pd" };
  const regenerated = planPublish({
    local: localOf({ ...APP, ...SLOT }),
    remote: remoteOf({ [MARKER]: "m\n", ...APP, ...stopped }),
    prefix: "offmenu",
    maxPrune: 0,
    previews: state([{ app: "notes", number: 3, slot: 1 }]),
  });
  assert.deepEqual(regenerated.refusals, []);
  assert.deepEqual(regenerated.added, ["notes-pv1/namespace-notes-pv1.yaml", "notes-pv1/service-notes-pv1.yaml"]);
  assert.deepEqual(publishOrder(regenerated).writes[0], "notes-pv1/namespace-notes-pv1.yaml");
  const prunedStop = planPublish({
    local: localOf(APP),
    remote: remoteOf({ [MARKER]: "m\n", ...APP, ...stopped }),
    prefix: "offmenu",
    maxPrune: 0,
    previews: state([{ app: "notes", number: 3, slot: 1 }]),
  });
  assert.deepEqual([prunedStop.refusals, prunedStop.previewsRemoved, prunedStop.removed], [[], ["notes-pv1"], ["notes-pv1/deployment-notes-pv1.yaml"]]);
  // Stopped delete: policies and a ServiceAccount left, no namespace file. Pruned with a record.
  const leftovers = { "notes-pv1/networkpolicy-default-deny.yaml": "p", "notes-pv1/serviceaccount-default.yaml": "s" };
  const prunedDelete = planPublish({
    local: localOf(APP),
    remote: remoteOf({ [MARKER]: "m\n", ...APP, ...leftovers }),
    prefix: "offmenu",
    maxPrune: 0,
    previews: state([{ app: "notes", number: 3, slot: 1 }]),
  });
  assert.deepEqual([prunedDelete.refusals, prunedDelete.previewsRemoved], [[], ["notes-pv1"]]);
  // Without a record either half-finished folder is left as it is and reported, never a refusal.
  const noRecord = planPublish({ local: localOf(APP), remote: remoteOf({ [MARKER]: "m\n", ...APP, ...leftovers }), prefix: "offmenu", maxPrune: 0 });
  assert.deepEqual(noRecord.refusals, []);
  assert.deepEqual(noRecord.removed, []);
  assert.deepEqual(noRecord.previewsKept, [{ folder: "notes-pv1", why: "slot folder notes-pv1 has no preview record and no namespace file: left as it is" }]);
});

test("planPublish: a slot folder whose namespace names another parent is left as it is; its files are neither changed nor removed", () => {
  const foreign = { "notes-pv1/namespace-notes-pv1.yaml": namespaceText("notes-pv1", "site"), "notes-pv1/deployment-notes-pv1.yaml": "x" };
  const plan = planPublish({
    local: localOf(APP),
    remote: remoteOf({ [MARKER]: "m\n", ...APP, ...foreign }),
    prefix: "offmenu",
    maxPrune: 0,
    previews: state([{ app: "notes", number: 3, slot: 1 }], { "notes-pv1": "site" }),
  });
  assert.deepEqual([plan.refusals, plan.removed, plan.added, plan.changed, plan.unchanged], [[], [], [], [], true]);
  assert.equal(plan.previewsKept[0].folder, "notes-pv1");
});

test("the publisher never prunes a non-preview folder: a real app's folder, with or without its namespace file, under any preview state", () => {
  const states = [
    state(),
    state([{ app: "notes", number: 3, slot: 1 }]),
    state([{ app: "notes", number: 3, slot: null }], { notes: "notes", "notes-pv1": "notes" }),
    state([{ app: "manuals", number: 1, slot: 1 }], { manuals: "manuals" }),
  ];
  const folders: Record<string, string>[] = [
    { "notes/deployment-notes.yaml": "d" },
    { "notes/namespace-notes.yaml": namespaceText("notes", "notes"), "notes/deployment-notes.yaml": "d" },
    { "notes-pr-3/namespace-notes-pr-3.yaml": namespaceText("notes-pr-3", "notes") },
    { "notes-pv6/namespace-notes-pv6.yaml": namespaceText("notes-pv6", "notes") },
    { "notes-pv/namespace-notes-pv.yaml": namespaceText("notes-pv", "notes") },
  ];
  for (const previews of states) {
    for (const folder of folders) {
      const plan = planPublish({
        local: localOf({ "manuals/namespace-manuals.yaml": "f" }),
        remote: remoteOf({ [MARKER]: "m\n", ...folder }),
        prefix: "offmenu",
        maxPrune: 0,
        previews,
      });
      const dir = Object.keys(folder)[0].split("/")[0];
      assert.deepEqual(plan.previewsRemoved, [], `${dir}: not a slot folder`);
      assert.deepEqual(plan.appsRemoved, [dir]);
      assert.match(plan.refusals.join("\n"), new RegExp(`would be removed[\\s\\S]*${dir}`), `${dir}: its removal is still refused`);
    }
  }
});

test("publishOrder: a slot folder's namespace file is written first and deleted last; without slot folders the plan's own order", () => {
  const plan = {
    added: ["a/x.yaml", "notes-pv1/deployment-notes-pv1.yaml", "notes-pv1/namespace-notes-pv1.yaml", "notes-pv1/service-notes-pv1.yaml"],
    changed: ["b/y.yaml"],
    removed: ["c/z.yaml", "site-pv2/limitrange-baseline.yaml", "site-pv2/namespace-site-pv2.yaml", "site-pv2/serviceaccount-default.yaml"],
  };
  assert.deepEqual(publishOrder(plan), {
    writes: ["notes-pv1/namespace-notes-pv1.yaml", "a/x.yaml", "notes-pv1/deployment-notes-pv1.yaml", "notes-pv1/service-notes-pv1.yaml", "b/y.yaml"],
    deletes: ["c/z.yaml", "site-pv2/limitrange-baseline.yaml", "site-pv2/serviceaccount-default.yaml", "site-pv2/namespace-site-pv2.yaml"],
  });
  const apps = { added: ["a/namespace-a.yaml", "a/x.yaml"], changed: ["b/namespace-b.yaml"], removed: ["c/namespace-c.yaml", "c/z.yaml"] };
  assert.deepEqual(publishOrder(apps), { writes: [...apps.added, ...apps.changed], deletes: apps.removed });
});

const PARENT = `name: notes\ndescription: A preview parent.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  everyone: true\ndatabase: sqlite\npreviews: true\n`;
const SITE = `name: site\ndescription: A static preview parent.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: static\naccess:\n  everyone: true\npreviews: true\n`;

test("choosePreviews: live records of eligible parents only; previews off, archived, another type, a static slot without its grant are left out", async () => {
  const { validateAll } = await import("../../manifest/validate.ts");
  const dir = mkdtempSync(join(work, "apps-"));
  writeFileSync(join(dir, "notes.yaml"), PARENT);
  writeFileSync(join(dir, "site.yaml"), SITE);
  const manifests = validateAll(dir).apps.map((a) => a.manifest);
  const records = {
    "notes/3": record("notes", 3, 1, "container"),
    "notes/4": tombstone(record("notes", 4, 2, "container")),
    "site/7": record("site", 7, 1, "static"),
    "gone/1": record("gone", 1, 1, "container"),
  };
  const cloud = choosePreviews(records, manifests, {}, CONFIG);
  assert.deepEqual(Object.keys(cloud.previews), ["notes/3"]);
  assert.deepEqual(cloud.leftOut, [
    "preview gone/1 left out: gone has no valid manifest",
    "preview site/7 left out: slot folder site-pv1 has no read grant yet (the previews Terraform, preview-apps.auto.tfvars.json)",
  ]);
  assert.deepEqual(Object.keys(choosePreviews(records, manifests, {}, CONFIG, { previewSlots: ["site-pv1"] }).previews), ["notes/3", "site/7"]);
  assert.deepEqual(Object.keys(choosePreviews(records, manifests, {}, { profile: "local" }).previews), ["notes/3", "site/7"]);
  const off = manifests.map((m) => (m.name === "notes" ? { ...m, previews: undefined } : m));
  delete off[0].previews;
  assert.match(choosePreviews(records, off, {}, CONFIG).leftOut.join("\n"), /notes\/3 left out: notes does not set previews: true/);
});

test("prunedTombstones: a tombstone whose folder is gone and not left as it is, with no prunedAt yet", () => {
  const records = {
    "notes/3": tombstone(record("notes", 3, 1, "container")),
    "notes/4": tombstone(record("notes", 4, 2, "container")),
    "notes/5": { ...tombstone(record("notes", 5, 3, "container")), prunedAt: "2026-12-02T12:00:00.000Z" },
    "notes/6": record("notes", 6, 4, "container"),
    "notes/7": tombstone(record("notes", 7, 5, "container")),
  };
  assert.deepEqual(prunedTombstones(records, { previewsKept: [{ folder: "notes-pv2", why: "x" }] }, new Set(["notes-pv5"])), ["notes/3"]);
});

// ---------------------------------------------------------------------------------------------
// The laptop publisher through the real local storage route (storage-local.ts against an in-process emulator).

function appsDir(...texts: string[]) {
  const dir = mkdtempSync(join(work, "apps-"));
  for (const text of texts) writeFileSync(join(dir, `${/^name: (\S+)/.exec(text)![1]}.yaml`), text);
  return dir;
}
const NOTES_RELEASE = { image: `${REGISTRY}/notes@sha256:${"a".repeat(64)}` };
const grants = { sqliteGrants: ["notes"], staticGrants: ["site"], platformGrants: [], tier1Grants: {}, previewGrants: [] };

test("publish() through the local route: a preview's folder namespace first; a foreign slot folder survives the rsync (--exclude); a tombstone is pruned namespace last and gets prunedAt", async () => {
  const e = await fakeEmulator([BUCKET]);
  try {
    const apps = appsDir(PARENT);
    const read = async (): Promise<PreviewsRead> => readPreviewRecords(BUCKET, { gcloud: e.gcloud, config: CONFIG });
    // A hand-made slot folder of another parent's namespace: left as it is, whatever the publish does.
    e.put(BUCKET, "offmenu/other-pv2/namespace-other-pv2.yaml", namespaceText("other-pv2", "notes"));
    e.put(BUCKET, "offmenu/other-pv2/deployment-other-pv2.yaml", "{}\n");
    e.put(BUCKET, "previews/notes/3.json", JSON.stringify(record("notes", 3, 1, "container")));
    const first = await publish({
      apps,
      releases: { notes: NOTES_RELEASE },
      previews: await read(),
      gcloud: e.gcloud,
      log: () => {},
      ...grants,
      config: SINGLE,
    });
    assert.equal(first.uploaded, true);
    assert.deepEqual(first.previews.generated, ["notes-pv1"]);
    assert.deepEqual(
      first.previews.kept.map((k) => k.folder),
      ["other-pv2"],
    );
    const slotWrites = e.writes.filter((w) => w.includes("/notes-pv1/"));
    assert.equal(slotWrites[0], "+ offmenu/notes-pv1/namespace-notes-pv1.yaml", "the namespace file first");
    assert.ok(slotWrites.length > 5);
    const names = () => [...e.store.get(BUCKET)!.keys()];
    assert.ok(names().includes("offmenu/other-pv2/deployment-other-pv2.yaml"), "the excluded folder is not deleted by --delete-unmatched-destination-objects");
    assert.ok(names().includes("offmenu/other-pv2/namespace-other-pv2.yaml"));
    // Delete: tombstone, publish.
    e.put(BUCKET, "previews/notes/3.json", JSON.stringify(tombstone(record("notes", 3, 1, "container"))));
    e.writes.length = 0;
    const second = await publish({
      apps,
      releases: { notes: NOTES_RELEASE },
      previews: await read(),
      gcloud: e.gcloud,
      log: () => {},
      ...grants,
      config: SINGLE,
    });
    assert.deepEqual(second.previews.pruned, ["notes-pv1"]);
    assert.ok(!names().some((n) => n.startsWith("offmenu/notes-pv1/")), "every object of the preview is gone");
    const deletes = e.writes.filter((w) => w.startsWith("- offmenu/notes-pv1/"));
    assert.equal(deletes.at(-1), "- offmenu/notes-pv1/namespace-notes-pv1.yaml", "the namespace file last");
    assert.deepEqual(second.previews.prunedAt, ["notes/3"]);
    const stored = JSON.parse(e.store.get(BUCKET)!.get("previews/notes/3.json")!.bytes.toString("utf8"));
    assert.ok(Date.parse(stored.prunedAt) >= Date.parse(stored.deletedAt));
    assert.ok(names().includes("offmenu/other-pv2/deployment-other-pv2.yaml"), "still left as it is");
    assert.ok(
      names().some((n) => n.startsWith("offmenu/notes/")),
      "the parent stays",
    );
  } finally {
    await e.close();
  }
});

test("publish() through the local route: an unreadable record is left out and reported, never fatal, and still counts for pruning", async () => {
  const e = await fakeEmulator([BUCKET]);
  try {
    const apps = appsDir(PARENT);
    e.put(BUCKET, "previews/notes/3.json", JSON.stringify(record("notes", 3, 1, "container")));
    await publish({
      apps,
      releases: { notes: NOTES_RELEASE },
      previews: await readPreviewRecords(BUCKET, { gcloud: e.gcloud, config: CONFIG }),
      gcloud: e.gcloud,
      log: () => {},
      ...grants,
    });
    // The record becomes unreadable, and its folder's namespace file is lost half way (a stopped delete).
    e.put(BUCKET, "previews/notes/3.json", "{not json");
    e.store.get(BUCKET)!.delete("offmenu/notes-pv1/namespace-notes-pv1.yaml");
    e.put(BUCKET, "previews/notes/odd-name.json", "{}");
    const read = await readPreviewRecords(BUCKET, { gcloud: e.gcloud, config: CONFIG });
    assert.deepEqual(read.objects, [{ app: "notes", number: 3, slot: null }]);
    assert.equal(read.problems.length, 2);
    const lines: string[] = [];
    const result = await publish({ apps, releases: { notes: NOTES_RELEASE }, previews: read, gcloud: e.gcloud, log: (l) => lines.push(l), ...grants });
    assert.match(lines.join("\n"), /preview record notes\/3 left out/);
    assert.deepEqual(result.previews.pruned, ["notes-pv1"]);
    assert.ok(![...e.store.get(BUCKET)!.keys()].some((n) => n.startsWith("offmenu/notes-pv1/")));
  } finally {
    await e.close();
  }
});

test("publish() without preview records: an annotated slot folder no live record generates is pruned (no stale access); an app publish is otherwise as before", async () => {
  const e = await fakeEmulator([BUCKET]);
  try {
    const apps = appsDir(PARENT);
    e.put(BUCKET, "offmenu/notes-pv1/namespace-notes-pv1.yaml", namespaceText("notes-pv1", "notes"));
    e.put(BUCKET, "offmenu/notes-pv1/securitypolicy-notes-pv1.yaml", "{}\n");
    const result = await publish({ apps, releases: { notes: NOTES_RELEASE }, gcloud: e.gcloud, log: () => {}, ...grants });
    assert.deepEqual(result.previews.pruned, ["notes-pv1"]);
    assert.ok(![...e.store.get(BUCKET)!.keys()].some((n) => n.startsWith("offmenu/notes-pv1/")));
  } finally {
    await e.close();
  }
});

// ---------------------------------------------------------------------------------------------
// The laptop publisher with gcloud: the cp, rsync --exclude, rm sequence, against a fake that runs rsync as the
// Google Cloud SDK does. Google Cloud SDK 587.0.0, surface/storage/rsync.py (_get_list_tasks_and_cleanup_paths lists the
// source and the destination container, each with exclude_pattern_strings=args.exclude) and
// command_lib/storage/tasks/get_sorted_list_file_task.py with regex_util.Patterns (re.match of every pattern on the
// path after the container's prefix): an excluded path is in neither list, so it is never copied and
// --delete-unmatched-destination-objects never deletes it. --exclude is an ArgList: commas separate patterns.

function walk(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (at: string) => {
    for (const entry of readdirSync(at)) {
      const path = join(at, entry);
      if (statSync(path).isDirectory()) visit(path);
      else out.set(relative(dir, path), readFileSync(path, "utf8"));
    }
  };
  visit(dir);
  return out;
}

function sdkGcloud(initial: Record<string, string>) {
  const objects = new Map(Object.entries(initial));
  const calls: string[][] = [];
  const url = (name: string) => `gs://${BUCKET}/${name}`;
  const nameOf = (u: string) => u.slice(`gs://${BUCKET}/`.length);
  const fn = async (args: string[]) => {
    calls.push(args);
    const [, a, b] = args;
    if (a === "objects" && b === "list") {
      const pattern = args[3];
      const prefix = nameOf(pattern).replace(/\*\*?$/, "");
      if (pattern.endsWith("/portal/apps.json")) return { code: 1, stdout: "", stderr: "ERROR: The following URLs matched no objects or files" };
      const items = [...objects].filter(([n]) => n.startsWith(prefix)).map(([name, content]) => ({ name, md5_hash: md5(content), generation: "7" }));
      return items.length ? { code: 0, stdout: JSON.stringify(items), stderr: "" } : { code: 1, stdout: "", stderr: "ERROR: matched no objects" };
    }
    if (a === "cat") {
      const name = nameOf(args[2].split("#")[0]);
      return objects.has(name) ? { code: 0, stdout: objects.get(name)!, stderr: "" } : { code: 1, stdout: "", stderr: "ERROR: not found: 404" };
    }
    if (a === "cp") {
      objects.set(nameOf(args[3]), readFileSync(args[2], "utf8"));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (a === "rm") {
      objects.delete(nameOf(args[2]));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (a === "rsync") {
      const [source, destination] = [args[2], args[3]];
      const exclude = args.find((x) => x.startsWith("--exclude="))?.slice("--exclude=".length);
      const patterns = exclude === undefined ? [] : exclude.split(",").map((p) => new RegExp(`^(?:${p})`));
      const listed = (relativePath: string) => !patterns.some((p) => p.test(relativePath));
      const prefix = `${nameOf(destination)}/`;
      const local = new Map([...walk(source)].filter(([path]) => listed(path)));
      for (const [path, content] of local) objects.set(`${prefix}${path}`, content);
      for (const name of objects.keys())
        if (name.startsWith(prefix) && listed(name.slice(prefix.length)) && !local.has(name.slice(prefix.length))) objects.delete(name);
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { fn, calls, objects, url };
}

test("slotSteps: the namespace files of added folders first, of pruned ones last, one --exclude alternation (no comma), null without slot folders", () => {
  assert.deepEqual(slotSteps({ added: [], removed: [], previewsRemoved: [], previewsKept: [] }), { first: [], exclude: null, last: [] });
  const plan = {
    added: ["notes-pv1/namespace-notes-pv1.yaml"],
    removed: ["site-pv2/namespace-site-pv2.yaml", "a-pv4/deployment-a-pv4.yaml"],
    previewsRemoved: ["site-pv2", "a-pv4"],
    previewsKept: [{ folder: "xy-pv3", why: "" }],
  };
  assert.deepEqual(slotSteps(plan), {
    first: ["notes-pv1/namespace-notes-pv1.yaml"],
    exclude: "site-pv2/namespace-site-pv2\\.yaml$|xy-pv3/.*",
    last: ["site-pv2/namespace-site-pv2.yaml"],
  });
});

test("publish() with gcloud: cp the new namespace file, rsync with --exclude, rm the pruned namespace file last; a left folder survives; no slot folder means the rsync of before", async () => {
  const apps = appsDir(PARENT);
  const g = sdkGcloud({
    "offmenu/site-pv2/namespace-site-pv2.yaml": namespaceText("site-pv2", "site"),
    "offmenu/site-pv2/deployment-site-pv2.yaml": "{}\n",
    "offmenu/xy-pv3/namespace-xy-pv3.yaml": namespaceText("xy-pv3", "y"),
    "offmenu/xy-pv3/deployment-xy-pv3.yaml": "{}\n",
  });
  const previews: PreviewsRead = {
    records: { "notes/3": record("notes", 3, 1, "container"), "site/9": tombstone(record("site", 9, 2, "static")) },
    generations: { "notes/3": "11", "site/9": "12" },
    objects: [
      { app: "notes", number: 3, slot: 1 },
      { app: "site", number: 9, slot: 2 },
    ],
    problems: [],
  };
  const result = await publish({ apps, releases: { notes: NOTES_RELEASE }, previews, gcloud: g.fn, log: () => {}, ...grants, config: SINGLE });
  assert.deepEqual([result.previews.generated, result.previews.pruned, result.previews.kept.map((k) => k.folder)], [["notes-pv1"], ["site-pv2"], ["xy-pv3"]]);
  const steps = g.calls.filter((c) => ["cp", "rsync", "rm"].includes(c[1]) && !c.join(" ").includes("portal") && !c.join(" ").includes("previews/"));
  assert.deepEqual(
    steps.map((c) => [c[1], c.at(-1)!.startsWith("--exclude") ? c.at(-1) : c[c.length - 1].replace(`gs://${BUCKET}/`, "")]),
    [
      ["cp", "offmenu/notes-pv1/namespace-notes-pv1.yaml"],
      ["rsync", "--exclude=site-pv2/namespace-site-pv2\\.yaml$|xy-pv3/.*"],
      ["rm", "offmenu/site-pv2/namespace-site-pv2.yaml"],
    ],
  );
  assert.ok(g.objects.has("offmenu/xy-pv3/deployment-xy-pv3.yaml"), "the left folder is not deleted (excluded from both listings)");
  assert.ok(![...g.objects.keys()].some((n) => n.startsWith("offmenu/site-pv2/")), "the pruned folder is gone, its namespace file removed last");
  assert.ok(g.objects.has("offmenu/notes-pv1/deployment-notes-pv1.yaml"));
  // prunedAt is written back, generation-matched.
  assert.ok(g.calls.some((c) => c[1] === "cp" && c[3] === `gs://${BUCKET}/previews/site/9.json` && c.includes("--if-generation-match=12")));
  // Without any slot folder: the one rsync of before, with no --exclude, cp or rm.
  const plain = sdkGcloud({ "offmenu/.offmenu-generated": "marker\n" });
  await publish({
    apps: appsDir(PARENT.replace("previews: true\n", "")),
    releases: { notes: NOTES_RELEASE },
    previews: NO_PREVIEWS,
    gcloud: plain.fn,
    log: () => {},
    ...grants,
    config: SINGLE,
  });
  assert.deepEqual(
    plain.calls.filter((c) => ["cp", "rsync", "rm"].includes(c[1]) && !c.join(" ").includes("portal")).map((c) => c.slice(1, 2).concat(c.slice(4))),
    [["rsync", "--recursive", "--delete-unmatched-destination-objects", "--checksums-only"]],
  );
});

// ---------------------------------------------------------------------------------------------
// The CI publisher (publish-ci.ts) against the fake JSON API.

const TOKEN = "test-token";
const GRANTED = { sqliteApps: ["notes"], staticApps: ["manuals", "static-test"], platformReaders: ["portal"] };
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
};
function checkout(previews = true) {
  const dir = mkdtempSync(join(work, "repo-"));
  const keep = ["manuals.yaml", "notes.yaml", "static-test.yaml"];
  cpSync(here("../../apps"), join(dir, "apps"), { recursive: true, filter: (src) => !src.endsWith(".yaml") || keep.some((f) => src.endsWith(`/${f}`)) });
  if (previews) writeFileSync(join(dir, "apps/notes.yaml"), `${readFileSync(join(dir, "apps/notes.yaml"), "utf8")}previews: true\n`);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return dir;
}
async function ci(repo: string, bucket: ReturnType<typeof makeFakeBucket>, extra: Partial<PublishFromMainOptions> = {}) {
  const lines: string[] = [];
  const report = await publishFromMain({ apps: join(repo, "apps"), repo, granted: GRANTED, client: bucket.client, log: (l) => lines.push(l), ...extra });
  return { ...report, text: lines.join("\n") };
}
const releases = { "releases/notes.json": JSON.stringify({ image: `${REGISTRY}/notes@sha256:${"a".repeat(64)}` }) };
const slotObjects = (bucket: ReturnType<typeof makeFakeBucket>, folder: string) => [...bucket.objects.keys()].filter((n) => n.startsWith(`offmenu/${folder}/`));

test("publish-ci: a live preview is published, namespace first; a merge of an unrelated app publishes beside it; the slot folder is never live, held or kept", async () => {
  const repo = checkout();
  const bucket = makeFakeBucket(BUCKET, TOKEN, { ...releases, "previews/notes/3.json": JSON.stringify(record("notes", 3, 1, "container")) });
  const first = await ci(repo, bucket);
  assert.deepEqual(first.plan.previewsAdded, ["notes-pv1"]);
  const slotWrites = bucket.writes.filter((w) => w.includes("/notes-pv1/"));
  assert.equal(slotWrites[0], "+ offmenu/notes-pv1/namespace-notes-pv1.yaml");
  assert.match(stepSummary(first), /\*\*Previews:\*\*\n- added: notes-pv1/);
  // An unrelated change.
  writeFileSync(join(repo, "apps/manuals.yaml"), `${readFileSync(join(repo, "apps/manuals.yaml"), "utf8")}coOwner: jane.doe@example.org\n`);
  git(repo, "commit", "-qam", "change manuals");
  bucket.writes.length = 0;
  const second = await ci(repo, bucket);
  assert.deepEqual([second.plan.appsChanged, second.kept, second.held, second.plan.refusals], [["manuals"], [], [], []]);
  assert.deepEqual(second.plan.previewsChanged, []);
  assert.ok(slotObjects(bucket, "notes-pv1").length > 5);
});

test("publish-ci: a tombstone prunes only its preview (no --allow-prune), the namespace file last, and sets prunedAt; a removed parent's previews go too", async () => {
  const repo = checkout();
  const bucket = makeFakeBucket(BUCKET, TOKEN, { ...releases, "previews/notes/3.json": JSON.stringify(record("notes", 3, 1, "container")) });
  await ci(repo, bucket);
  bucket.objects.set("previews/notes/3.json", { bytes: Buffer.from(JSON.stringify(tombstone(record("notes", 3, 1, "container")))), generation: "5000" });
  bucket.writes.length = 0;
  const pruned = await ci(repo, bucket);
  assert.deepEqual([pruned.plan.previewsRemoved, pruned.plan.appsRemoved, pruned.plan.refusals], [["notes-pv1"], [], []]);
  const deletes = bucket.writes.filter((w) => w.startsWith("- offmenu/notes-pv1/"));
  assert.equal(deletes.at(-1), "- offmenu/notes-pv1/namespace-notes-pv1.yaml");
  assert.deepEqual(slotObjects(bucket, "notes-pv1"), []);
  assert.deepEqual(pruned.prunedAt, ["notes/3"]);
  assert.ok(JSON.parse(bucket.objects.get("previews/notes/3.json")!.bytes.toString("utf8")).prunedAt);
  // Previews off: the live record is left out and its folder pruned at once.
  const offRepo = checkout();
  const off = makeFakeBucket(BUCKET, TOKEN, { ...releases, "previews/notes/3.json": JSON.stringify(record("notes", 3, 1, "container")) });
  await ci(offRepo, off);
  writeFileSync(join(offRepo, "apps/notes.yaml"), readFileSync(join(offRepo, "apps/notes.yaml"), "utf8").replace("previews: true\n", ""));
  git(offRepo, "commit", "-qam", "previews off");
  const offReport = await ci(offRepo, off);
  assert.deepEqual(offReport.plan.previewsRemoved, ["notes-pv1"]);
  assert.match(offReport.text, /preview notes\/3 left out: notes does not set previews: true/);
  // The parent removed from apps/: it is kept from history, but its previews are pruned.
  const goneRepo = checkout();
  const gone = makeFakeBucket(BUCKET, TOKEN, { ...releases, "previews/notes/3.json": JSON.stringify(record("notes", 3, 1, "container")) });
  await ci(goneRepo, gone);
  rmSync(join(goneRepo, "apps/notes.yaml"));
  git(goneRepo, "commit", "-qam", "remove notes");
  const goneReport = await ci(goneRepo, gone);
  assert.deepEqual([goneReport.kept, goneReport.plan.previewsRemoved], [["notes"], ["notes-pv1"]]);
});

test("publish-ci: the half-finished states, a folder with no record and one naming another parent: completed, pruned or left, never a refusal", async () => {
  const repo = checkout();
  const bucket = makeFakeBucket(BUCKET, TOKEN, { ...releases, "previews/notes/3.json": JSON.stringify(record("notes", 3, 1, "container")) });
  await ci(repo, bucket);
  // Stopped upload: the namespace file is missing; the live record completes the folder.
  bucket.objects.delete("offmenu/notes-pv1/namespace-notes-pv1.yaml");
  bucket.objects.set("offmenu/static-test-pv4/networkpolicy-default-deny.yaml", { bytes: Buffer.from("{}"), generation: "6001" });
  bucket.objects.set("offmenu/manuals-pv2/namespace-manuals-pv2.yaml", { bytes: Buffer.from(namespaceText("manuals-pv2", "notes")), generation: "6002" });
  const report = await ci(repo, bucket);
  assert.deepEqual(report.plan.refusals, []);
  assert.deepEqual(report.plan.added, ["notes-pv1/namespace-notes-pv1.yaml"]);
  assert.deepEqual(
    report.plan.previewsKept.map((k) => k.folder),
    ["manuals-pv2", "static-test-pv4"],
  );
  assert.ok(bucket.objects.has("offmenu/static-test-pv4/networkpolicy-default-deny.yaml"));
  assert.ok(bucket.objects.has("offmenu/manuals-pv2/namespace-manuals-pv2.yaml"));
  assert.match(report.text, /left as it is: slot folder manuals-pv2: its namespace names notes, not manuals: left as it is/);
  assert.match(stepSummary(report), /left as it is: static-test-pv4/);
});

test("publish-ci: previews/ is read only when previews can matter; a listing failure then refuses; an unreadable record is reported and left out", async () => {
  // No manifest sets previews and no slot folder: exactly today's requests (no previews/ listing).
  const plain = makeFakeBucket(BUCKET, TOKEN, releases);
  await ci(checkout(false), plain);
  assert.ok(!plain.requests.some(({ url }) => (url.searchParams.get("prefix") ?? "").startsWith("previews/")));
  // With a parent, previews/ is listed; a failure to list it refuses the publish.
  const repo = checkout();
  const bucket = makeFakeBucket(BUCKET, TOKEN, releases);
  const failing = {
    ...bucket.client,
    list: (prefix: string) => (prefix === "previews/" ? Promise.reject(new Error("list previews/: 403 Forbidden")) : bucket.client.list(prefix)),
  };
  await assert.rejects(
    ci(repo, bucket, { client: failing }),
    (error: unknown) => error instanceof PublishRefused && /preview records could not be listed/.test((error as Error).message),
  );
  assert.deepEqual(bucket.writes, []);
  // An unreadable record: reported, left out, and the publish goes on.
  bucket.objects.set("previews/notes/3.json", { bytes: Buffer.from("{nope"), generation: "7001" });
  const report = await ci(repo, bucket);
  assert.equal(report.uploaded, true);
  assert.match(report.previewsLeftOut.join("\n"), /preview record notes\/3 left out/);
  assert.deepEqual(report.plan.previewsAdded, []);
});

test("the local route's rsync --exclude: an excluded path is neither uploaded nor deleted, on both sides; other patterns are refused", async () => {
  const e = await fakeEmulator([BUCKET]);
  try {
    const dir = mkdtempSync(join(work, "sync-"));
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "keep-pv1"));
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "keep-pv1/new.yaml"), "would be uploaded\n");
    writeFileSync(join(dir, "app/a.yaml"), "a\n");
    e.put(BUCKET, "offmenu/keep-pv1/old.yaml", "stays\n");
    e.put(BUCKET, "offmenu/gone-pv2/namespace-gone-pv2.yaml", "stays until rm\n");
    e.put(BUCKET, "offmenu/gone-pv2/other.yaml", "deleted\n");
    const args = ["storage", "rsync", dir, `gs://${BUCKET}/offmenu`, "--recursive", "--delete-unmatched-destination-objects", "--checksums-only"];
    await e.gcloud([...args, "--exclude=gone-pv2/namespace-gone-pv2\\.yaml$|keep-pv1/.*"]);
    assert.deepEqual([...e.store.get(BUCKET)!.keys()].sort(), ["offmenu/app/a.yaml", "offmenu/gone-pv2/namespace-gone-pv2.yaml", "offmenu/keep-pv1/old.yaml"]);
    const refused = await e.gcloud([...args, "--exclude=(?!x).*"], { allowFailure: true });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /--exclude patterns of letters, digits/);
  } finally {
    await e.close();
  }
});

test("slotDecision: a slot folder no live record generates is pruned; a record keeps its folder", () => {
  assert.equal(slotDecision("ab-pv1", true, { records: [], namespaces: { "ab-pv1": "ab" } }).prune, true);
  assert.equal(slotDecision("ab-pv1", false, { records: [{ app: "ab", number: 1, slot: 1 }], namespaces: {} }).prune, true);
  assert.equal(slotDecision("ab-pv1", true, { records: [{ app: "ab", number: 1, slot: 1 }], namespaces: { "ab-pv1": "cd" } }).prune, false);
  assert.equal(slotDecision("ab-pv1", false, { records: [], namespaces: {} }).prune, false);
});

test("slotSteps (N3): a slot folder regenerated after a stopped upload gets its namespace file first too, as CI's publishOrder does", () => {
  // notes-pv1 is in the bucket without its namespace file: the plan adds only that file and the folder is not new.
  const plan = planPublish({
    local: localOf({ ...APP, ...SLOT }),
    remote: remoteOf({ [MARKER]: "m\n", ...APP, "notes-pv1/deployment-notes-pv1.yaml": "pd", "notes-pv1/service-notes-pv1.yaml": "ps" }),
    prefix: "offmenu",
    maxPrune: 0,
    previews: state([{ app: "notes", number: 3, slot: 1 }]),
  });
  assert.deepEqual(plan.previewsAdded, []);
  assert.deepEqual(plan.added, ["notes-pv1/namespace-notes-pv1.yaml"]);
  assert.deepEqual(slotSteps(plan).first, ["notes-pv1/namespace-notes-pv1.yaml"]);
  assert.deepEqual(slotSteps(plan).first, publishOrder(plan).writes.slice(0, 1));
});

const denied = (status: number) => {
  const error: Error & { status?: number } = new Error(`list previews/: ${status} denied`);
  error.status = status;
  return error;
};

test("publish-ci: previews/ refused with 403 and no preview folder published: the apps publish without previews, with a warning naming the previews Terraform", async () => {
  const repo = checkout();
  const bucket = makeFakeBucket(BUCKET, TOKEN, releases);
  const client = { ...bucket.client, list: (prefix: string) => (prefix === "previews/" ? Promise.reject(denied(403)) : bucket.client.list(prefix)) };
  const report = await ci(repo, bucket, { client });
  assert.equal(report.uploaded, true);
  assert.deepEqual(report.plan.appsAdded, ["manuals", "notes", "static-test"]);
  assert.match(report.previewsWarning ?? "", /403: this identity has no grant on it until the previews Terraform/);
  assert.match(report.text, /warning: previews\/ could not be listed \(403/);
  assert.match(stepSummary(report), /\*\*Warning:\*\* previews\/ could not be listed \(403: .*the previews Terraform/);
});

test("publish-ci: a 403 with a preview folder published, or any other failure, still refuses and writes nothing", async () => {
  const repo = checkout();
  const withFolder = makeFakeBucket(BUCKET, TOKEN, { ...releases, "offmenu/notes-pv1/namespace-notes-pv1.yaml": namespaceText("notes-pv1", "notes") });
  const forbid = (b: ReturnType<typeof makeFakeBucket>, status: number) => ({
    ...b.client,
    list: (prefix: string) => (prefix === "previews/" ? Promise.reject(denied(status)) : b.client.list(prefix)),
  });
  await assert.rejects(ci(repo, withFolder, { client: forbid(withFolder, 403) }), /preview records could not be listed; nothing published/);
  assert.deepEqual(withFolder.writes, []);
  const plain = makeFakeBucket(BUCKET, TOKEN, releases);
  await assert.rejects(ci(repo, plain, { client: forbid(plain, 500) }), /preview records could not be listed; nothing published/);
  assert.deepEqual(plain.writes, []);
});

test("publish-ci (N1): a live record whose parent is held (its grant is missing) is left out; the publish goes on", async () => {
  const repo = checkout();
  const bucket = makeFakeBucket(BUCKET, TOKEN, { ...releases, "previews/notes/3.json": JSON.stringify(record("notes", 3, 1, "container")) });
  const report = await ci(repo, bucket, { granted: { ...GRANTED, sqliteApps: [] } });
  assert.deepEqual(
    report.held.map((h) => h.name),
    ["notes"],
  );
  assert.equal(report.uploaded, true);
  assert.match(report.previewsLeftOut.join("\n"), /preview notes\/3 left out: notes has no valid manifest/);
  assert.deepEqual(report.plan.previewsAdded, []);
});

test("prunedTombstones also takes a tombstone whose slot folder this publish generates for another record (a back-out's tombstone)", () => {
  const records = { "notes/7": tombstone(record("notes", 7, 1, "container")), "notes/8": record("notes", 8, 1, "container") };
  assert.deepEqual(prunedTombstones(records, { previewsKept: [] }, new Set(["notes-pv1"])), [], "without the generated map: as before");
  assert.deepEqual(prunedTombstones(records, { previewsKept: [] }, new Set(["notes-pv1"]), new Map([["notes-pv1", "notes/8"]])), ["notes/7"]);
  assert.deepEqual(prunedTombstones(records, { previewsKept: [] }, new Set(["notes-pv1"]), new Map([["notes-pv1", "notes/7"]])), []);
});

// In the per-app layout a slot folder a publish leaves as it is keeps its app
// Kustomization, through each route that uploads: publish() through the JSON API route and through gcloud (both rsync
// the output folder with --exclude), publish() with a store runner (the S3 route, mirrorToStore) and publish-ci. Its file
// is never removed, and the list uploaded names it.
// A stale file (another release's text) is rewritten to this release's text for that folder, and a
// current one is not uploaded again. These tests asserted in round 2 that a kept file with any text stayed byte for byte;
// that is no longer the decided behaviour, since the offmenu-index policy would refuse a stale Kustomization.
const PER_APP = { ...CONFIG, flux: { layout: "per-app" as const } };
const KEPT_FILE = "offmenu/flux/kustomization-xy-pv3.yaml";
const LIST_FILE = "offmenu/flux/kustomization.yaml";
const STALE_TEXT = "kept: an older release's text\n";
const currentText = (folder: string) => fluxFiles([folder]).get(`flux/kustomization-${folder}.yaml`)!;
const keptFolder = {
  "offmenu/xy-pv3/namespace-xy-pv3.yaml": namespaceText("xy-pv3", "y"),
  "offmenu/xy-pv3/deployment-xy-pv3.yaml": "{}\n",
  [KEPT_FILE]: STALE_TEXT,
};

test("G1, H1: publish() through the JSON API route (rsync of the output folder), per-app: a stale kept Kustomization file is rewritten, a current one not uploaded again, never removed; the list names it", async () => {
  const e = await fakeEmulator([BUCKET]);
  try {
    const run = () => publish({ apps: appsDir(PARENT), releases: { notes: NOTES_RELEASE }, config: PER_APP, gcloud: e.gcloud, log: () => {}, ...grants });
    await run();
    for (const [name, text] of Object.entries(keptFolder)) e.put(BUCKET, name, text);
    const second = await run();
    assert.deepEqual(
      second.previews.kept.map((k) => k.folder),
      ["xy-pv3"],
    );
    const objects = e.store.get(BUCKET)!;
    assert.equal(objects.get(KEPT_FILE)?.bytes.toString("utf8"), currentText("xy-pv3"), "rewritten to this release's text");
    assert.match(objects.get(LIST_FILE)!.bytes.toString("utf8"), /"kustomization-xy-pv3\.yaml"/);
    const before = objects.get(KEPT_FILE)!.generation;
    e.writes.length = 0;
    await run();
    assert.equal(objects.get(KEPT_FILE)?.generation, before, "a current file is not written again");
    assert.ok(!e.writes.some((w) => w.endsWith(KEPT_FILE)), e.writes.join("\n"));
  } finally {
    await e.close();
  }
});

test("G1, H1: publish() with a store runner (the S3 route, mirrorToStore), per-app: a stale kept file is rewritten, a current one not uploaded again, never removed; the list names it", async () => {
  const { store } = memoryStore([BUCKET]);
  const run = () =>
    publish({ apps: appsDir(PARENT), releases: { notes: NOTES_RELEASE }, config: PER_APP, gcloud: storeRunner(store), log: () => {}, ...grants });
  await run();
  for (const [name, text] of Object.entries(keptFolder)) await store.put(BUCKET, name, Buffer.from(text));
  const second = await run();
  assert.deepEqual(
    second.previews.kept.map((k) => k.folder),
    ["xy-pv3"],
  );
  const kept = (await store.get(BUCKET, KEPT_FILE))!;
  assert.equal(kept.body.toString("utf8"), currentText("xy-pv3"), "rewritten to this release's text");
  assert.match((await store.get(BUCKET, LIST_FILE))!.body.toString("utf8"), /"kustomization-xy-pv3\.yaml"/);
  await run();
  const again = (await store.get(BUCKET, KEPT_FILE))!;
  assert.equal(again.revision, kept.revision, "a current file is not written again");
});

test("G1, H1: publish() with gcloud, per-app: a stale kept file is uploaded with this release's text; a current one is excluded from the rsync; never removed; the list names it", async () => {
  const g = sdkGcloud({});
  const run = () => publish({ apps: appsDir(PARENT), releases: { notes: NOTES_RELEASE }, config: PER_APP, gcloud: g.fn, log: () => {}, ...grants });
  await run();
  for (const [name, text] of Object.entries(keptFolder)) g.objects.set(name, text);
  const second = await run();
  assert.deepEqual(
    second.previews.kept.map((k) => k.folder),
    ["xy-pv3"],
  );
  assert.equal(g.objects.get(KEPT_FILE), currentText("xy-pv3"), "rewritten to this release's text");
  assert.match(g.objects.get(LIST_FILE)!, /"kustomization-xy-pv3\.yaml"/);
  g.calls.length = 0;
  const third = await run();
  assert.deepEqual(third.plan.fluxKept, ["flux/kustomization-xy-pv3.yaml"]);
  assert.equal(g.objects.get(KEPT_FILE), currentText("xy-pv3"));
  assert.ok(!g.calls.some((c) => c[1] === "cp" && c.join(" ").includes("kustomization-xy-pv3")), "not uploaded again");
});

test("G1, H1: publish-ci, per-app: a stale kept file is rewritten, a current one not uploaded again, never removed; the list names it", async () => {
  const repo = checkout();
  const bucket = makeFakeBucket(BUCKET, TOKEN, releases);
  const FILE = "offmenu/flux/kustomization-manuals-pv2.yaml";
  await ci(repo, bucket, { config: PER_APP });
  bucket.objects.set("offmenu/manuals-pv2/namespace-manuals-pv2.yaml", { bytes: Buffer.from(namespaceText("manuals-pv2", "notes")), generation: "6002" });
  bucket.objects.set(FILE, { bytes: Buffer.from(STALE_TEXT), generation: "6003" });
  const report = await ci(repo, bucket, { config: PER_APP });
  assert.deepEqual(report.plan.refusals, []);
  assert.deepEqual(
    report.plan.previewsKept.map((k) => k.folder),
    ["manuals-pv2"],
  );
  assert.equal(bucket.objects.get(FILE)?.bytes.toString("utf8"), currentText("manuals-pv2"), "rewritten to this release's text");
  assert.match(bucket.objects.get(LIST_FILE)!.bytes.toString("utf8"), /"kustomization-manuals-pv2\.yaml"/);
  const generation = bucket.objects.get(FILE)!.generation;
  bucket.writes.length = 0;
  await ci(repo, bucket, { config: PER_APP });
  assert.equal(bucket.objects.get(FILE)?.generation, generation, "a current file is not written again");
  assert.ok(bucket.objects.has(FILE));
});
