// Run: mise exec -- npx vitest run infra/scripts/platform-readers.test.ts
// The committed platform-readers.auto.tfvars.json follows the manifests' declared
// platform access, and only the portal can be in it.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll as after, test } from "vitest";
import { fileURLToPath } from "node:url";

import type { Manifest } from "../../manifest/manifest-types.ts";
import { normalize } from "../../manifest/validate.ts";
import { DEFAULT_APPS, planPlatform as planTfvars, platformTfvars, PLATFORM_TFVARS as TFVARS } from "./tfvars.ts";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const work = mkdtempSync(join(tmpdir(), "offmenu-platform-readers-"));
after(() => rmSync(work, { recursive: true, force: true }));
const parse = (text: string) => JSON.parse(text);
const portal = (platform: Manifest["platform"] | null) =>
  normalize({
    name: "portal",
    description: "The portal.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { everyone: true },
    ...(platform ? { platform } : {}),
  });

test("the committed file is up to date with apps/", () => {
  assert.deepEqual(DEFAULT_APPS, [here("../../apps")]);
  const { upToDate, content, current } = planTfvars();
  assert.ok(upToDate, `${TFVARS} is stale:\nhave ${current}\nwant ${content}`);
  assert.deepEqual(parse(content), { platform_readers: { portal: ["apps", "deploys", "visits"] } });
});

test("reads in a fixed order; an app without platform.read (or with visitorGroups only) is not a reader", () => {
  assert.deepEqual(parse(platformTfvars([portal({ read: ["visits", "apps"] })])), { platform_readers: { portal: ["apps", "visits"] } });
  assert.deepEqual(parse(platformTfvars([portal({ visitorGroups: true })])), { platform_readers: {} });
  assert.deepEqual(parse(platformTfvars([portal(null)])), { platform_readers: {} });
});

test("several folders are read together; a name in two folders or an invalid manifest writes nothing", () => {
  const a = join(work, "a");
  const b = join(work, "b");
  mkdirSync(a);
  mkdirSync(b);
  const text = readFileSync(here("../../apps/portal.yaml"), "utf8");
  writeFileSync(join(b, "portal.yaml"), text);
  const file = join(work, "out.json");
  assert.deepEqual(parse(planTfvars([a, b, join(work, "missing")], file).content).platform_readers, { portal: ["apps", "deploys", "visits"] });
  writeFileSync(join(a, "portal.yaml"), text);
  assert.throws(() => planTfvars([a, b], file), /portal is in more than one --apps folder/);
  rmSync(join(a, "portal.yaml"));
  writeFileSync(
    join(a, "other.yaml"),
    `${readFileSync(here("fixtures/manifest-repo/valid-tier0.yaml"), "utf8").replace("name: team-notes", "name: other")}platform:\n  read:\n    - apps\n`,
  );
  assert.throws(() => planTfvars([a, b], file), /invalid manifests[\s\S]*Only the app named portal/);
});

test("Terraform's variable accepts only the portal and the three reads", () => {
  const text = readFileSync(here("../terraform/main/variables.tf"), "utf8");
  assert.match(text, /variable "platform_readers"[\s\S]*app == "portal"[\s\S]*contains\(\["apps", "deploys", "visits"\], r\)/);
});
