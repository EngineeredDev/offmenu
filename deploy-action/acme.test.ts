// Run: mise exec -- npx vitest run deploy-action/acme.test.ts
// What the deploy action prints and writes (the auth step's provider and
// project, the release request, its object name, the job summary) comes from the action's platform
// configuration. With a made-up company's configuration it names nothing of the live installation;
// with today's it is what the action wrote before.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { inventoryHits, SHARED_ROWS } from "../config/assumptions.ts";
import { loadConfig } from "../config/load.ts";
import { CI, inboxImage } from "../infra/scripts/ci-releases.ts";
import { actionSettings } from "./src/inputs.ts";
import { reported } from "./testdata/reported.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ACME = loadConfig({ path: here("../examples/config/acme.json") });
const TODAY = loadConfig({ path: here("../generator/platform.json") });

/** What every installation on Google Cloud and GitHub shares, beside SHARED_ROWS. */
const ALLOWED_ROWS: Record<string, string> = {
  ...SHARED_ROWS,
  B13: "the Cloud Storage URL scheme gs://",
  D5: "GitHub's workflow folder .github/workflows (the request's workflow path)",
};

test("with the acme configuration the deploy action names nothing of this installation", () => {
  const text = reported(ACME);
  assert.deepEqual(inventoryHits(text, ALLOWED_ROWS), []);
  assert.deepEqual(actionSettings(ACME), {
    provider: "projects/123456789012/locations/global/workloadIdentityPools/offmenu-acme-github/providers/github",
    project: "acme-offmenu",
    bucket: "offmenu-manifests-acme-offmenu",
  });
  assert.ok(text.includes("europe-west1-docker.pkg.dev/acme-offmenu/offmenu-ci-board/board@sha256:"));
  assert.ok(text.includes("europe-west1-docker.pkg.dev/acme-offmenu/offmenu-base/static-base@sha256:"));
  assert.ok(text.includes("https://board.apps.acme.internal"));
});

test("with today's configuration the action's values are the ones it used before (ci-releases.ts CI)", () => {
  assert.deepEqual(actionSettings(TODAY), { provider: CI.providerName, project: CI.project, bucket: CI.bucket });
  assert.ok(inboxImage("board", TODAY).startsWith(`${TODAY.registry.split("/")[0]}/${CI.project}/offmenu-ci-board/`));
  // The check can fail: today's values are this installation's.
  const hits = inventoryHits(reported(TODAY), ALLOWED_ROWS).map((hit) => hit.split(" ")[0]);
  for (const id of ["A1", "A2", "A3", "A15", "B1", "C1"]) assert.ok(hits.includes(id), `${id} in ${hits.join(", ")}`);
});
