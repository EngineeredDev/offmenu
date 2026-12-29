// Run: npx vitest run infra/scripts/deploy-log.test.ts
// The deploy log: the record, its object name, the create-only write and the reader,
// with a stand-in for gcloud that behaves like a bucket with a retention policy (no replace).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { checkLogRecord, formatLog, formatLogRecord, judgeEntry, LogConflict, logObjectName, makeLogRecord, readLog, writeLogRecord } from "./deploy-log.ts";
import type { LogManifest, LogRecordFields } from "./deploy-log.ts";
import type { RunOptions } from "./lib.ts";

const BUCKET = "offmenu-deploy-log-not-a-google-project";
const D = `sha256:${"a".repeat(64)}`;
const REV = "b".repeat(40);
const laptop = (edit: Partial<LogRecordFields> = {}) =>
  makeLogRecord({
    app: "manuals",
    kind: "static",
    digest: D,
    revision: REV,
    time: "2026-11-12T10:00:00.123Z",
    deployer: "someone@example.com",
    source: "laptop",
    ...edit,
  });

/** A bucket where every object is create-only, as the retention policy makes it. */
function fakeBucket() {
  const objects = new Map<string, { generation: string; created: string; content: string }>();
  let generation = 1000;
  const calls: string[][] = [];
  const fn = async (args: string[], options: RunOptions = {}) => {
    calls.push(args);
    const fail = (stderr: string) => {
      if (options.allowFailure) return { code: 1, stdout: "", stderr };
      throw new Error(stderr);
    };
    const name = (url: string) => url.replace(`gs://${BUCKET}/`, "").split("#")[0];
    if (args[1] === "cp") {
      if (!args.includes("--if-generation-match=0")) throw new Error("a deploy record must be written create-only");
      if (objects.has(name(args[3]))) return fail("HTTPError 412: At least one of the pre-conditions you specified did not hold.");
      generation += 1;
      objects.set(name(args[3]), { generation: String(generation), created: "2026-11-12T10:00:05+0000", content: readFileSync(args[2], "utf8") });
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[1] === "objects" && args[2] === "list") {
      const prefix = name(args[3]).replace("*", "");
      const listed = [...objects].filter(([n]) => n.startsWith(prefix)).map(([n, o]) => ({ name: n, generation: o.generation, creation_time: o.created }));
      return listed.length
        ? { code: 0, stdout: JSON.stringify(listed), stderr: "" }
        : fail("ERROR: (gcloud.storage.objects.list) The following URLs matched no objects or files");
    }
    if (args[1] === "cat") {
      const object = objects.get(name(args[2]));
      return object ? { code: 0, stdout: object.content, stderr: "" } : fail("matched no objects");
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { fn, objects, calls };
}

test("the record: exactly eight fields, in order, one line of JSON", () => {
  const record = laptop();
  assert.deepEqual(Object.keys(record), ["v", "app", "kind", "digest", "revision", "time", "deployer", "source"]);
  assert.equal(formatLogRecord(record).split("\n").length, 2);
  assert.equal(logObjectName(record), "manuals/20261112T100000Z-aaaaaaaaaaaa.json");
  assert.equal(laptop({ revision: null }).revision, null);
  assert.doesNotThrow(() => laptop({ kind: "container", time: "2026-11-12T10:00:00Z" }));
  assert.doesNotThrow(() => laptop({ source: "github", deployer: "github:example-org/offmenu-static-test-app/actions/runs/123" }));
  for (const [edit, pattern] of [
    [{ app: "Bad" }, /app: not an app name/],
    [{ kind: "vm" }, /kind/],
    [{ digest: "a".repeat(64) }, /digest: sha256:/],
    [{ revision: "main" }, /revision/],
    [{ time: "2026-11-12 10:00" }, /time/],
    [{ deployer: "a\nb" }, /deployer: a single line/],
    [{ deployer: "" }, /deployer/],
    [{ source: "ci" }, /source/],
    [{ source: "github", deployer: "someone@example.com" }, /github:<owner>\/<repository>\/actions\/runs/],
  ] as [Partial<LogRecordFields>, RegExp][]) {
    assert.throws(() => laptop(edit), pattern);
  }
  assert.throws(() => checkLogRecord({ ...laptop(), extra: 1 }), /extra: not a field/);
  assert.throws(() => checkLogRecord({ ...laptop(), v: 2 }), /v: must be 1/);
  const { source, ...missing } = laptop();
  assert.equal(source, "laptop");
  assert.throws(() => checkLogRecord(missing), /source: missing/);
});

test("write: create-only, so the same name twice is a conflict, never an overwrite", async () => {
  const bucket = fakeBucket();
  const url = await writeLogRecord(BUCKET, laptop(), { gcloud: bucket.fn });
  assert.equal(url, `gs://${BUCKET}/manuals/20261112T100000Z-aaaaaaaaaaaa.json`);
  assert.ok(bucket.calls[0].includes("--content-type=application/json"));
  await assert.rejects(writeLogRecord(BUCKET, laptop({ deployer: "other@example.com" }), { gcloud: bucket.fn }), LogConflict);
  assert.match(bucket.objects.get("manuals/20261112T100000Z-aaaaaaaaaaaa.json")!.content, /someone@example\.com/);
  await assert.rejects(writeLogRecord(BUCKET, { ...laptop(), kind: "vm" }, { gcloud: bucket.fn }), /not a deploy record/);
});

test("judging a record against its object and the manifest", () => {
  const record = laptop();
  const object = { name: logObjectName(record), created: "2026-11-12T10:00:04+0000" };
  const text = formatLogRecord(record);
  const manifest: LogManifest = { type: "static", source: { laptop: true } };
  assert.deepEqual(judgeEntry({ object, text, app: "manuals", manifest }).problems, []);
  const problems = (edit: Partial<Parameters<typeof judgeEntry>[0]>) => judgeEntry({ object, text, app: "manuals", manifest, ...edit }).problems.join("; ");
  assert.match(problems({ app: "static-test", object: { ...object } }), /names app manuals but sits in static-test\//);
  assert.match(problems({ object: { ...object, name: "manuals/x.json" } }), /object name does not match/);
  assert.match(problems({ object: { ...object, created: "2026-11-12T11:00:00+0000" } }), /3600 s from the object's creation time/);
  assert.match(problems({ manifest: { type: "static", source: { githubRepositoryId: "1" } } }), /source laptop, but the manifest deploys manuals from github/);
  assert.match(problems({ manifest: { type: "container", source: { laptop: true } } }), /kind static, but manuals is type container/);
  assert.match(problems({ text: "{not json" }), /not JSON/);
  assert.match(problems({ text: JSON.stringify({ ...record, v: 9 }) }), /v: must be 1/);
});

test("read and print: newest last, deployers hidden unless --who, warnings kept", async () => {
  const bucket = fakeBucket();
  assert.deepEqual(await readLog(BUCKET, "manuals", { gcloud: bucket.fn }), { total: 0, entries: [] });
  const missing = async (args: string[], options?: RunOptions) =>
    args[2] === "list" ? { code: 1, stdout: "", stderr: `ERROR: (gcloud.storage.objects.list) gs://${BUCKET} not found: 404.` } : bucket.fn(args, options);
  await assert.rejects(readLog(BUCKET, "manuals", { gcloud: missing }), /does not exist \(infra\/terraform\/main\/deploy-log\.tf not applied\)/);
  await writeLogRecord(BUCKET, laptop(), { gcloud: bucket.fn });
  await writeLogRecord(BUCKET, laptop({ time: "2026-11-12T10:05:00Z", deployer: "me@example.com", digest: `sha256:${"c".repeat(64)}` }), { gcloud: bucket.fn });
  await writeLogRecord(BUCKET, laptop({ app: "static-test" }), { gcloud: bucket.fn });
  const read = await readLog(BUCKET, "manuals", { gcloud: bucket.fn, limit: 1 });
  assert.equal(read.total, 2);
  assert.deepEqual(
    read.entries.map((e) => e.name),
    ["manuals/20261112T100500Z-cccccccccccc.json"],
  );
  const all = await readLog(BUCKET, "manuals", { gcloud: bucket.fn });
  const text = formatLog({ bucket: BUCKET, app: "manuals", ...all, me: "me@example.com" }).join("\n");
  assert.match(text, /aaaaaaaaaaaa .*another account \(--who\)/);
  assert.match(text, /cccccccccccc .*you$/m);
  assert.doesNotMatch(text, /@example\.com/);
  // The second record was created 5 s after 10:00, so its own 10:05 time is 295 s off: no warning.
  assert.doesNotMatch(text, /WARNING/);
  const who = formatLog({ bucket: BUCKET, app: "manuals", ...all, who: true }).join("\n");
  assert.match(who, /someone@example\.com/);
  assert.match(formatLog({ bucket: BUCKET, app: "nosuch", total: 0, entries: [] }).join("\n"), /no records/);
});

test("formatLog names the store that sets the creation time: Cloud Storage unless the caller says otherwise", () => {
  const entries = [{ name: "x.json", generation: "1", created: "2026-12-01T10:00:00Z", record: null, problems: ["bad"] }];
  const cloud = formatLog({ bucket: "b", app: "a", total: 1, entries });
  const local = formatLog({ bucket: "b", app: "a", total: 1, entries, storeName: "the store" });
  assert.match(cloud[1], /^ {2}created \(by Cloud Storage\) {2}kind/);
  assert.match(local[1], /^ {2}created \(by the store\) +kind/);
});

test("A recipe install's record (source recipe, the upstream digest as revision) passes, and fits a laptop app only", () => {
  const upstream = "c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44";
  const record = laptop({ kind: "container", source: "recipe", revision: upstream });
  assert.deepEqual(Object.keys(record), ["v", "app", "kind", "digest", "revision", "time", "deployer", "source"]);
  const object = { name: logObjectName(record), created: "2026-11-12T10:00:04+0000" };
  const text = formatLogRecord(record);
  assert.deepEqual(judgeEntry({ object, text, app: "manuals", manifest: { type: "container", source: { laptop: true } } }).problems, []);
  assert.deepEqual(judgeEntry({ object, text, app: "manuals", manifest: { type: "container", source: { githubRepositoryId: "1" } } }).problems, [
    "source recipe, but the manifest deploys manuals from github",
  ]);
  assert.throws(() => laptop({ source: "upstream" }), /source: laptop, github or recipe/);
  const line = formatLog({
    bucket: BUCKET,
    app: "manuals",
    total: 1,
    entries: [{ ...object, generation: "1", record, problems: [] }],
    me: "someone@example.com",
  })[2];
  assert.match(line, /container  aaaaaaaaaaaa  c4717a8d1f01  recipe  you$/);
});

test("A preview's record: source preview with its number, in the parent's folder; preview only with that source", () => {
  const fields = {
    app: "notes",
    kind: "container",
    digest: `sha256:${"a".repeat(64)}`,
    revision: null,
    time: "2026-12-02T10:00:00Z",
    deployer: "jane.doe@example.org",
  };
  const record = makeLogRecord({ ...fields, source: "preview", preview: 12 });
  assert.deepEqual(Object.keys(record), ["v", "app", "kind", "digest", "revision", "time", "deployer", "source", "preview"]);
  assert.equal(formatLogRecord(record), `${JSON.stringify(record)}\n`);
  assert.throws(() => makeLogRecord({ ...fields, source: "preview" }), /preview: the preview's number/);
  assert.throws(() => makeLogRecord({ ...fields, source: "preview", preview: 0 }), /preview: the preview's number/);
  assert.throws(() => makeLogRecord({ ...fields, source: "laptop", preview: 12 }), /preview: not a field of the record/);
  const judged = judgeEntry({
    object: { name: logObjectName(record), created: "2026-12-02T10:00:01Z" },
    text: JSON.stringify(record),
    app: "notes",
    manifest: { type: "container", source: { laptop: true } },
  });
  assert.deepEqual(judged.problems, []);
  const lines = formatLog({ bucket: "b", app: "notes", total: 1, entries: [{ name: logObjectName(record), generation: "1", created: null, ...judged }] });
  assert.match(lines.at(-1)!, /preview  another account \(--who\)  \(preview 12\)$/);
});
