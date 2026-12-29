// Run: npx vitest run infra/scripts/releases.test.ts
// The bucket release store, with a stand-in for gcloud that records every call.
import assert from "node:assert/strict";
import { test } from "vitest";

import { parseReleaseListing, readRelease, readReleases, ReleaseConflict, restoreRelease, writeRelease } from "./releases.ts";
import type { RunOptions } from "./lib.ts";

const BUCKET = "offmenu-manifests-not-a-google-project";
const IMAGE = `us-central1-docker.pkg.dev/not-a-google-project/offmenu/manuals@sha256:${"a".repeat(64)}`;
const RECORD = { image: IMAGE, meta: { deployedAt: "2026-11-11T21:04:26.034Z" } };

/** objects: { "<name>": [{ generation, content }] } newest last. Writes honour preconditions. */
function fakeBucket(objects: Record<string, { generation: string; content: string }[]> = {}) {
  const calls: string[][] = [];
  let next = 1000;
  const live = (name: string) => objects[name]?.at(-1) ?? null;
  const fn = async (args: string[], options: RunOptions = {}) => {
    calls.push(args);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const fail = (stderr: string) => {
      if (options.allowFailure) return { code: 1, stdout: "", stderr };
      throw new Error(stderr);
    };
    const nameOf = (url: string) => url.replace(`gs://${BUCKET}/`, "").split("#")[0];
    const [, verb, sub] = args;
    if (verb === "objects" && sub === "list") {
      const prefix = args[3].replace(`gs://${BUCKET}/`, "").replace("*", "");
      const listed = Object.entries(objects)
        .filter(([name, versions]) => name.startsWith(prefix) && !name.slice(prefix.length).includes("/") && versions.length)
        .map(([name, versions]) => ({ name, generation: versions.at(-1)!.generation }));
      return ok(JSON.stringify(listed));
    }
    if (verb === "objects" && sub === "describe") {
      const object = live(nameOf(args[3]));
      return object ? ok(JSON.stringify({ generation: object.generation })) : fail(`${args[3]} not found: 404.`);
    }
    if (verb === "cat") {
      const [url, generation] = args[2].split("#");
      const object = objects[nameOf(url)]?.find((v) => v.generation === generation);
      return object ? ok(object.content) : fail("matched no objects");
    }
    if (verb === "cp" || verb === "rm") {
      const url = verb === "cp" ? args[3] : args[2];
      const name = nameOf(url);
      const match = args.find((a) => a.startsWith("--if-generation-match="))?.split("=")[1];
      const current = live(name)?.generation ?? "0";
      if (match === undefined) throw new Error("write without a precondition");
      if (match !== current) return fail("HTTPError 412: At least one of the pre-conditions you specified did not hold.");
      if (verb === "rm") {
        objects[name] = [];
        return ok();
      }
      const { readFileSync } = await import("node:fs");
      objects[name] = [...(objects[name] ?? []), { generation: String((next += 1)), content: readFileSync(args[2], "utf8") }];
      return ok();
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { fn, calls, objects };
}

test("listing: <app>.json only, anything else is an error", () => {
  const { generations, errors } = parseReleaseListing([
    { name: "releases/manuals.json", generation: "12" },
    { name: "releases/Bad Name.json", generation: "13" },
    { name: "releases/notes.txt", generation: "14" },
  ]);
  assert.deepEqual(generations, { manuals: "12" });
  assert.equal(errors.length, 2);
});

test("readRelease: none is generation 0; a record is read at its own generation", async () => {
  const empty = fakeBucket();
  assert.deepEqual(await readRelease(BUCKET, "manuals", { gcloud: empty.fn }), { record: null, generation: "0" });
  const bucket = fakeBucket({ "releases/manuals.json": [{ generation: "7", content: JSON.stringify(RECORD) }] });
  assert.deepEqual(await readRelease(BUCKET, "manuals", { gcloud: bucket.fn }), { record: RECORD, generation: "7" });
  assert.ok(bucket.calls.some((a) => a[1] === "cat" && a[2].endsWith("manuals.json#7")));
});

test("writeRelease: create-only for a first deploy, generation-matched after that", async () => {
  const bucket = fakeBucket();
  const first = await writeRelease(BUCKET, "manuals", RECORD, "0", { gcloud: bucket.fn });
  assert.match(first, /^\d+$/);
  const cp = bucket.calls.find((a) => a[1] === "cp")!;
  assert.ok(cp.includes("--if-generation-match=0"));
  assert.ok(cp.includes("--content-type=application/json"));
  // A second deploy that read generation 0 too loses: nothing is overwritten.
  await assert.rejects(
    writeRelease(BUCKET, "manuals", { ...RECORD, image: IMAGE.replace(/a{64}/, "b".repeat(64)) }, "0", { gcloud: bucket.fn }),
    ReleaseConflict,
  );
  assert.equal(bucket.objects["releases/manuals.json"].length, 1);
  // With the generation it read, it wins.
  await writeRelease(BUCKET, "manuals", RECORD, first, { gcloud: bucket.fn });
  assert.equal(bucket.objects["releases/manuals.json"].length, 2);
});

test("restoreRelease: puts back the previous record, or removes a first one, only if still ours", async () => {
  const bucket = fakeBucket();
  const ours = await writeRelease(BUCKET, "manuals", RECORD, "0", { gcloud: bucket.fn });
  await restoreRelease(BUCKET, "manuals", null, ours, { gcloud: bucket.fn });
  assert.deepEqual(await readRelease(BUCKET, "manuals", { gcloud: bucket.fn }), { record: null, generation: "0" });

  const previous = { image: IMAGE };
  const g1 = await writeRelease(BUCKET, "manuals", previous, "0", { gcloud: bucket.fn });
  const g2 = await writeRelease(BUCKET, "manuals", RECORD, g1, { gcloud: bucket.fn });
  await assert.rejects(restoreRelease(BUCKET, "manuals", previous, g1, { gcloud: bucket.fn }), ReleaseConflict);
  await restoreRelease(BUCKET, "manuals", previous, g2, { gcloud: bucket.fn });
  assert.deepEqual((await readRelease(BUCKET, "manuals", { gcloud: bucket.fn })).record, previous);
});

test("readReleases: every record at its listed generation", async () => {
  const bucket = fakeBucket({
    "releases/manuals.json": [{ generation: "7", content: JSON.stringify(RECORD) }],
    "releases/hello.json": [{ generation: "8", content: "{not json" }],
  });
  const read = await readReleases(BUCKET, { gcloud: bucket.fn });
  assert.deepEqual(read.releases, { manuals: RECORD });
  assert.deepEqual(read.generations, { manuals: "7", hello: "8" });
  assert.match(read.errors.join(), /hello\.json#8: not valid JSON/);
});
