// Run: mise exec -- npx vitest run infra/scripts/acme.test.ts
// The infra scripts on a second installation (examples/config/acme.json): their reports, records and
// requests name the acme buckets, project and repository, and none of the values config/example-values.json
// lists for the default configuration (config/assumptions.ts). The same scripts are tested on today's
// installation in their own test files; the plan validator on acme is in validate-plan-acme.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll as after, test } from "vitest";

import { inventoryHits, OUTPUT_ROWS } from "../../config/assumptions.ts";
import { DEFAULT_CONFIG, loadConfig } from "../../config/load.ts";
import { main as accessLog } from "./access-log.ts";
import { accessLogReport, ACME_APPS, ciRecords, publishFromLaptop, publishOnMerge } from "./acme-outputs.ts";
import { checkCiRequest, ciBaseImage, inboxImage } from "./ci-releases.ts";
import { buildContent } from "./manifest-repo-build.ts";
import { checkoutPlaceholder } from "./publish-ci.ts";
import { publish } from "./publish.ts";
import { backendArgs } from "./terraform-backend.ts";
import type { PortalIndex } from "./publish-plan.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ACME = loadConfig({ path: here("../../examples/config/acme.json") });
const TODAY = loadConfig({ path: DEFAULT_CONFIG });
const work = mkdtempSync(join(tmpdir(), "offmenu-acme-"));
after(() => rmSync(work, { recursive: true, force: true }));

/** Fails with the row that matches: the text names a value of the default configuration. */
const namesNothing = (what: string, text: string) => assert.deepEqual(inventoryHits(text, OUTPUT_ROWS), [], `${what} names the default configuration`);

const BOARD = { image: `${ACME.registry}/board@sha256:${"c".repeat(64)}` };

/** A folder holding acme's board app only. */
function boardOnly(): string {
  const dir = mkdtempSync(join(work, "board-"));
  cpSync(join(ACME_APPS, "board.yaml"), join(dir, "board.yaml"));
  return dir;
}

test("the check can fail: what the same code writes for the default configuration matches the rows", () => {
  const text = [ciBaseImage(TODAY), inboxImage("x", TODAY), TODAY.manifests.bucket, checkoutPlaceholder(TODAY), JSON.stringify(TODAY.gcp)].join("\n");
  assert.ok(inventoryHits(text, OUTPUT_ROWS).length >= 3, "today's values are caught");
});

// ---------------------------------------------------------------------------------------------
// publish-ci.ts (publish on merge): the report, the step summary, the records and requests.

const MANIFESTS = ACME.manifests.bucket;

test("publish on merge, acme: every request goes to the acme bucket; the report, summary and index name nothing of today's", async () => {
  const { report, bucket, text, index, removal } = await publishOnMerge(ACME);
  assert.equal(report.uploaded, true);
  assert.equal(bucket.client.bucket, "offmenu-manifests-acme-offmenu");
  assert.ok(bucket.requests.every((r) => r.url.pathname.includes(`/b/${MANIFESTS}/`)));
  assert.deepEqual(report.plan.appsAdded, ["board", "handbook", "portal", "wiki"]);
  namesNothing("the report and the step summary", text);
  // The index is a record written to the bucket: URLs under the acme domain, acme's owners.
  assert.ok(index.apps.every((a) => a.url === `https://${a.name}.${ACME.domain}/`));
  namesNothing("the portal index", JSON.stringify(index));
  assert.match(removal, /--apps <checkout of manifests>\/apps /);
});

// ---------------------------------------------------------------------------------------------
// publish.ts (the laptop's publish): the bucket comes from the configuration.

test("publish from a laptop, acme: the manifests bucket is the configuration's, and the output names nothing of today's", async () => {
  const { result, calls, written, lines } = await publishFromLaptop(ACME);
  assert.equal(result.uploaded, true);
  assert.deepEqual(
    calls.filter((a) => a[1] === "rsync").map((a) => a[3]),
    ["gs://offmenu-manifests-acme-offmenu/offmenu"],
  );
  assert.deepEqual(
    written.map((w) => w.to),
    ["gs://offmenu-manifests-acme-offmenu/portal/apps.json"],
  );
  assert.ok(calls.every((a) => !a.join(" ").includes("not-a-google-project")));
  namesNothing("the publish report", lines.join("\n"));
  const index = JSON.parse(written[0].content) as PortalIndex;
  assert.deepEqual(
    index.apps.map((a) => a.url),
    [`https://board.${ACME.domain}/`],
  );
  // The configuration file may be named instead of loaded; the bucket follows it.
  const byFile = await publishFromLaptop(ACME, { dryRun: true, configFile: here("../../examples/config/acme.json") });
  assert.equal(byFile.result.uploaded, false);
});

// ---------------------------------------------------------------------------------------------
// ci-releases.ts: the request a workflow writes and the promoter's release.

test("CI requests, acme: the inbox image, the base image and the release are in the acme project and registry", () => {
  const { request, release, decision, digest, inbox, base, text } = ciRecords(ACME);
  assert.equal(inbox, "europe-west1-docker.pkg.dev/acme-offmenu/offmenu-ci-my-app/my-app");
  assert.equal(base, `europe-west1-docker.pkg.dev/acme-offmenu/offmenu-base/static-base@sha256:${"0".repeat(64)}`);
  assert.throws(() => checkCiRequest("my-app", request, TODAY), /image must be/);
  assert.equal(release.image, `${ACME.registry}/my-app@${digest}`);
  assert.equal(decision.action, "promote");
  namesNothing("the request, the release and the decision", text);
});

// ---------------------------------------------------------------------------------------------
// access-log.ts, the Terraform state backend, the exported manifest repository's generated parts.

test("the access log reader, acme: reads the configuration's bucket", async () => {
  const { code, calls, text } = await accessLogReport(ACME);
  assert.equal(code, 0);
  assert.deepEqual(calls, [["storage", "cat", "gs://offmenu-access-log-acme-offmenu/state/summary.json"]]);
  namesNothing("the access log report", text);
});

test("terraform.ts, the state backend: today's bucket and prefix, unchanged; acme's own", () => {
  assert.deepEqual(backendArgs("main", TODAY.gcp!.stateBucket, "/state/bootstrap.tfstate"), [
    "-backend-config=bucket=offmenu-tfstate-not-a-google-project",
    "-backend-config=prefix=terraform/main",
  ]);
  assert.deepEqual(backendArgs("bootstrap", TODAY.gcp!.stateBucket, "/state/bootstrap.tfstate"), ["-backend-config=path=/state/bootstrap.tfstate"]);
  assert.deepEqual(backendArgs("main", ACME.gcp!.stateBucket, "/x"), [
    "-backend-config=bucket=offmenu-tfstate-acme-offmenu",
    "-backend-config=prefix=terraform/main",
  ]);
});

test("the manifest repository's generated parts (BUILD.json, granted.json) name no installation", () => {
  const content = buildContent();
  for (const path of ["BUILD.json", "platform/granted.json"]) namesNothing(path, content.get(path)!.toString("utf8"));
});

// ---------------------------------------------------------------------------------------------
// Modules that read the configuration when they are loaded follow $OFFMENU_CONFIG.

test("the validator's defaults, publish-ci and CI's installation fields follow $OFFMENU_CONFIG; lib.ts reads nothing when it loads", () => {
  const url = (path: string) => `file://${here(path)}`;
  const script = `
    const lib = await import(${JSON.stringify(url("./lib.ts"))});
    const vp = await import(${JSON.stringify(url("./validate-plan.ts"))});
    const ci = await import(${JSON.stringify(url("./ci-releases.ts"))});
    const pc = await import(${JSON.stringify(url("./publish-ci.ts"))});
    console.log(JSON.stringify({
      lib: Object.keys(lib).sort(),
      validator: [vp.REQUIRED_LABELS, vp.MANIFESTS_BUCKET, vp.MANIFESTS_PUBLISH_REF, vp.GITHUB_POOL_ID],
      ci: ci.CI,
      publishCi: pc.BUCKET,
    }));`;
  const run = (env: Record<string, string>) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: "/home/test", ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const today = run({});
  const acme = run({ OFFMENU_CONFIG: here("../../examples/config/acme.json") });
  assert.match(today, /not-a-google-project/);
  assert.deepEqual(JSON.parse(acme).validator.slice(0, 2), [ACME.gcp!.labels, "offmenu-manifests-acme-offmenu"]);
  assert.equal(JSON.parse(acme).validator[2], "acme-tools/manifests/.github/workflows/manifest-publish.yml@refs/heads/main");
  assert.equal(JSON.parse(acme).ci.providerName, "projects/123456789012/locations/global/workloadIdentityPools/offmenu-acme-github/providers/github");
  assert.equal(JSON.parse(acme).publishCi, "offmenu-manifests-acme-offmenu");
  assert.deepEqual(JSON.parse(acme).lib, [
    "APP_NAME",
    "REPO",
    "TERRAFORM_ROOT",
    "contextAllowed",
    "entry",
    "gcloud",
    "gcloudFor",
    "notFound",
    "privateDir",
    "privateWrite",
    "run",
    "sha256File",
    "withTempFile",
  ]);
  namesNothing("the constants", acme);
});

test("gcloudFor carries the project of the configuration it was given", async () => {
  // run() is the real one: use a PATH with a fake gcloud that prints its arguments.
  const bin = mkdtempSync(join(work, "bin-"));
  writeFileSync(join(bin, "gcloud"), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    const { gcloudFor } = await import("./lib.ts");
    assert.equal((await gcloudFor(ACME)(["projects", "list"])).stdout.trim(), "projects list --project=acme-offmenu --quiet");
    assert.equal((await gcloudFor(TODAY)(["projects", "list"])).stdout.trim(), "projects list --project=not-a-google-project --quiet");
  } finally {
    process.env.PATH = saved;
  }
});

test("one run, one configuration: with no runner given, every gcloud call carries the project of the configuration the run holds", async () => {
  const bin = mkdtempSync(join(work, "bin-"));
  const calls = join(work, "gcloud-calls.log");
  writeFileSync(
    join(bin, "gcloud"),
    `#!/bin/sh\necho "$@" >> "${calls}"\ncase "$1 $2 $3" in\n  "storage objects list") echo '[]' ;;\n  *) echo "ERROR: not found: 404" >&2; exit 1 ;;\nesac\n`,
    { mode: 0o755 },
  );
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    const apps = boardOnly();
    // publish.ts: the bucket and the runner both come from the configuration passed.
    await publish({ apps, releases: { board: BOARD }, config: ACME, sqliteGrants: ["board"], dryRun: true, log: () => {} });
    // access-log.ts and the reaper's report and act.
    await accessLog(["last"], { config: ACME, print: () => {} });
    const { main: report } = await import("../../reaper/report.ts");
    const { main: act } = await import("../../reaper/act.ts");
    await report(["--apps", apps], { config: ACME, print: () => {}, now: Date.parse("2031-03-01T00:00:00Z") });
    await act(["--apps", apps], { config: ACME, print: () => {}, now: Date.parse("2031-03-01T00:00:00Z") });
  } finally {
    process.env.PATH = saved;
  }
  const lines = readFileSync(calls, "utf8").trim().split("\n");
  assert.ok(lines.length >= 8, `calls were made: ${lines.length}`);
  for (const line of lines) assert.match(line, / --project=acme-offmenu --quiet$/, line);
  assert.ok(lines.every((line) => !line.includes("not-a-google-project")));
});
