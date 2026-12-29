// Pure parts of the deploy action: its inputs, the event allowlist, the GitHub
// identifiers recorded in a request, the values it takes from the platform configuration and the
// text it reports. No docker, gcloud or network here; tested by infra/scripts/deploy-action.test.ts.
import { isAbsolute, normalize, sep } from "node:path";

import { gcpGroup } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { CI } from "../../infra/scripts/ci-releases.ts";

export class InputError extends Error {}

/** The environment the action reads (process.env in the action). */
export type Env = Record<string, string | undefined>;

/** readInputs' result: a static app's folder, or a container app's build. */
export type Inputs =
  | { app: string; type: "static"; staticDir: string; kind: "web"; port: number }
  | { app: string; type: "container"; dockerfile: string; context: string; buildArgs: string[]; kind: "web" | "worker"; port: number | null };

/** The GitHub identifiers a request records. */
export interface GithubSource {
  repositoryId: string | undefined;
  sha: string | undefined;
  ref: string | undefined;
  runId: string | undefined;
  runAttempt: string | undefined;
  actorId: string | undefined;
  eventName: string | undefined;
  workflow: string;
}

const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const NUMERIC = /^[1-9][0-9]{0,19}$/;
// Build arguments end up in the image's history, readable by anyone who can pull it.
const SECRET_ARG = /(TOKEN|SECRET|PASSW(OR)?D|PRIVATE|CREDENTIAL|API_?KEY|AUTH)/i;

/** A path input: relative to the workspace, inside it. */
function workspacePath(value: string, name: string): string {
  const clean = normalize(value);
  if (isAbsolute(value) || clean === ".." || clean.startsWith(`..${sep}`) || clean.split(sep).includes("..")) {
    throw new InputError(`${name} must be a path inside the repository, relative to it (got ${value})`);
  }
  return clean;
}

/**
 * Reads the action's inputs from the environment the composite action sets (INPUT_<NAME>, upper
 * case, dashes as underscores). Returns { app, type, staticDir, dockerfile, context, buildArgs,
 * port, kind }. Exactly one of static-dir (type static) and dockerfile (type container).
 */
export function readInputs(env: Env): Inputs {
  const input = (name: string) => (env[`INPUT_${name.toUpperCase().replace(/-/g, "_")}`] ?? "").trim();
  const app = input("app");
  if (!APP.test(app) || app.length > 20) throw new InputError(`app must be the app's registered name (got ${JSON.stringify(app)})`);
  const staticDir = input("static-dir");
  const dockerfile = input("dockerfile");
  if (Boolean(staticDir) === Boolean(dockerfile)) {
    throw new InputError("give exactly one of static-dir (a type: static app's built folder) or dockerfile (a type: container app)");
  }
  if (staticDir) {
    for (const name of ["context", "build-args", "port"]) {
      if (input(name)) throw new InputError(`${name} is for container apps (dockerfile), not static-dir`);
    }
    return { app, type: "static", staticDir: workspacePath(staticDir, "static-dir"), kind: "web", port: 8080 };
  }
  const buildArgs = input("build-args")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const arg of buildArgs) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(arg);
    if (!match) throw new InputError(`build-args: each line is NAME=value (got ${JSON.stringify(arg)})`);
    if (SECRET_ARG.test(match[1])) {
      throw new InputError(`build-args: ${match[1]} looks like a secret; build arguments are stored in the image history, readable by anyone who can pull it`);
    }
  }
  const port = input("port") || "8080";
  if (port !== "none" && !(/^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535)) {
    throw new InputError(`port must be the manifest's port, or "none" for kind: worker (got ${port})`);
  }
  return {
    app,
    type: "container",
    dockerfile: workspacePath(dockerfile, "dockerfile"),
    context: workspacePath(input("context") || ".", "context"),
    buildArgs,
    kind: port === "none" ? "worker" : "web",
    port: port === "none" ? null : Number(port),
  };
}

/**
 * The run must be one that may deploy: an allowed event, on a GitHub-hosted runner, with the
 * identifiers GitHub always sets. The provider's attribute condition enforces event and runner on
 * Google's side too; this check only fails earlier and more clearly.
 */
export function checkRun(env: Env): void {
  const event = env.GITHUB_EVENT_NAME;
  // An unset event is not in the list either.
  if (!(CI.events as readonly (string | undefined)[]).includes(event)) {
    throw new InputError(
      `deploys run only on ${CI.events.join(" or ")}, not ${event ?? "(unknown)"}. Pull requests never deploy: ` +
        "GitHub gives pull requests from forks no identity token, and pull_request_target would run untrusted code with one.",
    );
  }
  if (env.RUNNER_ENVIRONMENT && env.RUNNER_ENVIRONMENT !== "github-hosted") {
    throw new InputError("deploys run only on GitHub-hosted runners");
  }
  for (const name of ["GITHUB_REPOSITORY_ID", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_ACTOR_ID"]) {
    if (!NUMERIC.test(env[name] ?? "")) throw new InputError(`${name} is not set: this must run in GitHub Actions`);
  }
  if (!/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? "")) throw new InputError("GITHUB_SHA is not a commit");
  if (!/^refs\/(heads|tags)\//.test(env.GITHUB_REF ?? "")) throw new InputError(`GITHUB_REF ${env.GITHUB_REF} is not a branch or tag`);
}

/** GITHUB_WORKFLOW_REF without "<owner>/<repo>/": the owner's login is a personal identifier. */
export function workflowPath(env: Env): string {
  const ref = env.GITHUB_WORKFLOW_REF ?? "";
  const prefix = `${env.GITHUB_REPOSITORY}/`;
  if (!env.GITHUB_REPOSITORY || !ref.startsWith(prefix)) throw new InputError("GITHUB_WORKFLOW_REF does not belong to GITHUB_REPOSITORY");
  return ref.slice(prefix.length);
}

/** The GitHub identifiers a request records (numeric IDs, never logins). */
export function githubSource(env: Env): GithubSource {
  return {
    repositoryId: env.GITHUB_REPOSITORY_ID,
    sha: env.GITHUB_SHA,
    ref: env.GITHUB_REF,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    actorId: env.GITHUB_ACTOR_ID,
    eventName: env.GITHUB_EVENT_NAME,
    workflow: workflowPath(env),
  };
}

/** Image tag: the commit, the run and the attempt, so a re-run never moves another run's tag. */
// GITHUB_SHA: checkRun has checked it.
export const ciTag = (env: Env): string => `${env.GITHUB_SHA!.slice(0, 7)}-r${env.GITHUB_RUN_ID}.${env.GITHUB_RUN_ATTEMPT}`;

/** The values the auth steps and the request take from the action's own platform configuration. */
export interface ActionSettings {
  /** The GitHub identity provider (infra/terraform/main/github.tf). */
  provider: string;
  project: string;
  /** The manifests bucket: requests go to its ci/<app>/ folder. */
  bucket: string;
}

export function actionSettings(platform: PlatformConfig): ActionSettings {
  const gcp = gcpGroup(platform, "the deploy action");
  return {
    provider: `projects/${gcp.projectNumber}/locations/global/workloadIdentityPools/${platform.github.workloadIdentityPool}/providers/${CI.provider}`,
    project: gcp.project,
    bucket: platform.manifests.bucket,
  };
}

/** What the push step reports: the job summary (Markdown) and its last log line. */
export function pushReport({ app, image, url, domain }: { app: string; image: string; url: string; domain: string }): { summary: string; next: string } {
  return {
    summary: [
      `### offmenu: ${app}`,
      "",
      `- Image: \`${image}\` (in the app's own inbox repository)`,
      `- Request: \`${url}\``,
      `- Goes live at \`https://${app}.${domain}\` **after the platform promotes and publishes it**. Today that is a person running`,
      "  `infra/scripts/ci-releases.ts promote` and `offmenu publish`; nothing here changes what the cluster runs.",
    ].join("\n"),
    next: `next: the platform promotes this request and publishes; the app then runs at https://${app}.${domain}. This run did not change what the cluster runs.`,
  };
}
