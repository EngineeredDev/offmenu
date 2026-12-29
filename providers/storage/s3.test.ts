// The S3 store (s3.ts) beyond the shared contract (contract.test.ts): the requests it sends, its
// refusals, the listing that is never read as complete by mistake, the probe record every write needs, and errors that
// never hold a secret, a signature or an Authorization header.
import assert from "node:assert/strict";
import { test } from "vitest";

import { probe, probeRecordKey, writeProbeRecord, PROBE } from "./probe.ts";
import { credentialsFromEnv, ProbeRequired, s3Store } from "./s3.ts";
import type { S3StoreOptions } from "./s3.ts";
import { PreconditionFailed, StoreError, asRevision } from "./types.ts";
import type { ApiFetch, StorageRequestInit } from "./gcs.ts";
import { fakeS3 } from "./testdata/fake-s3.ts";
import type { FakeS3Options } from "./testdata/fake-s3.ts";

const BUCKET = "offmenu-manifests-test";
const STATIC = "offmenu-static-test";
// AWS's published sample key (sigv4.ts tests): not a secret.
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const ETAG = asRevision(`"${"0".repeat(32)}"`);
/** A writer's store: the installation's two test buckets, the local profile. */
const WRITER = { probeRecords: BUCKET, profile: "local" as const, buckets: { manifests: BUCKET, static: STATIC } };

/** A fake server and a writer store with a passing probe record for each bucket (the probe wrote them). */
async function probed(options: Partial<FakeS3Options> = {}, store: Partial<S3StoreOptions> = {}) {
  const server = fakeS3({ buckets: [BUCKET, STATIC], credentials: CREDENTIALS, ...options });
  const base = { endpoint: server.endpoint, region: "us-east-1", pathStyle: true, credentials: CREDENTIALS, fetchImpl: server.fetchImpl, ...store };
  const prober = s3Store({ ...base, writes: "probe" });
  await writeProbeRecord(prober, BUCKET, await probe(prober, BUCKET, "manifests", { profile: "local" }));
  await writeProbeRecord(prober, BUCKET, await probe(prober, STATIC, "static", { profile: "local" }));
  return { server, base, store: s3Store({ ...base, writes: WRITER }) };
}

/** A fetch that records each request and answers from `answer`. */
function recording(answer: (url: URL, init: StorageRequestInit) => Response) {
  const requests: { method: string; url: URL; init: StorageRequestInit }[] = [];
  const fetchImpl: ApiFetch = async (url, init) => {
    const u = new URL(url);
    requests.push({ method: init.method ?? "GET", url: u, init });
    return answer(u, init);
  };
  return { requests, fetchImpl };
}
const listXml = (body: string) => new Response(`<?xml version="1.0"?><ListBucketResult>${body}</ListBucketResult>`, { status: 200 });

test("addresses: path style and virtual-hosted, a custom port, each key segment encoded once, the listing's query", async () => {
  const { requests, fetchImpl } = recording(() => listXml("<IsTruncated>false</IsTruncated>"));
  const common = { endpoint: "http://127.0.0.1:9000", region: "us-east-1", credentials: CREDENTIALS, writes: WRITER, fetchImpl };
  await s3Store({ ...common, pathStyle: true }).get(BUCKET, "previews/a b/c+d$.json");
  await s3Store({ ...common, pathStyle: false, endpoint: "https://s3.example.com:8443" }).get(BUCKET, "previews/x//y.json");
  await s3Store({ ...common, pathStyle: true }).list(BUCKET, "previews/a b/", { recursive: false });
  assert.equal(requests[0].url.href, `http://127.0.0.1:9000/${BUCKET}/previews/a%20b/c%2Bd%24.json`);
  assert.equal(requests[1].url.href, `https://${BUCKET}.s3.example.com:8443/previews/x//y.json`);
  assert.throws(() => s3Store({ ...common, pathStyle: false }), /virtual-hosted addressing needs a DNS name/);
  assert.equal(requests[2].url.search, "?list-type=2&prefix=previews%2Fa%20b%2F&delimiter=%2F");
  assert.match(
    requests[0].init.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
  assert.throws(() => s3Store({ ...common, pathStyle: true, endpoint: "http://h/path" }), TypeError);
  await assert.rejects(s3Store({ ...common, pathStyle: true }).get(BUCKET, "a/../b"), TypeError, "a dot segment would address another key");
});

test("conditions: If-None-Match: * for create-only, If-Match with the ETag for a replace, a read and a delete; signed", async () => {
  const { server, store } = await probed();
  const first = await store.put(BUCKET, "records/a.json", Buffer.from("one"), { ifAbsent: true, contentType: "application/json", cacheControl: "no-store" });
  const sent = server.requests.at(-1)!;
  assert.equal(sent.headers["if-none-match"], "*");
  assert.equal(sent.headers["cache-control"], "no-store");
  assert.match(sent.headers.authorization, /SignedHeaders=cache-control;content-type;host;if-none-match;x-amz-content-sha256;x-amz-date,/);
  await store.put(BUCKET, "records/a.json", Buffer.from("two"), { ifRevision: first! });
  assert.equal(server.requests.at(-1)!.headers["if-match"], first);
  const now = (await store.head(BUCKET, "records/a.json"))!.revision;
  await store.get(BUCKET, "records/a.json", { revision: now });
  assert.equal(server.requests.at(-1)!.headers["if-match"], now);
  await store.delete(BUCKET, "records/a.json", { ifRevision: now });
  assert.deepEqual([server.requests.at(-1)!.method, server.requests.at(-1)!.headers["if-match"]], ["DELETE", now]);
});

test("a 409 ConditionalRequestConflict is a refusal (PreconditionFailed), for a write and a delete, never a success", async () => {
  const { store } = await probed({ conflicts409: true });
  await store.put(BUCKET, "records/a.json", Buffer.from("one"), { ifAbsent: true });
  await assert.rejects(
    store.put(BUCKET, "records/a.json", Buffer.from("two"), { ifAbsent: true }),
    (e: unknown) => e instanceof PreconditionFailed && (e as StoreError).status === 409,
  );
  await assert.rejects(
    store.delete(BUCKET, "records/a.json", { ifRevision: ETAG }),
    (e: unknown) => e instanceof PreconditionFailed && (e as StoreError).status === 409,
  );
  assert.equal((await store.get(BUCKET, "records/a.json"))!.body.toString(), "one");
});

test("a listing is complete only when the server says IsTruncated false: no flag, a truncated page without a token, a repeated token, too many pages", async () => {
  const make = (answer: () => Response, maxPages?: number) =>
    s3Store({
      endpoint: "http://s3.test",
      region: "r",
      pathStyle: true,
      credentials: null,
      writes: WRITER,
      fetchImpl: recording(answer).fetchImpl,
      maxPages,
    });
  const entry =
    "<Contents><Key>p/a</Key><ETag>&quot;00000000000000000000000000000000&quot;</ETag><LastModified>2026-12-03T10:00:00.000Z</LastModified><Size>1</Size></Contents>";
  await assert.rejects(make(() => listXml(entry)).list(BUCKET, "p/", { recursive: true }), /does not say whether the listing is complete/);
  await assert.rejects(
    make(() => listXml(`${entry}<IsTruncated>true</IsTruncated>`)).list(BUCKET, "p/", { recursive: true }),
    /truncated listing without a continuation token/,
  );
  await assert.rejects(
    make(() => listXml(`${entry}<IsTruncated>true</IsTruncated><NextContinuationToken>t1</NextContinuationToken>`)).list(BUCKET, "p/", { recursive: true }),
    /repeated a continuation token/,
  );
  let page = 0;
  const endless = () => listXml(`${entry}<IsTruncated>true</IsTruncated><NextContinuationToken>t${++page}</NextContinuationToken>`);
  await assert.rejects(make(endless, 3).list(BUCKET, "p/", { recursive: true }), /more than 3 pages/);
  await assert.rejects(make(() => new Response("<html/>", { status: 200 })).list(BUCKET, "p/", { recursive: true }), /not a ListObjectsV2 answer/);
  const [item] = await make(() => listXml(`${entry}<IsTruncated>false</IsTruncated>`)).list(BUCKET, "p/", {
    recursive: true,
    fields: ["revision", "md5", "created"],
  });
  assert.deepEqual(item, { key: "p/a", revision: `"${"0".repeat(32)}"`, md5: "0".repeat(32), created: "2026-12-03T10:00:00.000Z" });
});

test("errors: the call, the object, the status, the server's code and message; never the secret, the signature, the string to sign or an Authorization header", async () => {
  const server = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS });
  const wrong = { accessKeyId: CREDENTIALS.accessKeyId, secretAccessKey: "a-wrong-secret-for-the-test", sessionToken: "a-session-token-for-the-test" };
  const store = s3Store({
    endpoint: server.endpoint,
    region: "us-east-1",
    pathStyle: true,
    credentials: wrong,
    writes: WRITER,
    fetchImpl: server.fetchImpl,
  });
  const error = await store.get(BUCKET, "records/a.json").catch((e: unknown) => e as StoreError);
  assert.ok(error instanceof StoreError);
  assert.equal(
    error.message,
    `read s3://${BUCKET}/records/a.json: 403 SignatureDoesNotMatch: The request signature we calculated does not match the signature you provided.`,
  );
  assert.equal(error.status, 403);
  const sentAuthorization = server.requests.at(-1)!.headers.authorization;
  const signature = /Signature=([0-9a-f]{64})/.exec(sentAuthorization)![1];
  const everything = JSON.stringify({ ...error, message: error.message, stack: error.stack, detail: error.detail });
  for (const secret of [wrong.secretAccessKey, wrong.sessionToken, signature, "AWS4-HMAC-SHA256", "StringToSign", "Authorization", "authorization"])
    assert.ok(!everything.includes(secret), `the error holds ${secret}`);
  assert.throws(() => credentialsFromEnv({}), /^Error: the S3 store needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the environment$/);
  assert.deepEqual(credentialsFromEnv({ AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t" }), {
    accessKeyId: "id",
    secretAccessKey: "s",
    sessionToken: "t",
  });
});

test("writes refuse without a passing probe record, before any write request; reads need none", async () => {
  const server = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS });
  server.put(BUCKET, "records/a.json", "x");
  const store = s3Store({
    endpoint: server.endpoint,
    region: "us-east-1",
    pathStyle: true,
    credentials: CREDENTIALS,
    writes: WRITER,
    fetchImpl: server.fetchImpl,
  });
  assert.equal((await store.get(BUCKET, "records/a.json"))!.body.toString(), "x");
  assert.equal((await store.list(BUCKET, "records/", { recursive: true })).length, 1);
  await assert.rejects(
    store.put(BUCKET, "records/b.json", Buffer.from("y"), { ifAbsent: true }),
    (e: unknown) =>
      e instanceof ProbeRequired &&
      e.message ===
        `s3://${BUCKET}/records/b.json: refused: no capability probe record for ${BUCKET} (s3://${BUCKET}/storage-probe/${BUCKET}.json is missing); run offmenu doctor --probe-storage`,
  );
  await assert.rejects(store.delete(BUCKET, "records/a.json"), ProbeRequired);
  assert.deepEqual(
    server.requests.filter((r) => r.method === "PUT" || r.method === "DELETE"),
    [],
  );
});

test("a probe record that does not count: failed, another bucket, another endpoint, another version, older than 30 days by the server's clock", async () => {
  const server = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS });
  const base = { endpoint: server.endpoint, region: "us-east-1", pathStyle: true, credentials: CREDENTIALS, fetchImpl: server.fetchImpl };
  const passing = await probe(s3Store({ ...base, writes: "probe" }), BUCKET, "manifests", { profile: "local" });
  assert.equal(passing.ok, true);
  const cases: [string, object, RegExp][] = [
    ["failed", { ok: false, lines: ["create-only: FAILED (x)"] }, /a guarantee failed/],
    ["ok false", { ok: false }, /ok: false/],
    ["another bucket", { bucket: "offmenu-other" }, /for bucket offmenu-other, not offmenu-manifests-test/],
    ["another endpoint", { endpoint: "https://elsewhere.example.com" }, /for endpoint https:\/\/elsewhere.example.com, not http:\/\/s3.test:9000/],
    ["another version", { tool: "offmenu-probe/0" }, /another version of the probe/],
  ];
  for (const [name, change, why] of cases) {
    server.put(BUCKET, probeRecordKey(BUCKET), JSON.stringify({ ...passing, ...change }));
    const writer = s3Store({ ...base, writes: WRITER });
    await assert.rejects(writer.put(BUCKET, "records/a.json", Buffer.from("x")), (e: unknown) => e instanceof ProbeRequired && why.test(e.message), name);
  }
  // Written 31 days ago by the server's clock (the record's own `at` says nothing), then read today.
  let serverTime = Date.parse("2026-11-01T00:00:00Z");
  const aged = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS, now: () => new Date(serverTime) });
  aged.put(BUCKET, probeRecordKey(BUCKET), JSON.stringify({ ...passing, endpoint: aged.endpoint }));
  serverTime += 31 * 24 * 60 * 60 * 1000;
  const late = s3Store({ ...base, fetchImpl: aged.fetchImpl, endpoint: aged.endpoint, writes: WRITER });
  await assert.rejects(late.put(BUCKET, "records/a.json", Buffer.from("x")), /older than 30 days/);
  serverTime -= 2 * 24 * 60 * 60 * 1000;
  await s3Store({ ...base, fetchImpl: aged.fetchImpl, endpoint: aged.endpoint, writes: WRITER }).put(BUCKET, "records/a.json", Buffer.from("x"));
});

test("only the probe writes under storage-probe/, and the probe writes nowhere else", async () => {
  const { base, store } = await probed();
  await assert.rejects(store.put(BUCKET, probeRecordKey(BUCKET), Buffer.from("{}")), /only the capability probe writes under storage-probe\//);
  await assert.rejects(store.delete(BUCKET, probeRecordKey(BUCKET)), ProbeRequired);
  const prober = s3Store({ ...base, writes: "probe" });
  await assert.rejects(prober.put(BUCKET, "records/a.json", Buffer.from("x")), /the capability probe writes only under storage-probe\//);
  assert.equal(PROBE.prefix, "storage-probe/");
});

test("a plain delete of an absent key is 'absent' (S3 answers 204 either way; a head tells)", async () => {
  const { store } = await probed();
  assert.equal(await store.delete(BUCKET, "nothing/here.json"), "absent");
});

test("a redirect is never followed: the store sends redirect manual and a 307 is a failure naming the status, never the Location", async () => {
  const { requests, fetchImpl } = recording(
    () => new Response(null, { status: 307, headers: { location: "http://elsewhere.example.com/x?X-Amz-Signature=secret-in-a-query" } }),
  );
  const store = s3Store({
    endpoint: "http://s3.test",
    region: "r",
    pathStyle: true,
    credentials: { ...CREDENTIALS, sessionToken: "a-session-token" },
    writes: "probe",
    fetchImpl,
  });
  const error = await store.put(BUCKET, "storage-probe/objects/a.txt", Buffer.from("body")).catch((e: unknown) => e as StoreError);
  assert.ok(error instanceof StoreError);
  assert.equal(error.message, `PUT s3://${BUCKET}/storage-probe/objects/a.txt: 307 a redirect, refused`);
  assert.ok(!JSON.stringify({ m: error.message, d: error.detail }).includes("elsewhere"));
  assert.equal(requests.length, 1, "no second request");
  assert.equal((requests[0].init as { redirect?: string }).redirect, "manual");
  assert.ok(requests[0].init.signal, "a default timeout");
});

test("a conditional write of a key that is gone (S3's 404) is a refusal, as Cloud Storage's 412; an answer larger than maxBytes is refused", async () => {
  const { store } = await probed();
  await store.put(BUCKET, "records/a.json", Buffer.from("one"));
  const revision = (await store.head(BUCKET, "records/a.json"))!.revision;
  await store.delete(BUCKET, "records/a.json");
  await assert.rejects(
    store.put(BUCKET, "records/a.json", Buffer.from("two"), { ifRevision: revision }),
    (e: unknown) => e instanceof PreconditionFailed && (e as StoreError).status === 404,
  );
  assert.equal(await store.head(BUCKET, "records/a.json"), null, "nothing was written");
  const { fetchImpl } = recording(() => new Response("x".repeat(100), { status: 200 }));
  const small = s3Store({ endpoint: "http://s3.test", region: "r", pathStyle: true, credentials: null, writes: "probe", fetchImpl, maxBytes: 10 });
  await assert.rejects(small.get(BUCKET, "k"), /larger than 10 bytes/);
});

test("a body sent without a content-length is read only up to maxBytes, then the stream is cancelled", async () => {
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(4).fill(120));
    },
    cancel() {
      cancelled = true;
    },
  });
  const { fetchImpl } = recording(() => new Response(endless, { status: 200 }));
  const small = s3Store({ endpoint: "http://s3.test", region: "r", pathStyle: true, credentials: null, writes: "probe", fetchImpl, maxBytes: 10 });
  await assert.rejects(small.get(BUCKET, "k"), /larger than 10 bytes/);
  assert.ok(cancelled, "the stream was cancelled at the cap");
  assert.ok(pulled <= 5, `read ${pulled} chunks of 4 bytes for a 10-byte cap`);
});
