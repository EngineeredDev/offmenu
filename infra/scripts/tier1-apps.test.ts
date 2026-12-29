// Run: mise exec -- npx vitest run infra/scripts/tier1-apps.test.ts
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import type { Manifest } from "../../manifest/manifest-types.ts";
import { normalize } from "../../manifest/validate.ts";
import { planTier1 as planTfvars, tier1Tfvars, TIER1_TFVARS as TFVARS } from "./tfvars.ts";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const app = (name: string, edit: Partial<Manifest> = {}) =>
  normalize({
    name,
    description: "An app.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { groups: ["offmenu-users"] },
    ...edit,
  });
const parse = (text: string) => JSON.parse(text);

test("only tier 1 apps with secrets, sorted; ids keep every secret ever declared", () => {
  const vault = app("vault", { tier: 1, secrets: ["ZED", "API_TOKEN"] });
  const plain = app("plain", { tier: 1, egress: { hosts: ["example.com"] } });
  assert.deepEqual(parse(tier1Tfvars([vault, plain, app("web")])), {
    tier1_bucket_ids: [],
    tier1_buckets: [],
    tier1_secret_ids: ["vault/API_TOKEN", "vault/ZED"],
    tier1_secrets: { vault: ["API_TOKEN", "ZED"] },
  });
  // ZED is no longer declared: its grant goes, its secret (with its value) stays.
  const fewer = app("vault", { tier: 1, secrets: ["API_TOKEN"] });
  assert.deepEqual(parse(tier1Tfvars([fewer], { tier1_bucket_ids: [], tier1_buckets: [], tier1_secret_ids: ["vault/API_TOKEN", "vault/ZED"] })), {
    tier1_bucket_ids: [],
    tier1_buckets: [],
    tier1_secret_ids: ["vault/API_TOKEN", "vault/ZED"],
    tier1_secrets: { vault: ["API_TOKEN"] },
  });
  // --forget only for a pair that is no longer declared.
  assert.deepEqual(
    parse(tier1Tfvars([fewer], { tier1_bucket_ids: [], tier1_buckets: [], tier1_secret_ids: ["vault/API_TOKEN", "vault/ZED"] }, ["vault/ZED"])),
    {
      tier1_bucket_ids: [],
      tier1_buckets: [],
      tier1_secret_ids: ["vault/API_TOKEN"],
      tier1_secrets: { vault: ["API_TOKEN"] },
    },
  );
  assert.throws(
    () => tier1Tfvars([fewer], { tier1_bucket_ids: [], tier1_buckets: [], tier1_secret_ids: ["vault/API_TOKEN"] }, ["vault/API_TOKEN"]),
    /still declared/,
  );
  assert.throws(
    () => tier1Tfvars([fewer], { tier1_bucket_ids: [], tier1_buckets: [], tier1_secret_ids: ["vault/API_TOKEN"] }, ["vault/OTHER"]),
    /not in tier1_secret_ids/,
  );
  assert.throws(() => tier1Tfvars([], {}, ["../x"]), /not an <app>\/<NAME> pair/);
  assert.throws(() => tier1Tfvars([], { tier1_bucket_ids: [], tier1_buckets: [], tier1_secret_ids: ["vault/lower"] }), /not a list of <app>\/<NAME> pairs/);
  assert.deepEqual(parse(tier1Tfvars([])), { tier1_bucket_ids: [], tier1_buckets: [], tier1_secret_ids: [], tier1_secrets: {} });
  assert.ok(tier1Tfvars([]).endsWith("}\n"));
});

test("the committed file matches apps/ (run node infra/scripts/tier1-apps.ts after declaring a secret)", () => {
  const { upToDate, content, current } = planTfvars(here("../../apps"));
  assert.ok(upToDate, `${TFVARS} is stale:\nhave ${current}\nwant ${content}`);
});

test("registering the tier1-test app adds its secret and grant; removing it keeps the secret", () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-tier1-apps-"));
  try {
    const apps = join(tmp, "apps");
    // Only the test app: the apps registered in apps/ (Atlas) would add their own entries.
    mkdirSync(apps);
    cpSync(here("../../platform/tier1/test/apps/tier1-test.yaml"), join(apps, "tier1-test.yaml"));
    const file = join(tmp, "tier1-apps.auto.tfvars.json");
    writeFileSync(file, tier1Tfvars([]));
    const added = planTfvars(apps, file);
    assert.equal(added.upToDate, false);
    assert.deepEqual(parse(added.content), {
      tier1_bucket_ids: [],
      tier1_buckets: [],
      tier1_secret_ids: ["tier1-test/TEST_TOKEN"],
      tier1_secrets: { "tier1-test": ["TEST_TOKEN"] },
    });
    writeFileSync(file, added.content);
    rmSync(join(apps, "tier1-test.yaml"));
    assert.deepEqual(parse(planTfvars(apps, file).content), {
      tier1_bucket_ids: [],
      tier1_buckets: [],
      tier1_secret_ids: ["tier1-test/TEST_TOKEN"],
      tier1_secrets: {},
    });
    assert.deepEqual(parse(planTfvars(apps, file, ["tier1-test/TEST_TOKEN"]).content), {
      tier1_bucket_ids: [],
      tier1_buckets: [],
      tier1_secret_ids: [],
      tier1_secrets: {},
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Tier 1 apps with bucket: true get their account and grant; the bucket outlives the declaration", () => {
  const files = app("files", { tier: 1, bucket: true, egress: { hosts: ["offmenu-files-files-not-a-google-project.storage.googleapis.com"] } });
  const other = app("other", { tier: 1, secrets: ["TOKEN"] });
  assert.deepEqual(parse(tier1Tfvars([files, other, app("web")])), {
    tier1_bucket_ids: ["files"],
    tier1_buckets: ["files"],
    tier1_secret_ids: ["other/TOKEN"],
    tier1_secrets: { other: ["TOKEN"] },
  });
  const withoutBucket = app("files", { tier: 1 });
  const kept = parse(tier1Tfvars([withoutBucket], { tier1_bucket_ids: ["files"] }));
  assert.deepEqual([kept.tier1_bucket_ids, kept.tier1_buckets], [["files"], []]);
  assert.deepEqual(parse(tier1Tfvars([withoutBucket], { tier1_bucket_ids: ["files"] }, [], ["files"])).tier1_bucket_ids, []);
  assert.throws(() => tier1Tfvars([files], { tier1_bucket_ids: ["files"] }, [], ["files"]), /still declared/);
  assert.throws(() => tier1Tfvars([], { tier1_bucket_ids: [] }, [], ["files"]), /not in tier1_bucket_ids/);
  assert.throws(() => tier1Tfvars([], { tier1_bucket_ids: ["Bad"] }), /not a list of app names/);
});
