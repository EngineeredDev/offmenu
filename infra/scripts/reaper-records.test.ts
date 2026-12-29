import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { parseSleepListing, readSleepRecords, sleepUrl, writeSleepRecord } from "./reaper-records.ts";
import type { GcloudObject } from "./releases.ts";

const BUCKET = "offmenu-manifests-not-a-google-project";
const RECORD = { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "idle", idleDays: 80 };

function fakeGcloud({
  listing = [],
  objects = {},
  listFails = null,
  cpFails = null,
}: { listing?: GcloudObject[]; objects?: Record<string, string>; listFails?: string | null; cpFails?: string | null } = {}) {
  const calls: string[][] = [];
  const written: { url: string; precondition: string; body: unknown }[] = [];
  const gcloud = async (args: string[]) => {
    calls.push(args);
    if (args[1] === "objects" && args[2] === "list") {
      if (listFails) return { code: 1, stdout: "", stderr: listFails };
      return { code: 0, stdout: JSON.stringify(listing), stderr: "" };
    }
    if (args[1] === "cat") {
      const body = objects[args[2]];
      return body === undefined ? { code: 1, stdout: "", stderr: "ERROR: 404 No such object" } : { code: 0, stdout: body, stderr: "" };
    }
    if (args[1] === "cp") {
      if (cpFails) return { code: 1, stdout: "", stderr: cpFails };
      written.push({ url: args[3], precondition: args[4], body: JSON.parse(readFileSync(args[2], "utf8")) });
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { gcloud, calls, written };
}

test("listing: only sleep/<app>.json with a generation", () => {
  const { generations, errors } = parseSleepListing([
    { name: "sleep/static-test.json", generation: "17" },
    { name: "sleep/notes.txt", generation: "18" },
    { name: "sleep/Bad.json", generation: "19" },
    { name: "sleep/manuals.json" },
  ]);
  assert.deepEqual(generations, { "static-test": "17" });
  assert.equal(errors.length, 3);
});

test("read: every record at its listed generation, checked; empty folder is no records; other failures are errors", async () => {
  const fake = fakeGcloud({
    listing: [
      { name: "sleep/static-test.json", generation: "17" },
      { name: "sleep/notes.json", generation: "3", noncurrent_time: "2027-01-01T00:00:00Z" },
    ],
    objects: { [`${sleepUrl(BUCKET, "static-test")}#17`]: JSON.stringify(RECORD) },
  });
  assert.deepEqual(await readSleepRecords(BUCKET, { gcloud: fake.gcloud }), {
    records: { "static-test": RECORD },
    generations: { "static-test": "17" },
    errors: [],
  });
  const empty = await readSleepRecords(BUCKET, { gcloud: fakeGcloud({ listFails: "ERROR: The following URLs matched no objects or files" }).gcloud });
  assert.deepEqual(empty, { records: {}, generations: {}, errors: [] });
  const denied = await readSleepRecords(BUCKET, { gcloud: fakeGcloud({ listFails: "ERROR: HTTPError 403: no storage.objects.list" }).gcloud });
  assert.match(denied.errors[0], /403/);
  const bad = await readSleepRecords(BUCKET, {
    gcloud: fakeGcloud({
      listing: [{ name: "sleep/x.json", generation: "1" }],
      objects: { [`${sleepUrl(BUCKET, "x")}#1`]: JSON.stringify({ ...RECORD, v: 2 }) },
    }).gcloud,
  });
  assert.deepEqual(bad.records, {});
  assert.match(bad.errors[0], /v must be 1/);
});

test("write: create-only or at the read generation; refuses an invalid record before any call", async () => {
  const fake = fakeGcloud();
  await writeSleepRecord(BUCKET, "static-test", RECORD, "0", { gcloud: fake.gcloud });
  await writeSleepRecord(BUCKET, "static-test", RECORD, "17", { gcloud: fake.gcloud });
  assert.deepEqual(
    fake.written.map((w) => w.precondition),
    ["--if-generation-match=0", "--if-generation-match=17"],
  );
  assert.deepEqual(fake.written[0].body, RECORD);
  assert.equal(fake.written[0].url, `gs://${BUCKET}/sleep/static-test.json`);
  const none = fakeGcloud();
  await assert.rejects(writeSleepRecord(BUCKET, "static-test", { ...RECORD, reason: "x" }, "0", { gcloud: none.gcloud }), /reason/);
  assert.deepEqual(none.calls, []);
  await assert.rejects(
    writeSleepRecord(BUCKET, "static-test", RECORD, "0", { gcloud: fakeGcloud({ cpFails: "ERROR: 412 Precondition Failed" }).gcloud }),
    /412/,
  );
});
