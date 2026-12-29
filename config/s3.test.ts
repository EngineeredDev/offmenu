// Run: mise exec -- npx vitest run config/s3.test.ts
// `s3` is a storage provider a
// configuration can choose. The loader applies the s3 group's rules, the bucket names come from s3.bucketSuffix, and a
// provider group is required when a chosen provider reads it and refused when none does, one line each.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { resolveConfig } from "./load.ts";
import { generate } from "../generator/generate.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { normalize } from "../manifest/validate.ts";

// any: configurations edited by key path in the cases.
type Json = any;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ACME_S3_RAW: Json = JSON.parse(readFileSync(here("../examples/config/acme-s3.json"), "utf8"));
const TODAY_RAW: Json = JSON.parse(readFileSync(here("../generator/platform.json"), "utf8"));

const lines = (config: Json): string[] => {
  try {
    resolveConfig(config, "test.json");
    return [];
  } catch (error) {
    return String(error.message).split("\n");
  }
};
const edit = (base: Json, change: (c: Json) => void): Json => {
  const copy = structuredClone(base);
  change(copy);
  return copy;
};

test("acme-s3.json loads: S3 storage, an OCI registry, no secrets; no gcp group and none of its derived keys", () => {
  const config = resolveConfig(ACME_S3_RAW, "acme-s3.json");
  assert.deepEqual(config.providers, { identity: "twingate", storage: "s3", secrets: "none", registry: "oci" });
  assert.equal(config.registryAuth, "docker");
  assert.equal(config.gcp, undefined);
  assert.equal(config.sqlite.workloadPool, undefined);
  assert.equal(config.sqlite.workloadIdentityProvider, undefined);
  assert.equal(config.tier1.secretsProject, undefined);
  assert.deepEqual(config.snapshots.classParameters, {});
});

test("the bucket names come from s3.bucketSuffix with s3 and from gcp.project with gcs; another stated value is one line naming its source", () => {
  const config = resolveConfig(ACME_S3_RAW, "acme-s3.json");
  assert.deepEqual(
    [config.manifests.bucket, config.static.bucket, config.deployLog.bucket, config.sqlite.backupBucket, config.accessLog.bucket],
    ["offmenu-manifests-acme", "offmenu-static-acme", "offmenu-deploy-log-acme", "offmenu-sqlite-backups-acme", "offmenu-access-log-acme"],
  );
  assert.deepEqual(lines(edit(ACME_S3_RAW, (c) => (c.manifests.bucket = "offmenu-manifests-other"))), [
    'test.json: manifests.bucket: must be "offmenu-manifests-acme" (derived from s3.bucketSuffix)',
  ]);
  assert.equal(resolveConfig(TODAY_RAW, "platform.json").manifests.bucket, `offmenu-manifests-${TODAY_RAW.gcp.project}`);
});

test("provider groups: gcp only with a Google provider, s3 only with s3, each missing or extra group one line", () => {
  assert.deepEqual(lines(ACME_S3_RAW), []);
  assert.deepEqual(lines(edit(ACME_S3_RAW, (c) => (c.gcp = TODAY_RAW.gcp))), ["test.json: gcp: no chosen provider reads this group"]);
  assert.deepEqual(lines(edit(ACME_S3_RAW, (c) => delete c.s3)), ["test.json: s3: is required"]);
  assert.deepEqual(lines(edit(TODAY_RAW, (c) => (c.s3 = ACME_S3_RAW.s3))), ["test.json: s3: no chosen provider reads this group"]);
  // An S3 installation with Artifact Registry needs the gcp group (gcloud signs in to it).
  assert.deepEqual(lines(edit(ACME_S3_RAW, (c) => (c.providers.registry = "artifact-registry"))), ["test.json: gcp: is required"]);
  // A gcp-derived key outside the group may not be stated without it.
  assert.deepEqual(lines(edit(ACME_S3_RAW, (c) => (c.tier1.secretsProject = "acme-offmenu"))), [
    "test.json: tier1.secretsProject: is derived from the gcp group, which this configuration has not",
  ]);
});

test("the loader applies the s3 group's rules: the STS endpoint, the audience, the role prefix, the bucket suffix's length, the credentials", () => {
  const cases: [(c: Json) => void, string][] = [
    [(c) => (c.s3.stsEndpoint = "https://sts.acme.internal"), "test.json: s3.stsEndpoint: must be https:// on a public DNS name"],
    [(c) => (c.s3.stsEndpoint = "https://sts.example.com"), "test.json: s3.stsEndpoint: the audience sts.amazonaws.com goes only to AWS's STS"],
    [(c) => delete c.s3.roleArnPrefix, "test.json: s3.roleArnPrefix: must be arn:<partition>:iam::<12 digits>:role/offmenu-<…>"],
    [(c) => (c.s3.bucketSuffix = "a".repeat(41)), "test.json: s3.bucketSuffix: offmenu-sqlite-backups-<suffix> must be 63 characters at most"],
    [(c) => (c.storage.credentials = "google"), 'test.json: storage.credentials: must be "web-identity" with s3 in the cloud profile'],
    [(c) => (c.storage.endpoint = "https://s3.acme.internal"), "test.json: storage.endpoint: must be https:// on a public DNS name"],
  ];
  for (const [change, start] of cases) {
    const got = lines(edit(ACME_S3_RAW, change));
    // A private STS host is also not AWS's, so the audience rule adds its own line there.
    assert.equal(got.length, start.includes("public DNS name") && start.includes("stsEndpoint") ? 2 : 1, got.join("\n"));
    assert.ok(got[0].startsWith(start), got[0]);
  }
  // With Cloud Storage the credentials are Google's: web-identity is s3's.
  assert.deepEqual(lines(edit(TODAY_RAW, (c) => (c.storage.credentials = "web-identity"))), [
    'test.json: storage.credentials: must be "google" with providers.storage gcs ("web-identity" is s3\'s)',
  ]);
});

test("a tier 1 app's own bucket (bucket: true) is refused with s3, one line naming the app", () => {
  const config = resolveConfig(ACME_S3_RAW, "acme-s3.json");
  const manifest = {
    name: "files",
    description: "Files of one team.",
    owner: "sam.dev@acme.example",
    source: { githubRepositoryId: "1" },
    type: "container",
    port: 8080,
    tier: 1,
    bucket: true,
    access: { groups: ["Tools Users"] },
    egress: { hosts: ["files.example.com"] },
  };
  assert.throws(
    () => generate([normalize(manifest, { settings: settingsFrom(config) })], { ...config, providers: { ...config.providers, secrets: "none" } }),
    /files: bucket: true needs providers\.storage gcs/,
  );
});
