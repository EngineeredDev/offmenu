// The manifest validator takes the service
// account ID shape and the reserved groups from the identity provider (settings.ts settingsFrom). The schema
// keeps Twingate's for every installation, so today's lines are unchanged and a provider can only narrow them.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { dev } from "../providers/identity/dev.ts";
import { TWINGATE_SERVICE_ACCOUNT_ID, twingate } from "../providers/identity/twingate.ts";
import { settingsFrom } from "./settings.ts";
import type { ManifestRules } from "./settings.ts";
import { formatError, loadManifest, validateManifest } from "./validate.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../generator/platform.json") });
const LOCAL = loadConfig({ path: here("../examples/config/local.json") });
const SETTINGS = settingsFrom(TODAY);
const PLAIN: ManifestRules = { domain: SETTINGS.domain, ownerEmailDomain: SETTINGS.ownerEmailDomain, serviceAccountId: SETTINGS.serviceAccountId };
const ACCOUNT = "U2VydmljZUFjY291bnQ6MTIzNDU2Nzg5MA==";

const manifest = (access: object) => ({
  name: "demo",
  description: "A demo app.",
  owner: "jane.doe@example.org",
  tier: 0,
  source: { laptop: true },
  type: "container",
  port: 8080,
  access,
});
const lines = (value: unknown, settings: ManifestRules) => validateManifest(value, { settings }).map(formatError);

test("settingsFrom takes the provider's service account shape and reserved groups: twingate's in the cloud, dev's in the local profile", () => {
  assert.equal(SETTINGS.serviceAccountId, TWINGATE_SERVICE_ACCOUNT_ID);
  assert.deepEqual(SETTINGS.reservedGroups, ["Everyone"]);
  const local = settingsFrom(LOCAL);
  assert.equal(local.serviceAccountId, dev.serviceAccountId);
  assert.deepEqual(local.reservedGroups, []);
  assert.deepEqual(settingsFrom(TODAY, twingate), SETTINGS);
  assert.throws(() => settingsFrom({ ...TODAY, providers: { ...TODAY.providers, identity: "dev" } } as never), /not an identity provider of the cloud profile/);
});

test("today's examples give the same lines with and without the provider's reserved groups (no second line for Everyone or a bad ID)", () => {
  const dirs = ["examples/valid", "examples/invalid"];
  let checked = 0;
  for (const dir of dirs) {
    for (const file of readdirSync(here(dir)).filter((f) => f.endsWith(".yaml"))) {
      const path = join(here(dir), file);
      assert.deepEqual(
        loadManifest(path, { settings: SETTINGS }).errors.map(formatError),
        loadManifest(path, { settings: PLAIN }).errors.map(formatError),
        file,
      );
      checked++;
    }
  }
  assert.ok(checked > 60);
  assert.deepEqual(lines(manifest({ groups: ["Everyone"] }), SETTINGS), [
    "<manifest>: access.groups[0]: Use access.everyone: true instead of the Everyone group.",
  ]);
  assert.equal(lines(manifest({ serviceAccounts: ["not-an-id"] }), SETTINGS).length, 1);
  assert.deepEqual(lines(manifest({ serviceAccounts: [ACCOUNT] }), SETTINGS), []);
});

test("another provider's service account IDs pass with its pattern, and are refused as groups", () => {
  const rules: ManifestRules = { ...SETTINGS, serviceAccountId: /^ci-[a-z0-9-]+$/ };
  assert.deepEqual(lines(manifest({ serviceAccounts: ["ci-screenshots"] }), rules), []);
  assert.equal(lines(manifest({ serviceAccounts: ["ci-screenshots"] }), SETTINGS).length, 1);
  assert.equal(lines(manifest({ serviceAccounts: [ACCOUNT] }), rules).length, 1);
  assert.deepEqual(lines(manifest({ groups: ["ci-screenshots"] }), rules), [
    "<manifest>: access.groups[0]: is a service account ID of the identity provider: put it in access.serviceAccounts",
  ]);
});

test("a provider can narrow access: no service accounts, another ID shape, a reserved group of its own; one line each", () => {
  assert.deepEqual(lines(manifest({ serviceAccounts: [ACCOUNT] }), { ...SETTINGS, serviceAccountId: null }), [
    "<manifest>: access.serviceAccounts: the identity provider has no service accounts",
  ]);
  assert.deepEqual(lines(manifest({ groups: ["offmenu-users"] }), { ...SETTINGS, serviceAccountId: null }), []);
  assert.deepEqual(
    lines(manifest({ serviceAccounts: [ACCOUNT, "U2VydmljZUFjY291bnQ6OTk5OQ=="] }), { ...SETTINGS, serviceAccountId: /^U2VydmljZUFjY291bnQ6OTk5OQ==$/ }),
    ["<manifest>: access.serviceAccounts[0]: is not a service account ID of the identity provider (its ID, not its name or the ID of a key)"],
  );
  assert.deepEqual(lines(manifest({ groups: ["Admins", "offmenu-users"] }), { ...SETTINGS, reservedGroups: ["Admins"] }), [
    "<manifest>: access.groups[0]: Admins is a group the identity provider reserves",
  ]);
});
