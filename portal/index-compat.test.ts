// Run: mise exec -- npx vitest run portal/index-compat.test.ts
// The publisher's app index now carries `tier` and `egressHosts` (infra/scripts/publish-plan.ts,
// portalIndex). The portal's check takes the new index and the old one, and the new fields reach the page.
import assert from "node:assert/strict";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../config/load.ts";
import { siteUrl } from "../generator/records.ts";
import { portalIndex } from "../infra/scripts/publish-plan.ts";
import { validateAll } from "../manifest/validate.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";
import { checkIndex } from "./portal.ts";

const CONFIG = loadConfig();
const EXAMPLES = fileURLToPath(new URL("../manifest/examples/valid", import.meta.url));
const urlOf = (app: string) => siteUrl(CONFIG, `${app}.${CONFIG.domain}`);
const examples = validateAll(EXAMPLES).apps.map((a) => a.manifest as NormalizedManifest);
const tier1 = {
  ...examples.find((m) => m.kind === "web" && m.type === "container")!,
  name: "vault-reader",
  tier: 1,
  egress: { hosts: ["files.example.com", "api.example.com"] },
} as unknown as NormalizedManifest;

test("the publisher's index passes the portal's check, and carries each app's tier and sorted outbound hosts", () => {
  const index = JSON.parse(portalIndex([...examples, tier1], CONFIG));
  assert.ok(index.apps.every((a: { tier: unknown; egressHosts: unknown }) => [0, 1].includes(a.tier as number) && Array.isArray(a.egressHosts)));
  const checked = checkIndex(index, CONFIG.domain, urlOf);
  assert.equal(checked.apps.length, examples.length + 1);
  const entry = checked.apps.find((a) => a.name === "vault-reader")!;
  assert.equal(entry.tier, 1);
  assert.deepEqual(entry.egressHosts, ["api.example.com", "files.example.com"]);
  for (const a of checked.apps.filter((x) => x.name !== "vault-reader")) assert.deepEqual(a.egressHosts, [], a.name);
});

test("an index written before the two fields existed still passes, with no tier", () => {
  const index = JSON.parse(portalIndex(examples, CONFIG));
  for (const a of index.apps) {
    delete a.tier;
    delete a.egressHosts;
  }
  const checked = checkIndex(index, CONFIG.domain, urlOf);
  assert.ok(checked.apps.every((a) => a.tier === undefined && a.egressHosts === undefined));
});
