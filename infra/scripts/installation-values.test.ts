// Run: mise exec -- npx vitest run infra/scripts/installation-values.test.ts
// Where the default configuration values live. Terraform reads its own copy (installation.auto.tfvars.json of
// each root); everything else reads the platform configuration. The first test
// keeps the two copies equal; the second keeps the code of reaper/, portal/ and infra/scripts/ free of
// the values themselves.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { DEFAULT_CONFIG, loadConfig } from "../../config/load.ts";
import { agreementProblems, checkAgreement, readTerraformInstallation } from "./terraform-agreement.ts";

const here = (path: string) => new URL(path, import.meta.url).pathname;
const CONFIG = loadConfig({ path: DEFAULT_CONFIG });
const TERRAFORM = readTerraformInstallation();

test("Terraform's installation values equal the platform configuration (project, number, region, zone, labels, network, ranges, accounts, repository, domain, state bucket)", () => {
  assert.deepEqual(agreementProblems(CONFIG, TERRAFORM), []);
  assert.doesNotThrow(() => checkAgreement(CONFIG, TERRAFORM));
  // The files are the ones the comparison reads, and say what the test above means.
  const main = TERRAFORM.main;
  assert.deepEqual(
    [main.project, main.project_number, main.domain, main.manifests_repository_id],
    [CONFIG.gcp!.project, CONFIG.gcp!.projectNumber, CONFIG.domain, CONFIG.manifests.repositoryId],
  );
  assert.equal(TERRAFORM.bootstrap.state_bucket_name, CONFIG.gcp!.stateBucket);
});

test("a configuration that differs from Terraform's values is refused, one line per difference, naming both", () => {
  const lines = (config: typeof CONFIG) => agreementProblems(config, TERRAFORM);
  // Same project, one label different: what the validator demands would be looser than what Terraform plans.
  const looser = { ...CONFIG, gcp: { ...CONFIG.gcp!, labels: { deployment: "offmenu", keep: "true" } } };
  assert.deepEqual(lines(looser), [
    'infra/terraform/main/installation.auto.tfvars.json: labels is {"deployment":"offmenu","keep":"true","owner":"platform-owner"}, but gcp.labels of the configuration is {"deployment":"offmenu","keep":"true"}',
    'infra/terraform/bootstrap/installation.auto.tfvars.json: labels is {"deployment":"offmenu","keep":"true","owner":"platform-owner"}, but gcp.labels of the configuration is {"deployment":"offmenu","keep":"true"}',
  ]);
  const otherRepository = { ...CONFIG, manifests: { ...CONFIG.manifests, repository: "someone/else-manifests" } };
  assert.deepEqual(
    lines(otherRepository).map((l) => l.split(", but ")[0]),
    [
      'infra/terraform/main/installation.auto.tfvars.json: github_owner is "example-org"',
      'infra/terraform/main/installation.auto.tfvars.json: manifests_repository is "offmenu-manifests"',
    ],
  );
  assert.equal(lines({ ...CONFIG, gcp: { ...CONFIG.gcp!, projectNumber: "1" } }).length, 1);
  // Another installation entirely: every value on which they differ is named.
  const acme = loadConfig({ path: here("../../examples/config/acme.json") });
  assert.ok(lines(acme).length >= 20);
  assert.throws(
    () => checkAgreement(acme, TERRAFORM),
    /infra\/terraform\/main\/installation\.auto\.tfvars\.json: project is "not-a-google-project", but gcp\.project of the configuration is "acme-offmenu"/,
  );
  assert.throws(() => checkAgreement(looser, TERRAFORM), /nothing was run$/);
  // The prefix is fixed: the configuration derives bucket names as offmenu-<purpose>-<project>.
  assert.deepEqual(
    lines(CONFIG).filter((l) => l.includes("name_prefix")),
    [],
  );
  assert.match(
    agreementProblems(CONFIG, { ...TERRAFORM, main: { ...TERRAFORM.main, name_prefix: "acme" } }).join("\n"),
    /main\/installation\.auto\.tfvars\.json: name_prefix is "acme", but the product prefix offmenu /,
  );
  // A variable missing from a file is a difference too.
  assert.equal(agreementProblems(CONFIG, { ...TERRAFORM, main: { ...TERRAFORM.main, domain: undefined } }).length, 1);
});

test("the wrapper and the validator's command line compare the two before they do anything", () => {
  const terraform = readFileSync(here("./terraform.ts"), "utf8");
  const call = terraform.indexOf("checkAgreement(config)");
  assert.ok(call > 0, "terraform.ts calls checkAgreement");
  assert.match(terraform.slice(call - 40, call), /command !== "show"/, "for init, plan and apply");
  for (const first of ["privateDir(", "preflight(config)", 'terraform(["init"', 'terraform(["plan"', 'terraform(["apply"']) {
    assert.ok(terraform.indexOf(first, call) > call || terraform.indexOf(first) > call, `${first} comes after the check`);
  }
  const validator = readFileSync(here("./validate-plan.ts"), "utf8");
  const cli = validator.indexOf('process.argv[1]?.endsWith("/validate-plan.ts")');
  assert.ok(validator.indexOf("checkAgreement(config)", cli) > cli, "validate-plan.ts's command line calls checkAgreement");
  assert.ok(validator.indexOf("checkAgreement(config)", cli) < validator.indexOf("validatePlan(JSON.parse", cli));
});

// Values that name this installation and nothing else. (The cluster name, the tenant network and the
// pool names are also product words; the inventory rows that find them are checked by acme.test.ts.)
const VALUES: [string, string][] = [
  ["gcp.project", CONFIG.gcp!.project],
  ["gcp.projectNumber", CONFIG.gcp!.projectNumber],
  ["gcp.region", CONFIG.gcp!.region],
  ["gcp.labels.owner", CONFIG.gcp!.labels.owner],
  ["gcp.stateBucket", CONFIG.gcp!.stateBucket],
  ["accessLog.bucket", CONFIG.accessLog.bucket],
  ["deployLog.bucket", CONFIG.deployLog.bucket],
  ["manifests.bucket", CONFIG.manifests.bucket],
  ["static.bucket", CONFIG.static.bucket],
  ["sqlite.backupBucket", CONFIG.sqlite.backupBucket],
  ["manifests.repository", CONFIG.manifests.repository],
  ["manifests.repositoryId", CONFIG.manifests.repositoryId],
  ["twingate.tenantHost", CONFIG.twingate!.tenantHost],
  ["twingate.platformGroup", CONFIG.twingate!.platformGroup],
  ["twingate.remoteNetwork", CONFIG.twingate!.remoteNetwork],
  ["domain", CONFIG.domain],
  ["reaper.realActionsFrom (the day)", CONFIG.reaper.realActionsFrom.slice(0, 10)],
  ["cluster.stateDir", CONFIG.cluster.stateDir],
  ["gcp.nodeServiceAccount", CONFIG.gcp!.nodeServiceAccount],
  ["snapshots.archiveClass", CONFIG.snapshots.archiveClass],
];

test("the code of reaper/, portal/ and infra/scripts/ holds none of the default configuration values", () => {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "reaper/*.ts",
      "portal/*.ts",
      "portal/Dockerfile",
      "infra/scripts/*.ts",
      "infra/scripts/twingate/*.ts",
    ],
    {
      cwd: here("../.."),
      encoding: "utf8",
    },
  )
    .split("\n")
    .filter((f) => f && !/\.test\.ts$|\/(testdata|fixtures)\//.test(f));
  assert.ok(files.length > 30, "the code is found");
  const found: string[] = [];
  for (const file of files) {
    const text = readFileSync(here(`../../${file}`), "utf8");
    for (const [key, value] of VALUES) if (text.includes(value)) found.push(`${file}: ${key} (${value})`);
  }
  assert.deepEqual(found, []);
});
