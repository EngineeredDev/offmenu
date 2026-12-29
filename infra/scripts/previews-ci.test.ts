// Run: mise exec -- npx vitest run infra/scripts/previews-ci.test.ts
// The preview step, infra/scripts/previews-ci.ts, against
// three fake buckets behind the Cloud Storage JSON API (fake-bucket.ts): the manifests bucket (records, markers,
// requests, offmenu/), the static bucket (slot folders) and the deploy log.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";
import { gzipSync } from "node:zlib";

import { loadConfig } from "../../config/load.ts";
import { checkPreviewRecord, previewName } from "../../generator/records.ts";
import type { PreviewRecord } from "../../generator/records.ts";
import { checkLogRecord } from "./deploy-log.ts";
import { fakeBucket } from "./fake-bucket.ts";
import { previewSummary, runPreviewStep } from "./previews-ci.ts";
import type { StorageClient } from "./publish-ci.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
// Today's configuration after the apply: with the previews group (without it the step does nothing).
const TODAY = loadConfig({ path: here("../../generator/platform.json") });
const CONFIG = { ...TODAY, previews: { stepMinutes: 60, stepCron: "0 */1 * * *" } };
const TOKEN = "test-token";
const REPO = "123456789";
const work = mkdtempSync(join(tmpdir(), "offmenu-previews-ci-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const MANIFEST = `name: site
description: A preview parent.
owner: jane.doe@example.org
tier: 0
source:
  githubRepositoryId: "${REPO}"
type: static
access:
  everyone: true
previews: true
`;
function appsFolder(extra: Record<string, string> = {}): string {
  const dir = join(work, `apps-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  writeFileSync(join(dir, "site.yaml"), MANIFEST);
  for (const [name, text] of Object.entries(extra)) writeFileSync(join(dir, `${name}.yaml`), text);
  return dir;
}

/** The three buckets, sharing one clock the test moves. */
function world(start = "2026-12-02T10:00:00.000Z") {
  let now = Date.parse(start);
  const clock = () => new Date(now).toISOString();
  const manifests = fakeBucket(CONFIG.manifests.bucket, TOKEN, {}, clock);
  const statics = fakeBucket(CONFIG.static.bucket, TOKEN, {}, clock);
  const deployLog = fakeBucket(CONFIG.deployLog.bucket, TOKEN, {}, clock);
  const put = (bucket: typeof manifests, name: string, bytes: string | Buffer) =>
    bucket.objects.set(name, {
      bytes: Buffer.from(bytes),
      generation: String(9000 + bucket.objects.size + (Math.floor(now / 1000) % 100000)),
      timeCreated: clock(),
    });
  return {
    manifests,
    statics,
    deployLog,
    put,
    advance: (minutes: number) => (now += minutes * 60_000),
    now: () => now,
    run: (apps: string, edit: { client?: StorageClient; statics?: StorageClient; dryRun?: boolean } = {}) =>
      runPreviewStep({
        apps,
        config: CONFIG,
        client: edit.client ?? manifests.client,
        statics: edit.statics ?? statics.client,
        deployLog: deployLog.client,
        dryRun: edit.dryRun,
        now: () => now,
        log: () => {},
      }),
  };
}

const site = (text = "<h1>preview</h1>") => gzipSync(Buffer.from(text));
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const request = (number: number, run: number, action: "deploy" | "close", digest?: string, event?: string) =>
  JSON.stringify(
    action === "deploy"
      ? {
          v: 1,
          action,
          event: event ?? "opened",
          site: `sha256:${digest}`,
          repositoryId: REPO,
          headRepositoryId: REPO,
          sha: "c".repeat(40),
          runId: String(run),
          runAttempt: "1",
          authorId: "4567890",
        }
      : { v: 1, action, event: "closed", repositoryId: REPO, runId: String(run), runAttempt: "1" },
  );
/** Puts a deploy request and its site, as the trusted workflow's upload job creates them (the site first). */
function ask(w: ReturnType<typeof world>, number: number, run: number, bytes = site(), event?: string) {
  w.put(w.manifests, `preview-requests/site/${number}/${sha(bytes)}.tar.gz`, bytes);
  w.put(w.manifests, `preview-requests/site/${number}/${run}-1-deploy.json`, request(number, run, "deploy", sha(bytes), event));
}
const recordOf = (w: ReturnType<typeof world>, number: number): PreviewRecord | null => {
  const object = w.manifests.objects.get(`previews/site/${number}.json`);
  return object ? JSON.parse(object.bytes.toString("utf8")) : null;
};
const names = (bucket: { objects: Map<string, unknown> }, prefix = "") => [...bucket.objects.keys()].filter((n) => n.startsWith(prefix)).sort();

test("a deploy request becomes a record, slot content, a pointer and a deploy record; the request is deleted, its site kept", async () => {
  const w = world();
  const apps = appsFolder();
  const bytes = site();
  ask(w, 7, 101, bytes);
  w.advance(5);
  const report = await w.run(apps);
  assert.deepEqual(report.failures, []);
  const record = recordOf(w, 7)!;
  checkPreviewRecord("site", 7, record, CONFIG);
  assert.deepEqual(
    [record.slot, record.kind, record.site, record.meta.tool, record.meta.source.kind],
    [1, "static", `sha256:${sha(bytes)}`, "offmenu-previews/1", "github"],
  );
  assert.equal(record.updatedAt, "2026-12-02T10:00:00.000Z", "the request's server time");
  assert.deepEqual(names(w.statics), [`site-pv1/current.json`, `site-pv1/releases/${sha(bytes)}.tar.gz`]);
  assert.ok(w.statics.objects.get(`site-pv1/releases/${sha(bytes)}.tar.gz`)!.bytes.equals(bytes), "copied byte for byte");
  assert.equal(JSON.parse(w.statics.objects.get("site-pv1/current.json")!.bytes.toString()).digest, sha(bytes));
  const logs = names(w.deployLog);
  assert.equal(logs.length, 1);
  const entry = checkLogRecord(JSON.parse(w.deployLog.objects.get(logs[0])!.bytes.toString()));
  assert.deepEqual([entry.app, entry.source, entry.preview, entry.digest], ["site", "preview", 7, `sha256:${sha(bytes)}`]);
  assert.ok(!entry.deployer.includes("@"), "numeric IDs only");
  assert.deepEqual(names(w.manifests, "preview-requests/"), [`preview-requests/site/7/${sha(bytes)}.tar.gz`]);
  // The summary names checked fields only, never a raw object name or request text.
  const summary = previewSummary(report);
  assert.match(summary, /deploy site 7: slot site-pv1 \(new\)/);
  assert.ok(!summary.includes("preview-requests/"), summary);
});

test("an update replaces the slot's content and keeps its slot; a site whose sha256 is not the request's is refused", async () => {
  const w = world();
  const apps = appsFolder();
  ask(w, 7, 101);
  await w.run(apps);
  w.advance(10);
  const next = site("<h1>second</h1>");
  ask(w, 7, 102, next, "synchronize");
  await w.run(apps);
  assert.equal(recordOf(w, 7)!.site, `sha256:${sha(next)}`);
  assert.equal(recordOf(w, 7)!.slot, 1);
  assert.equal(JSON.parse(w.statics.objects.get("site-pv1/current.json")!.bytes.toString()).digest, sha(next));
  // A site under the right name with other bytes.
  w.advance(10);
  const claimed = site("<h1>claimed</h1>");
  w.put(w.manifests, `preview-requests/site/7/${sha(claimed)}.tar.gz`, site("<h1>something else</h1>"));
  w.put(w.manifests, "preview-requests/site/7/103-1-deploy.json", request(7, 103, "deploy", sha(claimed), "synchronize"));
  const report = await w.run(apps);
  assert.match(report.lines.join("\n"), /refused: site 7: its site's sha256 or size is not what the request says/);
  assert.equal(recordOf(w, 7)!.site, `sha256:${sha(next)}`, "the record is unchanged");
  assert.ok(!w.manifests.objects.has("preview-requests/site/7/103-1-deploy.json"), "the request is deleted");
});

test("a close tombstones the preview and writes a marker; the step sets prunedAt once the folder is gone, deletes the content, then the record", async () => {
  const w = world();
  const apps = appsFolder();
  ask(w, 7, 101);
  await w.run(apps);
  // The publish job made the folder.
  w.put(w.manifests, "offmenu/site-pv1/namespace-site-pv1.yaml", "{}");
  w.advance(10);
  w.put(w.manifests, "preview-requests/site/7/104-1-close.json", request(7, 104, "close"));
  await w.run(apps);
  const dead = recordOf(w, 7)!;
  assert.deepEqual([dead.meta.reason, dead.prunedAt], ["closed", null]);
  assert.equal(JSON.parse(w.manifests.objects.get("preview-closed/site/7.json")!.bytes.toString()).closedAt, "2026-12-02T10:10:00.000Z");
  // The publish job removed the folder: the next run sets prunedAt and deletes the content.
  w.manifests.objects.delete("offmenu/site-pv1/namespace-site-pv1.yaml");
  w.advance(60);
  await w.run(apps);
  assert.ok(recordOf(w, 7)!.prunedAt);
  await w.run(apps);
  assert.deepEqual(names(w.statics, "site-pv1/"), []);
  assert.ok(recordOf(w, 7), "the record waits 60 minutes after prunedAt");
  w.advance(61);
  await w.run(apps);
  assert.equal(recordOf(w, 7), null, "the slot is free");
  // A re-run of the old deploy run makes a new request; the marker refuses it.
  w.advance(5);
  ask(w, 7, 101, site(), "opened");
  const report = await w.run(apps);
  assert.equal(recordOf(w, 7), null);
  assert.match(report.lines.join("\n"), /refused: site 7: the pull request closed/);
});

test("failure half way: a slot write that fails leaves the requests; the next run completes the preview", async () => {
  const w = world();
  const apps = appsFolder();
  ask(w, 7, 101);
  const failing: StorageClient = { ...w.statics.client, upload: async () => Promise.reject(Object.assign(new Error("write gs://…: 503"), { status: 503 })) };
  const first = await w.run(apps, { statics: failing });
  assert.equal(first.failures.length, 1);
  assert.ok(w.manifests.objects.has("preview-requests/site/7/101-1-deploy.json"), "the request stays");
  const second = await w.run(apps);
  assert.deepEqual(second.failures, []);
  assert.equal(recordOf(w, 7)!.slot, 1);
  assert.ok(w.statics.objects.has("site-pv1/current.json"));
  assert.ok(!w.manifests.objects.has("preview-requests/site/7/101-1-deploy.json"));
});

test("a racing writer that took the slot first: the step backs out, deletes its own record and leaves the request", async () => {
  const w = world();
  const apps = appsFolder();
  ask(w, 7, 101);
  const rival: PreviewRecord = {
    v: 1,
    app: "site",
    number: 3,
    slot: 1,
    kind: "static",
    image: null,
    site: `sha256:${"f".repeat(64)}`,
    updatedAt: "2026-12-02T10:00:00.000Z",
    deletedAt: null,
    prunedAt: null,
    meta: {
      createdAt: "2026-12-02T10:00:00.000Z",
      tool: "offmenu-cli/1",
      reason: null,
      source: { kind: "laptop", deployer: "pat@example.org", revision: null, dirty: null },
    },
  };
  let raced = false;
  // The rival claims slot 1 (and writes its record) just before the step creates its claim.
  const store = w.manifests.client.store!;
  const client: StorageClient = {
    ...w.manifests.client,
    store: {
      ...store,
      async put(bucket, key, body, options) {
        if (key === "preview-slots/site/1.json" && !raced) {
          raced = true;
          await store.put(bucket, key, Buffer.from(JSON.stringify({ v: 1, app: "site", slot: 1, record: "site/3", nonce: "0".repeat(32) })), {
            ifAbsent: true,
          });
          await w.manifests.client.upload("previews/site/3.json", Buffer.from(JSON.stringify(rival)), "0", "application/json");
        }
        return store.put(bucket, key, body, options);
      },
    },
  };
  const report = await w.run(apps, { client });
  assert.match(report.lines.join("\n"), /left for a later run: site 7: another deploy took slot site-pv1 first/);
  assert.equal(recordOf(w, 7), null);
  assert.ok(w.manifests.objects.has("preview-requests/site/7/101-1-deploy.json"));
  assert.deepEqual(names(w.statics), [], "nothing went into the slot");
});

test("expiry: a preview 14 days after its last update is tombstoned; a later push makes it again once it is gone", async () => {
  const w = world();
  const apps = appsFolder();
  ask(w, 7, 101);
  await w.run(apps);
  w.advance(14 * 24 * 60);
  await w.run(apps);
  assert.equal(recordOf(w, 7)!.meta.reason, "expired");
  assert.ok(!w.manifests.objects.has("preview-closed/site/7.json"), "expiry writes no closed marker");
  // A push while the tombstone exists waits.
  w.advance(1);
  ask(w, 7, 200, site("<h1>later</h1>"), "synchronize");
  const waiting = await w.run(apps);
  assert.match(waiting.lines.join("\n"), /left for a later run: site 7: its preview is being removed/);
  // The tombstone goes (prunedAt was set: no folder in offmenu/; then the content; then, 60 minutes after prunedAt, the
  // record), and the run after that takes the push: requests are decided before the clean-up of the same run.
  w.advance(61);
  await w.run(apps);
  w.advance(1);
  await w.run(apps);
  assert.equal(recordOf(w, 7), null);
  await w.run(apps);
  assert.equal(recordOf(w, 7)!.deletedAt, null);
  assert.equal(recordOf(w, 7)!.site, `sha256:${sha(site("<h1>later</h1>"))}`);
});

test("at most two listing pages of a parent's requests per run; the number the listing stopped in waits", async () => {
  const w = world();
  const apps = appsFolder();
  // The fake lists 3 objects per page: two pages are 6 objects, numbers 1 to 3 (site and request each), and 4 waits.
  for (const n of [1, 2, 3, 4]) ask(w, n, 300 + n, site(`<h1>${n}</h1>`));
  const report = await w.run(apps);
  assert.match(report.lines.join("\n"), /more requests than one run reads/);
  assert.deepEqual(
    [1, 2, 3, 4].map((n) => recordOf(w, n)?.slot ?? null),
    [1, 2, null, null],
  );
  await w.run(apps);
  await w.run(apps);
  assert.deepEqual(
    [1, 2, 3, 4].map((n) => recordOf(w, n)?.slot ?? null),
    [1, 2, 3, 4],
  );
});

test("a dry run writes nothing; a container preview's tombstone stays for a person (no registry rights); a big request is not read", async () => {
  const w = world();
  const apps = appsFolder({
    notes:
      "name: notes\ndescription: A container parent.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  everyone: true\npreviews: true\n",
  });
  ask(w, 7, 101);
  const writesBefore = [w.manifests.writes.length, w.statics.writes.length, w.deployLog.writes.length];
  await w.run(apps, { dryRun: true });
  assert.deepEqual([w.manifests.writes.length, w.statics.writes.length, w.deployLog.writes.length], writesBefore);
  const container: PreviewRecord = {
    v: 1,
    app: "notes",
    number: 2,
    slot: 1,
    kind: "container",
    image: `${CONFIG.registry}/${previewName("notes", 1)}@sha256:${"e".repeat(64)}`,
    site: null,
    updatedAt: "2026-12-01T10:00:00.000Z",
    deletedAt: "2026-12-01T11:00:00.000Z",
    prunedAt: "2026-12-01T11:05:00.000Z",
    meta: {
      createdAt: "2026-12-01T10:00:00.000Z",
      tool: "offmenu-cli/1",
      reason: "deleted",
      source: { kind: "laptop", deployer: "pat@example.org", revision: null, dirty: null },
    },
  };
  w.put(w.manifests, "previews/notes/2.json", JSON.stringify(container));
  w.put(w.manifests, "preview-requests/site/8/400-1-deploy.json", "x".repeat(5000));
  const downloads = () =>
    w.manifests.requests.filter((r) => r.method === "GET" && r.url.pathname.endsWith(encodeURIComponent("preview-requests/site/8/400-1-deploy.json"))).length;
  const report = await w.run(apps);
  assert.ok(w.manifests.objects.has("previews/notes/2.json"), "kept: its image is unknown here");
  assert.equal(downloads(), 0, "the size comes from the listing");
  assert.match(report.lines.join("\n"), /refused: site 8: a request of more than 4096 bytes/);
});

test("the step refuses to decide on invalid manifests, without the previews group (grants not applied), and outside the cloud profile", async () => {
  const w = world();
  const bad = appsFolder({ broken: "name: Broken\n" });
  await assert.rejects(() => w.run(bad), /invalid manifests; the preview step decides nothing/);
  await assert.rejects(
    () =>
      runPreviewStep({
        apps: appsFolder(),
        config: TODAY,
        client: w.manifests.client,
        statics: w.statics.client,
        deployLog: w.deployLog.client,
        log: () => {},
      }),
    /has no previews group: its preview grants are not applied/,
  );
  assert.deepEqual([w.manifests.requests.length, w.statics.requests.length], [0, 0], "without the group it reads and writes nothing");
  const local = loadConfig({ path: here("../../examples/config/local.json") });
  await assert.rejects(
    () =>
      runPreviewStep({
        apps: appsFolder(),
        config: local,
        client: w.manifests.client,
        statics: w.statics.client,
        deployLog: w.deployLog.client,
        log: () => {},
      }),
    /cloud/,
  );
});

const tombstone = (number: number, slot: number): PreviewRecord => ({
  v: 1,
  app: "site",
  number,
  slot,
  kind: "static",
  image: null,
  site: `sha256:${"f".repeat(64)}`,
  updatedAt: "2026-12-02T08:00:00.000Z",
  deletedAt: "2026-12-02T08:30:00.000Z",
  prunedAt: "2026-12-02T08:31:00.000Z",
  meta: {
    createdAt: "2026-12-02T08:00:00.000Z",
    tool: "offmenu-cli/1",
    reason: "over-limit",
    source: { kind: "laptop", deployer: "pat@example.org", revision: null, dirty: null },
  },
});

test("R3: a pruned tombstone's slot content stays while the slot's claim names a writer in progress, and stays when such a claim appears after the step decided", async () => {
  const w = world();
  const apps = appsFolder();
  w.put(w.manifests, "previews/site/7.json", JSON.stringify(tombstone(7, 1)));
  w.put(w.statics, "site-pv1/current.json", "{}");
  w.put(w.manifests, "preview-slots/site/1.json", JSON.stringify({ v: 1, app: "site", slot: 1, record: "site/8", nonce: "1".repeat(32) }));
  const waiting = await w.run(apps);
  assert.deepEqual(waiting.failures, []);
  assert.deepEqual(names(w.statics, "site-pv1/"), ["site-pv1/current.json"], "kept while site/8 may be writing");
  assert.ok(recordOf(w, 7), "the record waits too");
  // The claim goes (the writer backed out). The step decides from its read; a writer claims before the delete.
  w.manifests.objects.delete("preview-slots/site/1.json");
  let claimed = false;
  const statics: StorageClient = {
    ...w.statics.client,
    list: async (prefix) => {
      const listed = await w.statics.client.list(prefix);
      if (prefix === "site-pv1/" && !claimed) {
        claimed = true;
        w.put(w.manifests, "preview-slots/site/1.json", JSON.stringify({ v: 1, app: "site", slot: 1, record: "site/9", nonce: "2".repeat(32) }));
      }
      return listed;
    },
  };
  const raced = await w.run(apps, { statics });
  assert.ok(claimed);
  assert.match(raced.lines.join("\n"), /kept: site\/7 \(slot 1\): delete the static objects of site-pv1\/: the claim of slot site-pv1 names site\/9/);
  assert.deepEqual(names(w.statics, "site-pv1/"), ["site-pv1/current.json"]);
  // Nothing on the slot but the tombstone: its content goes, then (60 minutes after prunedAt) its record.
  w.manifests.objects.delete("preview-slots/site/1.json");
  await w.run(apps);
  assert.deepEqual(names(w.statics, "site-pv1/"), []);
});

test("should-fix 1: the preview step's new record is tombstoned on a back-out at the generation its own upload answered", async () => {
  const w = world();
  const apps = appsFolder();
  ask(w, 7, 101);
  const store = w.manifests.client.store!;
  const client: StorageClient = {
    ...w.manifests.client,
    store: {
      ...store,
      async put(bucket, key, body, options) {
        const written = await store.put(bucket, key, body, options);
        if (key === "previews/site/7.json" && options?.ifAbsent) {
          // Another run of site/7 rewrites it at once; then a writer of site/3 takes the claim before step 6.
          const object = w.manifests.objects.get(key)!;
          w.put(w.manifests, key, object.bytes.toString().replace('"updatedAt": "', '"updatedAt": "2026-12-02T10:09:00.000Z", "x": "'));
          w.manifests.objects.delete("preview-slots/site/1.json");
          w.put(w.manifests, "preview-slots/site/1.json", JSON.stringify({ v: 1, app: "site", slot: 1, record: "site/3", nonce: "3".repeat(32) }));
        }
        return written;
      },
    },
  };
  const report = await w.run(apps, { client });
  assert.match(report.lines.join("\n"), /this record was changed by another run since it was written and is left as it is \(preview_slot_taken\)/);
  assert.equal(JSON.parse(w.manifests.objects.get("previews/site/7.json")!.bytes.toString()).deletedAt, null, "the other run's write is not a tombstone");
});
