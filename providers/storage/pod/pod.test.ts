// Run: mise exec -- npx vitest run providers/storage/pod/pod.test.ts
// The storage providers' pod side (providers/storage/pod/: index.ts, gcs.ts, s3.ts):
// the table, gcs's values equal to what the generator wrote before the boundary, and s3's credential,
// Litestream URL, fetcher arguments and configuration rules.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../../../config/load.ts";
import type { PlatformConfig } from "../../../generator/records.ts";
import { gcs } from "./gcs.ts";
import { STORAGE_PROVIDERS, storageProvider } from "./index.ts";
import { localLitestreamEnv, s3, s3ConfigProblems } from "./s3.ts";
import { ACME_FILE, LOCAL_FILE, s3Cloud, s3Local } from "../testdata/s3-configs.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../../../generator/platform.json") });
const LOCAL = loadConfig({ path: LOCAL_FILE });
const ACME = loadConfig({ path: ACME_FILE });

test("the table holds gcs and s3 only; the default is gcs; an unknown or inherited name throws and nothing falls back", () => {
  assert.deepEqual(Object.keys(STORAGE_PROVIDERS), ["gcs", "s3"]);
  assert.equal(storageProvider(TODAY), gcs);
  assert.equal(storageProvider({ ...TODAY, providers: undefined }), gcs);
  assert.equal(storageProvider(s3Local()), s3);
  for (const name of ["azure", "toString", "", null, 1]) {
    assert.throws(() => storageProvider({ ...TODAY, providers: { storage: name as never } }), /^Error: providers.storage: .* is not a storage provider$/);
  }
});

test("gcs supplies exactly the values the generator wrote before the provider boundary", () => {
  assert.equal(gcs.replicaUrl("notes", TODAY), "gs://offmenu-sqlite-backups-not-a-google-project/notes/app.db");
  assert.deepEqual(gcs.litestreamEnv(TODAY, "notes"), [{ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/var/run/offmenu/gcp/credentials.json" }]);
  assert.deepEqual(gcs.litestreamEnv(LOCAL, "notes"), [{ name: "STORAGE_EMULATOR_HOST", value: "storage.offmenu-storage.svc.cluster.local:4443" }]);
  assert.deepEqual(gcs.fetchArgs("site", TODAY), ["offmenu-static-not-a-google-project", "site"]);
  assert.deepEqual(gcs.fetchArgs("site", LOCAL), ["offmenu-static-offmenu-local", "site", "http://storage.offmenu-storage.svc.cluster.local:4443"]);
  assert.deepEqual(gcs.fetchEnv(TODAY, "site"), []);
  const credential = gcs.podCredential(TODAY, "litestream", "notes")!;
  assert.deepEqual(credential.mount, { name: "gcp", mountPath: "/var/run/offmenu/gcp", readOnly: true });
  assert.deepEqual(Object.keys(credential.annotations), ["offmenu.dev/gcp-credentials"]);
  assert.deepEqual(credential.env, []);
  assert.equal(
    JSON.stringify(credential.volume.projected!.sources[0]),
    JSON.stringify({ serviceAccountToken: { audience: TODAY.sqlite.workloadPool, expirationSeconds: 3600, path: "token" } }),
  );
  // Every account signs in the same way; the grant decides.
  for (const account of ["fetcher", "platform-reader", "secrets"] as const) assert.deepEqual(gcs.podCredential(TODAY, account, "notes"), credential);
  assert.equal(gcs.podCredential(LOCAL, "litestream", "notes"), null);
  assert.equal(gcs.egressPolicy("notes", TODAY), null);
  assert.equal(gcs.egressPolicy("notes", LOCAL)!.metadata.name, "allow-storage-egress");
});

test("s3 in the cloud: the projected volume aws, one token for the pinned audience, an hour at most, and the role of the app and account", () => {
  const config = s3Cloud();
  const credential = s3.podCredential(config, "litestream", "board")!;
  assert.deepEqual(credential.volume, {
    name: "aws",
    projected: { sources: [{ serviceAccountToken: { audience: "sts.amazonaws.com", expirationSeconds: 3600, path: "token" } }] },
  });
  assert.deepEqual(credential.mount, { name: "aws", mountPath: "/var/run/offmenu/aws", readOnly: true });
  assert.deepEqual(credential.annotations, {});
  assert.deepEqual(credential.env, [
    { name: "AWS_REGION", value: "us-east-1" },
    { name: "AWS_ROLE_ARN", value: "arn:aws:iam::111122223333:role/offmenu-board-litestream" },
    { name: "AWS_WEB_IDENTITY_TOKEN_FILE", value: "/var/run/offmenu/aws/token" },
    { name: "AWS_ENDPOINT_URL_STS", value: "https://sts.us-east-1.amazonaws.com" },
  ]);
  assert.deepEqual(s3.litestreamEnv(config, "board"), credential.env);
  assert.deepEqual(
    s3.fetchEnv(config, "wiki").find((e) => e.name === "AWS_ROLE_ARN"),
    { name: "AWS_ROLE_ARN", value: "arn:aws:iam::111122223333:role/offmenu-wiki-fetcher" },
  );
  // Another installation's audience goes into the token, never sts.amazonaws.com with another STS.
  const other = { ...config, s3: { ...config.s3!, stsEndpoint: "https://sts.example.com", webIdentityAudience: "offmenu-example" } };
  assert.equal(s3.podCredential(other, "fetcher", "wiki")!.volume.projected!.sources.length, 1);
  assert.equal(JSON.stringify(s3.podCredential(other, "fetcher", "wiki")!.volume).includes('"audience":"offmenu-example"'), true);
});

test("s3: only the litestream and fetcher accounts have a role; the platform reader and the secrets fetcher are refused", () => {
  const config = s3Cloud();
  for (const account of ["platform-reader", "secrets"] as const)
    assert.throws(() => s3.podCredential(config, account, "portal"), new RegExp(`the ${account} ServiceAccount has no S3 role`));
});

test("s3 in the local profile: no credential, the fetcher unsigned, Litestream with the installation's pair, the local egress rule", () => {
  const config = s3Local();
  assert.equal(s3.podCredential(config, "litestream", "notes"), null);
  assert.deepEqual(s3.fetchEnv(config, "site"), []);
  assert.deepEqual(s3.litestreamEnv(config, "notes"), localLitestreamEnv(config));
  const litestreamKey = { accessKeyId: "LITESTREAM0123456789", secretAccessKey: "k".repeat(40) };
  assert.deepEqual(s3.litestreamEnv({ ...config, local: { ...config.local!, litestreamKey } }, "notes"), [
    { name: "AWS_ACCESS_KEY_ID", value: litestreamKey.accessKeyId },
    { name: "AWS_SECRET_ACCESS_KEY", value: litestreamKey.secretAccessKey },
  ]);
  assert.deepEqual(s3.fetchArgs("site", config), ["offmenu-static-offmenu-local", "site", "http://storage.offmenu-storage.svc.cluster.local:4443", "s3"]);
  assert.equal(s3.egressPolicy("site", config)!.metadata.name, "allow-storage-egress");
  assert.equal(s3.egressPolicy("site", s3Cloud()), null);
});

test("s3: Litestream's replica URL carries the endpoint, the region and the path style as v0.5.18 reads them from the URL; vhost reads go to s3-vhost", () => {
  assert.equal(
    s3.replicaUrl("notes", s3Local()),
    "s3://offmenu-sqlite-backups-offmenu-local/notes/app.db?endpoint=http://storage.offmenu-storage.svc.cluster.local:4443&region=us-east-1&forcePathStyle=true",
  );
  assert.equal(
    s3.replicaUrl("board", s3Cloud()),
    "s3://offmenu-sqlite-backups-acme/board/app.db?endpoint=https://s3.us-east-1.amazonaws.com&region=us-east-1&forcePathStyle=false",
  );
  assert.deepEqual(s3.fetchArgs("wiki", s3Cloud()).slice(2), ["https://s3.us-east-1.amazonaws.com", "s3-vhost"]);
});

test("s3's configuration rules, one line each, naming the key; storageProvider refuses before any pod is built", () => {
  assert.deepEqual(s3ConfigProblems(s3Cloud()), []);
  assert.deepEqual(s3ConfigProblems(s3Local()), []);
  const cloud = s3Cloud();
  const cases: [PlatformConfig, RegExp][] = [
    [{ ...cloud, s3: undefined }, /^s3: the group is required/],
    [{ ...cloud, s3: { ...cloud.s3!, region: "US East" } }, /^s3\.region: /],
    [{ ...cloud, s3: { ...cloud.s3!, bucketSuffix: "Acme_Co" } }, /^s3\.bucketSuffix: /],
    [{ ...cloud, storage: { ...cloud.storage, endpoint: "http://s3.us-east-1.amazonaws.com" } }, /^storage\.endpoint: must be https:\/\//],
    [
      { ...cloud, storage: { ...cloud.storage, endpoint: "https://minio.storage.svc.cluster.local" } },
      /^storage\.endpoint: must be https:\/\/ on a public DNS name/,
    ],
    [{ ...cloud, storage: { ...cloud.storage, endpoint: "https://s3.amazonaws.com/path" } }, /^storage\.endpoint: must be http\(s\):\/\/<host>/],
    [{ ...cloud, storage: { ...cloud.storage, credentials: "none" } }, /^storage\.credentials: must be "web-identity"/],
    [
      { ...cloud, s3: { ...cloud.s3!, stsEndpoint: "https://10.0.0.1", webIdentityAudience: "offmenu" } },
      /^s3\.stsEndpoint: must be https:\/\/ on a public DNS name/,
    ],
    [{ ...cloud, s3: { ...cloud.s3!, roleArnPrefix: "arn:aws:iam::111122223333:role/" } }, /^s3\.roleArnPrefix: /],
    [{ ...cloud, s3: { ...cloud.s3!, stsEndpoint: "https://sts.example.com" } }, /^s3\.stsEndpoint: the audience sts\.amazonaws\.com goes only to AWS's STS/],
    [{ ...cloud, s3: { ...cloud.s3!, webIdentityAudience: "offmenu" } }, /^s3\.webIdentityAudience: AWS's STS takes the audience/],
    [{ ...cloud, s3: { ...cloud.s3!, stsEndpoint: "https://sts.example.com", webIdentityAudience: "a b" } }, /^s3\.webIdentityAudience: must match/],
    [
      { ...s3Local(), s3: { ...s3Local().s3!, roleArnPrefix: "arn:aws:iam::111122223333:role/offmenu-" } },
      /^s3\.roleArnPrefix: the local profile has no pod credential/,
    ],
    [{ ...s3Local(), s3: { ...s3Local().s3!, pathStyle: false } }, /^s3\.pathStyle: must be true in the local profile/],
  ];
  for (const [config, line] of cases) {
    const problems = s3ConfigProblems(config);
    assert.equal(problems.length, 1, `${line}: ${problems.join(" | ")}`);
    assert.match(problems[0], line);
    assert.throws(
      () => storageProvider(config),
      (error: Error) => line.test(error.message),
    );
  }
});

test("the pod side imports only node: modules, the generator's objects and records (node: only themselves) and its own folder, so the store folder that images copy stays without them", () => {
  for (const file of ["types.ts", "index.ts", "gcs.ts", "s3.ts", "local-egress.ts"]) {
    const text = readFileSync(here(`./${file}`), "utf8");
    for (const [, from] of text.matchAll(/^(?:import|export)[^"]*from "([^"]+)";/gm)) {
      assert.ok(
        from.startsWith("node:") || ["../../../generator/objects.ts", "../../../generator/records.ts"].includes(from) || /^\.\/[a-z0-9-]+\.ts$/.test(from),
        `${file}: ${from}`,
      );
    }
  }
  assert.equal(ACME.profile, "cloud");
});

// ----

for (const host of [
  "sts.s3.amazonaws.com",
  "sts.s3-website-us-east-1.amazonaws.com",
  "sts.s3-accelerate.amazonaws.com",
  "sts.amazonaws.com.cn",
  "sts.us-east-1.amazonaws.com.evil.example",
]) {
  test(`${host} is not AWS's STS, so the audience sts.amazonaws.com is refused with it`, () => {
    const config = s3Cloud();
    const problems = s3ConfigProblems({ ...config, s3: { ...config.s3!, stsEndpoint: `https://${host}` } });
    assert.ok(
      problems.some((line) => /^s3\.stsEndpoint: the audience sts\.amazonaws\.com goes only to AWS's STS/.test(line)),
      problems.join(" | "),
    );
  });
}

test("AWS's STS hosts are taken: global, regional, GovCloud and the China regions", () => {
  const config = s3Cloud();
  for (const host of [
    "sts.amazonaws.com",
    "sts.us-east-1.amazonaws.com",
    "sts.ap-southeast-2.amazonaws.com",
    "sts.us-gov-west-1.amazonaws.com",
    "sts.cn-north-1.amazonaws.com.cn",
  ])
    assert.deepEqual(s3ConfigProblems({ ...config, s3: { ...config.s3!, stsEndpoint: `https://${host}` } }), [], host);
});

test("a role ARN prefix with a / after offmenu- is refused", () => {
  const config = s3Cloud();
  for (const prefix of ["arn:aws:iam::111122223333:role/offmenu-team/", "arn:aws:iam::111122223333:role/offmenu-a/b-"]) {
    const problems = s3ConfigProblems({ ...config, s3: { ...config.s3!, roleArnPrefix: prefix } });
    assert.deepEqual(problems, ["s3.roleArnPrefix: must be arn:<partition>:iam::<12 digits>:role/offmenu-<…>"], prefix);
  }
  assert.deepEqual(s3ConfigProblems({ ...config, s3: { ...config.s3!, roleArnPrefix: "arn:aws:iam::111122223333:role/offmenu-prod.team_" } }), []);
});
