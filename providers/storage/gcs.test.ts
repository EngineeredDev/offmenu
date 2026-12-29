// jsonApiStore, the Cloud Storage JSON API store, against an
// in-memory JSON API (testdata/memory-json-api.ts) and against a recording fetch for the exact requests, the token
// and the errors.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { GENERATION, TooLarge, asGeneration, jsonApiStore, md5Base64, md5Hex } from "./gcs.ts";
import type { ApiFetch, StorageRequestInit } from "./gcs.ts";
import { BucketMissing, PreconditionFailed, RevisionGone, StoreError, asRevision } from "./types.ts";
import { memoryJsonApi } from "./testdata/memory-json-api.ts";

const BUCKET = "offmenu-manifests-test";

test("against an in-memory JSON API: create-only, revision-matched writes and deletes, reads at a revision, one level and all levels", async () => {
  const api = memoryJsonApi([BUCKET]);
  const store = jsonApiStore({ base: "https://storage.test", token: null, fetchImpl: api.fetchImpl });
  const first = await store.put(BUCKET, "records/a.json", Buffer.from('{"v":1}\n'), { contentType: "application/json", ifAbsent: true });
  assert.match(first!, GENERATION, "the upload's answer names the new generation");
  await assert.rejects(store.put(BUCKET, "records/a.json", Buffer.from("again"), { ifAbsent: true }), PreconditionFailed);
  const [listed] = await store.list(BUCKET, "records/", { recursive: false });
  assert.equal(listed.key, "records/a.json");
  assert.match(listed.revision, GENERATION);
  assert.equal(listed.md5, createHash("md5").update('{"v":1}\n').digest("hex"));
  assert.equal(listed.size, 8);
  assert.ok(Date.parse(listed.created) > 0);
  await store.put(BUCKET, "records/a.json", Buffer.from('{"v":2}\n'), { ifRevision: listed.revision });
  await assert.rejects(store.put(BUCKET, "records/a.json", Buffer.from("stale"), { ifRevision: listed.revision }), PreconditionFailed);
  await assert.rejects(store.get(BUCKET, "records/a.json", { revision: listed.revision }), RevisionGone);
  await assert.rejects(store.delete(BUCKET, "records/a.json", { ifRevision: listed.revision }), PreconditionFailed);
  const now = (await store.head(BUCKET, "records/a.json", { fields: ["revision"] }))!;
  assert.deepEqual(Object.keys(now), ["key", "revision"]);
  assert.equal((await store.get(BUCKET, "records/a.json", { revision: now.revision }))!.body.toString(), '{"v":2}\n');
  assert.equal((await store.get(BUCKET, "records/a.json"))!.body.toString(), '{"v":2}\n');
  assert.equal(await store.get(BUCKET, "records/none.json"), null);
  assert.equal(await store.head(BUCKET, "records/none.json"), null);
  await store.put(BUCKET, "records/deep/b.json", Buffer.from("b"));
  api.put(BUCKET, "records/c.json", "c");
  api.put(BUCKET, "records/d.json", "d");
  // Pages of 3: four objects take two pages.
  assert.deepEqual(
    (await store.list(BUCKET, "records/", { recursive: true, fields: [] })).map((o) => o.key),
    ["records/a.json", "records/c.json", "records/d.json", "records/deep/b.json"],
  );
  assert.deepEqual(await store.list(BUCKET, "nothing/", { recursive: true }), []);
  await assert.rejects(store.list("offmenu-no-such-bucket", "x/", { recursive: true }), BucketMissing);
  assert.equal(await store.delete(BUCKET, "records/deep/b.json"), "deleted");
  assert.equal(await store.delete(BUCKET, "records/deep/b.json"), "absent");
  assert.equal(store.url(BUCKET, "records/a.json"), `gs://${BUCKET}/records/a.json`);
});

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

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("the requests: the token on every call, the fields asked for in the caller's order, no delimiter for all levels", async () => {
  let tokens = 0;
  const { requests, fetchImpl } = recording((url) =>
    url.pathname.startsWith("/upload/")
      ? json(200, { name: "x", generation: "17" })
      : json(200, { items: [{ name: "p/a", md5Hash: md5Base64("00".repeat(16)), generation: 5 }] }),
  );
  const store = jsonApiStore({ base: "https://storage.test", token: async () => `t${++tokens}`, fetchImpl });
  const [item] = await store.list("b", "p/", { recursive: true, fields: ["md5", "revision"] });
  assert.deepEqual(item, { key: "p/a", md5: "00".repeat(16), revision: "5" });
  assert.equal(requests[0].url.search, `?${new URLSearchParams({ prefix: "p/", fields: "items(name,md5Hash,generation),nextPageToken" })}`);
  assert.equal(requests[0].init.headers.authorization, "Bearer t1");
  await store.list("b", "p/", { recursive: false, fields: ["created"] });
  assert.equal(requests[1].url.searchParams.get("delimiter"), "/");
  assert.equal(requests[1].url.searchParams.get("fields"), "items(name,timeCreated),nextPageToken");
  assert.equal(await store.put("b", "p/a", Buffer.from("x"), { contentType: "application/json", cacheControl: "no-store", ifAbsent: true }), "17");
  assert.equal(requests[2].url.pathname, "/upload/storage/v1/b/b/o");
  assert.equal(requests[2].url.search, "?uploadType=media&name=p%2Fa&ifGenerationMatch=0");
  assert.deepEqual(requests[2].init.headers, { authorization: "Bearer t3", "content-type": "application/json", "cache-control": "no-store" });
  assert.equal(requests[2].init.signal, undefined, "no timeout unless asked");
  await store.get("b", "p/a", { revision: asRevision("12") });
  assert.equal(requests[3].url.search, "?alt=media&generation=12");
  await store.delete("b", "p/a", { ifRevision: asRevision("12") });
  assert.equal(requests[4].method, "DELETE");
  assert.equal(requests[4].url.search, "?ifGenerationMatch=12");
});

test("no token: no Authorization header (the local profile's emulator)", async () => {
  const { requests, fetchImpl } = recording(() => json(200, {}));
  await jsonApiStore({ base: "http://127.0.0.1:1", token: null, fetchImpl, timeout: 1000 }).list("b", "", { recursive: true });
  assert.deepEqual(requests[0].init.headers, {});
  assert.ok(requests[0].init.signal, "a timeout when asked");
});

test("errors name the call and the object, keep the server's text up to the limit, carry the status, never the token", async () => {
  const { fetchImpl } = recording((url) =>
    url.pathname.endsWith("/o") ? json(403, { error: { message: "forbidden here" } }) : json(500, { error: { message: "x".repeat(400) } }),
  );
  const store = jsonApiStore({ base: "https://storage.test", token: () => "secret-token", fetchImpl });
  const listing = await store.list("b", "p/", { recursive: true }).catch((error) => error);
  assert.ok(listing instanceof StoreError);
  assert.equal(listing.message, "list gs://b/p/: 403 forbidden here");
  assert.equal(listing.status, 403);
  const read = await store.get("b", "k", { revision: asRevision("3") }).catch((error) => error);
  assert.equal(read.message, `read gs://b/k#3: 500 ${"x".repeat(300)}`);
  const short = await jsonApiStore({ base: "https://storage.test", token: () => "secret-token", fetchImpl, errorTextLength: 200 })
    .get("b", "k")
    .catch((error) => error);
  assert.equal(short.message.length, "read gs://b/k: 500 ".length + 200);
  for (const error of [listing, read, short]) assert.ok(!JSON.stringify({ m: error.message, d: error.detail }).includes("secret-token"));
});

test("a 404: null for a get and a head, RevisionGone at a revision, BucketMissing for a listing, absent for a plain delete, an error for a conditional one", async () => {
  const store = jsonApiStore({
    base: "https://storage.test",
    token: null,
    fetchImpl: recording(() => json(404, { error: { message: "No such object" } })).fetchImpl,
  });
  assert.equal(await store.get("b", "k"), null);
  assert.equal(await store.head("b", "k"), null);
  await assert.rejects(
    store.get("b", "k", { revision: asRevision("1") }),
    (e: unknown) => e instanceof RevisionGone && e.message === "read gs://b/k#1: 404 No such object",
  );
  await assert.rejects(store.list("b", "", { recursive: true }), BucketMissing);
  assert.equal(await store.delete("b", "k"), "absent");
  await assert.rejects(
    store.delete("b", "k", { ifRevision: asRevision("1") }),
    (e: unknown) => e instanceof StoreError && !(e instanceof PreconditionFailed) && e.status === 404,
  );
});

test("limits: an object larger than maxBytes (by content-length or body), a listing longer than maxPages, a page size and a truncated listing", async () => {
  const big = recording(() => new Response("x".repeat(10), { status: 200, headers: { "content-length": "10" } }));
  await assert.rejects(jsonApiStore({ base: "https://s", token: null, fetchImpl: big.fetchImpl, maxBytes: 9 }).get("b", "k"), TooLarge);
  const lying = recording(() => new Response("x".repeat(10), { status: 200, headers: { "content-length": "1" } }));
  await assert.rejects(
    jsonApiStore({ base: "https://s", token: null, fetchImpl: lying.fetchImpl, maxBytes: 9 }).get("b", "k"),
    /read gs:\/\/b\/k: larger than 9 bytes/,
  );
  let page = 0;
  const endless = recording(() => json(200, { items: [{ name: `p/${page}` }], nextPageToken: String(++page) }));
  await assert.rejects(
    jsonApiStore({ base: "https://s", token: null, fetchImpl: endless.fetchImpl, maxPages: 3 }).list("b", "p/", { recursive: true }),
    /^Error: list gs:\/\/b\/p\/: more than 3 pages$/,
  );
  const some = await jsonApiStore({ base: "https://s", token: null, fetchImpl: endless.fetchImpl }).listPages("b", "p/", {
    recursive: true,
    pageSize: 1000,
    maxPages: 2,
  });
  assert.equal(some.objects.length, 2);
  assert.equal(some.truncated, true);
  assert.equal(endless.requests.at(-1)!.url.searchParams.get("maxResults"), "1000");
  const bigPage = recording(() => json(200, { items: [{ name: "x".repeat(50) }] }));
  await assert.rejects(
    jsonApiStore({ base: "https://s", token: null, fetchImpl: bigPage.fetchImpl, maxBytes: 20 }).list("b", "", { recursive: true }),
    (e: unknown) => e instanceof TooLarge && e.message === "list gs://b/: larger than 20 bytes",
  );
  const notJson = recording(() => new Response("<html>", { status: 200 }));
  await assert.rejects(
    jsonApiStore({ base: "https://s", token: null, fetchImpl: notJson.fetchImpl }).list("b", "", { recursive: true }),
    /list gs:\/\/b\/: not JSON/,
  );
});

test("MD5: Cloud Storage's base64 and the contract's hex", () => {
  const base64 = createHash("md5").update("x").digest("base64");
  assert.equal(md5Hex(base64), createHash("md5").update("x").digest("hex"));
  assert.equal(md5Base64(md5Hex(base64)!), base64);
  assert.equal(md5Hex(undefined), undefined);
});

test("every file of providers/storage imports node: modules and its own folder only (exported and in-cluster code)", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const text = readFileSync(join(dir, file), "utf8");
    for (const [, from] of text.matchAll(/\bfrom\s+["']([^"']+)["']/g))
      assert.ok(from.startsWith("node:") || /^\.\/[a-z0-9-]+\.ts$/.test(from), `${file}: ${from}`);
  }
});

test("a malformed precondition throws before any request; a generation is digits", async () => {
  const { requests, fetchImpl } = recording(() => json(200, {}));
  const store = jsonApiStore({ base: "https://s", token: null, fetchImpl });
  for (const options of [
    { ifRevision: undefined },
    { ifRevision: "" },
    { ifRevision: "abc" },
    { ifRevision: "12", ifAbsent: true },
    { ifAbsent: false },
  ] as never[]) {
    await assert.rejects(store.put("b", "k", Buffer.from("x"), options), TypeError, JSON.stringify(options));
    await assert.rejects(store.delete("b", "k", options), TypeError, JSON.stringify(options));
  }
  assert.deepEqual(requests, []);
  for (const value of [undefined, null, "", 7]) assert.throws(() => asRevision(value), TypeError);
  for (const value of [undefined, null, "", "abc", '"0f"', "1".repeat(21)]) assert.throws(() => asGeneration(value), TypeError);
  assert.equal(asGeneration("0"), "0");
});

test("step a review: a listing item with an empty generation lacks a revision; the listing goes on", async () => {
  const { fetchImpl } = recording(() =>
    json(200, {
      items: [
        { name: "p/a", generation: "" },
        { name: "p/b", generation: "7" },
      ],
    }),
  );
  assert.deepEqual(await jsonApiStore({ base: "https://s", token: null, fetchImpl }).list("b", "p/", { recursive: true, fields: ["revision"] }), [
    { key: "p/a" },
    { key: "p/b", revision: "7" },
  ]);
});

test("serverTime: the Date header of a one-item listing of the scratch prefix; no Date header is an error, never this machine's clock", async () => {
  const dated = recording(() => new Response('{"items":[]}', { status: 200, headers: { date: "Thu, 03 Dec 2026 10:00:05 GMT" } }));
  assert.equal(
    await jsonApiStore({ base: "https://s", token: null, fetchImpl: dated.fetchImpl }).serverTime("b", "preview-slots/.clock/"),
    "2026-12-03T10:00:05.000Z",
  );
  assert.equal(dated.requests[0].url.search, `?${new URLSearchParams({ prefix: "preview-slots/.clock/", maxResults: "1", fields: "items(name)" })}`);
  const blind = recording(() => json(200, { items: [] }));
  await assert.rejects(jsonApiStore({ base: "https://s", token: null, fetchImpl: blind.fetchImpl }).serverTime("b", "x/"), /no Date header/);
});

test("the JSON API store never follows a redirect: redirect manual, and a 3xx fails naming the status", async () => {
  const { requests, fetchImpl } = recording(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } }));
  const store = jsonApiStore({ base: "https://storage.test", token: () => "secret-token", fetchImpl });
  await assert.rejects(
    store.get("b", "k"),
    (e: unknown) => e instanceof StoreError && /^GET https:\/\/storage\.test\/storage\/v1\/b\/b\/o\/k: 302 a redirect, refused$/.test((e as Error).message),
  );
  assert.equal(requests.length, 1);
  assert.equal((requests[0].init as { redirect?: string }).redirect, "manual");
});
