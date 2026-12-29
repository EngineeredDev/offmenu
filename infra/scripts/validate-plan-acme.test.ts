// Run: mise exec -- npx vitest run infra/scripts/validate-plan-acme.test.ts
// The plan validator on a second installation (examples/config/acme.json). The fixtures are the
// hand-made plans for the default configuration (validate-plan.test.ts runs them unchanged); here each
// value that names the default configuration is replaced by acme's, and the validator is given acme's rules.
// acme.json names its pool and node service account with the product prefix offmenu-, which the validator
// requires of every resource name and the configuration check enforces too (generator/records.ts).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "vitest";

import { DEFAULT_CONFIG, loadConfig } from "../../config/load.ts";
import { installationRules, validatePlan } from "./validate-plan.ts";
import type { Plan } from "./validate-plan.ts";

const here = (path: string) => new URL(path, import.meta.url).pathname;
const TODAY = loadConfig({ path: DEFAULT_CONFIG });
const ACME = loadConfig({ path: here("../../examples/config/acme.json") });
const fixture = (name: string): Plan & Record<string, any> => JSON.parse(readFileSync(here(`./fixtures/${name}.json`), "utf8"));

/** Today's values in a plan, replaced by the installation `to`: strings, and the three required labels. */
function installedFor(value: unknown, to: typeof ACME): any {
  const replacements: [string, string][] = [
    [TODAY.gcp!.zone, to.gcp!.zone],
    [TODAY.gcp!.region, to.gcp!.region],
    [TODAY.gcp!.project, to.gcp!.project],
    [TODAY.gcp!.projectNumber, to.gcp!.projectNumber],
    [TODAY.github.workloadIdentityPool, to.github.workloadIdentityPool],
    [TODAY.manifests.repository, to.manifests.repository],
    [TODAY.manifests.repositoryId, to.manifests.repositoryId],
    [TODAY.gcp!.nodeServiceAccount, to.gcp!.nodeServiceAccount],
  ];
  const walk = (v: any): any => {
    if (typeof v === "string") return replacements.reduce((text, [from, into]) => text.replaceAll(from, into), v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const own = Object.entries(TODAY.gcp!.labels).every(([key, label]) => v[key] === label);
      const rest = Object.entries(v).filter(([key]) => !(own && key in TODAY.gcp!.labels));
      return { ...Object.fromEntries(rest.map(([key, x]) => [walk(key), walk(x)])), ...(own ? to.gcp!.labels : {}) };
    }
    return v;
  };
  return walk(value);
}

const NAMES = readdirSync(here("./fixtures"))
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.replace(/\.json$/, ""));

function scopeOf(name: string) {
  return name === "valid-bootstrap" ? "bootstrap" : "main";
}
/** A fixture as a whole plan: deploy-log-main.json is a fragment, and takes static-main.json's variables. */
function plan(name: string, convert: (value: unknown) => any = (value) => value): Plan {
  const whole = convert(fixture(name));
  if (name === "deploy-log-main")
    Object.assign(whole, { variables: convert(fixture("static-main")).variables, configuration: convert(fixture("static-main")).configuration });
  return whole;
}

test("every fixture plan is accepted under today's rules, and under acme's once its values are acme's", () => {
  assert.ok(NAMES.length >= 8);
  const rules = installationRules(ACME);
  for (const name of NAMES) {
    assert.doesNotThrow(() => validatePlan(plan(name), scopeOf(name)), `${name} under today's rules`);
    assert.doesNotThrow(
      () =>
        validatePlan(
          plan(name, (value) => installedFor(value, ACME)),
          scopeOf(name),
          rules,
        ),
      `${name} under acme's rules`,
    );
  }
});

test("acme's plan is refused under today's rules, and today's under acme's: project, labels and principals are checked against the installation", () => {
  const todayRules = installationRules(TODAY);
  const acmeRules = installationRules(ACME);
  const acmePlan = installedFor(fixture("valid-main"), ACME);
  assert.throws(() => validatePlan(acmePlan, "main", todayRules), /outside project not-a-google-project \(acme-offmenu\)/);
  assert.throws(() => validatePlan(acmePlan, "main", todayRules), /missing labels: deployment, keep, owner/);
  const refusal = (): string => {
    try {
      validatePlan(fixture("valid-main"), "main", acmeRules);
    } catch (error) {
      return error.message;
    }
    return "(accepted)";
  };
  assert.match(refusal(), /outside project acme-offmenu \(not-a-google-project\)/);
  assert.match(refusal(), /missing labels: team, cost-center/);
  // The GitHub and manifest-repository rules follow the configuration too.
  const publish = installedFor(fixture("manifest-publish-main"), ACME);
  for (const change of publish.resource_changes) {
    if (change.change.after?.attribute_condition)
      change.change.after.attribute_condition = change.change.after.attribute_condition.replace('"987654321"', '"900000000001"');
  }
  assert.throws(
    () => validatePlan(publish, "main", acmeRules),
    /publisher provider condition is not exactly the manifest repository's publish workflow on main/,
  );
  const branch = installationRules({ ...ACME, manifests: { ...ACME.manifests, branch: "release" } });
  assert.throws(() => validatePlan(installedFor(fixture("manifest-publish-main"), ACME), "main", branch), /publisher provider condition is not exactly/);
});
