// Run: mise exec -- npx vitest run providers/identity/admin-groups.test.ts
// `Admins.groups` may not name what would make a service account or every platform user an admin.
// The provider's own refusals (its reserved groups, its service account ID shape) come from the provider, as the manifest
// validator takes them for `access.groups`; the platform group is the configuration's own rule.
import assert from "node:assert/strict";
import { test } from "vitest";

import { loadConfig, parseConfig } from "../../config/load.ts";
import { generate } from "../../generator/generate.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { adminGroupProblems, identityProvider } from "./index.ts";

const TODAY = loadConfig();
const withAdmins = (groups: string[]) => ({ ...TODAY, admins: { groups } });
const provider = identityProvider(TODAY);
// A service account ID, made the way the tenant makes it (base64 of ServiceAccount:<number>), so no literal sits in this file.
const SERVICE_ACCOUNT = Buffer.from("ServiceAccount:123").toString("base64");

test("a service account ID and a reserved group are refused, one line each naming the key, from the provider", () => {
  assert.equal(provider.serviceAccountId?.test(SERVICE_ACCOUNT), true, "the test's ID has the provider's shape");
  assert.deepEqual(adminGroupProblems(withAdmins(["ops", SERVICE_ACCOUNT, "Everyone"]), provider), [
    "admins.groups[1]: is a service account ID of the identity provider, not a group",
    "admins.groups[2]: Everyone is a group the identity provider reserves",
  ]);
  assert.deepEqual(adminGroupProblems(withAdmins(["ops", "platform-team"]), provider), []);
  assert.deepEqual(adminGroupProblems(TODAY, provider), [], "no admins key: nothing to refuse");
});

test("every tool that builds from the configuration stops on it: the validator's settings and generate()", () => {
  const bad = withAdmins([SERVICE_ACCOUNT]);
  assert.throws(() => settingsFrom(bad), /admins\.groups\[0\]: is a service account ID/);
  assert.throws(() => generate([], bad, {}), /platformConfig\.admins\.groups\[0\]: is a service account ID/);
  assert.doesNotThrow(() => settingsFrom(withAdmins(["ops"])));
});

test("the platform group, which holds the wildcard grant, is refused by the loader: every platform user would be an admin", () => {
  const text = (groups: string[]) => JSON.stringify({ ...JSON.parse(JSON.stringify(TODAY)), admins: { groups } });
  const refusal = (groups: string[]) => {
    try {
      parseConfig(text(groups), "test.json");
    } catch (error) {
      return error.message;
    }
    return "(accepted)";
  };
  assert.equal(
    refusal(["ops", TODAY.twingate!.platformGroup]),
    "test.json: admins.groups[1]: must not be twingate.platformGroup: every platform user is in it, so every one would be an admin",
  );
  assert.equal(refusal(["ops"]), "(accepted)");
});
