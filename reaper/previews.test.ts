// The clean-up rules of previews (reaper/previews.ts decide) and reaper/act.ts --previews against a
// fake gcloud holding the manifests and static buckets and the registry.
//   mise exec -- npx vitest run reaper/previews.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { PREVIEW, previewName } from "../generator/records.ts";
import type { PreviewRecord } from "../generator/records.ts";
import { normalize } from "../manifest/validate.ts";
import { main as actMain } from "./act.ts";
import { decide, expiresAt, freeFrom, tombstoneOf } from "./previews.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CONFIG = loadConfig({ path: here("../generator/platform.json") });
const T0 = "2026-12-02T10:00:00.000Z";
const at = (iso: string) => Date.parse(iso);
const work = mkdtempSync(join(tmpdir(), "offmenu-reaper-previews-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const parent = (edit: Record<string, unknown> = {}) =>
  normalize({
    name: "notes",
    description: "A preview parent.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { everyone: true },
    previews: true,
    ...edit,
  });
function record(app: string, number: number, slot: number, edit: Partial<PreviewRecord> = {}): PreviewRecord {
  return {
    v: 1,
    app,
    number,
    slot,
    kind: "container",
    image: `${CONFIG.registry}/${previewName(app, slot)}@sha256:${"e".repeat(64)}`,
    site: null,
    updatedAt: T0,
    deletedAt: null,
    prunedAt: null,
    meta: { createdAt: T0, tool: "offmenu-cli/1", reason: null, source: { kind: "laptop", deployer: "jane.doe@example.org", revision: null, dirty: null } },
    ...edit,
  };
}
const input = (records: PreviewRecord[], edit: Partial<Parameters<typeof decide>[0]> = {}) => ({
  records: Object.fromEntries(records.map((r) => [`${r.app}/${r.number}`, r])),
  manifests: [parent()],
  published: new Set<string>(),
  content: new Set<string>(),
  images: new Set<string>(),
  ...edit,
});
const actionsOf = (decision: ReturnType<typeof decide>) => decision.actions.map((a) => `${a.action} ${a.key}${"reason" in a ? ` ${a.reason}` : ""}`);

test("expiry: 14 days after the last update, to the millisecond", () => {
  const r = record("notes", 3, 1);
  assert.equal(expiresAt(r), "2026-12-16T10:00:00.000Z");
  assert.deepEqual(actionsOf(decide(input([r]), at("2026-12-16T09:59:59.999Z"))), []);
  const due = decide(input([r]), at("2026-12-16T10:00:00.000Z"));
  assert.deepEqual(actionsOf(due), ["tombstone notes/3 expired"]);
  assert.deepEqual(due.expired, ["notes/3"]);
});

test("parent rules: removed, archived, previews off, not tier 0 and another type each tombstone with their reason", () => {
  const r = record("notes", 3, 1);
  const now = at(T0);
  assert.deepEqual(actionsOf(decide(input([r], { manifests: [] }), now)), ["tombstone notes/3 parent-gone"]);
  const off = parent();
  delete off.previews;
  assert.deepEqual(actionsOf(decide(input([r], { manifests: [off] }), now)), ["tombstone notes/3 previews-off"]);
  assert.deepEqual(actionsOf(decide(input([r], { manifests: [{ ...parent(), tier: 1 } as never] }), now)), ["tombstone notes/3 tier"]);
  const changed = parent();
  changed.type = "static";
  assert.deepEqual(actionsOf(decide(input([r], { manifests: [changed] }), now)), ["tombstone notes/3 parent-changed"]);
});

test("limits: a second live record on one slot, and live records past ten in all, are tombstoned over-limit", () => {
  const manifests = ["aa", "bb", "cc"].map((name) => parent({ name }));
  const records: PreviewRecord[] = [];
  for (const app of ["aa", "bb", "cc"]) for (let slot = 1; slot <= 4; slot += 1) records.push(record(app, slot * 10, slot));
  records.push(record("aa", 99, 1));
  const decision = decide(input(records, { manifests }), at(T0));
  assert.deepEqual(actionsOf(decision), ["tombstone aa/99 over-limit", "tombstone cc/30 over-limit", "tombstone cc/40 over-limit"]);
});

test("a tombstone: prunedAt once its folder is gone, then its content and image, then the record 60 minutes after prunedAt", () => {
  const dead = tombstoneOf(record("notes", 3, 1), "deleted", at("2026-12-02T11:00:00.000Z"));
  assert.equal(dead.meta.reason, "deleted");
  assert.equal(freeFrom(dead), null);
  // Still published: nothing yet (the publish removes the folder first).
  assert.deepEqual(actionsOf(decide(input([dead], { published: new Set(["notes-pv1"]) }), at(T0))), []);
  // Not known whether published (the report): nothing.
  assert.deepEqual(actionsOf(decide(input([dead], { published: null }), at(T0))), []);
  assert.deepEqual(actionsOf(decide(input([dead]), at(T0))), ["pruned notes/3"]);
  const pruned = { ...dead, prunedAt: "2026-12-02T11:05:00.000Z" };
  assert.equal(freeFrom(pruned), "2026-12-02T12:05:00.000Z");
  assert.deepEqual(actionsOf(decide(input([pruned], { images: new Set(["notes-pv1"]) }), at("2026-12-02T13:00:00.000Z"))), ["delete-image notes/3"]);
  assert.deepEqual(actionsOf(decide(input([pruned]), at("2026-12-02T12:04:59.999Z"))), [], "not before 60 minutes");
  assert.deepEqual(actionsOf(decide(input([pruned]), at("2026-12-02T12:05:00.000Z"))), ["delete-record notes/3"]);
  const site = { ...pruned, kind: "static" as const, image: null, site: `sha256:${"f".repeat(64)}` };
  assert.deepEqual(actionsOf(decide(input([site], { content: new Set(["notes-pv1"]) }), at("2026-12-03T00:00:00.000Z"))), ["delete-content notes/3"]);
  assert.deepEqual(actionsOf(decide(input([site], { content: null }), at("2026-12-03T00:00:00.000Z"))), [], "content unknown: the record stays");
  const states = decide(input([record("notes", 4, 2), pruned]), at(T0)).previews;
  assert.deepEqual(
    states.map((s) => [s.key, s.state, s.freeFrom]),
    [
      ["notes/3", "deleting", "2026-12-02T12:05:00.000Z"],
      ["notes/4", "live", null],
    ],
  );
});

// ---- reaper/act.ts --previews against a fake gcloud ------------------------------------------------------------

function fakeGcloud(objects: Map<string, string>, packages: Set<string>) {
  const calls: string[][] = [];
  const fn = async (args: string[]) => {
    calls.push(args);
    const [, a, b] = args;
    if (a === "objects" && b === "list") {
      const prefix = args[3].replace(/^gs:\/\//, "").replace(/\*+$/, "");
      const items = [...objects.keys()].filter((n) => n.startsWith(prefix)).map((n) => ({ name: n.replace(/^[^/]+\//, ""), generation: "5" }));
      return items.length ? { code: 0, stdout: JSON.stringify(items), stderr: "" } : { code: 1, stdout: "", stderr: "ERROR: matched no objects" };
    }
    if (a === "cat") {
      const key = args[2].replace(/^gs:\/\//, "").split("#")[0];
      return objects.has(key) ? { code: 0, stdout: objects.get(key)!, stderr: "" } : { code: 1, stdout: "", stderr: "not found: 404" };
    }
    if (a === "cp") {
      objects.set(args[3].replace(/^gs:\/\//, ""), readFileSync(args[2], "utf8"));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (a === "rm") {
      objects.delete(args[2].replace(/^gs:\/\//, ""));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (a === "packages" || (args[0] === "artifacts" && args[1] === "packages")) {
      const verb = args[2];
      const name = args[3];
      if (!packages.has(name)) return { code: 1, stdout: "", stderr: "NOT_FOUND" };
      if (verb === "delete") packages.delete(name);
      return { code: 0, stdout: name, stderr: "" };
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { fn, calls };
}

test("act.ts --previews: a dry run writes nothing; --apply tombstones an expired preview, then (after the publish) deletes its image and, 60 minutes on, its record", async () => {
  const apps = mkdtempSync(join(work, "apps-"));
  writeFileSync(
    join(apps, "notes.yaml"),
    "name: notes\ndescription: A preview parent.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  everyone: true\npreviews: true\n",
  );
  const bucket = CONFIG.manifests.bucket;
  const objects = new Map([
    [`${bucket}/previews/notes/3.json`, JSON.stringify(record("notes", 3, 1))],
    [`${bucket}/offmenu/notes-pv1/namespace-notes-pv1.yaml`, "{}"],
  ]);
  const packages = new Set(["notes-pv1"]);
  const g = fakeGcloud(objects, packages);
  const lines: string[] = [];
  const run = (argv: string[], now: string) => actMain(argv, { config: CONFIG, gcloud: g.fn, now: at(now), print: (l) => lines.push(l) });
  const later = "2026-12-20T10:00:00.000Z";
  assert.equal(await run(["--apps", apps, "--previews"], later), 0);
  assert.match(lines.join("\n"), /would do: notes\/3 \(slot 1\): remove \(expired\)/);
  assert.match(lines.join("\n"), /dry run: nothing written or deleted/);
  assert.ok(!g.calls.some((c) => c[1] === "cp" || c[1] === "rm"));
  lines.length = 0;
  assert.equal(await run(["--apps", apps, "--previews", "--apply"], later), 0);
  const stored = JSON.parse(objects.get(`${bucket}/previews/notes/3.json`)!);
  assert.equal(stored.meta.reason, "expired");
  assert.ok(stored.deletedAt);
  assert.match(lines.join("\n"), /next: publish, so Flux removes the preview/);
  // The publish removed the folder: prunedAt, then the image, then the record.
  objects.delete(`${bucket}/offmenu/notes-pv1/namespace-notes-pv1.yaml`);
  assert.equal(await run(["--apps", apps, "--previews", "--apply"], later), 0);
  assert.ok(JSON.parse(objects.get(`${bucket}/previews/notes/3.json`)!).prunedAt);
  assert.equal(await run(["--apps", apps, "--previews", "--apply"], "2026-12-20T10:30:00.000Z"), 0);
  assert.ok(!packages.has("notes-pv1"), "the image package is deleted");
  assert.ok(objects.has(`${bucket}/previews/notes/3.json`), "the record waits 60 minutes after prunedAt");
  assert.equal(await run(["--apps", apps, "--previews", "--apply"], "2026-12-20T11:30:00.000Z"), 0);
  assert.ok(!objects.has(`${bucket}/previews/notes/3.json`), "the slot is free");
  assert.equal(PREVIEW.tombstoneMinutes, 60);
  // --now is for a dry run only.
  assert.equal(await actMain(["--apps", apps, "--previews", "--apply", "--now", later], { config: CONFIG, gcloud: g.fn, print: () => {} }), 2);
});

test("a tombstone's content and image are kept while another live preview holds the same slot; its record can still go", () => {
  const dead = { ...tombstoneOf(record("notes", 3, 1), "deleted", at("2026-12-02T11:00:00.000Z")), prunedAt: "2026-12-02T11:05:00.000Z" };
  const live = record("notes", 4, 1);
  const decision = decide(input([dead, live], { content: new Set(["notes-pv1"]), images: new Set(["notes-pv1"]) }), at("2026-12-02T13:00:00.000Z"));
  assert.ok(!decision.actions.some((a) => a.action === "delete-content" || a.action === "delete-image"));
  assert.ok(decision.actions.some((a) => a.action === "delete-record" && a.key === "notes/3"));
});

test("MF2: a pruned back-out tombstone while the slot's claim names a writer still in progress: its content, image and record are all kept", () => {
  const tomb = {
    ...tombstoneOf(record("notes", 7, 1), "over-limit", at("2026-12-02T10:40:00.000Z")),
    prunedAt: "2026-12-02T10:41:00.000Z",
  };
  const claims = [{ app: "notes", slot: 1, record: "notes/8" }];
  const decision = decide(input([tomb], { claims, content: new Set(["notes-pv1"]), images: new Set(["notes-pv1"]) }), at("2026-12-02T12:00:00.000Z"));
  assert.deepEqual(decision.actions, [], "nothing deleted while notes/8 may be pushing into notes-pv1");
  // An unreadable claim waits the same; once the claim is gone (stale, removed) the tombstone cleans its slot.
  assert.deepEqual(
    decide(input([tomb], { claims: [{ app: "notes", slot: 1, record: null }], content: new Set(["notes-pv1"]) }), at("2026-12-02T12:00:00.000Z")).actions,
    [],
  );
  assert.deepEqual(
    decide(input([tomb], { content: new Set(["notes-pv1"]), images: new Set(["notes-pv1"]) }), at("2026-12-02T12:00:00.000Z")).actions.map((a) => a.action),
    ["delete-content", "delete-image"],
  );
  // The claim names the record that now holds the slot: the tombstone's record goes, the content stays with the holder.
  const live = record("notes", 8, 1);
  assert.deepEqual(
    decide(input([tomb, live], { claims, content: new Set(["notes-pv1"]), images: new Set(["notes-pv1"]) }), at("2026-12-02T12:00:00.000Z")).actions,
    [{ action: "delete-record", key: "notes/7" }],
  );
});

test("R3: two tombstones on one slot with no claim: only the holder deletes the slot's content, after the other record is gone", () => {
  const dead = (n: number, deleted: string) => ({ ...tombstoneOf(record("notes", n, 1), "deleted", at(deleted)), prunedAt: "2026-12-02T11:05:00.000Z" });
  const three = dead(3, "2026-12-02T11:00:00.000Z");
  const four = dead(4, "2026-12-02T11:01:00.000Z");
  const both = decide(input([three, four], { content: new Set(["notes-pv1"]), images: new Set(["notes-pv1"]) }), at("2026-12-02T13:00:00.000Z"));
  assert.deepEqual(both.actions, [{ action: "delete-record", key: "notes/4" }], "notes/3 holds and waits; notes/4 goes without the content");
  const alone = decide(input([three], { content: new Set(["notes-pv1"]), images: new Set(["notes-pv1"]) }), at("2026-12-02T13:00:00.000Z"));
  assert.deepEqual(
    alone.actions.map((a) => a.action),
    ["delete-content", "delete-image"],
  );
});
