// Run: mise exec -- npx vitest run infra/scripts/oss-check.test.ts
// The chunk check passes for the made-up configuration, and it can fail: with one
// installation value put back into what the tools wrote, the script exits 1 and names the inventory row.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import { STAGES } from "./oss-allowances.ts";
import { checkRows, findings, unusedAllowances } from "./oss-check.ts";
import type { Output } from "./oss-check.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const SCRIPT = here("./oss-check.ts");
const ACME = loadConfig({ path: here("../../examples/config/acme.json") });

/** Runs the script as a program, with a PATH that has no gcloud, kubectl, gh or terraform ahead of what the host has. */
function run(...args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    // $OFFMENU_CONFIG names another file: the script must not read it.
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", OFFMENU_CONFIG: "/nonexistent/other.json" },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

test("the check passes for the acme configuration: every stage ran and the live installation is as before", () => {
  const { code, out, err } = run();
  assert.equal(code, 0, err);
  assert.match(out, /^oss-check: ok$/m);
  for (const stage of Object.keys(STAGES).filter((s) => s !== "live")) assert.match(out, new RegExp(`^  ${stage} +\\d+ outputs`, "m"), stage);
  assert.match(out, /^  live: \d+ templates: up to date$/m);
  assert.match(out, /^  live: Terraform's installation values agree with generator\/platform\.json$/m);
});

test("the check can fail: values of today's put back in what the tools wrote are findings that name the stage, the output and the row", () => {
  // Each pair puts back one value of the live installation; the script checks every output after that.
  const cases: [string, string, RegExp[]][] = [
    // First: the owner domain below is part of the prefix, and the pairs apply in order.
    ["offmenu.acme.example/=offmenu.dev/", "the annotation prefix", [/^generate: .*: F1: /m, /^render: platform\/.*: F1: /m]],
    [
      "acme-offmenu=not-a-google-project",
      "the project",
      [/^configuration: the loaded configuration: A1: /m, /^generate: .*: A1: /m, /^render: platform\/.*: A1: /m, /^reports: .*: A1: /m],
    ],
    ["apps.acme.internal=offmenu.int", "the domain", [/^generate: .*: C1: /m, /^reports: portal: the apps page: C1: /m]],
    ["acme.example=example.org", "the owner email domain", [/^generate: .*: E2: /m, /^export: .*: E2: /m]],
    [
      "acme-tools/manifests=example-org/offmenu-manifests",
      "the manifest repository",
      [/^export: platform\/generator\/platform\.json: D2: /m, /^reports: reaper: the sleep step: D2: /m],
    ],
    ["branches: [trunk]=branches: [main]", "the branch", [/^export: \.github\/workflows\/.*: D4: /m]],
    [
      "offmenu-files-ledger-acme-offmenu=offmenu-files-ledger-not-a-google-project",
      "a tier 1 bucket",
      [/^generate: .*: B7: .*offmenu-files-ledger-not-a-google-project/m],
    ],
  ];
  const { code, err } = run(...cases.flatMap(([put]) => ["--put-back", put]));
  assert.equal(code, 1, err.slice(0, 300));
  for (const [put, what, expected] of cases) for (const line of expected) assert.match(err, line, `${what}: ${put}`);
  // One line per finding: <stage>: <output>: <row>: <the matching line>.
  for (const line of err.trim().split("\n").slice(0, -1))
    // The S3 example shares acme's domain and prefix, so its stages find the same values put back.
    assert.match(line, /^(configuration|validate|generate|render|export|reports|s3-configuration|s3-generate|s3-render): .+: [A-F]\d+: .+$/, line);
  assert.match(err, /^oss-check: \d+ finding\(s\)$/m);
});

test("row B7 is narrowed: the derived name in the acme project passes, today's bucket name and a name without a project do not", () => {
  const rows = checkRows(ACME);
  const hit = (text: string) => findings([{ stage: "generate", name: "x", text }], ACME, rows);
  assert.deepEqual(hit("gs://offmenu-files-ledger-acme-offmenu/ and offmenu-files-${app}-${project} and offmenu-files-<name>-<project>"), []);
  assert.ok(hit("gs://offmenu-files-atlas-not-a-google-project/").includes("generate: x: B7: gs://offmenu-files-atlas-not-a-google-project/"));
  assert.ok(hit("offmenu-files-ledger").some((line) => line.startsWith("generate: x: B7: ")));
});

test("a row an allowance names is a finding in a stage it does not name, and a render-only allowance does not cover the other stages", () => {
  const rows = checkRows(ACME);
  const output = (stage: Output["stage"], text: string): Output => ({ stage, name: "platform/envoy/echo/securitypolicy.yaml", text });
  // B12 (the metadata server) is allowed in the render only.
  assert.deepEqual(findings([output("render", "169.254.169.254")], ACME, rows), []);
  assert.match(findings([output("export", "169.254.169.254")], ACME, rows)[0], /^export: .*: B12: 169\.254\.169\.254$/);
  // An allowance for one file does not cover another.
  assert.deepEqual(findings([output("render", "# twingate.example")], ACME, rows), []);
  assert.match(findings([{ ...output("render", "# twingate.example"), name: "platform/other.yaml" }], ACME, rows)[0], /^render: platform\/other\.yaml: C2: /);
});

test("--allowances lists each allowance with its stages and its reason, and the stages", () => {
  const { code, out } = run("--allowances");
  assert.equal(code, 0);
  assert.match(out, /^render: the platform\/ tree rendered with the acme configuration$/m);
  assert.match(out, /^A5 {3}configuration,generate,export,render,reports +anywhere: Artifact Registry's host, docker\.pkg\.dev$/m);
  assert.match(out, /^C14 {2}export +platform\/manifest\/schema\.json: /m);
  for (const line of out
    .split("\n")
    .slice(Object.keys(STAGES).length + 1)
    .filter(Boolean))
    assert.match(line, /^[A-F]\d+ +[a-z,-]+ +\S.*: .+/, line);
});

test("every allowance is still needed: each row it allows matches something in the stage and output it names", async () => {
  const { collect, configurationUnderCheck } = await import("./oss-check.ts");
  const folder = mkdtempSync(join(tmpdir(), "oss-check-test-"));
  try {
    const { acme, file } = await configurationUnderCheck(folder);
    assert.deepEqual([acme.manifests.branch, acme.github.deployBranch], ["trunk", "release"]);
    const { outputs, stopped } = await collect(acme, file);
    assert.deepEqual(stopped, []);
    assert.deepEqual(unusedAllowances(outputs, acme), []);
    assert.deepEqual(findings(outputs, acme), []);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the narrowed local allowances let through only the local value: the live state folder and cluster path beside it are still findings", () => {
  const rows = checkRows(ACME);
  const at = (stage: Output["stage"], name: string, text: string) => findings([{ stage, name, text }], ACME, rows);
  // F5: the local state folder passes; the live one is found in the same outputs.
  assert.deepEqual(at("local-configuration", "examples/config/local.json", '"stateDir": "~/.local/state/offmenu-local",'), []);
  assert.match(at("local-configuration", "examples/config/local.json", '"stateDir": "~/.local/state/offmenu",')[0], /^local-configuration: .*: F5: /);
  assert.deepEqual(at("export", "platform/generator/records.ts", '"cluster.stateDir": "~/.local/state/offmenu-local",'), []);
  assert.match(
    at("export", "platform/generator/records.ts", '"cluster.stateDir": "~/.local/state/offmenu-local", // and "~/.local/state/offmenu"')[0],
    /^export: platform\/generator\/records\.ts: F5: /,
  );
  // A6: the local profile has no gcp group: no workload identity provider
  // may appear in a local output, the kind cluster's no more than the live one's.
  const provider = (cluster: string) =>
    `"workloadIdentityProvider": "https://container.googleapis.com/v1/projects/offmenu-local/locations/local-kind1-a/clusters/${cluster}"`;
  assert.match(at("local-configuration", "the loaded configuration", provider("offmenu-local"))[0], /^local-configuration: .*: A6: /);
  assert.match(at("local-configuration", "the loaded configuration", provider("offmenu"))[0], /^local-configuration: .*: A6: /);
  assert.match(at("local-render", "platform/flux/admission/policy.yaml", provider("offmenu"))[0], /^local-render: .*: A6: /);
});
