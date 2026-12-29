// Run: mise exec -- npx vitest run infra/scripts/storage-local.test.ts
// The `gcloud storage` argument lists the callers build, run through the JSON API fake of gcloud
// (testdata/gcloud-json-api.ts) against a small stand-in for a Cloud Storage JSON API (it behaves like fake-gcs-server:
// no old generations, DELETE ignores its precondition), with no credentials. The local profile's
// route is S3 (storage-local.ts): the installation's key pair, the server's sign-in, the stores, the store runner; the
// cloud profile's runner is still gcloudFor; the port-forward helper's arguments.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import { LOCAL_TEMPLATE } from "../../generator/testdata/local/outputs.ts";
import { listBackup } from "../../cli/lib/backup.ts";
import { LogConflict, readLog, writeLogRecord, makeLogRecord } from "./deploy-log.ts";
import { notFound } from "./lib.ts";
import { publish } from "./publish.ts";
import { md5 } from "./publish-plan.ts";
import { deleteRecord, readRecords, readSleepRecords, writeSleepRecord } from "./reaper-records.ts";
import { readRelease, readReleases, ReleaseConflict, restoreRelease, writeRelease } from "./releases.ts";
import {
  bucketsByPurpose,
  ensureLocalCredentials,
  forwardArgs,
  laptopS3Store,
  localBuckets,
  localCredentials,
  newLitestreamKey,
  serverSecret,
  serverSignIn,
  storageGcloudFor,
  withStorageForward,
} from "./storage-local.ts";
import { storeOf } from "./storage-gcloud.ts";
import { jsonApiGcloud } from "./testdata/gcloud-json-api.ts";
import { fakeS3 } from "../../providers/storage/testdata/fake-s3.ts";
import { probe, writeProbeRecord } from "../../providers/storage/probe.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../../generator/platform.json") });
const work = mkdtempSync(join(tmpdir(), "offmenu-storage-local-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

// ---- a stand-in for the emulator -------------------------------------------------------------

interface Stored {
  bytes: Buffer;
  generation: number;
  contentType: string;
  created: string;
}
/** An in-memory Cloud Storage JSON API, like fake-gcs-server: current generations only, DELETE ignores ifGenerationMatch. Pages of 3. */
async function emulator(buckets: string[]) {
  const store = new Map<string, Map<string, Stored>>(buckets.map((b) => [b, new Map()]));
  const seen: { method: string; path: string; query: string; authorization: string | undefined }[] = [];
  let counter = 1_000_000;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method!, path: url.pathname, query: url.searchParams.toString(), authorization: req.headers.authorization });
      const body = Buffer.concat(chunks);
      const json = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      const meta = (name: string, o: Stored) => ({
        name,
        generation: String(o.generation),
        md5Hash: md5(o.bytes),
        timeCreated: o.created,
        updated: o.created,
        size: String(o.bytes.length),
      });
      if (url.pathname === "/storage/v1/b" && req.method === "POST") {
        const { name } = JSON.parse(body.toString("utf8"));
        if (store.has(name)) return json(409, { error: { message: "You already own this bucket" } });
        store.set(name, new Map());
        return json(200, { name });
      }
      const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
      if (upload && req.method === "POST") {
        const objects = store.get(upload[1]);
        if (!objects) return json(404, { error: { message: "bucket does not exist" } });
        const name = url.searchParams.get("name")!;
        const want = url.searchParams.get("ifGenerationMatch");
        if (want !== null && want !== String(objects.get(name)?.generation ?? 0)) return json(412, { error: { message: "conditionNotMet" } });
        counter += 7;
        objects.set(name, { bytes: body, generation: counter, contentType: String(req.headers["content-type"]), created: new Date().toISOString() });
        return json(200, { name });
      }
      const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
      if (list && req.method === "GET") {
        const objects = store.get(list[1]);
        if (!objects) return json(404, { error: { message: "The specified bucket does not exist." } });
        const prefix = url.searchParams.get("prefix") ?? "";
        const names = [...objects.keys()].filter((n) => n.startsWith(prefix)).sort();
        const start = Number(url.searchParams.get("pageToken") ?? 0);
        return json(200, {
          items: names.slice(start, start + 3).map((n) => meta(n, objects.get(n)!)),
          ...(start + 3 < names.length ? { nextPageToken: String(start + 3) } : {}),
        });
      }
      const one = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
      if (one) {
        const objects = store.get(one[1]);
        if (!objects) return json(404, { error: { message: "bucket does not exist" } });
        const name = decodeURIComponent(one[2]);
        const object = objects.get(name);
        if (!object) return json(404, { error: { message: "No such object" } });
        if (req.method === "DELETE") {
          objects.delete(name);
          return res.writeHead(204).end();
        }
        const generation = url.searchParams.get("generation");
        if (generation !== null && generation !== String(object.generation)) return json(404, { error: { message: "No such object (old generation)" } });
        if (url.searchParams.get("alt") === "media") return res.writeHead(200, { "content-type": object.contentType }).end(object.bytes);
        return json(200, meta(name, object));
      }
      json(400, { error: { message: `unexpected ${req.method} ${url.pathname}` } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  afterAll(() => void server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, store, seen, gcloud: jsonApiGcloud({ base }) };
}

const BUCKET = "offmenu-manifests-not-a-google-project";
const file = (name: string, content: string) => {
  const path = join(work, name);
  writeFileSync(path, content);
  return path;
};
const gs = (name: string, bucket = BUCKET) => `gs://${bucket}/${name}`;

// ---- the argument lists ---------------------------------------------------------------------

test("cp: create-only refuses the second write with 412; a write at the current generation passes, a stale one is 412", async () => {
  const e = await emulator([BUCKET]);
  const f = file("a.json", '{"v":1}\n');
  assert.equal(
    (await e.gcloud(["storage", "cp", f, gs("releases/a.json"), "--if-generation-match=0", "--content-type=application/json", "--cache-control=no-store"]))
      .code,
    0,
  );
  const again = await e.gcloud(["storage", "cp", f, gs("releases/a.json"), "--if-generation-match=0"], { allowFailure: true });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /412|precondition/i);
  const generation = JSON.parse((await e.gcloud(["storage", "objects", "describe", gs("releases/a.json"), "--format=json(generation)"])).stdout).generation;
  assert.match(generation, /^[0-9]+$/);
  assert.equal((await e.gcloud(["storage", "cp", file("b.json", '{"v":2}\n'), gs("releases/a.json"), `--if-generation-match=${generation}`])).code, 0);
  const stale = await e.gcloud(["storage", "cp", f, gs("releases/a.json"), `--if-generation-match=${generation}`], { allowFailure: true });
  assert.match(stale.stderr, /412/);
  assert.equal(e.store.get(BUCKET)!.get("releases/a.json")!.contentType, "application/octet-stream", "the content type of the last write");
  assert.equal((await e.gcloud(["storage", "cat", gs("releases/a.json")])).stdout, '{"v":2}\n');
});

test("cat: one object at its generation; a missing object, an old generation and a missing bucket read as not found", async () => {
  const e = await emulator([BUCKET]);
  await e.gcloud(["storage", "cp", file("c.json", "one"), gs("x/c.json"), "--if-generation-match=0"]);
  const generation = e.store.get(BUCKET)!.get("x/c.json")!.generation;
  assert.equal((await e.gcloud(["storage", "cat", `${gs("x/c.json")}#${generation}`])).stdout, "one");
  for (const url of [gs("x/none.json"), `${gs("x/c.json")}#1`, gs("x/c.json", "offmenu-nobucket-x")]) {
    const result = await e.gcloud(["storage", "cat", url], { allowFailure: true });
    assert.equal(result.code, 1, url);
    assert.ok(notFound(result.stderr) || /404/.test(result.stderr), `${url}: ${result.stderr}`);
  }
  assert.equal((await e.gcloud(["storage", "cat", gs("x/c.json"), gs("x/c.json")])).stdout, "oneone");
});

test("objects list: /* is one level, /** every level, a bare URL one object; the fields are gcloud's; pages are followed; a missing bucket is not found", async () => {
  const e = await emulator([BUCKET]);
  for (const name of ["p/a.json", "p/b.json", "p/c.json", "p/d.json", "p/sub/e.json", "q/f.json"])
    await e.gcloud(["storage", "cp", file("l.json", name), gs(name), "--if-generation-match=0"]);
  const list = async (url: string, fields = "name,generation,md5_hash,creation_time,size") =>
    JSON.parse((await e.gcloud(["storage", "objects", "list", url, `--format=json(${fields})`])).stdout) as Record<string, unknown>[];
  assert.deepEqual(
    (await list(gs("p/*"), "name")).map((o) => o.name),
    ["p/a.json", "p/b.json", "p/c.json", "p/d.json"],
  );
  assert.deepEqual(
    (await list(gs("p/**"), "name")).map((o) => o.name),
    ["p/a.json", "p/b.json", "p/c.json", "p/d.json", "p/sub/e.json"],
  );
  const [one] = await list(gs("q/f.json"));
  assert.deepEqual(Object.keys(one).sort(), ["creation_time", "generation", "md5_hash", "name", "size"]);
  assert.equal(one.md5_hash, md5("q/f.json"));
  assert.equal(one.size, "q/f.json".length);
  assert.equal(typeof one.generation, "string");
  // Fields that gcloud leaves out for a live object are left out (noncurrent_time and the others).
  assert.deepEqual(Object.keys((await list(gs("q/*"), "name,noncurrent_time,time_deleted,soft_delete_time"))[0]), ["name"]);
  assert.deepEqual(await list(gs("none/*"), "name"), []);
  const missing = await e.gcloud(["storage", "objects", "list", gs("q/g.json"), "--format=json(name)"], { allowFailure: true });
  assert.match(missing.stderr, /matched no objects/);
  const nobucket = await e.gcloud(["storage", "objects", "list", gs("p/*", "offmenu-nobucket-x"), "--format=json(name)"], { allowFailure: true });
  assert.match(nobucket.stderr, /gs:\/\/offmenu-nobucket-x not found: 404/);
});

test("rm: with --if-generation-match it checks the generation itself (the emulator would not); without it, it just deletes", async () => {
  const e = await emulator([BUCKET]);
  await e.gcloud(["storage", "cp", file("r.json", "r"), gs("releases/r.json"), "--if-generation-match=0"]);
  const generation = String(e.store.get(BUCKET)!.get("releases/r.json")!.generation);
  const stale = await e.gcloud(["storage", "rm", gs("releases/r.json"), "--if-generation-match=1"], { allowFailure: true });
  assert.ok(!e.seen.some((r) => r.method === "DELETE"), "a stale guard sends no DELETE");
  assert.match(stale.stderr, /412/);
  assert.ok(e.store.get(BUCKET)!.has("releases/r.json"), "a changed object stays");
  assert.equal((await e.gcloud(["storage", "rm", gs("releases/r.json"), `--if-generation-match=${generation}`])).code, 0);
  assert.ok(
    e.seen.some((r) => r.method === "DELETE" && r.query === `ifGenerationMatch=${generation}`),
    "the DELETE carries ifGenerationMatch as well",
  );
  assert.ok(!e.store.get(BUCKET)!.has("releases/r.json"));
  const gone = await e.gcloud(["storage", "rm", gs("releases/r.json"), `--if-generation-match=${generation}`], { allowFailure: true });
  assert.match(gone.stderr, /matched no objects[\s\S]*not found: 404/, "an object that is not there reads as gcloud's not found, not as a failed precondition");
  assert.ok(notFound(gone.stderr));
  await e.gcloud(["storage", "cp", file("r2.json", "r"), gs("sleep/s.json"), "--if-generation-match=0"]);
  assert.equal((await e.gcloud(["storage", "rm", gs("sleep/s.json")])).code, 0);
  assert.match((await e.gcloud(["storage", "rm", gs("sleep/s.json")], { allowFailure: true })).stderr, /matched no objects/);
});

test("rsync: uploads what changed by MD5, removes what is not in the folder, leaves the rest", async () => {
  const e = await emulator([BUCKET]);
  const dir = join(work, "tree");
  mkdirSync(join(dir, "hello"), { recursive: true });
  writeFileSync(join(dir, ".offmenu-generated"), "marker\n");
  writeFileSync(join(dir, "hello", "deployment-hello.yaml"), "{}\n");
  writeFileSync(join(dir, "hello", "namespace-hello.yaml"), "{}\n");
  await e.gcloud(["storage", "cp", file("o.json", "other"), gs("releases/keep.json"), "--if-generation-match=0"]);
  const args = ["storage", "rsync", dir, gs("offmenu"), "--recursive", "--delete-unmatched-destination-objects", "--checksums-only"];
  assert.match((await e.gcloud(args)).stderr, /3 uploaded, 0 removed/);
  assert.deepEqual([...e.store.get(BUCKET)!.keys()].sort(), [
    "offmenu/.offmenu-generated",
    "offmenu/hello/deployment-hello.yaml",
    "offmenu/hello/namespace-hello.yaml",
    "releases/keep.json",
  ]);
  assert.match((await e.gcloud(args)).stderr, /0 uploaded, 0 removed, 3 unchanged/);
  writeFileSync(join(dir, "hello", "deployment-hello.yaml"), '{"changed":true}\n');
  rmSync(join(dir, "hello", "namespace-hello.yaml"));
  assert.match((await e.gcloud(args)).stderr, /1 uploaded, 1 removed/);
  assert.deepEqual([...e.store.get(BUCKET)!.keys()].sort(), ["offmenu/.offmenu-generated", "offmenu/hello/deployment-hello.yaml", "releases/keep.json"]);
  const nobucket = await e.gcloud(
    ["storage", "rsync", dir, gs("offmenu", "offmenu-nobucket-x"), "--recursive", "--delete-unmatched-destination-objects", "--checksums-only"],
    { allowFailure: true },
  );
  assert.match(nobucket.stderr, /not found: 404/);
});

test("anything else is refused in one line: another gcloud command, another flag, another list shape; a failure rejects without allowFailure; no request carries credentials", async () => {
  const e = await emulator([BUCKET]);
  await assert.rejects(e.gcloud(["artifacts", "docker", "images", "list"]), /the local profile has no gcloud/);
  for (const args of [
    ["storage", "ls", gs("x/**")],
    ["storage", "cp", file("z", "z"), gs("x/z"), "--recursive"],
    ["storage", "objects", "list", gs("x/*/y"), "--format=json(name)"],
    ["storage", "objects", "list", gs("x/*"), "--format=json(secret)"],
    ["storage", "objects", "list", gs("x/*")],
    ["storage", "rsync", work, gs("x"), "--recursive"],
    ["storage", "cat", "/etc/passwd"],
  ]) {
    const result = await e.gcloud(args, { allowFailure: true });
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.stderr, /^ERROR: /, args.join(" "));
  }
  await assert.rejects(e.gcloud(["storage", "cat", gs("x/none")]), /^Error: gcloud failed \(1\): /);
  const unreachable = await jsonApiGcloud({ base: "http://127.0.0.1:1", timeout: 2000 })(["storage", "cat", gs("x/none")], { allowFailure: true });
  assert.match(unreachable.stderr, /could not be reached/);
  assert.ok(e.seen.length > 0 && e.seen.every((r) => r.authorization === undefined), "no Authorization header on any request");
});

// ---- the callers, through the route ----------------------------------------------------------

test("release records: create-only, conflict at a stale generation, restore, the listing", async () => {
  const e = await emulator([BUCKET]);
  const opts = { gcloud: e.gcloud };
  const record = { image: `registry.example/offmenu/notes@sha256:${"a".repeat(64)}`, meta: { deployedAt: "2026-12-01T00:00:00.000Z" } };
  assert.deepEqual(await readRelease(BUCKET, "notes", opts), { record: null, generation: "0" });
  const first = await writeRelease(BUCKET, "notes", record, "0", opts);
  await assert.rejects(writeRelease(BUCKET, "notes", record, "0", opts), ReleaseConflict);
  const read = await readRelease(BUCKET, "notes", opts);
  assert.deepEqual(read, { record, generation: first });
  const second = await writeRelease(BUCKET, "notes", { ...record, meta: { deployedAt: "2026-12-02T00:00:00.000Z" } }, first, opts);
  await assert.rejects(writeRelease(BUCKET, "notes", record, first, opts), ReleaseConflict);
  assert.deepEqual((await readReleases(BUCKET, opts)).generations, { notes: second });
  await restoreRelease(BUCKET, "notes", record, second, opts);
  assert.deepEqual((await readRelease(BUCKET, "notes", opts)).record, record);
  await assert.rejects(restoreRelease(BUCKET, "notes", null, "1", opts), ReleaseConflict);
  const now = (await readRelease(BUCKET, "notes", opts)).generation;
  await restoreRelease(BUCKET, "notes", null, now, opts);
  assert.deepEqual(await readRelease(BUCKET, "notes", opts), { record: null, generation: "0" });
});

test("deploy log: a create-only record, the second is a LogConflict, readLog lists it", async () => {
  const log = "offmenu-deploy-log-not-a-google-project";
  const e = await emulator([log]);
  const record = makeLogRecord({
    app: "notes",
    kind: "container",
    digest: `sha256:${"b".repeat(64)}`,
    revision: null,
    time: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    deployer: "someone@example.com",
    source: "laptop",
  });
  const url = await writeLogRecord(log, record, { gcloud: e.gcloud });
  assert.match(url, /^gs:\/\/offmenu-deploy-log-not-a-google-project\/notes\/\d{8}T\d{6}Z-bbbbbbbbbbbb\.json$/);
  await assert.rejects(writeLogRecord(log, record, { gcloud: e.gcloud }), LogConflict);
  const read = await readLog(log, "notes", { gcloud: e.gcloud });
  assert.equal(read.total, 1);
  assert.deepEqual(read.entries[0].problems, []);
  assert.deepEqual(read.entries[0].record, record);
  assert.deepEqual((await readLog(log, "other", { gcloud: e.gcloud })).entries, []);
});

test("sleep, archive and warning records: write at a generation, read back, guarded delete", async () => {
  const e = await emulator([BUCKET]);
  const opts = { gcloud: e.gcloud };
  const sleep = { v: 1, asleepSince: "2026-12-01T12:00:00.000Z", reason: "idle", idleDays: 80 };
  await writeSleepRecord(BUCKET, "notes", sleep, "0", opts);
  const read = await readSleepRecords(BUCKET, opts);
  assert.deepEqual(read.records, { notes: sleep });
  assert.deepEqual(read.errors, []);
  await assert.rejects(writeSleepRecord(BUCKET, "notes", sleep, "0", opts), /412/);
  assert.deepEqual((await readRecords(BUCKET, "archive", opts)).records, {});
  await assert.rejects(deleteRecord(BUCKET, "sleep", "notes", "1", opts), /412/);
  await deleteRecord(BUCKET, "sleep", "notes", read.generations.notes, opts);
  assert.deepEqual((await readSleepRecords(BUCKET, opts)).records, {});
  const empty = await emulator([]);
  assert.deepEqual((await readSleepRecords(BUCKET, { gcloud: empty.gcloud })).errors, [], "a missing bucket is no records, as with gcloud");
});

test("the backup listing: live objects of <app>/ with sizes", async () => {
  const bucket = "offmenu-sqlite-backups-not-a-google-project";
  const e = await emulator([bucket]);
  for (const name of ["notes/app.db/ltx/0/0000000000000001-0000000000000001.ltx", "notes/app.db/ltx/9/0000000000000001-0000000000000001.ltx", "other/x"])
    await e.gcloud(["storage", "cp", file("ltx", "ltx-bytes"), gs(name, bucket), "--if-generation-match=0"]);
  const listed = await listBackup(bucket, "notes", { gcloud: e.gcloud, log: () => {} });
  assert.equal(listed?.length, 2);
  assert.ok(listed!.every((o) => o.name.startsWith("notes/") && Number(o.size) === 9 && typeof o.update_time === "string"));
  assert.deepEqual(await listBackup(bucket, "empty", { gcloud: e.gcloud, log: () => {} }), []);
});

test("publish: generated objects, the portal index and a removal, through the route, then nothing to do", async () => {
  const e = await emulator([BUCKET]);
  const TEST_APPS = here("../../platform/flux/test/apps");
  const HELLO = JSON.parse(readFileSync(here("../../platform/flux/test/releases/hello.json"), "utf8"));
  const quiet = () => {};
  const common = {
    apps: TEST_APPS,
    releases: { hello: HELLO },
    gcloud: e.gcloud,
    log: quiet,
    sqliteGrants: [],
    staticGrants: [],
    platformGrants: [],
    tier1Grants: {},
  };
  const result = await publish(common);
  assert.equal(result.uploaded, true);
  assert.equal(result.index, "written");
  const names = [...e.store.get(BUCKET)!.keys()];
  assert.ok(
    names.includes("offmenu/.offmenu-generated") && names.includes("offmenu/hello/deployment-hello.yaml") && names.includes("portal/apps.json"),
    names.join(" "),
  );
  assert.deepEqual(
    JSON.parse(e.store.get(BUCKET)!.get("portal/apps.json")!.bytes.toString("utf8")).apps.map((a: { name: string }) => a.name),
    ["hello"],
  );
  const again = await publish(common);
  assert.equal(again.uploaded, false);
  assert.equal(again.index, "unchanged");
  const dry = await publish({ ...common, dryRun: true });
  assert.equal(dry.plan.unchanged, true);
  // An object that left the generated set is removed from the folder, and only from it.
  e.store
    .get(BUCKET)!
    .set("offmenu/hello/extra-object.yaml", { bytes: Buffer.from("x"), generation: 5, contentType: "x", created: "2026-12-01T00:00:00.000Z" });
  const pruned = await publish({ ...common, allowPrune: true });
  assert.equal(pruned.uploaded, true);
  assert.ok(!e.store.get(BUCKET)!.has("offmenu/hello/extra-object.yaml"));
  assert.ok(e.store.get(BUCKET)!.has("portal/apps.json"));
  // A missing bucket is refused, as gcloud's 404 is.
  const none = await emulator([]);
  await assert.rejects(publish({ ...common, gcloud: none.gcloud }), /bucket offmenu-manifests-not-a-google-project does not exist/);
});

// ---- choosing the runner ---------------------------------------------------------------------

test("storageGcloudFor: the cloud profile runs gcloud with the same arguments as before; the local profile never calls it", async () => {
  const bin = join(work, "bin");
  mkdirSync(bin);
  const record = join(work, "gcloud-args");
  writeFileSync(join(bin, "gcloud"), `#!/bin/sh\nprintf '%s\\n' "$@" >>${record}\nprintf 'from-gcloud'\n`);
  chmodSync(join(bin, "gcloud"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    const cloud = await storageGcloudFor(TODAY)(["storage", "cat", gs("releases/notes.json")]);
    assert.equal(cloud.stdout, "from-gcloud");
    assert.deepEqual(readFileSync(record, "utf8").trim().split("\n"), [
      "storage",
      "cat",
      gs("releases/notes.json"),
      "--project=not-a-google-project",
      "--quiet",
    ]);
    rmSync(record);
    // The local profile's runner carries an S3 store on the port-forward, signed with the
    // installation's key pair, and runs no gcloud at all.
    const home = mkdtempSync(join(work, "home-"));
    ensureLocalCredentials(LOCAL_TEMPLATE, home);
    const local = storageGcloudFor(LOCAL_TEMPLATE, { base: "http://127.0.0.1:41235", home });
    // The store's record endpoint is storage.endpoint: probe records name the server, not this command's loopback port.
    assert.equal((storeOf(local) as { endpoint?: string } | null)?.endpoint, "http://storage.offmenu-storage.svc.cluster.local:4443");
    await assert.rejects(local(["storage", "cat", gs("x", LOCAL_TEMPLATE.manifests.bucket)]), /the caller must use its store/);
    await assert.rejects(local(["auth", "print-access-token"]), /has no Google provider, so it runs no gcloud/);
    assert.ok(!existsSync(record), "gcloud was not called");
    // Without the port-forward's address there is no store: only pods in the cluster reach storage.endpoint.
    assert.throws(() => storageGcloudFor(LOCAL_TEMPLATE, { home }), /port-forward/);
  } finally {
    process.env.PATH = saved;
  }
});

test("the local buckets are the five of the configuration; createBuckets creates each once", async () => {
  assert.deepEqual(localBuckets(LOCAL_TEMPLATE), [
    "offmenu-access-log-offmenu-local",
    "offmenu-deploy-log-offmenu-local",
    "offmenu-manifests-offmenu-local",
    "offmenu-sqlite-backups-offmenu-local",
    "offmenu-static-offmenu-local",
  ]);
});

// ---- The local S3 server ------------------------------------------------

test("the installation's key pair: made once with mode 0600, read back the same; a file others may read, or not one up wrote, is refused naming the file only", () => {
  const home = mkdtempSync(join(work, "home-"));
  assert.throws(
    () => localCredentials(LOCAL_TEMPLATE, home),
    /storage-credentials\.json: not the storage key pair offmenu up writes \(ENOENT\); run offmenu up/,
  );
  const made = ensureLocalCredentials(LOCAL_TEMPLATE, home);
  assert.match(made.accessKeyId, /^OFFMENU[A-Z0-9]{16}$/);
  assert.match(made.secretAccessKey, /^[A-Za-z0-9]{40}$/);
  assert.deepEqual(ensureLocalCredentials(LOCAL_TEMPLATE, home), made);
  const file = join(home, ".local/state/offmenu-local/storage-credentials.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o644);
  const refused = (() => {
    try {
      localCredentials(LOCAL_TEMPLATE, home);
      return "";
    } catch (error) {
      return error.message;
    }
  })();
  assert.match(refused, /mode lets others read it/);
  assert.ok(!refused.includes(made.secretAccessKey) && !refused.includes(made.accessKeyId));
  chmodSync(file, 0o600);
  writeFileSync(file, '{"accessKeyId":"x","secretAccessKey":"y"}', { mode: 0o600 });
  assert.throws(() => localCredentials(LOCAL_TEMPLATE, home), /not the storage key pair offmenu up writes; run offmenu up/);
  assert.throws(() => localCredentials(TODAY, home), /only in the local profile/);
  // A malformed file's error is fixed text; no part of a secret near the fault is quoted.
  const marker = "MARKERsecretABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
  writeFileSync(file, `{"accessKeyId":"OFFMENUAAAAAAAAAAAAAAAA","secretAccessKey":"${marker}"x}`, { mode: 0o600 });
  const broken = (() => {
    try {
      localCredentials(LOCAL_TEMPLATE, home);
      return null;
    } catch (error) {
      return error as Error & { cause?: unknown };
    }
  })();
  assert.ok(broken);
  assert.match(broken.message, /storage-credentials\.json: not the storage key pair offmenu up writes \(not JSON\); run offmenu up$/);
  assert.equal(broken.cause, undefined, "no cause carries the parser's text");
  for (let i = 0; i + 6 <= marker.length; i++) assert.ok(!broken.message.includes(marker.slice(i, i + 6)), marker.slice(i, i + 6));
});

test("the server's sign-in: the key pair may do everything, Litestream's own pair only the SQLite bucket, unsigned requests only read and list what pods read", () => {
  const admin = { accessKeyId: `OFFMENU${"A".repeat(16)}`, secretAccessKey: "s".repeat(40) };
  assert.throws(() => serverSignIn(LOCAL_TEMPLATE, admin), /litestreamKey is not made yet/, "the public stand-in never reaches the server");
  const litestreamKey = newLitestreamKey();
  assert.notDeepEqual(newLitestreamKey(), litestreamKey);
  const config = { ...LOCAL_TEMPLATE, local: { ...LOCAL_TEMPLATE.local!, litestreamKey } };
  const signIn = JSON.parse(serverSignIn(config, admin));
  const b = bucketsByPurpose(LOCAL_TEMPLATE);
  assert.deepEqual(
    signIn.identities.map((i: { name: string }) => i.name),
    ["offmenu-admin", "litestream", "anonymous"],
  );
  assert.deepEqual(signIn.identities[0].credentials, [{ accessKey: admin.accessKeyId, secretKey: admin.secretAccessKey }]);
  assert.deepEqual(signIn.identities[1].credentials, [{ accessKey: litestreamKey.accessKeyId, secretKey: litestreamKey.secretAccessKey }]);
  assert.deepEqual(signIn.identities[1].actions, [`Read:${b.sqliteBackups}`, `Write:${b.sqliteBackups}`, `List:${b.sqliteBackups}`]);
  assert.equal(signIn.identities[2].credentials, undefined);
  assert.ok(
    signIn.identities[2].actions.every((a: string) => /^(Read|List):/.test(a)),
    "unsigned requests never write",
  );
  // Exactly what pods read unsigned.
  assert.deepEqual(signIn.identities[2].actions, [
    `Read:${b.manifests}`,
    `List:${b.manifests}`,
    `Read:${b.static}`,
    `Read:${b.accessLog}`,
    `List:${b.deployLog}`,
  ]);
  assert.ok(!signIn.identities[2].actions.some((a: string) => a.endsWith(`:${b.sqliteBackups}`)), "unsigned requests never read the SQLite backups");
  const secret = JSON.parse(serverSecret(config, admin));
  assert.deepEqual([secret.kind, secret.type, secret.metadata.namespace, secret.metadata.name], ["Secret", "Opaque", "offmenu-storage", "storage-config"]);
  assert.ok(!JSON.stringify(secret.metadata).includes(admin.secretAccessKey), "no value in the metadata");
  assert.deepEqual(JSON.parse(Buffer.from(secret.data["s3.json"], "base64").toString("utf8")), signIn);
});

test("up's storage step against a fake S3: create the buckets once (the deploy log's with Object Lock), probe each, then a writer's store writes", async () => {
  const home = mkdtempSync(join(work, "home-"));
  const admin = ensureLocalCredentials(LOCAL_TEMPLATE, home);
  const s3 = fakeS3({ buckets: [], credentials: admin, host: "127.0.0.1:41235" });
  const endpoint = s3.endpoint;
  const options = { endpoint, home, fetchImpl: s3.fetchImpl as never };
  const store = laptopS3Store(LOCAL_TEMPLATE, { ...options, role: "probe" });
  const buckets = bucketsByPurpose(LOCAL_TEMPLATE);
  for (const [purpose, bucket] of Object.entries(buckets))
    assert.equal(await store.createBucket(bucket, purpose === "deployLog" ? { objectLockDays: 400 } : {}), "created");
  assert.equal(await store.createBucket(buckets.manifests), "exists");
  assert.deepEqual(await store.objectLock(buckets.deployLog), { versioning: true, days: 400 });
  const writer = laptopS3Store(LOCAL_TEMPLATE, options);
  await assert.rejects(writer.put(buckets.manifests, "offmenu/x.yaml", Buffer.from("x"), { contentType: "text/plain" }), /run offmenu doctor --probe-storage/);
  await assert.rejects(writer.createBucket("offmenu-other-offmenu-local"), /only the capability probe's store creates buckets/);
  for (const [purpose, bucket] of Object.entries(buckets) as [Parameters<typeof probe>[2], string][]) {
    const result = await probe(store, bucket, purpose, { profile: "local" });
    assert.ok(result.ok, result.lines.join("; "));
    await writeProbeRecord(store, buckets.manifests, result);
  }
  await writer.put(buckets.manifests, "offmenu/x.yaml", Buffer.from("x"), { contentType: "text/plain", ifAbsent: true });
  assert.equal((await writer.get(buckets.manifests, "offmenu/x.yaml"))!.body.toString(), "x");
});

test("a probe through one port-forward lets a writer through another write: the records name storage.endpoint, not the loopback port", async () => {
  const home = mkdtempSync(join(work, "home-"));
  ensureLocalCredentials(LOCAL_TEMPLATE, home);
  const s3 = fakeS3({ buckets: [], host: "127.0.0.1:41235" });
  // Every port-forward reaches the same server; the fake answers on one host, so other ports are rewritten to it.
  const via = (port: number) => ({
    endpoint: `http://127.0.0.1:${port}`,
    home,
    fetchImpl: ((url: string, init: never) => s3.fetchImpl(url.replace(`127.0.0.1:${port}`, "127.0.0.1:41235"), init)) as never,
  });
  const store = laptopS3Store(LOCAL_TEMPLATE, { ...via(41235), role: "probe" });
  const buckets = bucketsByPurpose(LOCAL_TEMPLATE);
  for (const [purpose, bucket] of Object.entries(buckets)) await store.createBucket(bucket, purpose === "deployLog" ? { objectLockDays: 400 } : {});
  for (const [purpose, bucket] of Object.entries(buckets) as [Parameters<typeof probe>[2], string][])
    await writeProbeRecord(store, buckets.manifests, await probe(store, bucket, purpose, { profile: "local" }));
  const record = JSON.parse(s3.store.get(buckets.manifests)!.get(`storage-probe/${buckets.manifests}.json`)!.bytes.toString("utf8"));
  assert.equal(record.endpoint, "http://storage.offmenu-storage.svc.cluster.local:4443");
  await laptopS3Store(LOCAL_TEMPLATE, via(41299)).put(buckets.manifests, "releases/notes.json", Buffer.from("{}"), {
    contentType: "application/json",
    ifAbsent: true,
  });
});

// ---- the laptop's port-forward ---------------------------------------------------------------

test("forwardArgs: the local cluster's own kubeconfig and context, the S3 server's Service, loopback only; never a cloud profile or another context", () => {
  assert.deepEqual(forwardArgs(LOCAL_TEMPLATE, "/k/kubeconfig"), [
    "--kubeconfig",
    "/k/kubeconfig",
    "--context",
    "kind-offmenu-local",
    "--namespace",
    "offmenu-storage",
    "port-forward",
    "--address",
    "127.0.0.1",
    "service/storage",
    ":4443",
  ]);
  assert.throws(() => forwardArgs(TODAY, "/k"), /only in the local profile/);
  assert.throws(
    () => forwardArgs({ ...LOCAL_TEMPLATE, cluster: { ...LOCAL_TEMPLATE.cluster, context: "gke_x_y_offmenu" } }, "/k"),
    /only the context kind-offmenu-local/,
  );
});

test("withStorageForward: runs kubectl with those arguments, hands over its loopback address, stops it afterwards, also when use() throws", async () => {
  const bin = join(work, "fake-kubectl");
  const args = join(work, "kubectl-args");
  const term = join(work, "kubectl-term");
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s\\n' "$@" >${args}\ntrap 'echo stopped >${term}; exit 0' TERM\necho "Forwarding from 127.0.0.1:41234 -> 4443"\necho "Forwarding from [::1]:41234 -> 4443"\nwhile :; do sleep 0.05; done\n`,
  );
  chmodSync(bin, 0o755);
  const seen = await withStorageForward(LOCAL_TEMPLATE, async (base) => base, { testOnlyKubeconfig: "/k/kubeconfig", kubectl: bin });
  assert.equal(seen, "http://127.0.0.1:41234");
  assert.deepEqual(readFileSync(args, "utf8").trim().split("\n"), forwardArgs(LOCAL_TEMPLATE, "/k/kubeconfig"));
  const stopped = async () => {
    for (let i = 0; i < 60 && !existsSync(term); i++) await new Promise((r) => setTimeout(r, 50));
    return existsSync(term);
  };
  assert.ok(await stopped(), "the port-forward was stopped");
  rmSync(term);
  await assert.rejects(
    withStorageForward(
      LOCAL_TEMPLATE,
      async () => {
        throw new Error("boom");
      },
      { testOnlyKubeconfig: "/k/kubeconfig", kubectl: bin },
    ),
    /boom/,
  );
  assert.ok(await stopped(), "also stopped after an error");
  const failing = join(work, "failing-kubectl");
  writeFileSync(failing, '#!/bin/sh\necho "error: services \\"storage\\" not found" >&2\nexit 1\n');
  chmodSync(failing, 0o755);
  await assert.rejects(
    withStorageForward(LOCAL_TEMPLATE, async () => "x", { testOnlyKubeconfig: "/k/kubeconfig", kubectl: failing }),
    /ended \(1\): error: services "storage" not found/,
  );
  await assert.rejects(
    withStorageForward(TODAY, async () => "x", { kubectl: failing }),
    /only in the local profile/,
  );
});

// ---- hardening ------------------------------------------------------------------------------

test("an object name with an empty, . or .. segment is refused before any request: rm of gs://bucket/.. would have addressed the bucket", async () => {
  const e = await emulator([BUCKET]);
  for (const name of ["..", ".", "a/../b", "a//b", "a/.", "../x", "a/", "x/.."]) {
    for (const args of [
      ["storage", "rm", gs(name)],
      ["storage", "cat", gs(name)],
      ["storage", "cp", file("n.json", "n"), gs(name)],
      ["storage", "objects", "describe", gs(name), "--format=json(name)"],
    ]) {
      const result = await e.gcloud(args, { allowFailure: true });
      assert.equal(result.code, 1, `${args[1]} ${name}`);
      assert.match(result.stderr, /not an object name|not a gs:\/\/ object URL/, `${args[1]} ${name}`);
    }
  }
  assert.deepEqual(e.seen, [], "no request was sent for any of them");
  // A leading dot in a name is fine, and rsync's destination may end in a slash.
  assert.equal((await e.gcloud(["storage", "cp", file("n2.json", "n"), gs("offmenu/.offmenu-generated"), "--if-generation-match=0"])).code, 0);
});

test("a guarded delete of a missing object reads as not found (restoreRelease says removing failed, not conflict); rsync refuses a generation; a local error is reported as itself", async () => {
  const e = await emulator([BUCKET]);
  const gone = await e.gcloud(["storage", "rm", gs("releases/none.json"), "--if-generation-match=5"], { allowFailure: true });
  assert.ok(notFound(gone.stderr), gone.stderr);
  assert.doesNotMatch(gone.stderr, /412|precondition/i);
  const error = await restoreRelease(BUCKET, "none", null, "5", { gcloud: e.gcloud }).then(
    () => null,
    (caught: Error) => caught,
  );
  assert.ok(error && !(error instanceof ReleaseConflict) && /removing .* failed/.test(error.message), String(error));
  const rsync = await e.gcloud(["storage", "rsync", work, `${gs("offmenu")}#12`, "--recursive", "--delete-unmatched-destination-objects", "--checksums-only"], {
    allowFailure: true,
  });
  assert.match(rsync.stderr, /rsync does not write to a generation/);
  const missing = await e.gcloud(["storage", "cp", join(work, "no-such-file"), gs("x/y.json")], { allowFailure: true });
  assert.match(missing.stderr, /ENOENT/);
  assert.doesNotMatch(missing.stderr, /could not be reached/);
});

test("withStorageForward: a kubeconfig outside cluster.stateDir is refused unless the caller says it is a test; inside it, and the default, are accepted", async () => {
  const bin = join(work, "kubectl-for-kubeconfig");
  writeFileSync(bin, `#!/bin/sh\necho "Forwarding from 127.0.0.1:41235 -> 4443"\nwhile :; do sleep 0.05; done\n`);
  chmodSync(bin, 0o755);
  const stateDir = join(work, "state");
  const config = { ...LOCAL_TEMPLATE, cluster: { ...LOCAL_TEMPLATE.cluster, stateDir } };
  for (const outside of ["/etc/kubeconfig", join(homedir(), ".kube", "config"), join(stateDir, "..", "kubeconfig"), `${stateDir}-other/kubeconfig`, stateDir]) {
    await assert.rejects(
      withStorageForward(config, async () => "x", { kubeconfig: outside, kubectl: bin }),
      /only a kubeconfig inside .*stateDir/,
      outside,
    );
  }
  assert.equal(await withStorageForward(config, async (base) => base, { kubeconfig: join(stateDir, "kubeconfig"), kubectl: bin }), "http://127.0.0.1:41235");
  assert.equal(await withStorageForward(config, async (base) => base, { kubectl: bin }), "http://127.0.0.1:41235");
  assert.equal(await withStorageForward(config, async (base) => base, { testOnlyKubeconfig: "/anywhere/kubeconfig", kubectl: bin }), "http://127.0.0.1:41235");
});

test("withStorageForward: SIGTERM or SIGINT to the Node process stops kubectl too, and the process still ends by that signal", async () => {
  const bin = join(work, "kubectl-for-signal");
  const term = join(work, "signal-term");
  writeFileSync(bin, `#!/bin/sh\ntrap 'echo stopped >${term}; exit 0' TERM\necho "Forwarding from 127.0.0.1:41236 -> 4443"\nwhile :; do sleep 0.05; done\n`);
  chmodSync(bin, 0o755);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    rmSync(term, { force: true });
    const program = `
      import { withStorageForward } from ${JSON.stringify(here("./storage-local.ts"))};
      import { LOCAL_TEMPLATE } from ${JSON.stringify(here("../../generator/testdata/local/outputs.ts"))};
      await withStorageForward(LOCAL_TEMPLATE, async () => { console.log("inside"); await new Promise(() => {}); }, { testOnlyKubeconfig: "/k/kubeconfig", kubectl: ${JSON.stringify(bin)} });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", program], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the program did not reach use()")), 20_000);
      child.stdout.on("data", (d) => String(d).includes("inside") && (clearTimeout(timer), resolve()));
      child.on("close", () => reject(new Error("the program ended early")));
    });
    child.kill(signal);
    const ended = await new Promise<string | null>((resolve) => child.on("close", (_code, by) => resolve(by)));
    assert.equal(ended, signal, "the process ends by the signal it got");
    for (let i = 0; i < 60 && !existsSync(term); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(term), `kubectl was stopped on ${signal}`);
  }
});
