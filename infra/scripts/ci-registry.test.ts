// The CI request format and the promote step's registry reads through the registry provider.
// Artifact Registry keeps its inbox repository per app and its offmenu-base copy of the static base; an OCI registry's
// inbox is <registry>/offmenu-ci/<app> and its CI reads the static base where the nodes do.
import assert from "node:assert/strict";
import { test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { checkCiRequest, ciBaseImage, inboxImage, inboxRepository, makeCiRequest, registryDigest } from "./ci-releases.ts";

const TODAY = loadConfig();
const D = `sha256:${"d".repeat(64)}`;
const OCI = {
  ...TODAY,
  providers: { ...TODAY.providers, registry: "oci" },
  registry: "registry.example.com/team",
  registryAuth: "docker",
  staticBaseImage: `registry.example.com/team/static-base@sha256:${"b".repeat(64)}`,
} as PlatformConfig;
const github = {
  repositoryId: "1",
  sha: "c".repeat(40),
  ref: "refs/heads/main",
  runId: "2",
  runAttempt: "1",
  actorId: "3",
  eventName: "push",
  workflow: ".github/workflows/d.yml@refs/heads/main",
};

test("the inbox: Artifact Registry's offmenu-ci-<app> repository as before; an OCI registry's <registry>/offmenu-ci/<app>", () => {
  assert.equal(inboxImage("board", TODAY), "us-central1-docker.pkg.dev/not-a-google-project/offmenu-ci-board/board");
  assert.equal(inboxRepository("board", TODAY), "offmenu-ci-board");
  assert.equal(inboxImage("board", OCI), "registry.example.com/team/offmenu-ci/board");
  assert.equal(inboxRepository("board", OCI), "registry.example.com/team/offmenu-ci/board");
  const request = makeCiRequest({ app: "board", platform: OCI, digest: D, requestedAt: "2030-01-02T03:04:05.000Z", tag: "t1", github });
  assert.equal(request.image, `registry.example.com/team/offmenu-ci/board@${D}`);
  assert.throws(
    () => checkCiRequest("board", { ...request, image: `registry.example.com/team/board@${D}` }, OCI),
    /image must be registry\.example\.com\/team\/offmenu-ci\/board@/,
  );
  assert.throws(() => checkCiRequest("board", { ...request, image: `registry.example.com/team/offmenu-ci/other@${D}` }, OCI), /image must be/);
});

test("the static base CI builds on: offmenu-base on Artifact Registry, the configured image itself on an OCI registry", () => {
  assert.equal(ciBaseImage(TODAY), `us-central1-docker.pkg.dev/not-a-google-project/offmenu-base/static-base@${TODAY.staticBaseImage.split("@")[1]}`);
  assert.equal(ciBaseImage(OCI), OCI.staticBaseImage);
});

test("registryDigest answers null when the registry cannot be asked, as the promote step's checks expect", async () => {
  const gcloud = async () => ({ code: 1, stdout: "", stderr: "ERROR: PERMISSION_DENIED" });
  assert.equal(await registryDigest(`${TODAY.registry}/board@${D}`, TODAY, { gcloud }), null);
  const ok = async () => ({ code: 0, stdout: `${D}\n`, stderr: "" });
  assert.equal(await registryDigest(`${TODAY.registry}/board@${D}`, TODAY, { gcloud: ok }), D);
  const notDigest = async () => ({ code: 0, stdout: "sha256:x\n", stderr: "" });
  assert.equal(await registryDigest(`${TODAY.registry}/board@${D}`, TODAY, { gcloud: notDigest }), null);
  const refused = (async () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example.com/" } })) as unknown as typeof fetch;
  assert.equal(await registryDigest(`registry.example.com/team/board@${D}`, OCI, { fetch: refused }), null);
});
