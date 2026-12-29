// The slot claim through the command, in the cloud
// profile against the fake gcloud, docker and kubectl (cli/testdata/fake-cloud.ts). With previews off a publish, a
// deploy and `preview list` issue the storage calls of before and nothing touches preview-slots/; with previews on,
// `preview list` writes (stale clean-up by the server's clock, adoption), an update with no claim adopts and deploys,
// and an update whose slot another record's claim holds is refused before anything is built.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { previewName } from "../generator/records.ts";
import type { PreviewRecord } from "../generator/records.ts";
import { main } from "./offmenu.ts";
import { toolDefinitions } from "./lib/mcp.ts";
import { installFakeCloud } from "./testdata/fake-cloud.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const PLATFORM = loadConfig({ path: here("../generator/platform.json") });
const BUCKET = PLATFORM.manifests.bucket;
const work = mkdtempSync(join(tmpdir(), "offmenu-preview-claims-"));
const saved = { PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: process.env.KUBECONFIG, FAKE_WORLD: process.env.FAKE_WORLD };
beforeAll(() => {
  mkdirSync(join(work, "home"));
  process.env.HOME = join(work, "home");
  delete process.env.KUBECONFIG;
});
afterAll(() => {
  Object.assign(process.env, saved);
  for (const key of ["KUBECONFIG", "FAKE_WORLD"] as const) if (saved[key] === undefined) delete process.env[key];
  rmSync(work, { recursive: true, force: true });
});
let counter = 0;
function cloud() {
  const fake = installFakeCloud(join(work, `cloud-${++counter}`), { manifestsBucket: BUCKET, staticBucket: PLATFORM.static.bucket });
  process.env.PATH = `${fake.bin}:${saved.PATH}`;
  process.env.FAKE_WORLD = fake.env.FAKE_WORLD;
  return fake;
}
const NOTES = `name: notes\ndescription: A preview test app.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  everyone: true\npreviews: true\n`;
function apps(): string {
  const dir = join(work, `apps-${++counter}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "notes.yaml"), NOTES);
  cpSync(here("./testdata/apps/container-test.yaml"), join(dir, "container-test.yaml"));
  return dir;
}
/** Today's configuration with the previews group: the state after the preview grants are applied. */
function applied(): string {
  const file = join(work, `applied-${++counter}.json`);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(here("../generator/platform.json"), "utf8")), previews: { stepMinutes: 60 } }));
  return file;
}
const T0 = "2026-12-01T10:00:00.000Z";
const record = (number: number, slot: number): PreviewRecord => ({
  v: 1,
  app: "notes",
  number,
  slot,
  kind: "container",
  image: `${PLATFORM.registry}/${previewName("notes", slot)}@sha256:${"e".repeat(64)}`,
  site: null,
  updatedAt: T0,
  deletedAt: null,
  prunedAt: null,
  meta: { createdAt: T0, tool: "offmenu-cli/1", reason: null, source: { kind: "laptop", deployer: "pat.deployer@example.org", revision: null, dirty: null } },
});
const claimText = (slot: number, holder: string) => JSON.stringify({ v: 1, app: "notes", slot, record: holder, nonce: "0".repeat(32) });

async function json(argv: string[]) {
  const out: string[] = [];
  const progress: string[] = [];
  const code = await main(
    [...argv, "--json"],
    (line) => progress.push(line),
    undefined,
    (text) => out.push(text),
  );
  return { code, doc: JSON.parse(out[0]), progress };
}

test("previews off (today's configuration): publish, a deploy and preview list issue the storage calls of before; nothing touches preview-slots/", async () => {
  const fake = cloud();
  const dir = apps();
  fake.put(`gs://${BUCKET}/previews/notes/3.json`, JSON.stringify(record(3, 1)));
  const digest = fake.read().pushDigest;
  fake.edit((w) => {
    w.podDigest = { "container-test": digest };
  });
  for (const argv of [
    ["publish", "--allow-uncommitted", "--apps", dir],
    ["deploy", "container-test", "--apps", dir, "--image", "local/test:1", "--skip-smoke-test", "--allow-uncommitted"],
    ["preview", "list", "--apps", dir],
  ]) {
    const ran = await json(argv);
    assert.equal(ran.code, 0, JSON.stringify(ran.doc));
  }
  const storage = fake.calls().filter((c) => c.startsWith("gcloud storage"));
  assert.ok(!storage.some((c) => c.includes("preview-slots")), storage.join("\n"));
  const previews = storage.filter((c) => c.includes("/previews/"));
  assert.ok(previews.length >= 3);
  for (const call of previews.filter((c) => c.includes("objects list")))
    assert.equal(
      call,
      `gcloud storage objects list gs://${BUCKET}/previews/** --format=json(name,generation,noncurrent_time,time_deleted,soft_delete_time) --project=${PLATFORM.gcp!.project} --quiet`,
    );
});

test("previews on: preview list removes a stale claim by the server's clock and adopts a record without one (the race window), and lists it", async () => {
  const fake = cloud();
  const dir = apps();
  const config = applied();
  // notes/7 confirmed, then a clean-up deleted its claim; slot 2 has a claim naming no record, written long ago.
  fake.put(`gs://${BUCKET}/previews/notes/7.json`, JSON.stringify(record(7, 1)));
  fake.put(`gs://${BUCKET}/preview-slots/notes/2.json`, claimText(2, "notes/9"), "2026-12-01T09:00:00+0000");
  // The fake's clock object is created at the server's time, an hour after the claim.
  const ran = await json(["preview", "list", "--apps", dir, "--config", config]);
  assert.equal(ran.code, 0, JSON.stringify(ran.doc));
  assert.deepEqual(
    ran.doc.result.previews.map((p: { number: number; state: string }) => [p.number, p.state]),
    [[7, "live"]],
  );
  const world = fake.read();
  assert.equal(world.objects[`gs://${BUCKET}/preview-slots/notes/2.json`], undefined, "the stale claim is removed");
  assert.equal(JSON.parse(world.objects[`gs://${BUCKET}/preview-slots/notes/1.json`].content).record, "notes/7", "notes/7 is adopted");
  assert.ok(ran.progress.some((l) => /removed preview-slots\/notes\/2\.json/.test(l)));
  assert.ok(ran.progress.some((l) => /adopted notes\/7/.test(l)));
  assert.ok(!Object.keys(world.objects).some((k) => k.includes("preview-slots/.clock/")), "the clock object is deleted");
});

test("previews on: an update with no claim adopts and deploys; with the claim naming another record it is refused before anything is built or written", async () => {
  const fake = cloud();
  const dir = apps();
  const config = applied();
  fake.put(`gs://${BUCKET}/previews/notes/7.json`, JSON.stringify(record(7, 1)));
  const argv = [
    "deploy",
    "notes",
    "--preview",
    "7",
    "--apps",
    dir,
    "--image",
    "local/test:1",
    "--skip-smoke-test",
    "--allow-uncommitted",
    "--no-wait",
    "--config",
    config,
  ];
  const ok = await json(argv);
  assert.equal(ok.code, 0, JSON.stringify(ok.doc));
  assert.equal(ok.doc.result.preview.created, false);
  let world = fake.read();
  assert.equal(JSON.parse(world.objects[`gs://${BUCKET}/preview-slots/notes/1.json`].content).record, "notes/7");
  assert.equal(JSON.parse(world.objects[`gs://${BUCKET}/previews/notes/7.json`].content).image, `${PLATFORM.registry}/notes-pv1@${world.pushDigest}`);
  // Another record's claim on slot 1: refused, nothing pushed or written.
  fake.put(`gs://${BUCKET}/preview-slots/notes/1.json`, claimText(1, "notes/9"));
  const before = fake.calls().length;
  const record7 = fake.read().objects[`gs://${BUCKET}/previews/notes/7.json`].content;
  const refused = await json(argv);
  assert.deepEqual([refused.code, refused.doc.error?.code], [1, "preview_slot_taken"], JSON.stringify(refused.doc));
  const after = fake.calls().slice(before).join("\n");
  assert.ok(!/docker (build|push|tag)|storage cp .*previews\/|artifacts/.test(after), after);
  world = fake.read();
  assert.equal(world.objects[`gs://${BUCKET}/previews/notes/7.json`].content, record7);
});

test("a new preview takes the generation of its record from gcloud's own Created line (no describe after the write), and holds its slot", async () => {
  const fake = cloud();
  const dir = apps();
  const config = applied();
  const made = await json([
    "deploy",
    "notes",
    "--preview",
    "9",
    "--apps",
    dir,
    "--image",
    "local/test:1",
    "--skip-smoke-test",
    "--allow-uncommitted",
    "--no-wait",
    "--config",
    config,
  ]);
  assert.equal(made.code, 0, JSON.stringify(made.doc));
  assert.equal(made.doc.result.preview.created, true);
  const world = fake.read();
  assert.equal(JSON.parse(world.objects[`gs://${BUCKET}/preview-slots/notes/1.json`].content).record, "notes/9");
  const calls = fake.calls();
  const write = calls.findIndex((c) => /storage cp .* gs:\/\/[^ ]+\/previews\/notes\/9\.json --if-generation-match=0 --print-created-message/.test(c));
  assert.ok(write >= 0, calls.join("\n"));
  assert.ok(!/objects describe gs:\/\/[^ ]+\/previews\/notes\/9\.json/.test(calls[write + 1] ?? ""), "the generation is not read back after the write");
});

test("a write that succeeded with no Created line from gcloud: the revision is read and checked against the bytes written, the claim kept, the preview made", async () => {
  const fake = cloud();
  const dir = apps();
  const config = applied();
  fake.edit((w) => {
    w.noCreatedLine = true;
  });
  const made = await json([
    "deploy",
    "notes",
    "--preview",
    "9",
    "--apps",
    dir,
    "--image",
    "local/test:1",
    "--skip-smoke-test",
    "--allow-uncommitted",
    "--no-wait",
    "--config",
    config,
  ]);
  assert.equal(made.code, 0, JSON.stringify(made.doc));
  const world = fake.read();
  assert.equal(JSON.parse(world.objects[`gs://${BUCKET}/preview-slots/notes/1.json`].content).record, "notes/9");
  const record = JSON.parse(world.objects[`gs://${BUCKET}/previews/notes/9.json`].content);
  assert.equal(record.deletedAt, null);
  const calls = fake.calls();
  const write = calls.findIndex((c) => /storage cp .* gs:\/\/[^ ]+\/previews\/notes\/9\.json --if-generation-match=0 --print-created-message/.test(c));
  assert.ok(write >= 0);
  assert.match(
    calls.slice(write + 1, write + 4).join("\n"),
    /objects describe gs:\/\/[^ ]+\/previews\/notes\/9\.json[\s\S]*storage cat gs:\/\/[^ ]+\/previews\/notes\/9\.json#/,
  );
});

test("R3: preview delete keeps the slot's content, image and record while the slot's claim names a deploy in progress", async () => {
  const fake = cloud();
  const dir = apps();
  const config = applied();
  const tomb = {
    ...record(7, 1),
    deletedAt: "2026-12-01T10:40:00.000Z",
    prunedAt: "2026-12-01T10:41:00.000Z",
    meta: { ...record(7, 1).meta, reason: "over-limit" },
  };
  fake.put(`gs://${BUCKET}/previews/notes/7.json`, JSON.stringify(tomb));
  fake.put(`gs://${BUCKET}/preview-slots/notes/1.json`, claimText(1, "notes/8"));
  fake.put(`gs://${PLATFORM.static.bucket}/notes-pv1/current.json`, "{}");
  const ran = await json(["preview", "delete", "notes", "7", "--apps", dir, "--no-wait", "--allow-uncommitted", "--config", config]);
  assert.equal(ran.code, 0, JSON.stringify(ran.doc));
  assert.deepEqual([ran.doc.result.steps.content, ran.doc.result.steps.image, ran.doc.result.steps.record], ["kept", "kept", "kept"]);
  assert.ok(
    ran.progress.some((l) => /static content and image of notes-pv1 kept: the claim of slot notes-pv1 names a deploy in progress/.test(l)),
    ran.progress.join("\n"),
  );
  const calls = fake.calls().join("\n");
  assert.ok(!/storage rm gs:\/\/[^ ]+\/notes-pv1\/|artifacts packages delete|storage rm gs:\/\/[^ ]+\/previews\/notes\/7\.json/.test(calls), calls);
  const world = fake.read();
  assert.ok(world.objects[`gs://${PLATFORM.static.bucket}/notes-pv1/current.json`]);
  assert.ok(world.objects[`gs://${BUCKET}/previews/notes/7.json`]);
});

test("no read-only caller runs preview list: the MCP server's tools are templates, new, validate, deploy, status and log", () => {
  assert.deepEqual(
    toolDefinitions(["node-web"])
      .map((t) => t.command)
      .sort(),
    ["deploy", "log", "new", "status", "templates", "validate"],
  );
  const deploy = toolDefinitions(["node-web"]).find((t) => t.command === "deploy")!;
  assert.ok(!Object.keys((deploy.inputSchema as { properties: object }).properties).includes("preview"));
  const portal = readFileSync(here("../portal/data.ts"), "utf8");
  assert.ok(!/preview-slots|slot-claims|preview list/.test(portal), "the portal never reads or writes claims");
});

test("previews on: preview list with read-only rights still lists; the clean-up's refused writes are one line, not a failure", async () => {
  const fake = cloud();
  const dir = apps();
  const config = applied();
  fake.put(`gs://${BUCKET}/previews/notes/7.json`, JSON.stringify(record(7, 1)));
  fake.edit((w) => {
    (w as unknown as { failWrite: boolean }).failWrite = true;
  });
  const ran = await json(["preview", "list", "--apps", dir, "--config", config]);
  assert.equal(ran.code, 0, JSON.stringify(ran.doc));
  assert.deepEqual(
    ran.doc.result.previews.map((p: { number: number }) => p.number),
    [7],
  );
  assert.ok(
    ran.progress.some((l) => /^slot claim clean-up skipped: .*403/.test(l)),
    ran.progress.join("\n"),
  );
});
