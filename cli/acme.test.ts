// Run: mise exec -- npx vitest run cli/acme.test.ts
// With a made-up company's configuration (--config examples/config/acme.json)
// and its manifests, nothing the CLI prints, writes or asks gcloud and kubectl for names the live
// installation. A fake gcloud and kubectl on PATH record every call; nothing leaves the laptop.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, test } from "vitest";

import { inventoryHits, SHARED_ROWS } from "../config/assumptions.ts";
import { loadConfig } from "../config/load.ts";
import { makeRelease } from "./lib/deploy.ts";
import { acmeCliRuns, installFakeTools } from "./testdata/acme-runs.ts";
import type { FakeTools } from "./testdata/acme-runs.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ACME_PATH = here("../examples/config/acme.json");
const ACME = loadConfig({ path: ACME_PATH });
/** What every installation on Google Cloud and GitHub shares, beside SHARED_ROWS. */
const ALLOWED_ROWS: Record<string, string> = {
  ...SHARED_ROWS,
  B7: "the tier 1 app bucket offmenu-files-<app>-<gcp.project> in the publish summary: derived, the project is acme's",
  B8: "Cloud Storage's API host in the init workflow's create-only upload",
  B13: "the Cloud Storage URL scheme gs://",
  B14: "Google's GitHub action for the workflow's sign-in",
  D4: "the deploy branch main: acme's github.deployBranch is main too (config/load.test.ts SAME_ON_PURPOSE)",
  D5: "GitHub's workflow folder .github/workflows",
};

const work = mkdtempSync(join(tmpdir(), "offmenu-cli-acme-"));
let tools: FakeTools;

beforeAll(() => {
  tools = installFakeTools(work);
});

afterAll(() => {
  tools.restore();
  rmSync(work, { recursive: true, force: true });
});

test("with --config acme, what the CLI prints, writes and asks gcloud and kubectl names nothing of this installation", async () => {
  const { runs, workflow, gcloudAndKubectl } = await acmeCliRuns(ACME_PATH, work, tools);
  for (const [what, { text }] of Object.entries({
    ...runs,
    "the written workflow": { text: workflow },
    "gcloud and kubectl calls": { text: gcloudAndKubectl },
  })) {
    assert.deepEqual(inventoryHits(text, ALLOWED_ROWS), [], what);
  }
  // The commands ran (an error is only the publish's grant refusal) and used acme's values.
  for (const [what, { code, text }] of Object.entries(runs)) {
    if (what === "publish --dry-run") assert.match(text, /without a (backup|folder|grant)|grant/i, text);
    else assert.equal(code, 0, `${what}:\n${text}`);
  }
  assert.ok(workflow.includes("(https://handbook.apps.acme.internal)"));
  assert.ok(
    workflow.includes(
      `workload_identity_provider: projects/${ACME.gcp!.projectNumber}/locations/global/workloadIdentityPools/${ACME.github.workloadIdentityPool}/providers/github`,
    ),
  );
  assert.ok(workflow.includes(`b=gs://${ACME.static.bucket}/handbook`));
  assert.match(runs["deploy static --dry-run"].text, /would upload gs:\/\/offmenu-static-acme-offmenu\/wiki\/releases\//);
  assert.match(runs["deploy static --dry-run"].text, /the deploy record gs:\/\/offmenu-deploy-log-acme-offmenu\/wiki\//);
  assert.match(runs["secret set --dry-run"].text, /would add a version of offmenu-ledger-API_TOKEN in acme-offmenu/);
  assert.match(gcloudAndKubectl, /^gcloud .*--project=acme-offmenu --quiet$/m);
  assert.doesNotMatch(gcloudAndKubectl, /^gcloud (?!.*--project=acme-offmenu)/m);
  assert.match(gcloudAndKubectl, /^kubectl KUBECONFIG=\S+\/home\/\.config\/acme-tools\/kubeconfig --context acme-tools /m);
  assert.match(gcloudAndKubectl, /gs:\/\/offmenu-manifests-acme-offmenu\/releases\//);
});

test("a release record made with the acme configuration names nothing of this installation", () => {
  const record = makeRelease({
    app: "board",
    registry: ACME.registry,
    digest: `sha256:${"d".repeat(64)}`,
    deployedAt: "2030-01-02T03:04:05.000Z",
    deployer: "pat.lee@acme.example",
    source: { revision: null, dirty: null, contentHash: `sha256:${"c".repeat(64)}`, tag: "content-cccccccccccc" },
    previousImage: null,
    platform: ACME,
  });
  assert.equal(record.image, `europe-west1-docker.pkg.dev/acme-offmenu/offmenu/board@sha256:${"d".repeat(64)}`);
  assert.deepEqual(inventoryHits(JSON.stringify(record, null, 2), ALLOWED_ROWS), []);
});

test("--kube-context defaults to the configuration's context and must name its cluster", async () => {
  const { parseCommand } = await import("./offmenu.ts");
  assert.equal(parseCommand(["status", "--config", ACME_PATH]).values["kube-context"], "acme-tools");
  assert.equal(
    parseCommand(["status", "--config", ACME_PATH, "--kube-context", "gke_acme-offmenu_europe-west1-b_acme-tools"]).values["kube-context"],
    "gke_acme-offmenu_europe-west1-b_acme-tools",
  );
  assert.throws(
    () => parseCommand(["status", "--config", ACME_PATH, "--kube-context", "offmenu"]),
    /--kube-context must contain "acme-tools" \(or be "acme-tools"\)/,
  );
  assert.throws(() => parseCommand(["status", "--config", join(work, "missing.json")]), /missing\.json: cannot read the platform configuration \(ENOENT\)/);
});
