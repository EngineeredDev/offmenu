// Run: mise exec -- npx vitest run infra/scripts/deploy-action.test.ts
// The deploy action's inputs and run checks, the CI request format,
// the promotion decision, the action's constants against github.tf, and the published tree.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { checkRun, ciTag, githubSource, readInputs, workflowPath } from "../../deploy-action/src/inputs.ts";
import type { Env } from "../../deploy-action/src/inputs.ts";
import {
  CI,
  checkCiRequest,
  choosePromotion,
  ciBaseImage,
  ciRequestName,
  inboxImage,
  makeCiRequest,
  newestRequestObject,
  promotedRelease,
} from "./ci-releases.ts";
import type { Promotion } from "./ci-releases.ts";
import { buildTree, closure, references } from "./deploy-action-build.ts";
import { renderedFrom } from "./tf-render.ts";
import { GITHUB_POOL_ID, GITHUB_PROVIDER_ID, githubCondition, MANIFESTS_BUCKET } from "./validate-plan.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const platform = JSON.parse(readFileSync(here("../../generator/platform.json"), "utf8"));
const D = `sha256:${"a".repeat(64)}`;
const RUN = {
  GITHUB_EVENT_NAME: "push",
  RUNNER_ENVIRONMENT: "github-hosted",
  GITHUB_REPOSITORY: "someone/my-app",
  GITHUB_REPOSITORY_ID: "123456789",
  GITHUB_RUN_ID: "9876543210",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_ACTOR_ID: "424242",
  GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
  GITHUB_REF: "refs/heads/main",
  GITHUB_WORKFLOW_REF: "someone/my-app/.github/workflows/offmenu.yml@refs/heads/main",
};
const request = (edit = {}) => ({
  ...makeCiRequest({ app: "my-app", platform, digest: D, requestedAt: "2026-11-11T12:00:00.000Z", tag: ciTag(RUN), github: githubSource(RUN) }),
  ...edit,
});

// ---- inputs

test("static: static-dir only; container: dockerfile with context, build args and port", () => {
  assert.deepEqual(readInputs({ INPUT_APP: "my-app", INPUT_STATIC_DIR: "dist" }), {
    app: "my-app",
    type: "static",
    staticDir: "dist",
    kind: "web",
    port: 8080,
  });
  assert.deepEqual(readInputs({ INPUT_APP: "api", INPUT_DOCKERFILE: "Dockerfile", INPUT_BUILD_ARGS: "MODE=prod\n\nLEVEL=2\n", INPUT_PORT: "3000" }), {
    app: "api",
    type: "container",
    dockerfile: "Dockerfile",
    context: ".",
    buildArgs: ["MODE=prod", "LEVEL=2"],
    kind: "web",
    port: 3000,
  });
  assert.equal(readInputs({ INPUT_APP: "w", INPUT_DOCKERFILE: "Dockerfile", INPUT_PORT: "none" }).kind, "worker");
});

test("refuses bad inputs with a message that says what to do", () => {
  for (const [env, pattern] of [
    [{ INPUT_APP: "My-App", INPUT_STATIC_DIR: "dist" }, /registered name/],
    [{ INPUT_APP: "a".repeat(21), INPUT_STATIC_DIR: "dist" }, /registered name/],
    [{ INPUT_APP: "x" }, /exactly one of static-dir/],
    [{ INPUT_APP: "x", INPUT_STATIC_DIR: "dist", INPUT_DOCKERFILE: "Dockerfile" }, /exactly one of static-dir/],
    [{ INPUT_APP: "x", INPUT_STATIC_DIR: "dist", INPUT_PORT: "80" }, /port is for container apps/],
    [{ INPUT_APP: "x", INPUT_STATIC_DIR: "../other" }, /inside the repository/],
    [{ INPUT_APP: "x", INPUT_STATIC_DIR: "/etc" }, /inside the repository/],
    [{ INPUT_APP: "x", INPUT_DOCKERFILE: "Dockerfile", INPUT_CONTEXT: "a/../../b" }, /inside the repository/],
    [{ INPUT_APP: "x", INPUT_DOCKERFILE: "Dockerfile", INPUT_BUILD_ARGS: "NPM_TOKEN=abc" }, /looks like a secret/],
    [{ INPUT_APP: "x", INPUT_DOCKERFILE: "Dockerfile", INPUT_BUILD_ARGS: "not an arg" }, /NAME=value/],
    [{ INPUT_APP: "x", INPUT_DOCKERFILE: "Dockerfile", INPUT_PORT: "70000" }, /port must be/],
  ] satisfies [Env, RegExp][]) {
    assert.throws(() => readInputs(env), pattern, JSON.stringify(env));
  }
});

test("deploys only on push or workflow_dispatch, on GitHub-hosted runners, with GitHub's identifiers", () => {
  checkRun(RUN);
  checkRun({ ...RUN, GITHUB_EVENT_NAME: "workflow_dispatch" });
  for (const event of ["pull_request", "pull_request_target", "issue_comment", "workflow_run", "schedule", undefined]) {
    assert.throws(() => checkRun({ ...RUN, GITHUB_EVENT_NAME: event }), /deploys run only on push or workflow_dispatch/);
  }
  assert.throws(() => checkRun({ ...RUN, RUNNER_ENVIRONMENT: "self-hosted" }), /GitHub-hosted/);
  assert.throws(() => checkRun({ ...RUN, GITHUB_REPOSITORY_ID: "" }), /GITHUB_REPOSITORY_ID is not set/);
  assert.throws(() => checkRun({ ...RUN, GITHUB_REF: "refs/pull/1/merge" }), /not a branch or tag/);
});

test("the request records numeric identifiers and the workflow path, never a login", () => {
  assert.equal(workflowPath(RUN), ".github/workflows/offmenu.yml@refs/heads/main");
  assert.throws(() => workflowPath({ ...RUN, GITHUB_WORKFLOW_REF: "other/repo/.github/workflows/x.yml@refs/heads/main" }), /does not belong/);
  const text = JSON.stringify(request());
  assert.ok(!text.includes("someone"), text);
  assert.equal(ciTag(RUN), "0123456-r9876543210.1");
});

// ---- the request format and its checks (shared by the action and the promoter)

test("a request names the app's own inbox image by digest", () => {
  const r = request();
  assert.equal(r.image, `us-central1-docker.pkg.dev/not-a-google-project/offmenu-ci-my-app/my-app@${D}`);
  assert.equal(r.source.kind, "github");
  assert.equal(ciRequestName("my-app", r), "ci/my-app/20261111T120000Z-aaaaaaaaaaaa.json");
  assert.deepEqual(promotedRelease("my-app", r, platform), { image: `us-central1-docker.pkg.dev/not-a-google-project/offmenu/my-app@${D}` });
});

test("refuses a request for another app's inbox, the shared registry, or with extra or missing fields", () => {
  const bad = [
    [{ image: `${inboxImage("other", platform)}@${D}` }, /image must be/],
    [{ image: `${platform.registry}/my-app@${D}` }, /image must be/],
    [{ image: `${inboxImage("my-app", platform)}:latest` }, /image must be/],
    [{ app: "other" }, /app is "other"/],
    [{ extra: 1 }, /fields must be exactly/],
    [{ tool: "offmenu-cli/1" }, /tool must be/],
    [{ source: { ...request().source, kind: "laptop" } }, /source\.kind/],
    [{ source: { ...request().source, eventName: "pull_request_target" } }, /eventName/],
    [{ source: { ...request().source, actorId: "octocat" } }, /actorId must be a numeric/],
    [{ source: { ...request().source, login: "octocat" } }, /source fields must be exactly/],
  ];
  for (const [edit, pattern] of bad) assert.throws(() => checkCiRequest("my-app", request(edit), platform), pattern, JSON.stringify(edit));
});

test("promotion takes the newest request by the bucket's creation time and checks it against the manifest", () => {
  const manifest = { name: "my-app", source: { githubRepositoryId: "123456789" } };
  const older = request({ requestedAt: "2026-11-11T13:00:00.000Z" }); // claims to be newer
  const newer = request({ image: `${inboxImage("my-app", platform)}@sha256:${"b".repeat(64)}` });
  const objects = [
    { name: "ci/my-app/a.json", timeCreated: "2026-11-11T12:00:00Z" },
    { name: "ci/my-app/b.json", timeCreated: "2026-11-11T12:05:00Z" },
    { name: "ci/other/c.json", timeCreated: "2026-11-11T12:10:00Z" },
  ];
  const read = (name: string) => ({ "ci/my-app/a.json": older, "ci/my-app/b.json": newer } as Record<string, unknown>)[name];
  const decision = choosePromotion({ app: "my-app", manifest, objects, readRequest: read, current: null, platform });
  assert.equal(decision.action, "promote");
  assert.equal(decision.object, "ci/my-app/b.json");
  assert.equal(decision.release!.image, `${platform.registry}/my-app@sha256:${"b".repeat(64)}`);
  assert.equal(choosePromotion({ app: "my-app", manifest, objects, readRequest: read, current: decision.release, platform }).action, "current");
  assert.equal(choosePromotion({ app: "my-app", manifest, objects: [], readRequest: read, platform }).action, "none");
  assert.match(
    (
      choosePromotion({ app: "my-app", manifest: { source: { laptop: true } }, objects, readRequest: read, platform }) as Extract<
        Promotion,
        { action: "refuse" }
      >
    ).reason,
    /not GitHub-sourced/,
  );
  assert.match(
    (
      choosePromotion({ app: "my-app", manifest: { source: { githubRepositoryId: "555" } }, objects, readRequest: read, platform }) as Extract<
        Promotion,
        { action: "refuse" }
      >
    ).reason,
    /request says repository 123456789; apps\/my-app\.yaml registers 555/,
  );
  assert.match(
    (choosePromotion({ app: "my-app", manifest, objects, readRequest: () => ({ ...newer, app: "x" }), platform }) as Extract<Promotion, { action: "refuse" }>)
      .reason,
    /app is "x"/,
  );
});

test("promote reads the object choosePromotion takes, not a newer object in ci/<app>/ that is not .json", () => {
  const manifest = { name: "my-app", source: { githubRepositoryId: "123456789" } };
  const objects = [
    { name: "ci/my-app/a.json", timeCreated: "2026-11-11T12:00:00Z" },
    { name: "ci/my-app/b.txt", timeCreated: "2026-11-11T12:05:00Z" },
  ];
  const read = (name: string) => ({ "ci/my-app/a.json": request() } as Record<string, unknown>)[name];
  const decision = choosePromotion({ app: "my-app", manifest, objects, readRequest: read, current: null, platform });
  assert.equal(decision.action, "promote");
  assert.equal(decision.object, "ci/my-app/a.json");
  // promote() fetches the text of this object for readRequest.
  assert.equal(newestRequestObject("my-app", objects)?.name, decision.object);
});

// ---- constants against Terraform and the validator

test("the action's identity constants are github.tf's pool, provider and bucket", () => {
  const tf = readFileSync(here("../terraform/main/github.tf"), "utf8");
  assert.equal(renderedFrom("github.tf", /github_pool_id = "([^"]*)"/), CI.pool);
  assert.match(tf, new RegExp(`workload_identity_pool_provider_id = "${CI.provider}"`));
  assert.equal(renderedFrom("github.tf", /repository_id\s+= "([^"]*-ci-\$\{each\.value\})"/), "offmenu-ci-${each.value}");
  assert.equal(renderedFrom("github.tf", /repository_id\s+= "([^"]*-base)"/), CI.baseRepository);
  assert.match(tf, /name\s+= "ci\/\$\{each.value\}\/"/);
  assert.equal(CI.pool, GITHUB_POOL_ID);
  assert.equal(CI.provider, GITHUB_PROVIDER_ID);
  assert.equal(CI.bucket, MANIFESTS_BUCKET);
  assert.equal(CI.providerName, `projects/${CI.projectNumber}/locations/global/workloadIdentityPools/offmenu-github/providers/github`);
  for (const event of CI.events) assert.ok(githubCondition({ a: "1" }).includes(`"${event}"`));
});

test("the CI static base is generator/platform.json's digest, in offmenu-base", () => {
  const digest = platform.staticBaseImage.split("@")[1];
  assert.equal(ciBaseImage(platform), `us-central1-docker.pkg.dev/not-a-google-project/offmenu-base/static-base@${digest}`);
});

test("the 4,096-character condition holds about 300 registered repositories (10-digit IDs; 280 with 11 digits)", () => {
  const ids = (n: number, base: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`app${i}`, String(base + i)]));
  assert.ok(githubCondition(ids(301, 1_000_000_000)).length <= 4096);
  assert.ok(githubCondition(ids(302, 1_000_000_000)).length > 4096);
  assert.ok(githubCondition(ids(280, 10_000_000_000)).length <= 4096);
  assert.ok(githubCondition(ids(281, 10_000_000_000)).length > 4096);
});

// ---- the published tree

test("the action tree is the entries plus exactly what they import or read", () => {
  assert.deepEqual(closure(), [
    "cli/lib/deploy.ts",
    "cli/lib/docker.ts",
    "config/load.ts",
    "deploy-action/src/ci-deploy.ts",
    "deploy-action/src/inputs.ts",
    // The Flux layouts, which generate.ts imports.
    "generator/flux.ts",
    "generator/generate.ts",
    // The shared object helpers.
    "generator/objects.ts",
    "generator/platform.json",
    "generator/records.ts",
    // generate.ts reads who holds a preview slot from the shared rule.
    "generator/slots.ts",
    "infra/scripts/ci-releases.ts",
    "infra/scripts/lib.ts",
    "infra/scripts/releases.ts",
    // releases.ts reads and writes through the storage contract.
    "infra/scripts/storage-gcloud.ts",
    "manifest/schema.json",
    "manifest/services.json",
    "manifest/services.ts",
    "manifest/settings.ts",
    "manifest/validate.ts",
    // The identity provider the generator reads its claims and access objects from.
    "providers/identity/dev.ts",
    "providers/identity/index.ts",
    "providers/identity/twingate.ts",
    // The registry provider the action signs in, reads digests and finds its inbox through.
    "providers/registry/artifact-registry.ts",
    "providers/registry/index.ts",
    "providers/registry/oci.ts",
    "providers/registry/types.ts",
    // The generator's secrets providers.
    "providers/secrets/index.ts",
    "providers/secrets/kubernetes.ts",
    "providers/secrets/none.ts",
    "providers/secrets/secret-manager.ts",
    "providers/secrets/types.ts",
    "providers/storage/gcs.ts",
    // The generator's storage pod side (providers/storage/pod/).
    "providers/storage/pod/gcs.ts",
    "providers/storage/pod/index.ts",
    "providers/storage/pod/local-egress.ts",
    "providers/storage/pod/s3.ts",
    "providers/storage/types.ts",
  ]);
  assert.deepEqual(references("a/b.mjs", 'import x from "../c.mjs"; await import("./d.mjs"); new URL("./e.json", import.meta.url); import y from "node:fs";'), [
    "c.mjs",
    "a/d.mjs",
    "a/e.json",
  ]);
});

test("the closure follows .ts imports as well as .mjs, and leaves out type-only imports (type stripping erases them)", () => {
  const root = mkdtempSync(join(tmpdir(), "offmenu-closure-"));
  try {
    const files = {
      "a.mjs": 'import { b } from "./lib/b.ts";\n',
      "lib/b.ts": [
        'import type { T } from "./types.ts";',
        'import type {\n  U,\n  V,\n} from "./more-types.ts";',
        'export type { W } from "./types.ts";',
        'import { type X, c } from "./c.ts";',
        'const data = new URL("./d.json", import.meta.url);',
        "export const b = c;",
        "",
      ].join("\n"),
      "lib/c.ts": "export type X = string;\nexport const c = 1;\n",
      "lib/d.json": "{}\n",
      "lib/types.ts": "export type T = 1;\nexport type W = 2;\n",
      "lib/more-types.ts": "export type U = 1;\nexport type V = 2;\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    assert.deepEqual(closure(["a.mjs"], root), ["a.mjs", "lib/b.ts", "lib/c.ts", "lib/d.json"]);
    assert.deepEqual(references("lib/b.ts", files["lib/b.ts"]), ["lib/c.ts", "lib/d.json"]);
    // A value import of a missing .ts file is still an error, as for .mjs.
    writeFileSync(join(root, "lib/c.ts"), 'import { e } from "./e.ts";\nexport const c = e;\n');
    assert.throws(() => closure(["a.mjs"], root), /lib\/e\.ts: referenced, but not a file in the repository/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the built tree holds byte-identical copies, action.yml at the root, and no secret file", async () => {
  const out = mkdtempSync(join(tmpdir(), "offmenu-action-"));
  try {
    const { files, build } = await buildTree(join(out, "tree"));
    assert.ok(files.includes("action.yml") && files.includes("README.md"));
    assert.ok(!files.some((f) => /(^|\/)\.env|tfstate|kubeconfig/.test(f)), files.join(", "));
    for (const file of files.filter((f) => f.includes("/"))) {
      assert.deepEqual(readFileSync(join(out, "tree", file)), readFileSync(here(`../../${file}`)), file);
    }
    assert.deepEqual(readFileSync(join(out, "tree", "action.yml")), readFileSync(here("../../deploy-action/action.yml")));
    assert.match(build.platformCommit!, /^[0-9a-f]{40}$/);
    await assert.rejects(buildTree(join(out, "tree")), /is not empty/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("every uses: in the action and the examples is pinned to a full commit SHA with its version", () => {
  for (const file of ["deploy-action/action.yml", "deploy-action/examples/container.yml", "deploy-action/examples/static.yml"]) {
    for (const line of readFileSync(here(`../../${file}`), "utf8")
      .split("\n")
      .filter((l) => /^\s*-?\s*uses:/.test(l))) {
      if (/uses: <OWNER>\/deploy-action@v1$/.test(line)) continue; // the action itself, once published
      assert.match(line, /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${file}: ${line}`);
    }
  }
});
