// Run: mise exec -- npx vitest run platform/render-storage.test.ts
// The storage parts of the render ({{provider:storage:<name>}}, providers/storage/parts/). gcs
// renders today's text (render.test.ts and --check hold that); s3 renders its admission rules and Flux's Bucket
// source, per profile, and a configuration the s3 provider refuses is refused by the render too.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { s3Cloud, s3Local } from "../providers/storage/testdata/s3-configs.ts";
import type { PlatformConfig } from "../generator/records.ts";
import { S3_APP_ENV_REFUSED } from "../providers/storage/pod/s3.ts";
import { render } from "./render.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../generator/platform.json") });
const PARTS = here("../providers/storage/parts");

const bucketSpec = (sync: string) =>
  sync
    .slice(sync.indexOf("kind: Bucket"), sync.indexOf("  bucketName:"))
    .split("\n")
    .filter((line) => line && !/^\s*#/.test(line));

test("s3 in the local profile: no pod credential, Litestream's placeholder pair and replica URL pinned, the fetcher's endpoint and mode, Bucket generic over HTTP with no secret", () => {
  const out = render(s3Local());
  const policy = out.get("flux/admission/policy.yaml")!;
  assert.ok(policy.includes(`- name: s3PodCredential\n      expression: "false"`));
  assert.ok(policy.includes("{'name': 'AWS_ACCESS_KEY_ID', 'value': 'offmenu-local-unsigned'}"));
  assert.ok(policy.includes("c.args == [variables.staticBucket, request.namespace, variables.s3Endpoint, 's3']"));
  assert.ok(
    policy.includes(
      "'s3://offmenu-sqlite-backups-offmenu-local/' + request.namespace + '/app.db?endpoint=http://storage.offmenu-storage.svc.cluster.local:4443&region=us-east-1&forcePathStyle=true'",
    ),
  );
  assert.ok(!policy.includes("STORAGE_EMULATOR_HOST"), "the gcs emulator's rule is gcs's");
  assert.ok(!policy.includes("gcp-credentials"), "no Google credential rule");
  assert.ok(policy.includes("allow-storage-egress"), "the local storage egress rule stays");
  assert.deepEqual(bucketSpec(out.get("flux/sync.yaml")!).slice(-5), [
    "spec:",
    "  provider: generic",
    "  endpoint: storage.offmenu-storage.svc.cluster.local:4443",
    "  region: us-east-1",
    "  insecure: true",
  ]);
});

test("s3 in the cloud: the aws volume rule with the pinned audience and an hour, the role environment derived from the namespace, the STS endpoint, Bucket aws with AWS's STS", () => {
  const out = render(s3Cloud());
  const policy = out.get("flux/admission/policy.yaml")!;
  assert.ok(policy.includes(`- name: s3PodCredential\n      expression: "true"`));
  assert.ok(policy.includes(`- name: s3Audience\n      expression: "'sts.amazonaws.com'"`));
  assert.ok(policy.includes("expirationSeconds <= 3600"));
  assert.ok(policy.includes("{'name': 'AWS_ROLE_ARN', 'value': 'arn:aws:iam::111122223333:role/offmenu-' + request.namespace + '-litestream'}"));
  assert.ok(policy.includes("{'name': 'AWS_ROLE_ARN', 'value': 'arn:aws:iam::111122223333:role/offmenu-' + request.namespace + '-fetcher'}"));
  assert.ok(policy.includes("{'name': 'AWS_ENDPOINT_URL_STS', 'value': 'https://sts.us-east-1.amazonaws.com'}"));
  assert.ok(policy.includes("c.args == [variables.staticBucket, request.namespace, variables.s3Endpoint, 's3-vhost']"));
  assert.ok(policy.includes(S3_APP_ENV_REFUSED));
  assert.ok(!policy.includes("offmenu-local-unsigned"), "no placeholder pair in the cloud");
  assert.ok(!policy.includes("variables.gcpCredentials"), "no Google credential rule");
  assert.deepEqual(bucketSpec(out.get("flux/sync.yaml")!).slice(-4), [
    "spec:",
    "  provider: aws",
    "  endpoint: s3.us-east-1.amazonaws.com",
    "  region: us-east-1",
  ]);
});

test("s3 in the cloud on another server: Bucket generic with the platform-owned Secret in flux-system, never a key in the file", () => {
  const config = s3Cloud();
  const other = {
    ...config,
    storage: { ...config.storage, endpoint: "https://objects.example.com" },
    s3: { ...config.s3!, stsEndpoint: "https://sts.example.com", webIdentityAudience: "offmenu-example" },
  };
  const out = render(other);
  assert.deepEqual(bucketSpec(out.get("flux/sync.yaml")!).slice(-6), [
    "spec:",
    "  provider: generic",
    "  secretRef:",
    "    name: offmenu-manifests-s3",
    "  endpoint: objects.example.com",
    "  region: us-east-1",
  ]);
  assert.ok(out.get("flux/admission/policy.yaml")!.includes(`- name: s3Audience\n      expression: "'offmenu-example'"`));
});

test("the render refuses a configuration the s3 provider refuses, before it writes a part", () => {
  const config = s3Cloud();
  assert.throws(
    () => render({ ...config, s3: { ...config.s3!, stsEndpoint: "https://sts.example.com" } }),
    /s3\.stsEndpoint: the audience sts\.amazonaws\.com goes only to AWS's STS/,
  );
  assert.throws(
    () => render({ ...config, providers: { ...config.providers, storage: "azure" as never } }),
    /providers\.storage: "azure" is not a storage provider/,
  );
});

test("the storage parts: each provider's folder holds parts and at most the profile folders cloud and local; the gcs render is today's", () => {
  for (const provider of readdirSync(PARTS)) {
    for (const entry of readdirSync(join(PARTS, provider))) {
      if (statSync(join(PARTS, provider, entry)).isDirectory()) assert.ok(["cloud", "local"].includes(entry), `${provider}/${entry}`);
      else assert.match(entry, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  }
  assert.deepEqual(readdirSync(PARTS).sort(), ["gcs", "s3"]);
  // The message parts go inside a single-quoted CEL string: a quote there breaks the policy's compilation (the kind
  // rehearsal found one; the API server refused the whole policy).
  for (const provider of ["gcs", "s3"])
    for (const folder of ["", "cloud", "local"])
      for (const name of ["admission-static-env-message"]) {
        const file = join(PARTS, provider, folder, name);
        if (existsSync(file)) assert.ok(!readFileSync(file, "utf8").includes("'"), `${provider}/${folder}/${name}`);
      }
  assert.ok(render(TODAY).get("flux/sync.yaml")!.includes("  provider: gcp\n  endpoint: storage.googleapis.com\n"));
});

// ----

const CONFIGS: [string, PlatformConfig][] = [
  ["gcs, cloud", TODAY],
  ["gcs, local", loadConfig({ path: here("../examples/config/local.json") })],
  ["s3, cloud", s3Cloud()],
  ["s3, local", s3Local()],
];

for (const [name, config] of CONFIGS) {
  test(`the ${name} render holds every credential rule of its provider, by its tag`, () => {
    const policy = render(config).get("flux/admission/policy.yaml")!;
    const s3 = config.providers.storage === "s3";
    const tags = s3 ? ["[aws-volume]", "[litestream]", "[s3-litestream]", "[static]"] : ["[gcp-volume]", "[litestream]", "[static]"];
    for (const tag of tags) assert.ok(policy.includes(`"${tag} `) || policy.includes(`'${tag} `), `${name}: ${tag}`);
    for (const tag of s3 ? ["[gcp-volume]"] : ["[aws-volume]", "[s3-litestream]"])
      assert.ok(!policy.includes(`"${tag} `) && !policy.includes(`'${tag} `), `${name}: no ${tag}`);
  });
}

test("a storage part the chosen provider and profile do not have is an error, unless the template marks it optional", () => {
  const root = mkdtempSync(join(tmpdir(), "render-storage-"));
  try {
    writeFileSync(join(root, "a.yaml.tmpl"), "domain: {{domain}}\n{{provider:storage:no-such-part}}\n");
    assert.throws(() => render(TODAY, root), {
      message:
        "platform/a.yaml.tmpl:2: {{provider:storage:no-such-part}}: no part providers/storage/parts/gcs/[cloud/]no-such-part (mark it {{provider:storage:no-such-part?}} if a provider may have none)",
    });
    writeFileSync(join(root, "a.yaml.tmpl"), "domain: {{domain}}\n{{provider:storage:no-such-part?}}\n");
    assert.equal(render(TODAY, root).get("a.yaml"), `domain: ${TODAY.domain}\n\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
