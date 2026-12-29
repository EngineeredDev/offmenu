// The deploy action's runtime. PREPARED, NOT PUBLISHED. Called by action.yml in three
// steps, so that no Google credential exists while the app's own build runs:
//
//   node ci-deploy.ts plan    inputs, event and runner checks; prints the values the auth step
//                              uses (provider, project), from the action's own platform
//                              configuration (inputs.ts actionSettings). No credentials.
//   node ci-deploy.ts build   builds linux/amd64, runs the platform contract checks and the smoke
//                              test, exactly as `offmenu deploy` does on a laptop (the same
//                              modules). Static apps: a short-lived token pulls the static base.
//   node ci-deploy.ts push    with a fresh short-lived token: pushes to the app's own inbox
//                              repository, reads the digest back from the registry, and writes
//                              one create-only request to gs://<manifests>/ci/<app>/.
//   node ci-deploy.ts dry-run plan + build + the request it would write, with no credentials,
//                              no push and no upload (local testing; see deploy-action/README.md).
//
// Tokens: the google-github-actions/auth step runs with create_credentials_file: false, so no
// credentials file is ever written into the workspace (where a build context or a static folder
// could pick it up). Its federated token arrives in OFFMENU_ACCESS_TOKEN, is written to a 0600
// file under RUNNER_TEMP for gcloud (--access-token-file) and given to docker on stdin, in a
// temporary DOCKER_CONFIG that is deleted afterwards.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, requireCloudStorage } from "../../config/load.ts";
import { checkStaticFolder, staticDockerfile, writeStaticContext } from "../../cli/lib/deploy.ts";
import { build, checkImage, imageExists, listImageFiles, openDocker, PLATFORM, push, smokeTest } from "../../cli/lib/docker.ts";
import type { DockerSession } from "../../cli/lib/docker.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { checkCiRequest, ciBaseImage, ciRequestName, inboxImage, makeCiRequest } from "../../infra/scripts/ci-releases.ts";
import { gcloudFor } from "../../infra/scripts/lib.ts";
import { RegistryError, registryProvider } from "../../providers/registry/index.ts";
import type { RegistryTools } from "../../providers/registry/index.ts";
import { personDockerConfig } from "../../providers/registry/oci.ts";
import { actionSettings, checkRun, ciTag, githubSource, InputError, pushReport, readInputs } from "./inputs.ts";
import type { Inputs } from "./inputs.ts";

/** What the build step leaves for the push step (offmenu-deploy-<app>.json under RUNNER_TEMP). */
interface BuildState {
  app: string;
  type: Inputs["type"];
  localTag: string;
  tag: string;
  imageId: string;
  contentHash: string;
}

// The action's own copy of the configuration, never $OFFMENU_CONFIG: an app repository must not
// point the action at another project, identity provider or base image.
const PLATFORM_JSON = fileURLToPath(new URL("../../generator/platform.json", import.meta.url));
const env = process.env;
const log = (line: string) => console.log(line);

function loadPlatform(): PlatformConfig {
  const platform = loadConfig({ path: PLATFORM_JSON });
  // The action writes its request to Cloud Storage; on S3 it refuses first.
  requireCloudStorage(platform, "the deploy action");
  if (platform.staticBaseImageIsPlaceholder) throw new Error("the static base image is a placeholder in this action version");
  return platform;
}

const workspace = () => resolve(env.GITHUB_WORKSPACE ?? process.cwd());
const stateFile = (app: string) => join(env.RUNNER_TEMP ?? tmpdir(), `offmenu-deploy-${app}.json`);
const output = (name: string, value: string) => {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  log(`output ${name}=${value}`);
};
const summary = (text: string) => {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
};

/** The short-lived token of the preceding auth step, as a 0600 file and the raw value. */
function token(): { value: string; file: string; close: () => void } {
  const value = (env.OFFMENU_ACCESS_TOKEN ?? "").trim();
  if (!value) throw new Error("no access token from the auth step (OFFMENU_ACCESS_TOKEN)");
  const dir = mkdtempSync(join(env.RUNNER_TEMP ?? tmpdir(), "offmenu-token-"));
  const file = join(dir, "token");
  writeFileSync(file, value, { mode: 0o600 });
  return { value, file, close: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * How the action reaches the registry (providers/registry/). Artifact Registry takes the auth step's
 * token: on stdin for docker login, as the 0600 file for gcloud. An OCI registry takes the runner's own Docker
 * credential for that one host.
 */
function registryTools(platform: PlatformConfig, t: { value: string; file: string }): RegistryTools {
  return { gcloud: gcloudFor(platform), token: async () => t.value, accessTokenFile: t.file, dockerConfig: personDockerConfig() };
}

async function login(session: DockerSession, platform: PlatformConfig, t: { value: string; file: string }): Promise<void> {
  const host = platform.registry.split("/")[0];
  await registryProvider(platform).login({ docker: session.docker, config: session.config! }, host, platform, registryTools(platform, t));
}

// ---------------------------------------------------------------------------------------------

function plan(): Inputs {
  checkRun(env);
  const inputs = readInputs(env);
  const settings = actionSettings(loadPlatform());
  log(
    `deploy ${inputs.app}: type ${inputs.type}${inputs.type === "container" ? `, ${inputs.dockerfile} in ${inputs.context}, ${inputs.kind}` : `, ${inputs.staticDir}`}`,
  );
  // GITHUB_SHA: checkRun has checked it.
  log(`run: ${env.GITHUB_EVENT_NAME}, repository ${env.GITHUB_REPOSITORY_ID}, commit ${env.GITHUB_SHA!.slice(0, 7)}`);
  output("provider", settings.provider);
  output("project", settings.project);
  output("type", inputs.type);
  return inputs;
}

async function buildAndCheck({ dryRun }: { dryRun: boolean }): Promise<{ inputs: Inputs; platform: PlatformConfig; state: BuildState }> {
  const inputs = plan();
  const platform = loadPlatform();
  const sha = env.GITHUB_SHA;
  const tag = ciTag(env);
  const localTag = `offmenu-ci/${inputs.app}:${tag}`;
  const session = await openDocker({ log });
  const work = mkdtempSync(join(env.RUNNER_TEMP ?? tmpdir(), "offmenu-build-"));
  try {
    let baseFiles: string[] | null = null;
    let contentHash: string | undefined;
    if (inputs.type === "static") {
      const local = dryRun ? env.OFFMENU_STATIC_BASE_LOCAL : undefined;
      const baseRef = local ?? ciBaseImage(platform);
      if (local !== undefined) {
        if (!(await imageExists(session, local))) throw new InputError(`OFFMENU_STATIC_BASE_LOCAL ${local}: no such local image`);
      } else if (!(await imageExists(session, baseRef))) {
        if (dryRun) throw new InputError("a dry run of a static app needs OFFMENU_STATIC_BASE_LOCAL=<local static base image>");
        const t = token();
        try {
          await login(session, platform, t);
          await session.docker(["pull", "--platform", PLATFORM, baseRef], { inherit: true });
        } finally {
          t.close();
        }
      }
      log(`static base: ${baseRef} (the digest of generator/platform.json in this action version)`);
      const siteDir = resolve(workspace(), inputs.staticDir);
      if (!statSync(siteDir, { throwIfNoEntry: false })?.isDirectory()) throw new InputError(`static-dir ${inputs.staticDir}: no such folder`);
      const folder = checkStaticFolder(siteDir);
      contentHash = folder.contentHash;
      log(`static folder: ${folder.files.length} files, ${folder.bytes} bytes, ${folder.contentHash}; no secret-looking files`);
      const contextDir = join(work, "context");
      const contents = writeStaticContext({
        siteDir,
        files: folder.files,
        contextDir,
        // GITHUB_SHA: checkRun has checked it.
        dockerfile: staticDockerfile({ app: inputs.app, baseRef, revision: sha!, dirty: false }),
      });
      log(`build context: Dockerfile + site/ (${contents.length - 2} entries), nothing else`);
      await build(session, { context: contextDir, tag: localTag });
      baseFiles = await listImageFiles(session, baseRef);
    } else {
      const context = resolve(workspace(), inputs.context);
      const dockerfile = resolve(workspace(), inputs.dockerfile);
      if (!statSync(context, { throwIfNoEntry: false })?.isDirectory()) throw new InputError(`context ${inputs.context}: no such folder`);
      if (!existsSync(dockerfile)) throw new InputError(`dockerfile ${inputs.dockerfile}: no such file`);
      if (inputs.buildArgs.length) {
        // The CLI's build() takes no build arguments; same flags, plus --build-arg.
        await session.docker(
          [
            "buildx",
            "build",
            "--platform",
            PLATFORM,
            "--provenance=false",
            "--load",
            "--tag",
            localTag,
            "--file",
            dockerfile,
            ...inputs.buildArgs.flatMap((arg) => ["--build-arg", arg]),
            context,
          ],
          { inherit: true },
        );
      } else {
        await build(session, { context, dockerfile, tag: localTag });
      }
    }
    const checked = await checkImage(session, localTag, { type: inputs.type, baseFiles });
    contentHash ??= checked.id;
    log(`contract: ${PLATFORM}, ${checked.size} bytes, USER ${checked.user || "(unset)"}, ${checked.files} paths screened, no secret-looking files`);
    for (const warning of checked.warnings) log(`warning: ${warning}`);
    await smokeTest(session, localTag, { type: inputs.type, kind: inputs.kind, port: inputs.port, log });
    const state = { app: inputs.app, type: inputs.type, localTag, tag, imageId: checked.id, contentHash };
    writeFileSync(stateFile(inputs.app), `${JSON.stringify(state)}\n`, { mode: 0o600 });
    return { inputs, platform, state };
  } finally {
    session.close();
    rmSync(work, { recursive: true, force: true });
  }
}

async function pushAndRequest() {
  const inputs = readInputs(env);
  checkRun(env);
  const platform = loadPlatform();
  const state = JSON.parse(readFileSync(stateFile(inputs.app), "utf8")) as BuildState;
  if (state.app !== inputs.app) throw new Error("the build step was for another app");
  const target = `${inboxImage(inputs.app, platform)}:${state.tag}`;
  const t = token();
  // The action's own project, from its own platform.json (never lib.ts's default runner).
  const gcloud = gcloudFor(platform);
  const session = await openDocker({ log });
  const work = mkdtempSync(join(env.RUNNER_TEMP ?? tmpdir(), "offmenu-request-"));
  try {
    await login(session, platform, t);
    await session.docker(["tag", state.localTag, target]);
    const pushed = await push(session, target);
    let digest: string | null;
    try {
      digest = await registryProvider(platform).digestOf(target, platform, registryTools(platform, t));
    } catch (error) {
      throw new Error(
        `the registry does not show ${target} after the push: ${error instanceof RegistryError ? (error.detail || error.message).trim() : error.message}`,
        {
          cause: error,
        },
      );
    }
    if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`the registry does not show ${target} after the push${digest ? "" : ": not found"}`);
    if (pushed && pushed !== digest) throw new Error(`docker pushed ${pushed} but the registry reports ${digest}`);
    log(`pushed: ${inboxImage(inputs.app, platform)}@${digest} (confirmed in the registry)`);

    const request = makeCiRequest({ app: inputs.app, platform, digest, requestedAt: new Date().toISOString(), tag: state.tag, github: githubSource(env) });
    const url = `gs://${actionSettings(platform).bucket}/${ciRequestName(inputs.app, request)}`;
    writeFileSync(join(work, "request.json"), `${JSON.stringify(request, null, 2)}\n`);
    await gcloud([
      "storage",
      "cp",
      join(work, "request.json"),
      url,
      "--if-generation-match=0",
      "--content-type=application/json",
      `--access-token-file=${t.file}`,
    ]);
    log(`request written: ${url}`);
    output("image", request.image);
    output("request", url);
    const report = pushReport({ app: inputs.app, image: request.image, url, domain: platform.domain });
    summary(report.summary);
    log(report.next);
  } finally {
    session.close();
    t.close();
    rmSync(work, { recursive: true, force: true });
  }
}

async function dryRun() {
  const { platform, state } = await buildAndCheck({ dryRun: true });
  const request = makeCiRequest({
    app: state.app,
    platform,
    digest: state.imageId,
    requestedAt: new Date().toISOString(),
    tag: state.tag,
    github: githubSource(env),
  });
  checkCiRequest(state.app, request, platform);
  log(`dry run: would push ${state.localTag} to ${inboxImage(state.app, platform)}:${state.tag}`);
  log(`dry run: would write gs://${actionSettings(platform).bucket}/${ciRequestName(state.app, request)} (digest = local image id until the push):`);
  log(JSON.stringify(request, null, 2));
  log("dry run: nothing pushed, nothing uploaded");
}

const commands = { plan: async () => plan(), build: () => buildAndCheck({ dryRun: false }), push: pushAndRequest, "dry-run": dryRun };
const command = process.argv[2];
if (!Object.hasOwn(commands, command)) {
  console.error("usage: node ci-deploy.ts plan|build|push|dry-run (inputs in INPUT_* variables)");
  process.exitCode = 2;
} else {
  commands[command as keyof typeof commands]().then(
    () => {},
    (error) => {
      // An ::error:: line becomes an annotation on the run.
      console.error(`::error::${error instanceof InputError ? "" : "deploy failed: "}${error.message}`);
      process.exitCode = 1;
    },
  );
}
