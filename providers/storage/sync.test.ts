// sync.ts, the provider-neutral mirror, against the three back ends of contract.test.ts: the plan
// by MD5 with excluded paths on neither side, the publishers' order, and runSync's conditions.
import assert from "node:assert/strict";
import { test } from "vitest";

import { gcloudStore } from "../../infra/scripts/storage-gcloud.ts";
import { jsonApiGcloud } from "../../infra/scripts/testdata/gcloud-json-api.ts";
import { jsonApiStore } from "./gcs.ts";
import { probe, writeProbeRecord } from "./probe.ts";
import { s3Store } from "./s3.ts";
import { planSync, runSync, syncOrder } from "./sync.ts";
import { PreconditionFailed } from "./types.ts";
import type { ObjectStore, Revision } from "./types.ts";
import { fakeS3 } from "./testdata/fake-s3.ts";
import { memoryJsonApi } from "./testdata/memory-json-api.ts";

const BUCKET = "offmenu-manifests-test";
// AWS's published sample key (sigv4.ts tests): not a secret.
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };

const BACKENDS: [string, () => Promise<ObjectStore>][] = [
  ["fake Cloud Storage", async () => jsonApiStore({ base: "https://storage.test", token: null, fetchImpl: memoryJsonApi([BUCKET]).fetchImpl })],
  [
    "emulator",
    async () => gcloudStore(jsonApiGcloud({ base: "http://emulator.test", fetchImpl: memoryJsonApi([BUCKET], { deleteIgnoresCondition: true }).fetchImpl })),
  ],
  [
    "fake S3",
    async () => {
      const server = fakeS3({ buckets: [BUCKET], credentials: CREDENTIALS });
      const options = { endpoint: server.endpoint, region: "us-east-1", pathStyle: true, credentials: CREDENTIALS, fetchImpl: server.fetchImpl };
      const prober = s3Store({ ...options, writes: "probe" });
      await writeProbeRecord(prober, BUCKET, await probe(prober, BUCKET, "manifests", { profile: "local" }));
      return s3Store({ ...options, writes: { probeRecords: BUCKET, profile: "local", buckets: { manifests: BUCKET } } });
    },
  ],
];

const listed = async (store: ObjectStore) => store.list(BUCKET, "offmenu/", { recursive: true, fields: ["md5", "revision"] });
const revisions = (objects: { key: string; revision: Revision }[]) => new Map(objects.map((o) => [o.key.slice("offmenu/".length), o.revision]));

for (const [name, make] of BACKENDS) {
  test(`${name}: a mirror by MD5, an excluded folder untouched on both sides, then an update and a removal`, async () => {
    const store = await make();
    await store.put(BUCKET, "offmenu/notes-pv1/kept.yaml", Buffer.from("a preview left as it is"));
    await store.put(BUCKET, "offmenu/old/gone.yaml", Buffer.from("old"));
    const local = new Map<string, string>([
      ["a/one.yaml", "1"],
      ["a/two.yaml", "2"],
      ["b/namespace-b.yaml", "ns"],
    ]);
    const first = planSync(local, await listed(store), { prefix: "offmenu", exclude: ["notes-pv1/.*"] });
    assert.deepEqual(first, { added: ["a/one.yaml", "a/two.yaml", "b/namespace-b.yaml"], changed: [], removed: ["old/gone.yaml"], unchanged: 0 });
    await runSync(store, BUCKET, "offmenu", local, first, { revisions: revisions(await listed(store)) });
    local.set("a/two.yaml", "2b");
    local.delete("a/one.yaml");
    const before = await listed(store);
    const second = planSync(local, before, { prefix: "offmenu", exclude: ["notes-pv1/.*"] });
    assert.deepEqual(second, { added: [], changed: ["a/two.yaml"], removed: ["a/one.yaml"], unchanged: 1 });
    await runSync(store, BUCKET, "offmenu", local, second, { revisions: revisions(before) });
    assert.deepEqual(
      (await listed(store)).map((o) => o.key),
      ["offmenu/a/two.yaml", "offmenu/b/namespace-b.yaml", "offmenu/notes-pv1/kept.yaml"],
    );
    // A run that read before another publish wrote fails instead of overwriting it.
    await store.put(BUCKET, "offmenu/a/two.yaml", Buffer.from("someone else"));
    local.set("a/two.yaml", "2c");
    await assert.rejects(
      runSync(store, BUCKET, "offmenu", local, { added: [], changed: ["a/two.yaml"], removed: [], unchanged: 0 }, { revisions: revisions(before) }),
      PreconditionFailed,
    );
  });
}

test("syncOrder: the files `first` names are written first and deleted last; without them the plan's order", () => {
  const plan = {
    added: ["a/x.yaml", "s-pv1/namespace-s-pv1.yaml"],
    changed: ["b/y.yaml"],
    removed: ["c/z.yaml", "t-pv2/namespace-t-pv2.yaml", "t-pv2/other.yaml"],
  };
  const first = (p: string) => /namespace-/.test(p);
  assert.deepEqual(syncOrder(plan, first), {
    writes: ["s-pv1/namespace-s-pv1.yaml", "a/x.yaml", "b/y.yaml"],
    deletes: ["c/z.yaml", "t-pv2/other.yaml", "t-pv2/namespace-t-pv2.yaml"],
  });
  assert.deepEqual(syncOrder(plan), { writes: [...plan.added, ...plan.changed], deletes: plan.removed });
});
