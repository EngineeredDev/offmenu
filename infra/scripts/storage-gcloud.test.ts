// gcloudStore, the laptop's route of the Cloud Storage provider:
// the exact argument lists it issues, how it reads gcloud's output and errors, and the same operations end to end
// through the local profile's route (storage-local.ts jsonApiGcloud) against an in-memory JSON API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { BucketMissing, PreconditionFailed, RevisionGone, StoreError, asRevision } from "../../providers/storage/types.ts";
import { memoryJsonApi } from "../../providers/storage/testdata/memory-json-api.ts";
import { jsonApiGcloud } from "./testdata/gcloud-json-api.ts";
import { createdGeneration, gcloudStore } from "./storage-gcloud.ts";
import type { RunOptions, RunResult } from "./lib.ts";

const BUCKET = "offmenu-manifests-test";

/** A gcloud that records each call and its options and answers from `answer`. */
function fakeGcloud(answer: (args: string[]) => Partial<RunResult>) {
  const calls: { args: string[]; options?: RunOptions; file?: string }[] = [];
  const gcloud = async (args: string[], options?: RunOptions): Promise<RunResult> => {
    calls.push({ args, options, ...(args[1] === "cp" ? { file: readFileSync(args[2], "utf8") } : {}) });
    return { stdout: "", stderr: "", code: 0, ...answer(args) };
  };
  return { calls, gcloud };
}

test("the argument lists: the forms the callers issued before the store", async () => {
  const fake = fakeGcloud((args) => (args[1] === "objects" ? { stdout: args[2] === "list" ? "[]" : '{"generation":"7"}' } : { stdout: "x" }));
  const store = gcloudStore(fake.gcloud);
  await store.list("b", "releases/", { recursive: false, fields: ["revision"] });
  await store.list("b", "offmenu/", { recursive: true, fields: ["md5"] });
  await store.list("b", "app/", { recursive: true, fields: ["size", "updated"] });
  await store.list("b", "x/", { recursive: true, fields: [] });
  await store.get("b", "releases/a.json", { revision: asRevision("7") });
  await store.get("b", "state/summary.json");
  await store.head("b", "releases/a.json", { fields: ["revision"] });
  await store.put("b", "releases/a.json", Buffer.from("{}\n"), { ifRevision: asRevision("7"), contentType: "application/json", cacheControl: "no-store" });
  await store.put("b", "log/a.json", Buffer.from("{}\n"), { ifAbsent: true, contentType: "application/json" });
  await store.put("b", "portal/apps.json", Buffer.from("{}\n"), { contentType: "application/json", cacheControl: "no-store" });
  await store.delete("b", "releases/a.json", { ifRevision: asRevision("7") });
  await store.delete("b", "site-pv1/index.html");
  const lists = fake.calls.map((c) => (c.args[1] === "cp" ? [...c.args.slice(0, 2), "<file>", ...c.args.slice(3)] : c.args));
  assert.deepEqual(lists, [
    ["storage", "objects", "list", "gs://b/releases/*", "--format=json(name,generation,noncurrent_time,time_deleted,soft_delete_time)"],
    ["storage", "objects", "list", "gs://b/offmenu/**", "--format=json(name,md5_hash,noncurrent_time,time_deleted,soft_delete_time)"],
    ["storage", "objects", "list", "gs://b/app/**", "--format=json(name,size,update_time,noncurrent_time,time_deleted,soft_delete_time)"],
    ["storage", "objects", "list", "gs://b/x/**", "--format=json(name,noncurrent_time,time_deleted,soft_delete_time)"],
    ["storage", "cat", "gs://b/releases/a.json#7"],
    ["storage", "cat", "gs://b/state/summary.json"],
    ["storage", "objects", "describe", "gs://b/releases/a.json", "--format=json(generation)"],
    ["storage", "cp", "<file>", "gs://b/releases/a.json", "--if-generation-match=7", "--content-type=application/json", "--cache-control=no-store"],
    ["storage", "cp", "<file>", "gs://b/log/a.json", "--if-generation-match=0", "--content-type=application/json"],
    ["storage", "cp", "<file>", "gs://b/portal/apps.json", "--content-type=application/json", "--cache-control=no-store"],
    ["storage", "rm", "gs://b/releases/a.json", "--if-generation-match=7"],
    ["storage", "rm", "gs://b/site-pv1/index.html"],
  ]);
  // The temporary file keeps the key's name (gcloud guesses a type from it) and holds the body.
  const cp = fake.calls.find((c) => c.args[1] === "cp")!;
  assert.match(cp.args[2], /\/a\.json$/);
  assert.equal(cp.file, "{}\n");
  assert.ok(fake.calls.every((c) => c.options?.allowFailure === true && c.options.timeout === undefined));
  await gcloudStore(fake.gcloud, { timeout: 120_000 }).get("b", "k");
  assert.equal(fake.calls.at(-1)!.options!.timeout, 120_000);
});

test("reading gcloud's output: live objects only, the bucket's prefix off the name, fields mapped, MD5 as hex", async () => {
  const md5 = createHash("md5").update("x").digest("base64");
  const printed = [
    { name: "releases/a.json", generation: "12", md5_hash: md5, creation_time: "2026-11-12T10:00:05+0000", size: 1 },
    { name: "gs://b/releases/b.json", generation: 13 },
    { name: "releases/gone.json", generation: "9", noncurrent_time: "2026-11-11T00:00:00+0000" },
    { name: "releases/deleted.json", generation: "8", soft_delete_time: "2026-11-11T00:00:00+0000" },
  ];
  const store = gcloudStore(fakeGcloud(() => ({ stdout: JSON.stringify(printed) })).gcloud);
  assert.deepEqual(await store.list("b", "releases/", { recursive: false }), [
    { key: "releases/a.json", revision: "12", md5: createHash("md5").update("x").digest("hex"), created: "2026-11-12T10:00:05+0000", size: 1 },
    { key: "releases/b.json", revision: "13" },
  ]);
});

test("gcloud's errors: absent is null or [], a missing bucket, a failed precondition, a gone revision; anything else keeps the runner's message and stderr", async () => {
  const say = (stderr: string) => gcloudStore(fakeGcloud(() => ({ code: 1, stderr })).gcloud);
  const missing = say("ERROR: (gcloud.storage.cat) The following URLs matched no objects or files:\n-gs://b/k");
  assert.equal(await missing.get("b", "k"), null);
  assert.equal(await missing.head("b", "k"), null);
  assert.deepEqual(await missing.list("b", "p/", { recursive: true }), []);
  assert.equal(await missing.delete("b", "k"), "absent");
  await assert.rejects(missing.get("b", "k", { revision: asRevision("3") }), RevisionGone);
  await assert.rejects(
    missing.delete("b", "k", { ifRevision: asRevision("3") }),
    (e: unknown) => e instanceof StoreError && !(e instanceof PreconditionFailed),
  );
  await assert.rejects(say("ERROR: (gcloud.storage.objects.list) gs://b not found: 404.").list("b", "p/", { recursive: false }), BucketMissing);
  const stale = say("HTTPError 412: At least one of the pre-conditions you specified did not hold.");
  await assert.rejects(stale.put("b", "k", Buffer.from("x"), { ifAbsent: true }), PreconditionFailed);
  await assert.rejects(stale.delete("b", "k", { ifRevision: asRevision("3") }), PreconditionFailed);
  const denied = await say("ERROR: 403 forbidden\n")
    .get("b", "k")
    .catch((error) => error);
  assert.ok(denied instanceof StoreError);
  assert.equal(denied.message, "gcloud failed (1): ERROR: 403 forbidden");
  assert.equal(denied.detail, "ERROR: 403 forbidden\n");
});

test("end to end through the local route (jsonApiGcloud) and an in-memory JSON API: the same contract as jsonApiStore", async () => {
  const store = gcloudStore(jsonApiGcloud({ base: "https://storage.test", fetchImpl: memoryJsonApi([BUCKET]).fetchImpl }));
  assert.equal(await store.put(BUCKET, "sleep/a.json", Buffer.from('{"v":1}\n'), { ifAbsent: true, contentType: "application/json" }), null);
  await assert.rejects(store.put(BUCKET, "sleep/a.json", Buffer.from("x"), { ifAbsent: true }), PreconditionFailed);
  const [listed] = await store.list(BUCKET, "sleep/", { recursive: false, fields: ["revision", "md5", "created", "updated", "size"] });
  assert.equal(listed.key, "sleep/a.json");
  assert.equal(listed.md5, createHash("md5").update('{"v":1}\n').digest("hex"));
  assert.equal(listed.size, 8);
  const head = await store.head(BUCKET, "sleep/a.json", { fields: ["revision"] });
  assert.equal(head!.revision, listed.revision);
  // Asked for, a conditional write answers the generation it wrote (gcloud's
  // "Created:" line, which the local route prints as gcloud does).
  const written = await store.put(BUCKET, "sleep/b.json", Buffer.from("{}\n"), { ifAbsent: true, answerRevision: true });
  assert.equal(written, (await store.head(BUCKET, "sleep/b.json", { fields: ["revision"] }))!.revision);
  await store.delete(BUCKET, "sleep/b.json", { ifRevision: written! });
  assert.equal((await store.get(BUCKET, "sleep/a.json", { revision: listed.revision }))!.body.toString(), '{"v":1}\n');
  await store.put(BUCKET, "sleep/a.json", Buffer.from('{"v":2}\n'), { ifRevision: listed.revision });
  await assert.rejects(store.get(BUCKET, "sleep/a.json", { revision: listed.revision }), RevisionGone);
  await assert.rejects(store.delete(BUCKET, "sleep/a.json", { ifRevision: listed.revision }), PreconditionFailed);
  await store.put(BUCKET, "sleep/deep/b.json", Buffer.from("b"));
  assert.deepEqual(
    (await store.list(BUCKET, "sleep/", { recursive: false, fields: [] })).map((o) => o.key),
    ["sleep/a.json"],
  );
  assert.deepEqual(
    (await store.list(BUCKET, "sleep/", { recursive: true, fields: [] })).map((o) => o.key),
    ["sleep/a.json", "sleep/deep/b.json"],
  );
  await assert.rejects(store.list("offmenu-nobucket-x", "p/", { recursive: true }), BucketMissing);
  assert.equal(await store.delete(BUCKET, "sleep/deep/b.json"), "deleted");
  assert.equal(await store.delete(BUCKET, "sleep/deep/b.json"), "absent");
  assert.equal(await store.get(BUCKET, "sleep/deep/b.json"), null);
});

test("a '412' in a key, a digest or a bucket name is never read as a failed precondition", async () => {
  const say = (stderr: string) => fakeGcloud(() => ({ code: 1, stderr }));
  const digest = say("ERROR: (gcloud.storage.rm) The following URLs matched no objects or files:\n-gs://offmenu-static-test/site-pv1/releases/9f412ab0.tar.gz");
  assert.equal(await gcloudStore(digest.gcloud).delete("offmenu-static-test", "site-pv1/releases/9f412ab0.tar.gz"), "absent");
  const bucket = say("ERROR: (gcloud.storage.rm) No URLs matched: gs://acme-static-4120/site-pv1/index.html");
  assert.equal(await gcloudStore(bucket.gcloud).delete("acme-static-4120", "site-pv1/index.html"), "absent");
  // Conditional calls: the object's own address, the bucket's and the local file are taken out before the pattern.
  const gone = say("ERROR: (gcloud.storage.rm) The following URLs matched no objects or files:\n-gs://b/previews/a/9f412.json\n(not found: 404)");
  await assert.rejects(
    gcloudStore(gone.gcloud).delete("b", "previews/a/9f412.json", { ifRevision: asRevision("7") }),
    (e: unknown) => e instanceof StoreError && !(e instanceof PreconditionFailed),
  );
  const denied = say("ERROR: (gcloud.storage.cp) HTTPError 403: no storage.objects.create for gs://acme-4120/releases/app412.json");
  await assert.rejects(
    gcloudStore(denied.gcloud).put("acme-4120", "releases/app412.json", Buffer.from("x"), { ifAbsent: true }),
    (e: unknown) => e instanceof StoreError && !(e instanceof PreconditionFailed),
  );
  // An unconditional write is never refused on a precondition, whatever the text says.
  await assert.rejects(
    gcloudStore(say("HTTPError 412: Precondition Failed").gcloud).put("b", "k", Buffer.from("x")),
    (e: unknown) => e instanceof StoreError && !(e instanceof PreconditionFailed),
  );
  // The precondition forms the callers' tests use still read as a refusal.
  for (const stderr of [
    "HTTPError 412: At least one of the pre-conditions you specified did not hold.",
    "ERROR: 412 conditionNotMet: precondition failed",
    "ERROR: (gcloud.storage.rm) HTTPError 412: Precondition Failed (gs://b/k)",
  ]) {
    await assert.rejects(gcloudStore(say(stderr).gcloud).put("b", "k", Buffer.from("x"), { ifRevision: asRevision("3") }), PreconditionFailed, stderr);
    await assert.rejects(gcloudStore(say(stderr).gcloud).delete("b", "k", { ifRevision: asRevision("3") }), PreconditionFailed, stderr);
  }
});

test("a listing is [] only when the pattern matched nothing; any other 404 is a missing bucket", async () => {
  const forms: [string, "empty" | "missing"][] = [
    ["ERROR: (gcloud.storage.objects.list) gs://m not found: 404.", "missing"],
    ["ERROR: (gcloud.storage.objects.list) NotFoundException: 404 gs://m/sleep/* bucket does not exist: not found: 404", "missing"],
    ["ERROR: (gcloud.storage.objects.list) The following URLs matched no objects or files:\n-gs://m/sleep/*", "empty"],
    ["ERROR: No URLs matched: gs://m/sleep/*", "empty"],
  ];
  for (const [stderr, outcome] of forms) {
    const store = gcloudStore(fakeGcloud(() => ({ code: 1, stderr })).gcloud);
    if (outcome === "empty") assert.deepEqual(await store.list("m", "sleep/", { recursive: false }), [], stderr);
    else await assert.rejects(store.list("m", "sleep/", { recursive: false }), BucketMissing, stderr);
  }
});

test("a malformed precondition throws before any gcloud call", async () => {
  const fake = fakeGcloud(() => ({}));
  const store = gcloudStore(fake.gcloud);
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
  assert.deepEqual(fake.calls, []);
  for (const value of [undefined, null, "", 7]) assert.throws(() => asRevision(value), TypeError);
});

test("step a review: a removed address leaves a space, so the text on its two sides never joins into a false 412", async () => {
  // Without the space, "4" + "12" around gs://b/k would read as 412.
  const fake = fakeGcloud(() => ({ code: 1, stderr: "ERROR: (gcloud.storage.cp) 4gs://b/k12 could not be written: 403 forbidden" }));
  await assert.rejects(
    gcloudStore(fake.gcloud).put("b", "k", Buffer.from("x"), { ifAbsent: true }),
    (e: unknown) => e instanceof StoreError && !(e instanceof PreconditionFailed),
  );
});

test("step a review: a listing item with an empty generation is that one object's problem, never the whole listing's", async () => {
  const printed = [
    { name: "sleep/a.json", generation: "" },
    { name: "sleep/b.json", generation: "12" },
  ];
  const store = gcloudStore(fakeGcloud(() => ({ stdout: JSON.stringify(printed) })).gcloud);
  assert.deepEqual(await store.list("b", "sleep/", { recursive: false, fields: ["revision"] }), [
    { key: "sleep/a.json" },
    { key: "sleep/b.json", revision: "12" },
  ]);
  // The record readers report that object alone, as before the store.
  const { readSleepRecords } = await import("./reaper-records.ts");
  const read = await readSleepRecords("b", {
    gcloud: fakeGcloud((args) =>
      args[1] === "objects" ? { stdout: JSON.stringify(printed) } : { stdout: '{"v":1,"asleepSince":"2026-11-12T10:00:00Z","reason":"idle","idleDays":75}\n' },
    ).gcloud,
  });
  assert.deepEqual(read.errors, ["gs://…/sleep/a.json: no generation in the listing"]);
  assert.deepEqual(Object.keys(read.generations), ["b"]);
});

test("serverTime on the gcloud route: a create-only clock object under the scratch prefix, its creation time, then a delete at its generation", async () => {
  const fake = fakeGcloud((args) =>
    args[1] === "objects" && args[2] === "describe" ? { stdout: JSON.stringify({ generation: "41", creation_time: "2026-12-03T10:00:05+0000" }) } : {},
  );
  assert.equal(await gcloudStore(fake.gcloud).serverTime("b", "preview-slots/.clock/"), "2026-12-03T10:00:05.000Z");
  const lists = fake.calls.map((c) => (c.args[1] === "cp" ? [...c.args.slice(0, 2), "<file>", ...c.args.slice(3)] : c.args));
  const key = /^gs:\/\/b\/(preview-slots\/\.clock\/[0-9a-f]{32}\.json)$/.exec(lists[0][3])![1];
  assert.deepEqual(lists, [
    ["storage", "cp", "<file>", `gs://b/${key}`, "--if-generation-match=0", "--content-type=application/json"],
    ["storage", "objects", "describe", `gs://b/${key}`, "--format=json(generation,creation_time)"],
    ["storage", "rm", `gs://b/${key}`, "--if-generation-match=41"],
  ]);
  // A new name each call: two runs never meet on one key.
  await gcloudStore(fake.gcloud).serverTime("b", "preview-slots/.clock/");
  assert.notEqual(fake.calls[3].args[3], `gs://b/${key}`);
  // No creation time: an error, never this machine's clock.
  const blind = fakeGcloud((args) => (args[2] === "describe" ? { stdout: '{"generation":"41"}' } : {}));
  await assert.rejects(gcloudStore(blind.gcloud).serverTime("b", "preview-slots/.clock/"), /no creation time/);
});

test("asked for, the generation of a conditional write comes from gcloud's own Created line, for that object only; none without it", async () => {
  const printed = (stderr: string) => fakeGcloud((args) => (args[1] === "cp" ? { stderr } : {}));
  const url = "gs://b/previews/notes/7.json";
  const ok = printed(`Copying file://x to ${url}\nCreated: ${url}#1733220000123456\n  Completed files 1/1\n`);
  assert.equal(await gcloudStore(ok.gcloud).put("b", "previews/notes/7.json", Buffer.from("{}"), { ifAbsent: true, answerRevision: true }), "1733220000123456");
  assert.ok(ok.calls.at(-1)!.args.includes("--print-created-message"));
  assert.equal(
    await gcloudStore(ok.gcloud).put("b", "previews/notes/7.json", Buffer.from("{}"), { ifAbsent: true }),
    null,
    "not asked for: the call of before",
  );
  assert.ok(!ok.calls.at(-1)!.args.includes("--print-created-message"));
  assert.equal(createdGeneration(`Created: ${url}7#5\n`, url), null, "another object's line");
  assert.equal(createdGeneration(`Created: ${url}#\n`, url), null);
  const silent = printed("Copying file://x\n");
  assert.equal(await gcloudStore(silent.gcloud).put("b", "previews/notes/7.json", Buffer.from("{}"), { ifAbsent: true, answerRevision: true }), null);
  assert.equal(
    await gcloudStore(ok.gcloud).put("b", "previews/notes/7.json", Buffer.from("{}"), { answerRevision: true }),
    null,
    "an unconditional write asks for none",
  );
  assert.ok(!ok.calls.at(-1)!.args.includes("--print-created-message"));
});
