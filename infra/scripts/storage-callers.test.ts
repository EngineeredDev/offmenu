// Every reader that lists through gcloudStore keeps the outcome it had before
// the store for each of gcloud's three "nothing there" answers: a missing bucket in gcloud's words, another 404, and a
// pattern that matched nothing. One accepted difference: publish.ts lists an empty prefix where it refused before.
// Also: the CI publisher never sends a write or delete whose generation is missing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { listBackup } from "../../cli/lib/backup.ts";
import { readPreviews, readSleeping } from "../../reaper/sources.ts";
import type { Buckets } from "../../reaper/sources.ts";
import { publishedSlots, slotContent } from "./preview-cleanup.ts";
import { publish } from "./publish.ts";
import { storageClient } from "./publish-ci.ts";
import { readPreviewRecords, readRecords, readSleepRecords } from "./reaper-records.ts";
import { listReleases } from "./releases.ts";
import type { Gcloud } from "./lib.ts";

const BUCKET = "offmenu-manifests-test";
const FORMS = {
  bucket: `ERROR: (gcloud.storage.objects.list) gs://${BUCKET} not found: 404.`,
  other: "ERROR: (gcloud.storage.objects.list) NotFoundException: 404 gs://m/sleep/* bucket does not exist: not found: 404",
  nothing: "ERROR: (gcloud.storage.objects.list) The following URLs matched no objects or files:\n-gs://m/sleep/*",
} as const;
type Form = keyof typeof FORMS;

/** A gcloud whose every listing fails with `stderr`; any other call is a test failure. */
const listingFails =
  (stderr: string): Gcloud =>
  async (args) => {
    if (args[1] === "objects" && args[2] === "list") return { code: 1, stdout: "", stderr };
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };

const each = async (check: (form: Form, gcloud: Gcloud) => Promise<void>) => {
  for (const form of Object.keys(FORMS) as Form[]) await check(form, listingFails(FORMS[form]));
};

test("releases.ts listReleases: no releases for all three (main: notFound covered all three)", async () => {
  await each(async (form, gcloud) => assert.deepEqual(await listReleases(BUCKET, { gcloud }), { generations: {}, errors: [] }, form));
});

test("reaper-records.ts: no records and no error for all three (main: notFound covered all three)", async () => {
  await each(async (form, gcloud) => {
    assert.deepEqual(await readSleepRecords(BUCKET, { gcloud }), { records: {}, generations: {}, errors: [] }, form);
    assert.deepEqual(await readRecords(BUCKET, "archive", { gcloud }), { records: {}, generations: {}, errors: [] }, form);
    assert.deepEqual(await readPreviewRecords(BUCKET, { gcloud, config: { registry: "registry.test/offmenu" } }), {
      records: {},
      generations: {},
      objects: [],
      problems: [],
    });
  });
});

test("preview-cleanup.ts: no slot content and no published slot for all three (main: notFound covered all three)", async () => {
  await each(async (form, gcloud) => {
    assert.deepEqual(await slotContent({ static: { bucket: BUCKET } } as never, "site-pv1", gcloud), [], form);
    assert.deepEqual([...(await publishedSlots({ manifests: { bucket: BUCKET } } as never, gcloud))], [], form);
  });
});

test("cli/lib/backup.ts listBackup: a 404 is 'could not list' (null and a warning); matched nothing is [] (as main)", async () => {
  await each(async (form, gcloud) => {
    const lines: string[] = [];
    const listed = await listBackup(BUCKET, "notes", { gcloud, log: (line) => lines.push(line) });
    if (form === "nothing") {
      assert.deepEqual(listed, []);
      assert.deepEqual(lines, []);
    } else {
      assert.equal(listed, null, form);
      assert.match(lines.join("\n"), /^warning: listing gs:\/\/offmenu-manifests-test\/notes\/ failed: .*not found: 404/, form);
    }
  });
});

const BUCKETS: Buckets = { accessLog: "a", deployLog: "d", manifests: BUCKET, static: "s", sqliteBackup: "q" };

test("reaper/sources.ts readRecordFolder: a 404 is ok:false, which stops the run; matched nothing is no records (as main)", async () => {
  await each(async (form, gcloud) => {
    const read = await readSleeping({ gcloud, buckets: BUCKETS });
    if (form === "nothing") assert.deepEqual(read, { ok: true, records: {}, generations: {} });
    else {
      assert.equal(read.ok, false, form);
      assert.match(read.ok ? "" : read.error, new RegExp(`^gs://${BUCKET}/sleep/\\*: .*not found: 404`), form);
    }
  });
});

test("reaper/sources.ts readPreviews: no records for all three (main: matched nothing and not found: 404 both read as none)", async () => {
  await each(async (form, gcloud) =>
    assert.deepEqual(await readPreviews({ gcloud, buckets: BUCKETS, config: { registry: "registry.test/offmenu" } }), { records: {}, problems: [] }, form),
  );
});

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TEST_APPS = here("../../platform/flux/test/apps");
const HELLO = JSON.parse(readFileSync(here("../../platform/flux/test/releases/hello.json"), "utf8"));

test("publish.ts listRemote: a 404 counts the bucket as missing and refuses (as main); matched nothing lists empty (accepted: main refused)", async () => {
  for (const form of ["bucket", "other"] as const) {
    await assert.rejects(
      publish({ apps: TEST_APPS, releases: { hello: HELLO }, bucket: BUCKET, gcloud: listingFails(FORMS[form]), log: () => {} }),
      (error: Error & { stage?: string }) => error.stage === "refused" && /bucket offmenu-manifests-test does not exist/.test(error.message),
      form,
    );
  }
  const dry = await publish({ apps: TEST_APPS, releases: { hello: HELLO }, bucket: BUCKET, dryRun: true, gcloud: listingFails(FORMS.nothing), log: () => {} });
  assert.deepEqual(dry.plan.appsAdded, ["hello"]);
});

test("step a review: gcloud's combined form (matched no objects and not found: 404) reads as matched nothing for every reader", async () => {
  const both = listingFails(`${FORMS.nothing}\n${FORMS.bucket}`);
  assert.deepEqual(await listReleases(BUCKET, { gcloud: both }), { generations: {}, errors: [] });
  assert.deepEqual(await readSleepRecords(BUCKET, { gcloud: both }), { records: {}, generations: {}, errors: [] });
  assert.deepEqual(await readRecords(BUCKET, "archive", { gcloud: both }), { records: {}, generations: {}, errors: [] });
  assert.deepEqual(await listBackup(BUCKET, "notes", { gcloud: both, log: () => {} }), []);
  assert.deepEqual(await readSleeping({ gcloud: both, buckets: BUCKETS }), { ok: true, records: {}, generations: {} });
  assert.deepEqual(await slotContent({ static: { bucket: BUCKET } } as never, "site-pv1", both), []);
  const dry = await publish({ apps: TEST_APPS, releases: { hello: HELLO }, bucket: BUCKET, dryRun: true, gcloud: both, log: () => {} });
  assert.deepEqual(dry.plan.appsAdded, ["hello"]);
});

test("the CI publisher's storageClient: an upload or delete with a missing generation sends no request", async () => {
  const requests: string[] = [];
  const client = storageClient({
    token: "t",
    bucket: BUCKET,
    base: "https://storage.test",
    fetchImpl: async (url) => {
      requests.push(url);
      return new Response("{}");
    },
  });
  await assert.rejects(client.upload("offmenu/x.yaml", Buffer.from("x"), undefined as unknown as string), TypeError);
  await assert.rejects(client.remove("offmenu/x.yaml", undefined as unknown as string), TypeError);
  await assert.rejects(client.remove("offmenu/x.yaml", ""), TypeError);
  assert.deepEqual(requests, []);
});
