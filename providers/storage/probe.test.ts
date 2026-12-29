// The capability probe (probe.ts) against the fake S3 server with each guarantee turned off: one
// FAILED line naming that guarantee, every other line ok; a 409 is a refusal, never a success; it writes only under
// storage-probe/ and leaves nothing behind (except in the deploy log bucket, whose Object Lock keeps one object).
import assert from "node:assert/strict";
import { test } from "vitest";

import { probe, probeRecordProblem, PROBE, requiredLines } from "./probe.ts";
import type { BucketPurpose } from "./probe.ts";
import { s3Store } from "./s3.ts";
import type { ApiFetch } from "./gcs.ts";
import { fakeS3 } from "./testdata/fake-s3.ts";
import type { FakeS3Guarantee, FakeS3Options } from "./testdata/fake-s3.ts";

const BUCKET = "offmenu-static-test";
// AWS's published sample key (sigv4.ts tests): not a secret.
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };

async function run(
  options: Partial<FakeS3Options> = {},
  { purpose = "static", profile = "cloud", wrap }: { purpose?: BucketPurpose; profile?: "cloud" | "local"; wrap?: (f: ApiFetch) => ApiFetch } = {},
) {
  const server = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS, ...options });
  const fetchImpl = wrap ? wrap(server.fetchImpl as ApiFetch) : (server.fetchImpl as ApiFetch);
  const store = s3Store({ endpoint: server.endpoint, region: "us-east-1", pathStyle: true, credentials: CREDENTIALS, writes: "probe", fetchImpl });
  return { server, result: await probe(store, BUCKET, purpose, { profile }) };
}

const failedLines = (lines: string[]) => lines.filter((l) => / FAILED/.test(l));

test("a server that keeps every guarantee: every line ok, the record's fields", async () => {
  const { result } = await run();
  assert.deepEqual(result.lines, [
    "create-only: ok",
    "strong listing: ok",
    "server time: ok",
    "etag is md5: ok",
    "conditional replace: ok",
    "conditional delete: ok",
    "no public read: ok",
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(
    [result.v, result.tool, result.bucket, result.purpose, result.endpoint, result.server],
    [1, PROBE.tool, BUCKET, "static", "http://s3.test:9000", "FakeS3/1"],
  );
});

// The table of the report: each guarantee turned off, the one line the probe prints.
const OFF: [FakeS3Guarantee, string][] = [
  ["createOnly", "create-only: FAILED (a second create-only write of one key was accepted)"],
  ["conditionalReplace", "conditional replace: FAILED (a write with a wrong ETag was accepted)"],
  ["conditionalDelete", "conditional delete: FAILED (a delete with a wrong ETag was accepted)"],
  ["etagMd5", "etag is md5: FAILED (the ETag of a single PUT is not the MD5 of its bytes (KMS encryption, or the server's own rule))"],
  ["strongListing", "strong listing: FAILED (a write was not listed at once)"],
  ["dateHeader", "server time: FAILED (the server sends no Date header)"],
  ["privateRead", "no public read: FAILED (an unsigned read was answered 200)"],
];

for (const [guarantee, line] of OFF) {
  test(`${guarantee} turned off: exactly one FAILED line, naming it; ok false`, async () => {
    const { result } = await run({ off: [guarantee] });
    assert.deepEqual(failedLines(result.lines), [line]);
    assert.equal(result.ok, false);
    assert.equal(result.lines.length, 7, "every guarantee still has its line");
  });
}

test("a server whose clock and object times disagree by more than 15 minutes fails the server time line", async () => {
  let shift = 0;
  const { result } = await run(
    {},
    {
      wrap: (f) => async (url, init) => {
        const response = (await f(url, init)) as Response;
        if (!new URL(url).search.includes("max-keys=0")) return response;
        shift += 1;
        return new Response(await response.text(), { status: response.status, headers: { date: new Date(Date.now() + 20 * 60_000).toUTCString() } });
      },
    },
  );
  assert.equal(shift, 1);
  assert.deepEqual(failedLines(result.lines), ["server time: FAILED (the Date header and the object's creation time differ by more than 15 minutes)"]);
});

test("409 ConditionalRequestConflict for a failed condition is a refusal: every line ok", async () => {
  const { result } = await run({ conflicts409: true });
  assert.equal(result.ok, true, result.lines.join("\n"));
});

test("409 for the write with the right ETag is a refusal too, so that guarantee fails (a 409 is never a success)", async () => {
  const { result } = await run(
    {},
    {
      wrap: (f) => async (url, init) =>
        init.method === "PUT" && init.headers["if-match"]
          ? new Response("<Error><Code>ConditionalRequestConflict</Code><Message>busy</Message></Error>", { status: 409 })
          : f(url, init),
    },
  );
  const [line, ...more] = failedLines(result.lines);
  assert.deepEqual(more, []);
  assert.match(
    line,
    /^conditional replace: FAILED \(a write with the right ETag was refused: write s3:\/\/offmenu-static-test\/storage-probe\/objects\/[0-9a-f]{32}\.txt: 409 ConditionalRequestConflict: busy\)$/,
  );
});

test("it writes only under storage-probe/ and deletes what it wrote; the local profile skips the public read line", async () => {
  const { server, result } = await run({}, { profile: "local" });
  assert.equal(
    result.lines.some((l) => l.startsWith("no public read")),
    false,
  );
  const writes = server.requests.filter((r) => r.method === "PUT" || r.method === "DELETE");
  assert.ok(writes.length >= 4);
  for (const w of writes) assert.match(decodeURIComponent(w.url.pathname), new RegExp(`^/${BUCKET}/storage-probe/objects/[0-9a-f]{32}\\.txt$`));
  assert.equal(server.store.get(BUCKET)!.size, 0, "nothing left behind");
});

test("the deploy log bucket: create-only, listing, server time and Object Lock; no overwrite or delete test; one probe object stays", async () => {
  const lock = { [BUCKET]: { versioning: true, days: 400 } };
  const { server, result } = await run({ lock }, { purpose: "deployLog" });
  assert.deepEqual(result.lines, ["create-only: ok", "strong listing: ok", "server time: ok", "no public read: ok", "object lock: ok"]);
  assert.equal(server.requests.filter((r) => r.method === "DELETE").length, 0);
  assert.equal([...server.store.get(BUCKET)!.keys()].filter((k) => k.startsWith("storage-probe/objects/")).length, 2);
  for (const [setting, line] of [
    [{ versioning: false, days: 400 }, "object lock: FAILED (versioning is off)"],
    [{ versioning: true, days: null }, "object lock: FAILED (no default Object Lock retention)"],
    [{ versioning: true, days: 100 }, "object lock: FAILED (the retention is 100 days, at least 400 needed)"],
  ] as const) {
    const again = await run({ lock: { [BUCKET]: setting } }, { purpose: "deployLog" });
    assert.deepEqual(failedLines(again.result.lines), [line]);
  }
});

test("probeRecordProblem: every reason a record does not count, and the age by the server's clock", () => {
  const lines = requiredLines("static", "cloud").map((l) => `${l}: ok`);
  const record = {
    v: 1,
    tool: PROBE.tool,
    bucket: "b",
    purpose: "static",
    profile: "cloud",
    endpoint: "https://s3.example.com",
    server: null,
    at: "x",
    ok: true,
    lines,
  };
  const at = {
    bucket: "b",
    purpose: "static" as const,
    profile: "cloud" as const,
    endpoint: "https://s3.example.com",
    created: Date.parse("2026-12-01T00:00:00Z"),
    serverNow: Date.parse("2026-12-03T00:00:00Z"),
  };
  const DAY = 86_400_000;
  assert.equal(probeRecordProblem(record, at), null);
  assert.match(probeRecordProblem(null, at)!, /not a probe record/);
  assert.match(probeRecordProblem({ ...record, tool: "offmenu-probe/2" }, at)!, /another version/);
  assert.match(probeRecordProblem({ ...record, bucket: "c" }, at)!, /bucket c/);
  assert.match(probeRecordProblem({ ...record, endpoint: "https://other.example.com" }, at)!, /endpoint/);
  assert.match(probeRecordProblem({ ...record, lines: ["create-only: FAILED (x)"] }, at)!, /a guarantee failed/);
  assert.match(probeRecordProblem({ ...record, lines: [] }, at)!, /lines are not those of a static bucket/);
  assert.match(probeRecordProblem({ ...record, ok: false }, at)!, /ok: false/);
  assert.match(probeRecordProblem(record, { ...at, serverNow: at.created + 30 * DAY + 1 })!, /older than 30 days/);
  assert.equal(probeRecordProblem(record, { ...at, serverNow: at.created + 30 * DAY }), null);
  assert.match(probeRecordProblem(record, { ...at, serverNow: Number.NaN })!, /age is unknown/);
  // Bound to the purpose and the profile, with exactly the lines they need.
  const deployLog = { ...record, purpose: "deployLog", lines: requiredLines("deployLog", "cloud").map((l) => `${l}: ok`) };
  assert.match(probeRecordProblem(deployLog, at)!, /a probe of a deployLog bucket, not of the static bucket/);
  assert.match(probeRecordProblem({ ...deployLog, purpose: "static" }, at)!, /lines are not those of a static bucket in the cloud profile/);
  const local = { ...record, profile: "local", lines: requiredLines("static", "local").map((l) => `${l}: ok`) };
  assert.match(probeRecordProblem(local, at)!, /run for the local profile, not cloud/);
  assert.match(probeRecordProblem({ ...local, profile: "cloud" }, at)!, /lines are not those/, "the public-read line is missing");
  assert.match(probeRecordProblem({ ...record, lines: [...lines, "extra: ok"] }, at)!, /lines are not those/);
  assert.deepEqual(requiredLines("manifests", "cloud"), [
    "create-only",
    "strong listing",
    "server time",
    "etag is md5",
    "conditional replace",
    "conditional delete",
    "no public read",
  ]);
  assert.deepEqual(requiredLines("deployLog", "local"), ["create-only", "strong listing", "server time", "object lock"]);
});
