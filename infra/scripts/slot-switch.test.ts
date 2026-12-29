// The publishers and the reaper with records written before the slot claim existed, before and
// after adoption, and with a confirmed record whose claim a clean-up deleted. With previews off nothing reads
// preview-slots/ (the CLI side is cli/preview-claims.test.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import { previewName } from "../../generator/records.ts";
import type { PlatformConfig, PreviewRecord } from "../../generator/records.ts";
import { normalize } from "../../manifest/validate.ts";
import { decide } from "../../reaper/previews.ts";
import { fakeBucket } from "./fake-bucket.ts";
import { fakeEmulator } from "./fake-emulator.ts";
import { publish } from "./publish.ts";
import { publishFromMain } from "./publish-ci.ts";
import { readPreviewRecords } from "./reaper-records.ts";
import { adopt, readClaims } from "./slot-claims.ts";
import { gcloudStore } from "./storage-gcloud.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CONFIG = loadConfig({ path: here("../../generator/platform.json") });
/** Today's configuration with the previews group: the state after the preview grants are applied. */
const ON = { ...CONFIG, previews: { stepMinutes: 60, stepCron: "0 */1 * * *" } };
const BUCKET = CONFIG.manifests.bucket;
const REGISTRY = CONFIG.registry;
const TOKEN = "test-token";
const T0 = "2026-12-02T10:00:00.000Z";
const work = mkdtempSync(join(tmpdir(), "offmenu-slot-switch-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const record = (number: number, slot: number, edit: Partial<PreviewRecord> = {}): PreviewRecord => ({
  v: 1,
  app: "notes",
  number,
  slot,
  kind: "container",
  image: `${REGISTRY}/${previewName("notes", slot)}@sha256:${"e".repeat(64)}`,
  site: null,
  updatedAt: T0,
  deletedAt: null,
  prunedAt: null,
  meta: { createdAt: T0, tool: "offmenu-cli/1", reason: null, source: { kind: "laptop", deployer: "jane.doe@example.org", revision: null, dirty: null } },
  ...edit,
});
const tombstone = (r: PreviewRecord): PreviewRecord => ({ ...r, deletedAt: "2026-12-02T11:00:00.000Z", meta: { ...r.meta, reason: "deleted" } });
/** records without claims: no claim anywhere. Live previews in slots 1 and 2, a tombstone in slot 3. */
const BEFORE: Record<string, string> = {
  "previews/notes/3.json": JSON.stringify(record(3, 1)),
  "previews/notes/4.json": JSON.stringify(record(4, 2)),
  "previews/notes/5.json": JSON.stringify(tombstone(record(5, 3))),
};

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
};
function checkout(): string {
  const dir = mkdtempSync(join(work, "repo-"));
  const keep = ["manuals.yaml", "notes.yaml", "static-test.yaml"];
  cpSync(here("../../apps"), join(dir, "apps"), { recursive: true, filter: (src) => !src.endsWith(".yaml") || keep.some((f) => src.endsWith(`/${f}`)) });
  writeFileSync(join(dir, "apps/notes.yaml"), `${readFileSync(join(dir, "apps/notes.yaml"), "utf8")}previews: true\n`);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return dir;
}
const GRANTED = { sqliteApps: ["notes"], staticApps: ["manuals", "static-test"], platformReaders: ["portal"] };
const RELEASES = { "releases/notes.json": JSON.stringify({ image: `${REGISTRY}/notes@sha256:${"a".repeat(64)}` }) };
const ci = (repo: string, bucket: ReturnType<typeof fakeBucket>, config: PlatformConfig = ON) =>
  publishFromMain({ apps: join(repo, "apps"), repo, config, granted: GRANTED, client: bucket.client, log: () => {} });
const slotFiles = (bucket: ReturnType<typeof fakeBucket>) =>
  Object.fromEntries([...bucket.objects].filter(([name]) => /^offmenu\/notes-pv\d\//.test(name)).map(([name, o]) => [name, o.bytes.toString("utf8")]));
const PARENT = `name: notes\ndescription: A preview parent.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  everyone: true\ndatabase: sqlite\npreviews: true\n`;
function appsDir(): string {
  const dir = mkdtempSync(join(work, "apps-"));
  writeFileSync(join(dir, "notes.yaml"), PARENT);
  return dir;
}
const laptopGrants = { sqliteGrants: ["notes"], staticGrants: [], platformGrants: [], tier1Grants: {}, previewGrants: [] };
const NOTES_RELEASE = { image: `${REGISTRY}/notes@sha256:${"a".repeat(64)}` };

test("the switch: records without claims and no claims: the CI publish and a laptop publish generate the folders the rule before claims did, before adoption and after it, byte for byte", async () => {
  // the rule before claims (one record per slot, which an older back-out kept) generated notes-pv1 (notes/3) and notes-pv2 (notes/4).
  const expected = ["notes-pv1", "notes-pv2"];
  const repo = checkout();
  const bucket = fakeBucket(BUCKET, TOKEN, { ...RELEASES, ...BEFORE });
  const first = await ci(repo, bucket);
  assert.deepEqual(first.plan.previewsAdded, expected);
  const files = slotFiles(bucket);
  // Adoption (a claim-writing run): the two live records get claims; the tombstone none.
  const read = await readPreviewObjectsAt(bucket);
  const adopted = await adopt(bucket.client.store!, BUCKET, read.records, read.created ?? {}, read.claims!);
  assert.deepEqual(adopted.adopted, ["notes/3", "notes/4"]);
  bucket.writes.length = 0;
  const second = await ci(repo, bucket);
  assert.equal(second.plan.unchanged, true, "nothing to upload after adoption");
  assert.deepEqual(slotFiles(bucket), files, "the same objects, byte for byte");
  assert.deepEqual(
    bucket.writes.filter((w) => w.includes("offmenu/")),
    [],
  );

  const e = await fakeEmulator([BUCKET]);
  try {
    for (const [name, text] of Object.entries(BEFORE)) e.put(BUCKET, name, text);
    const laptop = async () =>
      publish({
        apps: appsDir(),
        releases: { notes: NOTES_RELEASE },
        previews: await readPreviewRecords(BUCKET, { gcloud: e.gcloud, config: ON }),
        gcloud: e.gcloud,
        config: ON,
        dryRun: true,
        log: () => {},
        ...laptopGrants,
      });
    const before = await laptop();
    assert.deepEqual(before.previews.generated, expected);
    const records = await readPreviewRecords(BUCKET, { gcloud: e.gcloud, config: ON });
    await adopt(gcloudStore(e.gcloud), BUCKET, records.records, records.created ?? {}, records.claims!);
    assert.equal((await readClaims(gcloudStore(e.gcloud), BUCKET)).claims.length, 2);
    const after = await laptop();
    assert.deepEqual(after.previews.generated, expected);
    assert.deepEqual(after.plan.added, before.plan.added, "the same files");
  } finally {
    await e.close();
  }
});

/** The CI publisher's reader, as the publish runs it with previews on. */
async function readPreviewObjectsAt(bucket: ReturnType<typeof fakeBucket>) {
  const { readPreviewObjects } = await import("./publish-ci.ts");
  return readPreviewObjects(bucket.client, ON);
}

test("the race window: a confirmed record whose claim a clean-up deleted is published by both publishers and kept by the reaper's decide", async () => {
  // notes/7 wrote its record and confirmed; a clean-up that read the claim before the record existed deleted it after.
  const state = { "previews/notes/7.json": JSON.stringify(record(7, 1)) };
  const repo = checkout();
  const bucket = fakeBucket(BUCKET, TOKEN, { ...RELEASES, ...state });
  assert.deepEqual((await ci(repo, bucket)).plan.previewsAdded, ["notes-pv1"]);
  const e = await fakeEmulator([BUCKET]);
  try {
    for (const [name, text] of Object.entries(state)) e.put(BUCKET, name, text);
    const read = await readPreviewRecords(BUCKET, { gcloud: e.gcloud, config: ON });
    assert.deepEqual(read.claims!.claims, []);
    const laptop = await publish({
      apps: appsDir(),
      releases: { notes: NOTES_RELEASE },
      previews: read,
      gcloud: e.gcloud,
      config: ON,
      dryRun: true,
      log: () => {},
      ...laptopGrants,
    });
    assert.deepEqual(laptop.previews.generated, ["notes-pv1"]);
    const kept = decide(
      { records: read.records, claims: [], created: read.created, manifests: [normalize(parentObject())], published: null, content: null, images: null },
      Date.parse(T0) + 60_000,
    );
    assert.deepEqual(kept.actions, [], "the reaper keeps it");
    assert.equal(kept.previews[0].state, "live");
    // The next claim-writing run adopts it.
    const adopted = await adopt(gcloudStore(e.gcloud), BUCKET, read.records, read.created ?? {}, read.claims!);
    assert.deepEqual(adopted.adopted, ["notes/7"]);
  } finally {
    await e.close();
  }
});

const parentObject = () => ({
  name: "notes",
  description: "A preview parent.",
  owner: "jane.doe@example.org",
  tier: 0,
  source: { laptop: true },
  type: "container",
  port: 8080,
  access: { everyone: true },
  database: "sqlite",
  previews: true,
});

test("previews off (no previews group): the CI publisher, the laptop's reader and the report read nothing under preview-slots/, with the requests of before", async () => {
  const repo = checkout();
  const bucket = fakeBucket(BUCKET, TOKEN, { ...RELEASES, "previews/notes/3.json": JSON.stringify(record(3, 1)) });
  await ci(repo, bucket, CONFIG);
  const urls = bucket.requests.map((r) => `${r.method} ${r.url.pathname}${r.url.search}`);
  assert.ok(!urls.some((u) => u.includes("preview-slots")), urls.join("\n"));
  const listing = bucket.requests.find((r) => r.url.searchParams.get("prefix") === "previews/")!;
  assert.equal(listing.url.searchParams.get("fields"), "items(name,md5Hash,generation),nextPageToken", "the listing of before (no creation times)");
  const calls: string[][] = [];
  const gcloud = async (args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: "[]", stderr: "" };
  };
  const read = await readPreviewRecords(BUCKET, { gcloud, config: CONFIG });
  assert.deepEqual(read, { records: {}, generations: {}, objects: [], problems: [] });
  assert.deepEqual(calls, [
    ["storage", "objects", "list", `gs://${BUCKET}/previews/**`, "--format=json(name,generation,noncurrent_time,time_deleted,soft_delete_time)"],
  ]);
  const { readPreviews } = await import("../../reaper/sources.ts");
  calls.length = 0;
  assert.deepEqual(
    await readPreviews({ gcloud, buckets: { accessLog: "a", deployLog: "d", manifests: BUCKET, static: "s", sqliteBackup: "q" }, config: CONFIG }),
    {
      records: {},
      problems: [],
    },
  );
  assert.ok(!calls.flat().some((a) => a.includes("preview-slots")));
});

test("a back-out's tombstone on a slot another preview holds gets prunedAt from the CI publisher (its route is replaced), so its slot and number come free", async () => {
  // notes/8 holds slot 1 (its claim); notes/7 backed out at step 6 and left a tombstone (over-limit) on the same slot.
  const state = {
    "previews/notes/8.json": JSON.stringify(record(8, 1)),
    "previews/notes/7.json": JSON.stringify({ ...record(7, 1), deletedAt: "2026-12-02T10:30:00.000Z", meta: { ...record(7, 1).meta, reason: "over-limit" } }),
    "preview-slots/notes/1.json": JSON.stringify({ v: 1, app: "notes", slot: 1, record: "notes/8", nonce: "0".repeat(32) }),
  };
  const repo = checkout();
  const bucket = fakeBucket(BUCKET, TOKEN, { ...RELEASES, ...state });
  const report = await ci(repo, bucket);
  assert.deepEqual(report.plan.previewsAdded, ["notes-pv1"]);
  assert.deepEqual(report.prunedAt, ["notes/7"]);
  assert.ok(JSON.parse(bucket.objects.get("previews/notes/7.json")!.bytes.toString()).prunedAt);
  assert.equal(JSON.parse(bucket.objects.get("previews/notes/8.json")!.bytes.toString()).deletedAt, null);
});
