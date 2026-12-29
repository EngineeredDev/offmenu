// The ObjectStore contract (types.ts), the same cases against three back ends:
//   fake Cloud Storage  jsonApiStore over the in-memory JSON API (testdata/memory-json-api.ts)
//   emulator            gcloudStore over the local profile's route (storage-local.ts jsonApiGcloud), against the same
//                       in-memory API behaving as fake-gcs-server (DELETE ignores its condition; the route checks it)
//   fake S3             s3Store over the in-memory S3 server (testdata/fake-s3.ts), every request signed and checked,
//                       writes allowed by a passing capability probe record that the probe itself wrote
//   memory store        the Map store of the exhaustive slot claim interleavings (testdata/memory-store.ts), proving it
//                       keeps the same contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";

import { gcloudStore } from "../../infra/scripts/storage-gcloud.ts";
import { jsonApiGcloud } from "../../infra/scripts/testdata/gcloud-json-api.ts";
import { jsonApiStore } from "./gcs.ts";
import { probe, writeProbeRecord } from "./probe.ts";
import { s3Store } from "./s3.ts";
import { BucketMissing, PreconditionFailed, RevisionGone, StoreError } from "./types.ts";
import type { ObjectStore, Revision } from "./types.ts";
import { fakeS3 } from "./testdata/fake-s3.ts";
import { memoryJsonApi } from "./testdata/memory-json-api.ts";
import { memoryStore } from "./testdata/memory-store.ts";

const BUCKET = "offmenu-manifests-test";
const MISSING = "offmenu-no-such-bucket";
/** The servers' clock runs three hours ahead of this machine's: a store's time must be the server's. */
const SKEW = 3 * 60 * 60 * 1000;
const serverNow = () => new Date(Date.now() + SKEW);
const md5 = (text: string) => createHash("md5").update(text).digest("hex");
// AWS's published sample key (sigv4.ts tests): not a secret.
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };

interface Backend {
  name: string;
  make(): Promise<ObjectStore>;
}

const BACKENDS: Backend[] = [
  {
    name: "fake Cloud Storage",
    async make() {
      const api = memoryJsonApi([BUCKET], { now: serverNow });
      return jsonApiStore({ base: "https://storage.test", token: null, fetchImpl: api.fetchImpl });
    },
  },
  {
    name: "emulator",
    async make() {
      const api = memoryJsonApi([BUCKET], { now: serverNow, deleteIgnoresCondition: true });
      return gcloudStore(jsonApiGcloud({ base: "http://emulator.test", fetchImpl: api.fetchImpl }));
    },
  },
  {
    name: "fake S3",
    async make() {
      const server = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS, now: serverNow });
      const options = { endpoint: server.endpoint, region: "us-east-1", pathStyle: true, credentials: CREDENTIALS, fetchImpl: server.fetchImpl };
      const prober = s3Store({ ...options, writes: "probe" });
      const result = await probe(prober, BUCKET, "manifests", { profile: "local" });
      assert.equal(result.ok, true, result.lines.join("\n"));
      await writeProbeRecord(prober, BUCKET, result);
      return s3Store({ ...options, writes: { probeRecords: BUCKET, profile: "local", buckets: { manifests: BUCKET } } });
    },
  },
  {
    name: "memory store",
    async make() {
      return memoryStore([BUCKET], { now: serverNow }).store;
    },
  },
];

const put = (store: ObjectStore, key: string, text: string, condition: { ifAbsent: true } | { ifRevision: Revision } | object = {}) =>
  store.put(BUCKET, key, Buffer.from(text), { contentType: "application/json", ...condition });
const revisionOf = async (store: ObjectStore, key: string) => (await store.head(BUCKET, key, { fields: ["revision"] }))!.revision;

const CASES: [string, (store: ObjectStore) => Promise<void>][] = [
  [
    "create-only: a second create-only write of one key is refused",
    async (store) => {
      await put(store, "records/a.json", '{"v":1}\n', { ifAbsent: true });
      await assert.rejects(put(store, "records/a.json", '{"v":2}\n', { ifAbsent: true }), PreconditionFailed);
      assert.equal((await store.get(BUCKET, "records/a.json"))!.body.toString(), '{"v":1}\n');
    },
  ],
  [
    "revision-matched replace: a stale revision is refused, the current one replaces",
    async (store) => {
      await put(store, "records/a.json", "one", { ifAbsent: true });
      const first = await revisionOf(store, "records/a.json");
      await put(store, "records/a.json", "two", { ifRevision: first });
      await assert.rejects(put(store, "records/a.json", "three", { ifRevision: first }), PreconditionFailed);
      const second = await revisionOf(store, "records/a.json");
      assert.notEqual(second, first);
      assert.equal((await store.get(BUCKET, "records/a.json", { revision: second }))!.body.toString(), "two");
    },
  ],
  [
    "read at a revision: that revision, or RevisionGone; never another one",
    async (store) => {
      await put(store, "records/a.json", "one");
      const first = await revisionOf(store, "records/a.json");
      await put(store, "records/a.json", "two");
      await assert.rejects(store.get(BUCKET, "records/a.json", { revision: first }), RevisionGone);
      assert.equal(await store.get(BUCKET, "records/none.json"), null);
      assert.equal(await store.head(BUCKET, "records/none.json"), null);
    },
  ],
  [
    "revision-matched delete: a stale revision is refused; the current one deletes",
    async (store) => {
      await put(store, "records/a.json", "one");
      const first = await revisionOf(store, "records/a.json");
      await put(store, "records/a.json", "two");
      await assert.rejects(store.delete(BUCKET, "records/a.json", { ifRevision: first }), PreconditionFailed);
      assert.equal(await store.delete(BUCKET, "records/a.json", { ifRevision: await revisionOf(store, "records/a.json") }), "deleted");
      assert.equal(await store.head(BUCKET, "records/a.json"), null);
    },
  ],
  [
    "a re-created object (new content) has a new revision: a delete holding the old one is refused",
    async (store) => {
      await put(store, "preview-slots/notes/1.json", '{"nonce":"a"}', { ifAbsent: true });
      const old = await revisionOf(store, "preview-slots/notes/1.json");
      await store.delete(BUCKET, "preview-slots/notes/1.json", { ifRevision: old });
      await put(store, "preview-slots/notes/1.json", '{"nonce":"b"}', { ifAbsent: true });
      assert.notEqual(await revisionOf(store, "preview-slots/notes/1.json"), old);
      await assert.rejects(store.delete(BUCKET, "preview-slots/notes/1.json", { ifRevision: old }), PreconditionFailed);
      assert.ok(await store.head(BUCKET, "preview-slots/notes/1.json"));
    },
  ],
  [
    "a plain delete: deleted, then absent",
    async (store) => {
      await put(store, "site-pv1/index.html", "x");
      assert.equal(await store.delete(BUCKET, "site-pv1/index.html"), "deleted");
      assert.equal(await store.delete(BUCKET, "site-pv1/index.html"), "absent");
    },
  ],
  [
    "listing: every page, one level or all levels, an empty prefix is [], a missing bucket throws BucketMissing",
    async (store) => {
      for (const key of ["l/a.json", "l/b.json", "l/c.json", "l/d.json", "l/deep/e.json", "other/x.json"]) await put(store, key, key);
      assert.deepEqual(
        (await store.list(BUCKET, "l/", { recursive: true, fields: [] })).map((o) => o.key),
        ["l/a.json", "l/b.json", "l/c.json", "l/d.json", "l/deep/e.json"],
      );
      assert.deepEqual(
        (await store.list(BUCKET, "l/", { recursive: false, fields: ["revision"] })).map((o) => o.key),
        ["l/a.json", "l/b.json", "l/c.json", "l/d.json"],
      );
      assert.deepEqual(await store.list(BUCKET, "nothing/", { recursive: true }), []);
      await assert.rejects(store.list(MISSING, "x/", { recursive: true }), BucketMissing);
    },
  ],
  [
    "metadata: the revision, the hex MD5, the size and a creation time the server set",
    async (store) => {
      await put(store, "m/a.json", '{"v":1}\n');
      const [listed] = await store.list(BUCKET, "m/", { recursive: true, fields: ["revision", "md5", "created", "size"] });
      assert.equal(listed.key, "m/a.json");
      assert.ok(listed.revision);
      assert.equal(listed.md5, md5('{"v":1}\n'));
      assert.equal(listed.size, 8);
      assert.ok(Math.abs(Date.parse(listed.created) - serverNow().getTime()) < 60_000, `created ${listed.created} is the server's time`);
      const head = (await store.head(BUCKET, "m/a.json", { fields: ["revision", "created"] }))!;
      assert.equal(head.revision, listed.revision);
      assert.ok(Math.abs(Date.parse(head.created) - serverNow().getTime()) < 60_000);
    },
  ],
  [
    "serverTime: the server's clock, not this machine's; nothing is left under the scratch prefix",
    async (store) => {
      const time = await store.serverTime(BUCKET, "preview-slots/.clock/");
      assert.match(time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.ok(Math.abs(Date.parse(time) - serverNow().getTime()) < 60_000, `${time} is the server's time`);
      assert.ok(Math.abs(Date.parse(time) - Date.now()) > SKEW / 2, "not the local clock");
      assert.deepEqual(await store.list(BUCKET, "preview-slots/.clock/", { recursive: true, fields: [] }), []);
    },
  ],
  [
    "a malformed precondition throws before anything is written",
    async (store) => {
      for (const options of [{ ifRevision: undefined }, { ifRevision: "" }, { ifRevision: "1", ifAbsent: true }, { ifAbsent: false }] as never[]) {
        await assert.rejects(store.put(BUCKET, "p/a.json", Buffer.from("x"), options), TypeError, JSON.stringify(options));
        await assert.rejects(store.delete(BUCKET, "p/a.json", options), TypeError, JSON.stringify(options));
      }
      assert.equal(await store.head(BUCKET, "p/a.json"), null);
    },
  ],
  [
    "a conditional delete of an absent object is an error, never 'absent'",
    async (store) => {
      await put(store, "g/a.json", "x");
      const revision = await revisionOf(store, "g/a.json");
      await store.delete(BUCKET, "g/a.json");
      await assert.rejects(store.delete(BUCKET, "g/a.json", { ifRevision: revision }), StoreError);
    },
  ],
];

for (const backend of BACKENDS) {
  for (const [name, run] of CASES) {
    test(`${backend.name}: ${name}`, async () => run(await backend.make()));
  }
}

test("the matrix: every case runs against each of the back ends", () => {
  assert.deepEqual(
    BACKENDS.map((b) => b.name),
    ["fake Cloud Storage", "emulator", "fake S3", "memory store"],
  );
  assert.equal(CASES.length, 11);
});
