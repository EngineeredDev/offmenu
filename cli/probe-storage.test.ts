// Run: mise exec -- npx vitest run cli/probe-storage.test.ts
// `offmenu doctor --probe-storage` (cli/lib/probe-storage.ts) against the fake S3: every bucket
// probed with the installation's key pair through the port-forward, each result recorded where writers read it, exit 0;
// a server without create-only writes fails with exit 1 and one failure; Cloud Storage needs no probe.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";

import { EXAMPLE_OK_ENV } from "../config/load.ts";
import { LOCAL_TEMPLATE } from "../generator/testdata/local/outputs.ts";
import { bucketsByPurpose, ensureLocalCredentials, laptopS3Store } from "../infra/scripts/storage-local.ts";
import { fakeS3 } from "../providers/storage/testdata/fake-s3.ts";
import type { FakeS3Guarantee } from "../providers/storage/testdata/fake-s3.ts";
import { newReport } from "./lib/json.ts";
import { probeStorage } from "./lib/probe-storage.ts";

const work = mkdtempSync(join(tmpdir(), "offmenu-probe-storage-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const configFile = join(work, "config.json");
writeFileSync(configFile, JSON.stringify(LOCAL_TEMPLATE));

async function run(off: FakeS3Guarantee[] = []) {
  const home = mkdtempSync(join(work, "home-"));
  const admin = ensureLocalCredentials(LOCAL_TEMPLATE, home);
  const buckets = bucketsByPurpose(LOCAL_TEMPLATE);
  const s3 = fakeS3({ buckets: [], credentials: admin, host: "127.0.0.1:41235", off });
  const store = laptopS3Store(LOCAL_TEMPLATE, { endpoint: s3.endpoint, role: "probe", home, fetchImpl: s3.fetchImpl as never });
  for (const [purpose, bucket] of Object.entries(buckets)) await store.createBucket(bucket, purpose === "deployLog" ? { objectLockDays: 400 } : {});
  const lines: string[] = [];
  const report = newReport();
  const code = await probeStorage(
    {
      config: configFile,
      env: {},
      home,
      fetchImpl: s3.fetchImpl as never,
      installation: async () => ({ kubeconfig: "/k/kubeconfig" }),
      storageForward: (async (_config: unknown, use: (base: string) => Promise<unknown>) => use(s3.endpoint)) as never,
    },
    (line) => lines.push(line),
    report,
  );
  return { code, lines, report, s3, buckets };
}

test("every bucket probed with the installation's key pair and recorded where writers read it; exit 0", async () => {
  const { code, lines, report, s3, buckets } = await run();
  assert.equal(code, 0, lines.join("\n"));
  assert.equal(lines.filter((l) => l.startsWith("ok  s3://")).length, 5);
  assert.ok(lines.includes("    object lock: ok"));
  assert.equal(lines.at(-1), "probe: all 5 buckets passed; recorded in storage-probe/");
  assert.equal((report.result as { probed: unknown[] }).probed.length, 5);
  for (const bucket of Object.values(buckets)) assert.ok(s3.store.get(buckets.manifests)!.has(`storage-probe/${bucket}.json`), bucket);
});

test("a server that accepts a second create-only write fails: exit 1, one failure, a line per bucket that failed", async () => {
  const { code, lines, report } = await run(["createOnly"]);
  assert.equal(code, 1);
  assert.equal(report.failure?.code, "probe_failed");
  assert.ok(lines.some((l) => l.startsWith("FAILED  s3://")));
  assert.ok(lines.some((l) => l.includes("create-only: FAILED")));
});

test("Cloud Storage needs no probe", async () => {
  const lines: string[] = [];
  const code = await probeStorage({ config: new URL("../generator/platform.json", import.meta.url).pathname, env: {} }, (l) => lines.push(l), newReport());
  assert.equal(code, 0);
  assert.match(lines[0], /^storage gcs: no probe needed/);
});

test("the S3 example configuration is refused before any request", async () => {
  let requests = 0;
  const fetchImpl = (async () => {
    requests++;
    throw new Error("no request may be sent");
  }) as never;
  const config = new URL("../examples/config/acme-s3.json", import.meta.url).pathname;
  const env = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "example" };
  const allowed = process.env[EXAMPLE_OK_ENV];
  delete process.env[EXAMPLE_OK_ENV];
  try {
    await assert.rejects(
      probeStorage({ config, env, fetchImpl }, () => {}, newReport()),
      /refuses the example configuration/,
    );
  } finally {
    if (allowed !== undefined) process.env[EXAMPLE_OK_ENV] = allowed;
  }
  assert.equal(requests, 0);
});
