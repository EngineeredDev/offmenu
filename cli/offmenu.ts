// offmenu: the laptop command for the platform; usage in USAGE below, details.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ParseArgsOptionsConfig } from "node:util";

import { expandHome, loadConfig, requireCloudProfile } from "../config/load.ts";
import { checkRelease } from "../generator/generate.ts";
import { fluxLayout, gcpGroup, siteUrl } from "../generator/records.ts";
import { kustomizationOf } from "../generator/flux.ts";
import { PREVIEW, previewHost, previewKey, previewName, previewObject, previewStepWords } from "../generator/records.ts";
import type { ArchiveRecord, PlatformConfig, PreviewRecord, ReleaseRecord, SleepRecord } from "../generator/records.ts";
import type { PreviewsRead } from "../infra/scripts/publish-plan.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { formatError, validateAll } from "../manifest/validate.ts";
import type { ManifestError } from "../manifest/validate.ts";
import { GITHUB_PROVIDER_ID } from "../infra/scripts/github-provider.ts";
import { contextAllowed, gcloudFor, REPO, run } from "../infra/scripts/lib.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import { DEFAULT_PREFIX, publish, PublishError } from "../infra/scripts/publish.ts";
import { storageGcloudFor, withStorageForward } from "../infra/scripts/storage-local.ts";
import { gcloudStore, storeOf } from "../infra/scripts/storage-gcloud.ts";
import { PreconditionFailed, StoreError } from "../providers/storage/types.ts";
import { formatRecord, listReleases, readRelease, readReleases, ReleaseConflict, releaseUrl, restoreRelease, writeRelease } from "../infra/scripts/releases.ts";
import { formatLog, formatLogRecord, logObjectName, makeLogRecord, readLog, writeLogRecord } from "../infra/scripts/deploy-log.ts";
import {
  ARCHIVE_PREFIX,
  deletePreviewRecord,
  readPreviewRecords,
  readRecords,
  readSleepRecords,
  recordBytes,
  writePreviewRecord,
} from "../infra/scripts/reaper-records.ts";
import { deleteSlotContent, deleteSlotImage, localRegistryContainer, slotDigests } from "../infra/scripts/preview-cleanup.ts";
import { PREVIEW_TFVARS, readTfvars } from "../infra/scripts/tfvars.ts";
import { adopt, claimNew, cleanStale, holdForUpdate, releaseClaim, retireOwnRecord, serverNow, slotContentClear } from "../infra/scripts/slot-claims.ts";
import { slotContentRule, slotHolders } from "../generator/slots.ts";
import { decide as decidePreviews, expiresAt, freeFrom, tombstoneOf } from "../reaper/previews.ts";
import type { BucketRecords } from "../infra/scripts/reaper-records.ts";
import type { ReleasesRead } from "../infra/scripts/releases.ts";
import { describeBackup, listBackup, litestreamPodState, needsPosition } from "./lib/backup.ts";
import {
  describeFluxSync,
  fluxSyncOf,
  readDeployment,
  readFetchStatus,
  readKustomizations,
  readNodeArchitecture,
  readLitestreamTxid,
  readPod,
  runningDigests,
  waitForNamespaceGone,
  waitForApplied,
  waitForRollout,
  waitForServed,
} from "./lib/cluster.ts";
import type { Cluster, FluxSync } from "./lib/cluster.ts";
import {
  APP_NAME,
  checkDeployOptions,
  checkRelativeOut,
  checkStaticFolder,
  COPY_EXCLUDES,
  copyFilter,
  isWithin,
  makeRelease,
  previousImageOf,
  recipeTag,
  sourceTag,
  UsageError,
} from "./lib/deploy.ts";
import type { DeployMode, LaptopRelease, RecipeImage, SourceInfo } from "./lib/deploy.ts";
import { build, checkImage, imageExists, inspectImage, openDocker, PLATFORM, push, smokeTest } from "./lib/docker.ts";
import type { DockerSession, SessionRegistry } from "./lib/docker.ts";
import { RegistryError, registryProvider } from "../providers/registry/index.ts";
import type { RegistryTools } from "../providers/registry/index.ts";
import { personDockerConfig } from "../providers/registry/oci.ts";
import {
  describeServing,
  makePointer,
  pointerObject,
  readPointer,
  releaseLogObject,
  releaseObject,
  siteTarball,
  PREVIEW_CALLER_PATH,
  PREVIEW_TRUSTED_PATH,
  previewWorkflowFiles,
  WORKFLOW_PATH,
  workflow,
} from "./lib/static.ts";
import { localCommand, pushRepository, QUICKSTART_APPS, requestReconcile, requireInstallation } from "./lib/local.ts";
import { document, EXIT, failureOf, isoOf, jsonText, newReport, planShape, setResult } from "./lib/json.ts";
import type {
  AppStatus,
  DeployResult,
  InitResult,
  LogResult,
  PreviewDeleteResult,
  PreviewEntry,
  PreviewListResult,
  PublishResultShape,
  Report,
  SecretResult,
  StatusResult,
} from "./lib/json.ts";
import { isOffline, offlineCommand, parseOfflineCommand } from "./lib/offline.ts";
import type { Installation } from "./lib/local.ts";
import { NEW_USAGE, newCommand } from "./lib/new.ts";
import { checkPreviewParent, checkPreviewsPrepared, checkSlotGranted, chooseSlot, previewNumber, previewRecord } from "./lib/preview.ts";
import type { PreviewTfvars } from "./lib/preview.ts";
import { INSTALL_USAGE, installCommand } from "./lib/install.ts";
import { MCP_USAGE, mcpCommand } from "./lib/mcp.ts";
import { checkValue, declaredName, formatSecretStates, gcloudTool, readStdin, removalTarget, secretTarget } from "./lib/secret.ts";
import type { StdinLike } from "./lib/secret.ts";
import { secretsProvider } from "../providers/secrets/index.ts";
import type { SecretsTools } from "../providers/secrets/index.ts";
import { removeRefusal } from "../providers/secrets/secret-manager.ts";

type Log = (line: string) => void;

export type CommandName = "deploy" | "status" | "log" | "init" | "secret" | "publish" | "preview";

/**
 * The parsed options of any command (OPTIONS): an option the command does not take is undefined.
 * `apps` is the resolved manifest folder (parseCommand fills it in).
 */
export type Values = {
  apps: string;
  config?: string;
  "kube-context": string;
  "allow-uncommitted": boolean;
  help: boolean;
  "dry-run"?: boolean;
  "no-publish"?: boolean;
  "no-wait"?: boolean;
  "skip-smoke-test"?: boolean;
  "allow-prune"?: boolean;
  "keep-work"?: boolean;
  "quiet-build"?: boolean;
  verbose?: boolean;
  timeout?: string;
  dist?: string;
  from?: string;
  build?: string;
  out?: string;
  context?: string;
  dockerfile?: string;
  image?: string;
  "build-arg"?: string[];
  "allow-path"?: string[];
  limit?: string;
  who?: boolean;
  repo?: string;
  force?: boolean;
  wait?: boolean;
  "max-prune"?: string;
  "allow-empty"?: boolean;
  "allow-layout-change"?: boolean;
  /** `deploy --preview <n>`. */
  preview?: string;
  /** `init --github-repository <owner>/<name>`, for an app with previews: true. */
  "github-repository"?: string;
};

/** parseCommand's result for `secret`: set and delete name the secret, list does not. */
export type SecretCommand =
  | { command: "secret"; app: string; action: "set" | "delete"; name: string; values: Values; platform: PlatformConfig }
  | { command: "secret"; app: string; action: "list"; name?: undefined; values: Values; platform: PlatformConfig };

/** parseCommand's result for `preview`: list [<app>] or delete <app> <n> (`name` holds the number). */
export type PreviewCommand =
  | { command: "preview"; app: string | undefined; action: "list"; name?: undefined; values: Values; platform: PlatformConfig }
  | { command: "preview"; app: string; action: "delete"; name: string; values: Values; platform: PlatformConfig };

/** parseCommand's result: `platform` is the configuration (--config, else config/load.ts's default). */
export type ParsedCommand =
  | SecretCommand
  | PreviewCommand
  | {
      command: Exclude<CommandName, "secret" | "preview">;
      app: string | undefined;
      action?: undefined;
      name?: undefined;
      values: Values;
      platform: PlatformConfig;
    };

/** What the commands read from the configuration, resolved once (contextOf). */
export interface Context {
  platform: PlatformConfig;
  /**
   * gcloud with the configuration's project, never gcloud's own default project. With S3 it is a store runner
   * (infra/scripts/storage-local.ts storageGcloudFor): it carries the S3 store, which the storage callers use, and runs
   * no gcloud storage list; in the local profile it runs no gcloud at all.
   */
  gcloud: Gcloud;
  cluster: Cluster;
  /** The local profile only: the installation, and the port-forward to its S3 server that `gcloud`'s store goes through. */
  local?: { install: Installation; storageBase: string };
  /** What `--json` prints: each command fills `report.result` (cli/lib/json.ts). Without `--json` nothing reads it. */
  report: Report;
  /** `--json` is on: nothing a child process prints may reach standard output. */
  json: boolean;
}

/** The GitHub identity provider app workflows sign in through (infra/terraform/main/github.tf). */
export const githubProvider = (platform: PlatformConfig): string =>
  `projects/${gcpGroup(platform, "the GitHub sign-in of a static app").projectNumber}/locations/global/workloadIdentityPools/${platform.github.workloadIdentityPool}/providers/${GITHUB_PROVIDER_ID}`;

// gcloud for the configuration's project (infra/scripts/lib.ts, shared with the other entry points).
export { gcloudFor };

export function contextOf(
  platform: PlatformConfig,
  values: Pick<Values, "kube-context">,
  env: NodeJS.ProcessEnv = process.env,
  { report = newReport(), json = false, progress = console.error }: { report?: Report; json?: boolean; progress?: Log } = {},
): Context {
  // The storage route of the configuration: gcloud with Cloud Storage, a store
  // runner with S3 (its store signs with the person's AWS credentials; it runs no gcloud storage list).
  const gcloud = storageGcloudFor(platform);
  return {
    platform,
    gcloud: json && !storeOf(gcloud) ? holdOutput(gcloud, progress) : gcloud,
    cluster: { context: values["kube-context"], kubeconfig: env.KUBECONFIG || expandHome(platform.cluster.kubeconfig) },
    report,
    json,
  };
}

/**
 * How this command reaches the registry (providers/registry/): gcloud with the configuration's
 * project for Artifact Registry; for an OCI registry the HTTP client, the person's Docker config folder (read for the
 * one configured host, with registryAuth docker) and, in the local profile, the registry container.
 */
export function registryToolsOf(ctx: Pick<Context, "platform" | "gcloud" | "local">): RegistryTools {
  return {
    gcloud: ctx.gcloud,
    fetch,
    dockerConfig: personDockerConfig(),
    docker: (args, options) => run("docker", args, { allowFailure: true, timeout: 60_000, ...options }),
    registryContainer: ctx.local ? localRegistryContainer(ctx.platform) : undefined,
  };
}

/** The Docker session's registry login: the configuration's provider and this command's tools. */
const sessionRegistry = (ctx: Context): SessionRegistry => ({ provider: registryProvider(ctx.platform), config: ctx.platform, tools: registryToolsOf(ctx) });

/** The digest the registry holds for `reference` right after its push, which must be a sha256 digest; else one line naming `localTag`. */
async function pushedRegistryDigest(ctx: Context, reference: string, localTag: string): Promise<string> {
  let digest: string | null;
  try {
    digest = await registryProvider(ctx.platform).digestOf(reference, ctx.platform, registryToolsOf(ctx));
  } catch (error) {
    throw new Error(
      `the registry does not show ${localTag} after the push: ${error instanceof RegistryError ? (error.detail || error.message).trim() : error.message}`,
      {
        cause: error,
      },
    );
  }
  if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`the registry does not show ${localTag} after the push${digest ? "" : ": not found"}`);
  return digest;
}

/**
 * With `--json` a child's output may not reach standard output (`inherit` hands it the process's own): the same
 * arguments run with the output captured, and what the child said on standard error is kept for standard error.
 */
function holdOutput(gcloud: Gcloud, progress: Log): Gcloud {
  return async (args, options = {}) => {
    const result = await gcloud(args, { ...options, inherit: false });
    if (options.inherit && result.stderr.trim()) progress(result.stderr.trim());
    return result;
  };
}

export const USAGE = `usage:
  offmenu deploy <app> [--dry-run] [--no-wait]
                 static:    --dist <built folder>
                            --from <source folder> --build "<command>" --out <output folder in the source>
                            (uploads the site to the app's bucket folder; no image, no publish)
                 container: --context <folder> [--dockerfile <file>] [--build-arg NAME=VALUE ...]
                            --image <local image>
                            [--allow-path <path in the image> ...]
                            [--no-publish] [--skip-smoke-test] [--allow-prune]
                 [--apps <folder>] [--allow-uncommitted] [--timeout <seconds>]
                 [--kube-context <name>] [--keep-work] [--verbose]
                 preview:   --preview <n> with the options above: a copy of the app at <app>-pr-<n>.<domain>
                            (an app with previews: true; empty data, the app's access, at most 5 per app)
  offmenu preview list [<app>] [--apps <folder>] [--kube-context <name>]
               (with previews on it also writes: it removes stale slot claims and adopts records without one)
  offmenu preview delete <app> <n> [--no-wait] [--timeout <seconds>] [--apps <folder>] [--allow-uncommitted]
               (removes a preview: its objects, its static content or image, and later its slot claim and record)
  offmenu status [<app>] [--apps <folder>] [--kube-context <name>]
  offmenu publish [--dry-run] [--wait] [--allow-prune] [--max-prune <n>] [--allow-empty] [--allow-layout-change]
                  [--apps <folder>] [--allow-uncommitted] [--kube-context <name>]
  offmenu init <app> --repo <app repository folder> --build "<command>" --out <site folder>
               [--github-repository <owner>/<name>] [--apps <folder>] [--force] [--dry-run]
               (writes ${WORKFLOW_PATH} for a static app built on GitHub; with previews: true also
               ${PREVIEW_CALLER_PATH} and ${PREVIEW_TRUSTED_PATH}, which need --github-repository)
  offmenu log <app> [--limit <n>] [--who] [--apps <folder>]
               (read-only: the app's deploy records, newest last; --who prints the deployers)
  <value on stdin> | offmenu secret set <app> <NAME> [--dry-run] [--apps <folder>]
               (a tier 1 app's secret: a new version in Secret Manager, or, with providers.secrets kubernetes,
               the key in the app's Secret offmenu-secrets)
  offmenu secret list <app> [--apps <folder>]
               (read-only: which declared secrets have a value, never the value)
  offmenu secret delete <app> <NAME> [--dry-run] [--apps <folder>]
               (providers.secrets kubernetes: removes that one key from the app's Secret)
${NEW_USAGE}
${INSTALL_USAGE}
  offmenu up [--config <local configuration>] [--verbose]
               (the local profile only: a kind cluster on this laptop with the platform in it; safe to run twice)
  offmenu down [--config <local configuration>]
               (the local profile only: removes the cluster, the registry container and every file up made)
  offmenu validate <manifest file or folder> [--config <file>]
               (the manifest validator; a folder also gets the checks across files; needs no cluster, cloud or Docker)
  offmenu schema [--table | --schema] [--config <file>]
               (the manifest's field table and JSON Schema, with the configuration's domain filled in)
  offmenu templates
               (the starter templates for offmenu new: name, kind, description, whether it keeps data, files; needs no cluster or cloud)
  offmenu doctor [--config <file>] [--apps <folder>] [--online]
               (read-only: the tools, the configuration and the local installation, one line per finding;
                --online also asks gcloud and the cluster, for the cloud profile only)
  offmenu doctor --probe-storage [--config <file>]
               (S3 only: runs the capability probe on each bucket and records it; writers refuse a bucket without
                a passing record; in the local profile through the installation's own S3 server)
${MCP_USAGE}
Every command takes --config <file>: the platform configuration (default: $OFFMENU_CONFIG, else
generator/platform.json, and for up and down examples/config/local.json). --kube-context defaults
to its cluster.context. up and down refuse any profile but local; a command that needs the cloud refuses the local one.
Every command but mcp takes --json: one JSON document on standard output (docs/error-codes.md), the progress lines on
standard error. Exit codes: 0 done; 1 the command ran and failed; 2 bad usage, or refused before anything changed.
Run from the repo root as: mise exec -- node cli/offmenu.ts <command> ...`;

const ROLLOUT_LIMIT_SECONDS = 300;

const COMMON: ParseArgsOptionsConfig = {
  apps: { type: "string" },
  config: { type: "string" },
  "kube-context": { type: "string" },
  "allow-uncommitted": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};
export const OPTIONS: Record<CommandName, ParseArgsOptionsConfig> = {
  deploy: {
    ...COMMON,
    "dry-run": { type: "boolean", default: false },
    "no-publish": { type: "boolean", default: false },
    "no-wait": { type: "boolean", default: false },
    "skip-smoke-test": { type: "boolean", default: false },
    "allow-prune": { type: "boolean", default: false },
    "keep-work": { type: "boolean", default: false },
    // The local profile only (`up` passes it for the portal): docker's build log is shown only when the build fails.
    "quiet-build": { type: "boolean", default: false },
    // The local profile only: without it the build log of a deploy is held and shown only when the build fails.
    verbose: { type: "boolean", default: false },
    timeout: { type: "string", default: String(ROLLOUT_LIMIT_SECONDS) },
    dist: { type: "string" },
    from: { type: "string" },
    build: { type: "string" },
    out: { type: "string" },
    context: { type: "string" },
    dockerfile: { type: "string" },
    image: { type: "string" },
    // Plain build arguments for --context, and image paths accepted after a look.
    "build-arg": { type: "string", multiple: true },
    "allow-path": { type: "string", multiple: true },
    // A preview of the app.
    preview: { type: "string" },
  },
  status: { ...COMMON },
  log: {
    ...COMMON,
    limit: { type: "string", default: "20" },
    who: { type: "boolean", default: false },
  },
  init: {
    ...COMMON,
    repo: { type: "string" },
    build: { type: "string" },
    out: { type: "string" },
    "github-repository": { type: "string" },
    force: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
  },
  secret: {
    ...COMMON,
    "dry-run": { type: "boolean", default: false },
  },
  publish: {
    ...COMMON,
    "dry-run": { type: "boolean", default: false },
    wait: { type: "boolean", default: false },
    "allow-prune": { type: "boolean", default: false },
    "max-prune": { type: "string", default: "1" },
    "allow-empty": { type: "boolean", default: false },
    "allow-layout-change": { type: "boolean", default: false },
  },
  preview: {
    ...COMMON,
    "no-wait": { type: "boolean", default: false },
    timeout: { type: "string", default: String(ROLLOUT_LIMIT_SECONDS) },
  },
};

/**
 * The commands that work on the local installation. `init` needs GitHub, which it has not; `secret`
 * works there only with providers.secrets kubernetes.
 */
const LOCAL_COMMANDS: CommandName[] = ["deploy", "status", "publish", "log", "preview"];
const LOCAL_REFUSALS: Partial<Record<CommandName, string>> = {
  init: "it writes a GitHub workflow, and the local profile has no GitHub",
  secret:
    'it writes to Secret Manager, and the local profile has no Google Cloud (its providers.secrets is none; with "kubernetes" it writes the app\'s Kubernetes Secret)',
};

/**
 * The configuration a command names (--config), else the loader's default. Throws UsageError. The local
 * profile is accepted by deploy, status, publish and log only; everything else
 * that reaches Google Cloud, GitHub or a real cluster refuses it.
 */
function commandConfig(values: Values, command: string): PlatformConfig {
  let platform: PlatformConfig;
  try {
    platform = loadConfig({ path: values.config });
  } catch (error) {
    throw new UsageError(error.message, { code: "config_invalid" });
  }
  try {
    if (platform.profile === "local" && LOCAL_COMMANDS.includes(command as CommandName)) return platform;
    if (platform.profile === "local" && command === "secret" && secretsProvider(platform).tier1) return platform;
    if (platform.profile === "local" && LOCAL_REFUSALS[command as CommandName])
      throw new Error(`offmenu ${command}: refuses the local profile: ${LOCAL_REFUSALS[command as CommandName]}`);
    requireCloudProfile(platform, `offmenu ${command}`);
    return platform;
  } catch (error) {
    throw new UsageError(error.message, { code: "profile_refused" });
  }
}

/** Parses argv into { command, app, values, platform }. Throws UsageError. */
export function parseCommand(argv: string[]): ParsedCommand {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") throw new UsageError(USAGE);
  if (!Object.hasOwn(OPTIONS, command)) throw new UsageError(`unknown command ${command}\n${USAGE}`);
  let parsed;
  try {
    // `apps` is filled in below, before parseCommand returns the values.
    parsed = parseArgs({ args: rest, options: OPTIONS[command as CommandName], allowPositionals: true, strict: true }) as {
      values: Values;
      positionals: string[];
    };
  } catch (error) {
    throw new UsageError(`${error.message}\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  if (values.help) throw new UsageError(USAGE);
  if (command === "secret") {
    // Secret set <app> <NAME> | secret list <app>; secret delete <app> <NAME>.
    const [action, app, name] = positionals;
    const want = action === "set" || action === "delete" ? 3 : action === "list" ? 2 : 0;
    if (!want || positionals.length !== want) throw new UsageError(`secret: "set <app> <NAME>", "list <app>" or "delete <app> <NAME>" expected\n${USAGE}`);
    if (!APP_NAME.test(app)) throw new UsageError(`not an app name: ${app}`);
    const platform = commandConfig(values, command);
    values["kube-context"] ??= platform.cluster.context;
    values.apps = resolve(values.apps ?? join(REPO, "apps"));
    return { command, app, action, name, values, platform } as SecretCommand;
  }
  if (command === "preview") {
    // Preview list [<app>] | preview delete <app> <n>.
    const [action, app, number] = positionals;
    const ok = (action === "list" && positionals.length <= 2) || (action === "delete" && positionals.length === 3);
    if (!ok) throw new UsageError(`preview: "list [<app>]" or "delete <app> <n>" expected\n${USAGE}`);
    if (app !== undefined && !APP_NAME.test(app)) throw new UsageError(`not an app name: ${app}`);
    if (values.timeout !== undefined && !/^[1-9][0-9]{0,4}$/.test(values.timeout)) throw new UsageError("--timeout is whole seconds");
    if (action === "delete") previewNumber(number);
    const platform = commandConfig(values, command);
    const kubeContext = (values["kube-context"] ??= platform.cluster.context);
    if (platform.profile === "local" && kubeContext !== platform.cluster.context)
      throw new UsageError(`--kube-context ${kubeContext}: the local profile acts only on its own context, ${platform.cluster.context}`);
    if (!contextAllowed(kubeContext, platform.cluster, platform.profile))
      throw new UsageError(`--kube-context must contain "${platform.cluster.name}" (or be "${platform.cluster.context}")`);
    values.apps = resolve(values.apps ?? (platform.profile === "local" ? QUICKSTART_APPS : join(REPO, "apps")));
    return { command, app, action, name: number, values, platform } as PreviewCommand;
  }
  const max = command === "publish" ? 0 : 1;
  const one = command === "deploy" || command === "init" || command === "log";
  if (positionals.length > max || (one && positionals.length !== 1)) {
    throw new UsageError(`${command}: ${one ? "exactly one app" : command === "status" ? "at most one app" : "no app"} expected\n${USAGE}`);
  }
  const app = positionals[0];
  if (app !== undefined && !APP_NAME.test(app)) throw new UsageError(`not an app name: ${app}`);
  if (values.timeout !== undefined && !/^[1-9][0-9]{0,4}$/.test(values.timeout)) throw new UsageError("--timeout is whole seconds");
  if (values.limit !== undefined && !/^[1-9][0-9]{0,3}$/.test(values.limit)) throw new UsageError("--limit is a whole number from 1 to 9999");
  if (values["max-prune"] !== undefined && !/^\d+$/.test(values["max-prune"])) throw new UsageError("--max-prune must be a whole number");
  if (values.preview !== undefined) previewNumber(values.preview);
  const platform = commandConfig(values, command);
  // A guard against acting on another cluster by mistake: the configured context, or one that
  // names the configured cluster, and never a kind cluster's (infra/scripts/lib.ts contextAllowed).
  const kubeContext = (values["kube-context"] ??= platform.cluster.context);
  if (platform.profile === "local" && kubeContext !== platform.cluster.context) {
    throw new UsageError(`--kube-context ${kubeContext}: the local profile acts only on its own context, ${platform.cluster.context}`);
  }
  if (!contextAllowed(kubeContext, platform.cluster, platform.profile)) {
    throw new UsageError(
      kubeContext.startsWith("kind-")
        ? `--kube-context ${kubeContext}: a kind cluster's context; the cloud profile never acts on one`
        : `--kube-context must contain "${platform.cluster.name}" (or be "${platform.cluster.context}")`,
    );
  }
  values.apps = resolve(values.apps ?? (platform.profile === "local" ? QUICKSTART_APPS : join(REPO, "apps")));
  return { command, app, values, platform } as ParsedCommand;
}

// ---------------------------------------------------------------------------------------------
// Shared steps.

/** realpath of an existing folder (or file), else a UsageError naming the option. */
function existing(path: string, option: string, { file = false }: { file?: boolean } = {}): string {
  const stat = statSync(resolve(path), { throwIfNoEntry: false });
  if (!stat || (file ? !stat.isFile() : !stat.isDirectory())) throw new UsageError(`${option} ${path}: no such ${file ? "file" : "folder"}`);
  return realpathSync(resolve(path));
}

const errorEntry = (error: ManifestError): { file: string; path: string; message: string; line: string } => ({
  file: error.file ?? "",
  path: error.path,
  message: error.message,
  line: formatError(error),
});

/** Every manifest in the folder must be valid: a publish generates all of them. */
function loadApps(appsDir: string, platform: PlatformConfig): Map<string, NormalizedManifest> {
  if (!statSync(appsDir, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`${appsDir} is not a folder`);
  const { apps, errors } = validateAll(appsDir, { settings: settingsFrom(platform) });
  if (errors.length) {
    throw new UsageError(`the manifests in ${appsDir} are not all valid; nothing done:\n  ${errors.map(formatError).join("\n  ")}`, {
      code: "manifests_invalid",
      details: { errors: errors.map(errorEntry) },
    });
  }
  return new Map(apps.map(({ manifest }) => [manifest.name, manifest]));
}

/** Publishing manifests that are not committed is like merging an unreviewed change. */
async function checkCommitted(appsDir: string, values: Values, log: Log): Promise<void> {
  const rel = relative(REPO, appsDir);
  const inRepo = !rel.startsWith("..");
  const status = inRepo
    ? (await run("git", ["--no-optional-locks", "-C", REPO, "status", "--porcelain", "--", rel], { allowFailure: true })).stdout.trim()
    : "outside the repo";
  if (!status) return;
  const message = `the manifests in ${inRepo ? rel : appsDir} have uncommitted changes:\n  ${status.split("\n").join("\n  ")}`;
  if (values["dry-run"] || values["allow-uncommitted"]) {
    log(`warning: ${message}\n  (${values["dry-run"] ? "a real run refuses this" : "--allow-uncommitted"})`);
    return;
  }
  throw new UsageError(`${message}\ncommit them first (a publish stands in for a merge), or pass --allow-uncommitted`, { code: "uncommitted_manifests" });
}

/** What the records name as the deployer in the local profile: no gcloud account exists there. Passes the record's address pattern. */
const localDeployer = (platform: PlatformConfig) => `local@${platform.domain}`;

/** The account a deploy is recorded under: the gcloud account in the cloud profile, local@<domain> in the local one. */
async function deployerOf(ctx: Context): Promise<string> {
  return ctx.local ? localDeployer(ctx.platform) : activeAccount(ctx);
}

/** The line a command prints for an app's URL: through the one helper (generator/records.ts siteUrl); the cloud line is as it always was, with no trailing slash. */
const appUrlLine = ({ platform }: Context, app: string) => siteUrl(platform, `${app}.${platform.domain}`, platform.profile === "local" ? "/" : "");

async function activeAccount({ gcloud }: Context): Promise<string> {
  const result = await gcloud(["config", "get-value", "account"], { allowFailure: true });
  const account = result.stdout.trim().toLowerCase();
  if (result.code !== 0 || !account || account === "(unset)") throw new UsageError("no active gcloud account: run gcloud auth login", { code: "no_account" });
  return account;
}

async function gitInfo(dir: string): Promise<Pick<SourceInfo, "revision" | "dirty">> {
  const env = { GIT_OPTIONAL_LOCKS: "0" };
  const head = await run("git", ["-C", dir, "rev-parse", "--verify", "HEAD"], { allowFailure: true, env });
  if (head.code !== 0) return { revision: null, dirty: null };
  const status = await run("git", ["--no-optional-locks", "-C", dir, "status", "--porcelain"], { allowFailure: true, env });
  return { revision: head.stdout.trim(), dirty: status.stdout.trim() !== "" };
}

const accessOf = (m: NormalizedManifest) =>
  m.access?.everyone ? "everyone" : [...(m.access?.groups ?? []), ...(m.access?.users ?? []).map(() => "(user)")].join(", ") || "none";
const describeDeployer = (deployer: string, me: string) => (!deployer ? "n/a" : deployer === me ? "you" : "another account (recorded in the release)");

/**
 * Publishes from `appsDir` and the bucket's release records, then re-lists the records: if any
 * changed while this publish ran (another deploy), publishes again, up to 3 times. `expect`
 * (optional): { app, record } that must be the current record, else stop (someone overwrote it).
 */
async function publishFromBucket({
  ctx,
  appsDir,
  values,
  log,
  expect = null,
  dryRun = false,
  overlay = null,
  previewOverlay = null,
}: {
  ctx: Context;
  appsDir: string;
  values: Values;
  log: Log;
  expect?: { app: string; record: ReleaseRecord } | null;
  dryRun?: boolean;
  overlay?: Record<string, ReleaseRecord> | null;
  /** A preview record laid over the bucket's, for a deploy's rehearsal ({ "<app>/<n>": record }). */
  previewOverlay?: Record<string, PreviewRecord> | null;
}) {
  const { platform, gcloud } = ctx;
  const bucket = platform.manifests.bucket;
  // The local profile's storage is its S3 server behind a loopback port-forward: publish() takes that address, never a gcloud.
  const route = ctx.local ? { storageBase: ctx.local.storageBase } : { gcloud };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const reads = [];
    for (const [what, load] of [
      ["release", () => readReleases(bucket, { gcloud })],
      // A sleeping app stays asleep through a deploy's publish.
      ["sleep", () => readSleepRecords(bucket, { gcloud })],
      // An archived app stays archived through a deploy's publish.
      ["archive", () => readRecords(bucket, ARCHIVE_PREFIX, { gcloud })],
    ] as [string, () => Promise<ReleasesRead | BucketRecords<SleepRecord> | BucketRecords<ArchiveRecord>>][]) {
      const result = await load();
      if (result.errors.length) throw new PublishError(`${what} records unreadable:\n  ${result.errors.join("\n  ")}`, { stage: "generate" });
      reads.push(result);
    }
    const [read, slept, archivedRead] = reads as [ReleasesRead, BucketRecords<SleepRecord>, BucketRecords<ArchiveRecord>];
    const releases = { ...read.releases, ...overlay };
    // The preview records, tolerant (an unreadable one is reported and left out); without them a
    // publish would prune every preview.
    const previewsRead = await readPreviewRecords(bucket, { gcloud, config: platform });
    const previews = previewOverlay ? withPreviewOverlay(previewsRead, previewOverlay) : previewsRead;
    if (expect && JSON.stringify(releases[expect.app]) !== JSON.stringify(expect.record)) {
      throw new ReleaseConflict(`${releaseUrl(bucket, expect.app)} was changed by another deploy before this one published; not publishing`);
    }
    const result = await publish({
      apps: appsDir,
      releases,
      sleeping: slept.records,
      archived: archivedRead.records,
      previews,
      config: platform,
      bucket,
      prefix: DEFAULT_PREFIX,
      ...route,
      dryRun,
      allowPrune: values["allow-prune"],
      maxPrune: Number(values["max-prune"] ?? 1),
      allowEmpty: values["allow-empty"] ?? false,
      allowLayoutChange: values["allow-layout-change"] ?? false,
      log,
    });
    if (dryRun || !result.uploaded) return { ...result, releases };
    // Flux reads the bucket every minute; locally the CLI asks it to read now.
    if (ctx.local) await requestReconcile(ctx.local.install.tools, log, { layout: fluxLayout(ctx.platform) });
    const after = await listReleases(bucket, { gcloud });
    if (JSON.stringify(after.generations) === JSON.stringify(read.generations)) return { ...result, releases };
    log(`release records changed while publishing (another deploy); publishing again (attempt ${attempt + 1})`);
  }
  throw new PublishError("release records kept changing during 3 publishes; run offmenu publish again", {
    stage: "upload",
    uploaded: true,
  });
}

/** `read` with `overlay`'s records in place of the bucket's (a rehearsal before the record is written). */
function withPreviewOverlay(read: PreviewsRead, overlay: Record<string, PreviewRecord>): PreviewsRead {
  const out: PreviewsRead = {
    ...read,
    records: { ...read.records },
    generations: { ...read.generations },
    objects: [...read.objects],
    problems: [...read.problems],
  };
  for (const [key, record] of Object.entries(overlay)) {
    out.records[key] = record;
    out.objects = [...out.objects.filter((o) => previewKey(o.app, o.number) !== key), { app: record.app, number: record.number, slot: record.slot }];
  }
  return out;
}

/**
 * Publishes the manifest folder `values.apps` as deploy does (the commit check in the cloud profile first). Returns true
 * when something was uploaded. `offmenu install` uses it when the release is already the recipe's.
 */
export async function publishFolder(values: Values, ctx: Context, log: Log): Promise<boolean> {
  loadApps(values.apps, ctx.platform);
  if (!ctx.local) await checkCommitted(values.apps, values, log);
  return (await publishFromBucket({ ctx, appsDir: values.apps, values, log })).uploaded;
}

// ---------------------------------------------------------------------------------------------
// deploy

/** The checked static folder, from --dist or by building a copy of --from. Returns { siteDir, source, folder }. */
async function buildSite({ values, mode, work, log, json = false }: { values: Values; mode: "dist" | "from"; work: string; log: Log; json?: boolean }) {
  let siteDir: string;
  let source: Pick<SourceInfo, "revision" | "dirty">;
  // checkDeployOptions has made sure the mode's options are given: --dist, or --from, --build and --out.
  if (mode === "dist") {
    siteDir = existing(values.dist!, "--dist");
    source = await gitInfo(siteDir);
  } else {
    const from = existing(values.from!, "--from");
    const out = checkRelativeOut(values.out!);
    if (isWithin(work, from) || isWithin(from, work)) throw new UsageError("the work folder and the source overlap");
    source = await gitInfo(from);
    const copy = join(work, "src");
    log(`copy: ${from} -> ${copy} (without ${[...new Set([...COPY_EXCLUDES, out])].join(", ")}); the source is only read`);
    cpSync(from, copy, { recursive: true, filter: copyFilter(from, out), verbatimSymlinks: true });
    log(`build: ${values.build}  (in the copy; tools: ${await toolVersions(copy)})`);
    if (json) {
      // The build's own output is progress, not the result: it goes to standard error with the other progress lines.
      const built = await run("/bin/sh", ["-c", values.build!], { cwd: copy, timeout: 1_800_000 });
      for (const line of `${built.stdout}${built.stderr}`.split("\n")) if (line) log(`  ${line}`);
    } else await run("/bin/sh", ["-c", values.build!], { cwd: copy, inherit: true, timeout: 1_800_000 });
    const built = join(copy, out);
    if (!statSync(built, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`the build wrote no ${out}/ folder`);
    siteDir = realpathSync(built);
    if (!isWithin(siteDir, realpathSync(copy))) throw new Error(`${out} resolves outside the copied source`);
  }
  const folder = checkStaticFolder(siteDir);
  log(`static folder: ${folder.files.length} files, ${folder.bytes} bytes, ${folder.contentHash}; no secret-looking files`);
  return { siteDir, source: { ...source, contentHash: folder.contentHash }, folder };
}

async function toolVersions(cwd: string) {
  // run() rejects when there is no such program.
  const version = async (cmd: string) => {
    const asked = await run(cmd, ["--version"], { cwd, allowFailure: true }).catch(() => null);
    return asked?.stdout.trim() || "absent";
  };
  return `node ${await version("node")}, pnpm ${await version("pnpm")}`;
}

async function obtainContainer({
  app,
  values,
  mode,
  buildArgs = [],
  platform,
  session,
  log,
  imagePlatform,
  local,
  quiet = false,
  recipe,
}: {
  app: string;
  values: Values;
  mode: DeployMode["mode"];
  buildArgs?: [string, string][];
  platform: PlatformConfig;
  session: DockerSession;
  log: Log;
  imagePlatform: string;
  local?: Context["local"];
  /** `--json`: docker's build log is held, and only a failure shows it. */
  quiet?: boolean;
  /** The image is a recipe's upstream image, pulled by digest. */
  recipe?: RecipeImage;
}): Promise<{ localTag: string; tag: string; id: string | null; source: SourceInfo & { tag: string } }> {
  if (recipe) return pullRecipeImage({ app, platform, session, log, imagePlatform, local, recipe });
  let source: Pick<SourceInfo, "revision" | "dirty"> | SourceInfo;
  let ref: string;
  const scratchTag = `offmenu-local/${app}:build-${process.pid}`;
  if (mode === "context") {
    // checkDeployOptions has made sure the mode's option is given: --context or --image.
    const context = existing(values.context!, "--context");
    source = await gitInfo(context);
    const dockerfile = values.dockerfile ? existing(values.dockerfile, "--dockerfile", { file: true }) : undefined;
    log(`build: ${context}${dockerfile ? ` with ${dockerfile}` : ""}${buildArgs.length ? `, build args ${buildArgs.map(([n]) => n).join(", ")}` : ""}`);
    await build(session, {
      context,
      dockerfile,
      tag: scratchTag,
      buildArgs,
      platform: imagePlatform,
      quiet: quiet || (local !== undefined && (values["quiet-build"] === true || values.verbose !== true)),
    });
    ref = scratchTag;
  } else {
    ref = values.image!;
    if (!(await imageExists(session, ref))) throw new UsageError(`--image ${ref}: no such local image`);
    source = { revision: null, dirty: null };
  }
  const id = (await session.docker(["image", "inspect", "--format", "{{.Id}}", ref])).stdout.trim();
  source = { ...source, contentHash: id };
  const tag = sourceTag(source);
  // Locally the tag is the push address: the local registry on 127.0.0.1 (the node reads the same registry as registry.offmenu.localhost).
  const localTag = local ? `${pushRepository(platform, app)}:${tag}` : `${platform.registry}/${app}:${tag}`;
  await session.docker(["tag", ref, localTag]);
  if (ref === scratchTag) await session.docker(["rmi", scratchTag], { allowFailure: true });
  return { localTag, tag, id: null, source: { ...source, tag } };
}

/**
 * A recipe's upstream image, pulled for one platform by the digest the recipe pins (never by tag;
 * Docker checks the index and the platform's image against their digests), then tagged by its image id, so what the
 * contract checks, the smoke test runs and the push sends is that one image: nothing is pulled again.
 */
async function pullRecipeImage({
  app,
  platform,
  session,
  log,
  imagePlatform,
  local,
  recipe,
}: {
  app: string;
  platform: PlatformConfig;
  session: DockerSession;
  log: Log;
  imagePlatform: string;
  local?: Context["local"];
  recipe: RecipeImage;
}): Promise<{ localTag: string; tag: string; id: string; source: SourceInfo & { tag: string } }> {
  if (!recipe.platforms.includes(imagePlatform))
    throw new UsageError(`recipe ${recipe.recipe} lists ${recipe.platforms.join(", ")}; this cluster runs ${imagePlatform}`, { code: "recipe_unsupported" });
  const ref = `${recipe.repository}@${recipe.digest}`;
  log(`pull: ${ref} for ${imagePlatform} (by digest; Docker checks the index and the image against their digests)`);
  await session.docker(["pull", "--quiet", "--platform", imagePlatform, ref]);
  const pulled = await inspectImage(session, ref);
  if (`${pulled.Os}/${pulled.Architecture}` !== imagePlatform)
    throw new Error(`docker pulled ${pulled.Os}/${pulled.Architecture} for ${ref}, not ${imagePlatform}`);
  const tag = recipeTag(recipe);
  const localTag = local ? `${pushRepository(platform, app)}:${tag}` : `${platform.registry}/${app}:${tag}`;
  await session.docker(["tag", pulled.Id, localTag]);
  return { localTag, tag, id: pulled.Id, source: { revision: null, dirty: null, contentHash: pulled.Id, tag } };
}

/** gs:// URL of an object in the static bucket. */
const staticUrl = (platform: PlatformConfig, object: string) => `gs://${platform.static.bucket}/${object}`;

/** The app's pointer, or null when there is none. Read-only. */
export async function readStaticPointer({ platform, gcloud }: Pick<Context, "platform" | "gcloud">, app: string) {
  let read;
  try {
    read = await gcloudStore(gcloud).get(platform.static.bucket, pointerObject(app));
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    if (/not found|No URLs matched|matched no objects|404/i.test(error.detail)) return null;
    throw new Error(`reading ${staticUrl(platform, pointerObject(app))} failed: ${error.detail.trim()}`, { cause: error });
  }
  return read ? readPointer(read.body.toString("utf8")) : null;
}

/** CHANGES STATE. Uploads `file` to `object`; createOnly: only if absent. Returns "uploaded" or "exists". */
export async function uploadStatic(
  { platform, gcloud }: Pick<Context, "platform" | "gcloud">,
  file: string,
  object: string,
  { contentType, createOnly = false, cacheControl }: { contentType: string; createOnly?: boolean; cacheControl?: string },
) {
  // With S3 the runner carries the store.
  const store = storeOf(gcloud);
  if (store) {
    try {
      const options = { contentType, ...(cacheControl ? { cacheControl } : {}) };
      await store.put(platform.static.bucket, object, readFileSync(file), createOnly ? { ...options, ifAbsent: true } : options);
      return "uploaded";
    } catch (error) {
      if (createOnly && error instanceof PreconditionFailed) return "exists";
      throw new Error(`uploading ${store.url(platform.static.bucket, object)} failed: ${error.message}`, { cause: error });
    }
  }
  const args = ["storage", "cp", file, staticUrl(platform, object), `--content-type=${contentType}`];
  if (createOnly) args.push("--if-generation-match=0");
  if (cacheControl) args.push(`--cache-control=${cacheControl}`);
  const result = await gcloud(args, { allowFailure: true });
  if (result.code === 0) return "uploaded";
  if (createOnly && /412|precondition/i.test(result.stderr)) return "exists";
  throw new Error(`uploading ${staticUrl(platform, object)} failed: ${result.stderr.trim()}`);
}

/**
 * Static apps: build, check, tar, then upload the tarball, a create-only
 * release-log entry and, last, the pointer. The pod's fetcher picks it up; nothing is published.
 */
async function deployStatic(app: string, manifest: NormalizedManifest, values: Values, mode: "dist" | "from", ctx: Context, log: Log) {
  const { platform, gcloud } = ctx;
  const started = Date.now();
  const dryRun = values["dry-run"];
  const result = setResult<DeployResult>(ctx.report, {
    app,
    profile: platform.profile,
    type: "static",
    kind: "web",
    mode,
    dryRun: Boolean(dryRun),
    digest: null,
    image: null,
    sourceRevision: null,
    sourceDirty: null,
    newRelease: false,
    publish: null,
    rollout: { waited: false, ok: null, seconds: null, runningImages: [] },
    url: appUrlLine(ctx, app),
    deployedAt: null,
  });
  log(
    `deploy ${app}: type static, from ${mode === "from" ? "--from (copy and build)" : "--dist"}; upload to ${staticUrl(platform, `${app}/`)}${dryRun ? ", DRY RUN (no upload)" : ""}`,
  );
  const me = await deployerOf(ctx);
  log(
    ctx.local
      ? `deployer: ${me}, which status and log show as "you" (recorded in the pointer; the local profile has no gcloud account)`
      : "deployer: your active gcloud account (recorded in the pointer; printed nowhere)",
  );
  const current = await readStaticPointer(ctx, app);
  log(`current pointer: ${current ? `${current.digest} (deployed ${current.deployedAt ?? "?"})` : "none"}`);
  const shape = await publishedImage(ctx, app);
  if (shape !== platform.static.image) {
    log(
      `warning: the published Deployment of ${app} is not the static pod shape yet (${shape ?? "none"}); the upload goes live once it is published (offmenu publish)`,
    );
  }

  const work = mkdtempSync(join(tmpdir(), "offmenu-deploy-"));
  try {
    const { siteDir, source, folder } = await buildSite({ values, mode, work, log, json: ctx.json });
    const { tarball, digest, bytes } = siteTarball(siteDir, folder.files);
    Object.assign(result, { digest: `sha256:${digest}`, sourceRevision: source.revision, sourceDirty: source.dirty });
    const pointer = makePointer({
      digest,
      deployedAt: new Date().toISOString(),
      deployer: me,
      revision: source.revision,
      dirty: source.dirty,
      contentHash: source.contentHash,
    });
    log(`tarball: ${bytes} bytes, sha256 ${digest}`);
    const record = makeLogRecord({
      app,
      kind: "static",
      digest: `sha256:${digest}`,
      revision: source.revision,
      time: pointer.deployedAt,
      deployer: me,
      source: "laptop",
    });
    const recordUrl = `gs://${platform.deployLog.bucket}/${logObjectName(record)}`;
    if (current?.digest === digest) log("note: the pointer already names this content; the deploy still adds a record");
    if (dryRun) {
      log(
        `dry run: would upload ${staticUrl(platform, releaseObject(app, digest))}, the deploy record ${recordUrl}, ${staticUrl(platform, releaseLogObject(app, pointer))} and then ${staticUrl(platform, pointerObject(app))}:`,
      );
      log(formatLogRecord({ ...record, deployer: "<your gcloud account>" }).trimEnd());
      log(JSON.stringify({ ...pointer, deployer: "<your gcloud account>" }, null, 2));
      log(`dry run: nothing uploaded (${Math.round((Date.now() - started) / 1000)} s)`);
      return 0;
    }

    // ---- From here on, state changes. Order matters: the pointer last. ----
    const tarFile = join(work, "site.tar.gz");
    const pointerFile = join(work, "current.json");
    writeFileSync(tarFile, tarball);
    writeFileSync(pointerFile, `${JSON.stringify(pointer, null, 2)}\n`);
    const put = await uploadStatic(ctx, tarFile, releaseObject(app, digest), { contentType: "application/gzip", createOnly: true });
    log(`release ${put === "exists" ? "already in the bucket (same content)" : "uploaded"}: ${staticUrl(platform, releaseObject(app, digest))}`);
    // The deploy record before anything the pod reads: no record, no deploy.
    log(`deploy record: ${await writeLogRecord(platform.deployLog.bucket, record, { gcloud })}`);
    await uploadStatic(ctx, pointerFile, releaseLogObject(app, pointer), { contentType: "application/json", createOnly: true });
    log(`release log: ${staticUrl(platform, releaseLogObject(app, pointer))}`);
    await uploadStatic(ctx, pointerFile, pointerObject(app), { contentType: "application/json", cacheControl: "no-store" });
    const pointedAt = Date.now();
    log(`pointer written ${new Date(pointedAt).toISOString()}: ${staticUrl(platform, pointerObject(app))}`);
    Object.assign(result, { newRelease: true, deployedAt: pointer.deployedAt });
    if (ctx.local && shape !== platform.static.image) {
      // Locally the deploy is the whole path: a pod that is not published yet is published now, as offmenu publish would.
      log("--- publish (the static pod is not published yet)");
      const published = await publishFromBucket({ ctx, appsDir: values.apps, values, log });
      result.publish = published.uploaded ? "uploaded" : "unchanged";
    }

    if (values["no-wait"]) {
      log(`not waiting (--no-wait). Check with: mise exec -- node cli/offmenu.ts status ${app}`);
      return 0;
    }
    log(`--- waiting for the pod to serve it (the fetcher polls every 30 s; limit ${values.timeout} s)`);
    const served = await waitForServed(ctx.cluster, app, digest, { timeoutMs: Number(values.timeout) * 1000, log });
    result.rollout = { waited: true, ok: served.ok, seconds: served.seconds, runningImages: [] };
    if (!served.ok) {
      const line = `not served after ${served.seconds} s. Look at: kubectl -n ${app} logs deploy/${app} -c fetch --tail 20`;
      log(line);
      ctx.report.failure = { code: "not_served", message: line };
      return 1;
    }
    log(`live ${Math.round((Date.now() - pointedAt) / 1000)} s after the pointer was written; total ${Math.round((Date.now() - started) / 1000)} s`);
    log(`url: ${appUrlLine(ctx, app)}`);
    return 0;
  } finally {
    if (!values["keep-work"]) rmSync(work, { recursive: true, force: true });
  }
}

/**
 * `offmenu deploy`. With `recipe`, the image is the recipe's upstream image: pulled
 * by digest instead of built or taken from --image, screened with the recipe's allowed paths and size limit, smoke-tested
 * unless the recipe says not to, and recorded as a recipe (the release record's meta.source, the deploy log's source).
 */
export async function deploy(app: string, values: Values, ctx: Context, log: Log, recipe?: RecipeImage) {
  const { platform, gcloud } = ctx;
  const bucket = platform.manifests.bucket;
  const started = Date.now();
  const dryRun = values["dry-run"];
  const apps = loadApps(values.apps, platform);
  // checkDeployOptions below refuses an app without a manifest (UsageError).
  const manifest = apps.get(app) as NormalizedManifest;
  const options = recipe ? { apps: values.apps, image: `${recipe.repository}@${recipe.digest}`, "allow-path": recipe.allowPaths } : values;
  const { mode, buildArgs, allowPaths } = checkDeployOptions(app, manifest, options);
  if (manifest.type === "static") return deployStatic(app, manifest, values, mode as "dist" | "from", ctx, log);
  const result = setResult<DeployResult>(ctx.report, {
    app,
    profile: platform.profile,
    type: "container",
    kind: manifest.kind,
    mode,
    dryRun: Boolean(dryRun),
    digest: null,
    image: null,
    sourceRevision: null,
    sourceDirty: null,
    newRelease: false,
    publish: null,
    rollout: { waited: false, ok: null, seconds: null, runningImages: [] },
    url: manifest.kind === "web" ? appUrlLine(ctx, app) : null,
    deployedAt: null,
  });
  log(
    `deploy ${app}: type ${manifest.type}, from ${mode === "from" ? "--from (copy and build)" : `--${mode}`}${dryRun ? ", DRY RUN (no push, no upload)" : ""}`,
  );
  // The local profile has no manifest repository for the manifests to be out of step with.
  if (!ctx.local) await checkCommitted(values.apps, values, log);

  const me = await deployerOf(ctx);
  log(
    ctx.local
      ? `deployer: ${me}, which status and log show as "you" (recorded in the release; the local profile has no gcloud account)`
      : "deployer: your active gcloud account (recorded in the release; printed nowhere)",
  );
  // The record as the bucket holds it, unchecked: shown, put back as it was, and checked by previousImageOf.
  const current = (await readRelease(bucket, app, { gcloud })) as { record: ReleaseRecord | null; generation: string };
  log(`current release: ${current.record ? `${current.record.image} (generation ${current.generation})` : "none"}`);

  const work = mkdtempSync(join(tmpdir(), "offmenu-deploy-"));
  const session = await openDocker({ log, registry: sessionRegistry(ctx) });
  // The local profile builds for its node, which may not be amd64, and keeps no image tag on this laptop after the push.
  const imagePlatform = ctx.local ? `linux/${await readNodeArchitecture(ctx.cluster)}` : PLATFORM;
  let localTag: string | null = null;
  const cleanup = () => {
    session.close();
    if (!values["keep-work"]) rmSync(work, { recursive: true, force: true });
  };
  // SIGTERM removes the session's temporary Docker config too (exit 128 + 15).
  const onSignal = (signal: NodeJS.Signals) => {
    cleanup();
    process.exit(signal === "SIGTERM" ? 143 : 130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const image = await obtainContainer({ app, values, mode, buildArgs, platform, session, log, imagePlatform, local: ctx.local, quiet: ctx.json, recipe });
    localTag = ctx.local ? image.localTag : null;
    Object.assign(result, { sourceRevision: image.source.revision, sourceDirty: image.source.dirty });
    log(`image: ${image.localTag}`);

    const checked = await checkImage(session, image.localTag, { type: manifest.type, allowPaths, platform: imagePlatform, sizeLimit: recipe?.sizeLimitBytes });
    log(`contract: ${imagePlatform}, ${checked.size} bytes, USER ${checked.user || "(unset)"}, ${checked.files} paths screened, no secret-looking files`);
    for (const warning of checked.warnings) log(`warning: ${warning}`);
    if (image.id !== null && checked.id !== image.id) throw new Error(`${image.localTag} is no longer the image pulled (${image.id}); nothing pushed`);
    if (values["skip-smoke-test"]) log("warning: --skip-smoke-test: the image was NOT run locally before the push");
    else if (recipe && !recipe.smokeTest) log(`warning: recipe ${recipe.recipe} sets image.smokeTest: false: the image was NOT run locally before the push`);
    else {
      // The app's own command and plain env; its services, secrets and release step are not
      // reproduced here (an app that needs them before it listens uses --skip-smoke-test).
      if (manifest.services || manifest.secrets || manifest.release) log("note: the smoke test runs the image alone: no services, secrets or release step");
      await smokeTest(session, image.localTag, {
        type: manifest.type,
        kind: manifest.kind,
        port: manifest.port,
        command: manifest.command ?? null,
        env: manifest.env ?? {},
        log,
        platform: imagePlatform,
      });
    }

    // Generate everything with the new release before anything leaves the laptop. The registry
    // digest exists only after the push, so this check stands the local image id in for it.
    const previousImage = previousImageOf(app, current.record, platform);
    const recipeSource = recipe
      ? {
          kind: "recipe" as const,
          recipe: recipe.recipe,
          version: recipe.version,
          upstream: `${recipe.repository}@${recipe.digest}`,
          platform: imagePlatform,
          tag: image.tag,
        }
      : null;
    const releaseOf = (digest: string) =>
      makeRelease({
        app,
        registry: platform.registry,
        digest,
        deployedAt: new Date().toISOString(),
        deployer: me,
        source: recipeSource ?? image.source,
        previousImage,
        platform,
      });
    const provisional = releaseOf(checked.id);
    log("--- publish check (a rehearsal: nothing is uploaded until after the push; the real publish is below)");
    // publish() ends its dry run with "dry run: nothing uploaded"; here the real publish follows, so the line says so.
    const rehearsal: Log = (line) => log(line === "dry run: nothing uploaded" ? "check done: nothing uploaded yet" : line);
    try {
      await publishFromBucket({ ctx, appsDir: values.apps, values, log: rehearsal, dryRun: true, overlay: { [app]: provisional } });
    } catch (error) {
      if (!(error instanceof PublishError) || !values["no-publish"]) throw error;
      log(`warning: a publish now would be refused (--no-publish, so continuing): ${error.message}`);
    }

    if (dryRun) {
      log("--- release record that would be written (image digest = local image id until the push)");
      log(formatRecord({ ...provisional, meta: { ...provisional.meta, deployer: "<your gcloud account>" } }).trimEnd());
      log(
        `dry run: would push ${image.localTag} to ${platform.registry}/${app}, write ${releaseUrl(bucket, app)}` +
          ` (if its generation is still ${current.generation}), create a deploy record in gs://${platform.deployLog.bucket}/${app}/,` +
          ` ${values["no-publish"] ? "not publish (--no-publish)" : "publish, and wait for the rollout"}.`,
      );
      log(`dry run: nothing pushed, nothing uploaded (${Math.round((Date.now() - started) / 1000)} s)`);
      return 0;
    }

    // ---- From here on, state changes. ----
    log("--- push");
    if (image.id !== null) {
      const now = (await session.docker(["image", "inspect", "--format", "{{.Id}}", image.localTag])).stdout.trim();
      if (now !== image.id) throw new Error(`${image.localTag} is no longer the image checked (${image.id}); nothing pushed`);
    }
    // A pulled index keeps its other platforms in containerd's store: the push names the one that was checked.
    const pushOptions = recipe ? { platform: imagePlatform } : {};
    // The registry provider signs in (the local registry takes no sign-in) and reads the digest back.
    await session.login(platform.registry.split("/")[0]);
    const pushedDigest = await push(session, image.localTag, pushOptions);
    const digest = await pushedRegistryDigest(ctx, `${platform.registry}/${app}:${image.tag}`, image.localTag);
    if (pushedDigest && pushedDigest !== digest) throw new Error(`docker pushed ${pushedDigest} but the registry reports ${digest}`);
    log(`pushed: ${platform.registry}/${app}@${digest} (confirmed in the registry)`);
    Object.assign(result, { digest, image: `${platform.registry}/${app}@${digest}` });

    // Local only: the same image as the current release is no new release (a second `offmenu up` redeploys the portal).
    // A recipe's release is the same only if it also names the same recipe version and upstream image.
    const sameSource = !recipeSource || JSON.stringify((current.record as LaptopRelease | null)?.meta?.source) === JSON.stringify(recipeSource);
    const unchanged = ctx.local !== undefined && current.record?.image === `${platform.registry}/${app}@${digest}` && sameSource;
    const record = unchanged ? (current.record as ReleaseRecord) : releaseOf(digest);
    result.newRelease = !unchanged;
    result.deployedAt = (record as LaptopRelease).meta?.deployedAt ?? null;
    let restore = async (_failed: string, _after: string) => {};
    if (unchanged) log("the current release already names this image: no new release record and no deploy record are written");
    else {
      let generation;
      try {
        generation = await writeRelease(bucket, app, record, current.generation, { gcloud });
      } catch (error) {
        if (error instanceof ReleaseConflict) {
          throw new Error(`another deploy of ${app} wrote its release first (${error.message}). Nothing published; run offmenu status ${app} and deploy again`);
        }
        throw error;
      }
      log(`release written ${(record as LaptopRelease).meta.deployedAt}: ${releaseUrl(bucket, app)} (generation ${generation})`);
      restore = async (failed: string, after: string) => {
        try {
          await restoreRelease(bucket, app, current.record, generation, { gcloud });
          log(`${failed}; the release record is restored to ${current.record ? current.record.image : "none"}. ${after}`);
        } catch (restoreError) {
          log(`${failed}, and restoring the release record failed: ${restoreError.message}`);
        }
      };
      // The deploy record before the publish: if it cannot be written, the release is put back and
      // nothing is published, so every live release has a record.
      try {
        const logged = makeLogRecord({
          app,
          kind: "container",
          digest,
          // A recipe's record names the upstream image's digest as its revision (64 hex).
          revision: recipe ? recipe.digest.slice("sha256:".length) : image.source.revision,
          time: (record as LaptopRelease).meta.deployedAt,
          deployer: me,
          source: recipe ? "recipe" : "laptop",
        });
        log(`deploy record: ${await writeLogRecord(platform.deployLog.bucket, logged, { gcloud })}`);
      } catch (error) {
        await restore("the deploy record was not written", "Nothing published.");
        throw error;
      }
    }

    if (values["no-publish"]) {
      log("not published (--no-publish): the release is recorded and goes live with the next publish (offmenu publish)");
      result.publish = "skipped";
      return 0;
    }

    log("--- publish");
    let published;
    try {
      published = await publishFromBucket({ ctx, appsDir: values.apps, values, log, expect: { app, record } });
    } catch (error) {
      if (error instanceof PublishError && !error.uploaded) await restore("publish failed before uploading anything", "Nothing changed in the cluster.");
      throw error;
    }
    if (!published.uploaded) log("the published state already matched (the same image was live)");
    result.publish = published.uploaded ? "uploaded" : "unchanged";

    if (values["no-wait"]) {
      log(`not waiting (--no-wait). Check with: mise exec -- node cli/offmenu.ts status ${app}`);
      return 0;
    }
    log(`--- rollout (${ctx.local ? "Flux was asked to read the bucket now" : "Flux reads the bucket every minute"}; limit ${values.timeout} s)`);
    const rollout = await waitForRollout(ctx.cluster, app, record.image, { timeoutMs: Number(values.timeout) * 1000, log });
    result.rollout = { waited: true, ok: rollout.ok, seconds: rollout.seconds, runningImages: [] };
    if (!rollout.ok) {
      const line = `not rolled out after ${rollout.seconds} s. Look at: kubectl -n ${app} describe deploy ${app}; kubectl -n flux-system get kustomization ${kustomizationOf(ctx.platform, app)}`;
      log(line);
      ctx.report.failure = { code: "rollout_failed", message: line };
      return 1;
    }
    const digests = await runningDigests(ctx.cluster, app);
    result.rollout.runningImages = digests;
    log(`rolled out in ${rollout.seconds} s; running pod image ${digests.join(", ") || "(unknown)"}`);
    log(`total ${Math.round((Date.now() - started) / 1000)} s`);
    if (manifest.kind === "web") log(`url: ${appUrlLine(ctx, app)}`);
    return 0;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (localTag) await session.docker(["image", "rm", localTag], { allowFailure: true }).catch(() => {});
    cleanup();
  }
}

// ---------------------------------------------------------------------------------------------
// previews

/** the previews Terraform input for previews (preview-apps.auto.tfvars.json), or null before it exists. */
const previewTfvars = (): PreviewTfvars | null => readTfvars(PREVIEW_TFVARS) as PreviewTfvars | null;

/**
 * `offmenu deploy <app> --preview <n>`: the same content options as deploy. Refuses before anything is built: the
 * parent (checkPreviewParent), the number, a slot (chooseSlot), in the cloud profile a static slot's grant. Then builds,
 * checks and pushes (container) or uploads to the slot folder (static), writes the record (create-only, or at the
 * generation read), a deploy record (source preview) and publishes; waits for the rollout or the fetch.
 */
async function deployPreview(app: string, values: Values, ctx: Context, log: Log) {
  const { platform, gcloud } = ctx;
  const bucket = platform.manifests.bucket;
  const started = Date.now();
  const apps = loadApps(values.apps, platform);
  const manifest = checkPreviewParent(app, apps.get(app), values.apps);
  const { mode, buildArgs, allowPaths } = checkDeployOptions(app, manifest, values);
  const number = previewNumber(values.preview);
  const tfvars = previewTfvars();
  checkPreviewsPrepared(platform);
  const dryRun = Boolean(values["dry-run"]);
  const store = gcloudStore(gcloud);
  let read = await readPreviewRecords(bucket, { gcloud, config: platform });
  for (const problem of [...read.problems, ...(read.claims?.problems ?? [])]) log(`warning: ${problem}`);
  let claims = read.claims?.claims ?? [];
  let { slot, created, current } = chooseSlot(app, number, read.records, claims, read.created);
  let folder = previewName(app, slot);
  checkSlotGranted(platform.profile, manifest.type, folder, tfvars);
  if (!ctx.local) await checkCommitted(values.apps, values, log);
  // After every refusal: stale slot claims removed by the server's clock and
  // records without a claim adopted; the slot is chosen again from what is left. A dry run says what it would do.
  read = await settleClaims(ctx, read, log, dryRun);
  claims = read.claims?.claims ?? [];
  ({ slot, created, current } = chooseSlot(app, number, read.records, claims, read.created));
  folder = previewName(app, slot);
  checkSlotGranted(platform.profile, manifest.type, folder, tfvars);
  if (!created) {
    // An update goes on only while its record holds the slot; it writes nothing otherwise.
    const mine = previewKey(app, number);
    const holder = slotHolders(app, read.records, claims, read.created).get(slot);
    const claim = claims.find((c) => c.app === app && c.slot === slot);
    const held = dryRun
      ? claim
        ? claim.record === mine || { taken: claim.record ?? "a claim that cannot be read" }
        : holder === mine || { taken: holder ?? "nobody" }
      : await holdForUpdate({ store, bucket, app, slot, number, holder });
    if (typeof held === "object") {
      const line = `slot ${folder} is held by ${held.taken}, not by preview ${number}: nothing is written. Delete this preview (offmenu preview delete ${app} ${number}) and deploy again`;
      log(line);
      ctx.report.failure = { code: "preview_slot_taken", message: line };
      return 1;
    }
    if (held === "adopted") log(`adopted ${mine}: slot ${folder} now has its claim`);
  }
  const host = previewHost(app, number, platform);
  const url = siteUrl(platform, host, platform.profile === "local" ? "/" : "");
  const key = previewKey(app, number);
  const result = setResult<DeployResult>(ctx.report, {
    app,
    profile: platform.profile,
    type: manifest.type,
    kind: "web",
    mode,
    dryRun,
    digest: null,
    image: null,
    sourceRevision: null,
    sourceDirty: null,
    newRelease: false,
    publish: null,
    rollout: { waited: false, ok: null, seconds: null, runningImages: [] },
    url,
    deployedAt: null,
    preview: {
      number,
      slot,
      namespace: folder,
      host,
      created,
      expiresAt: expiresAt({ updatedAt: new Date().toISOString() }),
      idleMinutes: PREVIEW.idleMinutes,
    },
  });
  log(
    `deploy ${app} --preview ${number}: ${created ? "a new preview" : "an update of the live preview"} in slot ${folder}, at ${url}${dryRun ? ", DRY RUN" : ""}`,
  );
  log(
    `the preview has ${app}'s access, empty data and no backup; it sleeps after ${PREVIEW.idleMinutes} idle minutes and expires ${PREVIEW.expiryDays} days after its last deploy`,
  );
  const me = await deployerOf(ctx);
  const work = mkdtempSync(join(tmpdir(), "offmenu-preview-"));
  let session: DockerSession | null = null;
  let localTag: string | null = null;
  try {
    let record: PreviewRecord;
    let upload: () => Promise<void> = async () => {};
    let digest: string;
    let revision: string | null;
    let dirty: boolean | null;
    if (manifest.type === "static") {
      const { siteDir, source, folder: checked } = await buildSite({ values, mode: mode as "dist" | "from", work, log, json: ctx.json });
      const tar = siteTarball(siteDir, checked.files);
      digest = `sha256:${tar.digest}`;
      ({ revision, dirty } = source);
      log(`tarball: ${tar.bytes} bytes, ${digest}`);
      record = previewRecord({
        app,
        number,
        slot,
        kind: "static",
        image: null,
        site: digest,
        now: new Date().toISOString(),
        deployer: me,
        revision,
        dirty,
        current,
      });
      upload = async () => {
        const tarFile = join(work, "site.tar.gz");
        const pointerFile = join(work, "current.json");
        writeFileSync(tarFile, tar.tarball);
        const pointer = makePointer({ digest: tar.digest, deployedAt: record.updatedAt, deployer: me, revision, dirty, contentHash: source.contentHash });
        writeFileSync(pointerFile, `${JSON.stringify(pointer, null, 2)}\n`);
        const put = await uploadStatic(ctx, tarFile, releaseObject(folder, tar.digest), { contentType: "application/gzip", createOnly: true });
        log(`site ${put === "exists" ? "already in the bucket" : "uploaded"}: ${staticUrl(platform, releaseObject(folder, tar.digest))}`);
        await uploadStatic(ctx, pointerFile, pointerObject(folder), { contentType: "application/json", cacheControl: "no-store" });
        log(`pointer written: ${staticUrl(platform, pointerObject(folder))}`);
      };
    } else {
      session = await openDocker({ log, registry: sessionRegistry(ctx) });
      const imagePlatform = ctx.local ? `linux/${await readNodeArchitecture(ctx.cluster)}` : PLATFORM;
      const image = await obtainContainer({ app: folder, values, mode, buildArgs, platform, session, log, imagePlatform, local: ctx.local, quiet: ctx.json });
      localTag = ctx.local ? image.localTag : null;
      ({ revision, dirty } = image.source);
      const checked = await checkImage(session, image.localTag, { type: manifest.type, allowPaths, platform: imagePlatform });
      log(`contract: ${imagePlatform}, ${checked.size} bytes, USER ${checked.user || "(unset)"}, ${checked.files} paths screened, no secret-looking files`);
      for (const warning of checked.warnings) log(`warning: ${warning}`);
      if (values["skip-smoke-test"]) log("warning: --skip-smoke-test: the image was NOT run locally before the push");
      else
        await smokeTest(session, image.localTag, {
          type: manifest.type,
          kind: manifest.kind,
          port: manifest.port,
          command: manifest.command ?? null,
          env: manifest.env ?? {},
          log,
          platform: imagePlatform,
        });
      digest = checked.id;
      record = previewRecord({
        app,
        number,
        slot,
        kind: "container",
        image: `${platform.registry}/${folder}@${checked.id}`,
        site: null,
        now: new Date().toISOString(),
        deployer: me,
        revision,
        dirty,
        current,
      });
      const tag = image.tag;
      const sessionNow = session;
      upload = async () => {
        await sessionNow.login(platform.registry.split("/")[0]);
        const pushed = await push(sessionNow, image.localTag);
        digest = await pushedRegistryDigest(ctx, `${platform.registry}/${folder}:${tag}`, image.localTag);
        if (pushed && pushed !== digest) throw new Error(`docker pushed ${pushed} but the registry reports ${digest}`);
        log(`pushed: ${platform.registry}/${folder}@${digest} (confirmed in the registry)`);
        record = { ...record, image: `${platform.registry}/${folder}@${digest}` };
      };
    }
    Object.assign(result, { sourceRevision: revision, sourceDirty: dirty });
    log("--- publish check (a rehearsal with the record laid over the bucket's; nothing is uploaded yet)");
    const rehearsal: Log = (line) => log(line === "dry run: nothing uploaded" ? "check done: nothing uploaded yet" : line);
    await publishFromBucket({ ctx, appsDir: values.apps, values, log: rehearsal, dryRun: true, previewOverlay: { [key]: record } });
    if (dryRun) {
      log(
        `dry run: would ${manifest.type === "static" ? `upload the site to ${staticUrl(platform, `${folder}/`)}` : `push ${platform.registry}/${folder}`}, write ${previewObject(app, number)}, a deploy record, and publish`,
      );
      return 0;
    }
    // ---- From here on, state changes. ----
    // A new preview claims its slot (create-only) before anything goes into it, writes
    // its record after a container's push, and confirms the claim before a static site goes into the slot folder. An
    // update already holds its slot (above) and writes its record at the generation read.
    const write = (generation: string) => writePreviewRecord(bucket, record, generation, { gcloud, config: platform });
    // The new record's generation, as its create-only write answered it (gcloud's "Created:" line):
    // a back-out turns exactly what this run wrote into a tombstone, never a later write.
    let written: string | null = null;
    if (created) {
      const outcome = await claimNew({
        store,
        bucket,
        app,
        slot,
        number,
        ...(manifest.type === "static" ? {} : { push: upload }),
        writeRecord: async () => {
          const answered = await writePreviewRecord(bucket, record, "0", { gcloud, config: platform, answerRevision: true });
          if (answered) return (written = answered);
          // Written, but gcloud printed no "Created:" line: claimNew reads the revision and keeps it only when it holds
          // exactly these bytes, and keeps the claim either way.
          return { unanswered: recordBytes(record) };
        },
      });
      if (outcome.held) written = outcome.written;
      if (!outcome.held) {
        const line =
          outcome.record === "tombstoned"
            ? `${outcome.why}. Nothing of this preview is published; deploy again with another number (preview ${number} is free once its tombstone is cleaned up: offmenu preview list ${app})`
            : outcome.code === "deadline"
              ? `${outcome.why}. Nothing of this preview is published and its slot is released; run the deploy again (a faster network or a smaller image helps)`
              : `${outcome.why}; nothing of this preview is published. Deploy again: it takes another slot`;
        log(line);
        ctx.report.failure = { code: outcome.code === "deadline" ? "preview_deadline_passed" : "preview_slot_taken", message: line };
        return 1;
      }
      if (manifest.type === "static") await upload();
    } else {
      const writeUpdate = async () => {
        try {
          await write(read.generations[key]);
        } catch (error) {
          // Another write of this record since it was read: read again and try once more, only while it is still live
          // in this slot.
          const again = await readPreviewRecords(bucket, { gcloud, config: platform });
          const now = again.records[key];
          if (!now || now.deletedAt !== null || now.slot !== slot)
            throw new Error(`preview ${number} changed while deploying (${error.message}); deploy again`, { cause: error });
          record = { ...record, meta: { ...record.meta, createdAt: now.meta.createdAt } };
          await write(again.generations[key]);
        }
      };
      if (manifest.type === "static") {
        await writeUpdate();
        await upload();
      } else {
        await upload();
        await writeUpdate();
      }
    }
    Object.assign(result, { digest: manifest.type === "static" ? record.site : digest, image: record.image });
    log(`preview record written: gs://${bucket}/${previewObject(app, number)}`);
    Object.assign(result, { newRelease: false, deployedAt: record.updatedAt });
    result.preview!.expiresAt = expiresAt(record);
    const logged = makeLogRecord({
      app,
      kind: manifest.type,
      digest: manifest.type === "static" ? record.site! : digest,
      revision,
      time: record.updatedAt,
      deployer: me,
      source: "preview",
      preview: number,
    });
    log(`deploy record: ${await writeLogRecord(platform.deployLog.bucket, logged, { gcloud })}`);
    log("--- publish");
    let published;
    try {
      published = await publishFromBucket({ ctx, appsDir: values.apps, values, log });
    } catch (error) {
      if (error instanceof PublishError && !error.uploaded) {
        const now = await readPreviewRecords(bucket, { gcloud, config: platform });
        if (current) await writePreviewRecord(bucket, current, now.generations[key], { gcloud, config: platform });
        else {
          // The new record becomes a tombstone at the generation this run wrote: a record
          // that may have been published is never deleted on a back-out. Its claim stays with it until the
          // usual clean-up deletes the tombstone.
          if (written) await retireOwnRecord(store, bucket, app, number, written);
        }
        log(
          `publish failed before uploading anything; the preview record is ${current ? "put back to the previous one" : "now a tombstone that the usual clean-up removes"}`,
        );
      }
      throw error;
    }
    result.publish = published.uploaded ? "uploaded" : "unchanged";
    if (values["no-wait"]) {
      log(`not waiting (--no-wait). Check with: offmenu preview list ${app}`);
      log(`url: ${url}`);
      return 0;
    }
    const timeoutMs = Number(values.timeout) * 1000;
    if (manifest.type === "static") {
      log(`--- waiting for the preview's pod to serve it (limit ${values.timeout} s)`);
      const served = await waitForServed(ctx.cluster, folder, record.site!.slice("sha256:".length), { timeoutMs, log });
      result.rollout = { waited: true, ok: served.ok, seconds: served.seconds, runningImages: [] };
      if (!served.ok) {
        const line = `not served after ${served.seconds} s. Look at: kubectl -n ${folder} logs deploy/${folder} -c fetch --tail 20`;
        log(line);
        ctx.report.failure = { code: "not_served", message: line };
        return 1;
      }
    } else {
      log(`--- rollout of ${folder} (limit ${values.timeout} s)`);
      const rollout = await waitForRollout(ctx.cluster, folder, record.image!, { timeoutMs, log });
      result.rollout = { waited: true, ok: rollout.ok, seconds: rollout.seconds, runningImages: rollout.ok ? await runningDigests(ctx.cluster, folder) : [] };
      if (!rollout.ok) {
        const line = `not rolled out after ${rollout.seconds} s. Look at: kubectl -n ${folder} describe deploy ${folder}`;
        log(line);
        ctx.report.failure = { code: "rollout_failed", message: line };
        return 1;
      }
    }
    log(`total ${Math.round((Date.now() - started) / 1000)} s`);
    log(`url: ${url}`);
    return 0;
  } finally {
    if (localTag && session) await session.docker(["image", "rm", localTag], { allowFailure: true }).catch(() => {});
    session?.close();
    if (!values["keep-work"]) rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Step 1 of every run that writes slot claims, with previews on (`read.claims` is
 * there): removes stale claims by the server's clock and adopts each live record whose slot has no claim; reads again
 * when either wrote or an adoption was refused. A dry run says what it would do and writes nothing. With previews off
 * it does nothing.
 */
async function settleClaims(ctx: Context, read: PreviewsRead, log: Log, dryRun: boolean): Promise<PreviewsRead> {
  const { platform, gcloud } = ctx;
  const bucket = platform.manifests.bucket;
  const store = gcloudStore(gcloud);
  let current = read;
  if (dryRun) {
    // No clock object, no write: what adoption would do, from the claims as they are.
    if (current.claims) {
      for (const line of (await adopt(store, bucket, current.records, current.created ?? {}, current.claims, { dryRun })).lines) log(line);
      log("dry run: stale slot claims are not removed in a dry run, so the real run may find another slot free");
    }
    return current;
  }
  for (let attempt = 1; current.claims && attempt <= 3; attempt += 1) {
    let stale: Awaited<ReturnType<typeof cleanStale>>;
    let adopted: Awaited<ReturnType<typeof adopt>>;
    try {
      const existing = current.objects.map((o) => previewKey(o.app, o.number));
      stale = await cleanStale(store, bucket, current.claims, existing, await serverNow(store, bucket));
      adopted = await adopt(store, bucket, current.records, current.created ?? {}, stale.read);
    } catch (error) {
      // A person with read-only rights still gets the answer: the clean-up's writes were refused.
      if (!(error instanceof StoreError)) throw error;
      log(`slot claim clean-up skipped: ${error.message.split("\n")[0].slice(0, 200)}`);
      return current;
    }
    for (const line of [...stale.lines, ...adopted.lines]) log(line);
    const wrote = stale.lines.some((l) => l.startsWith("removed ")) || adopted.adopted.length > 0;
    if (!wrote && !adopted.refused) return { ...current, claims: stale.read };
    current = await readPreviewRecords(bucket, { gcloud, config: platform });
  }
  return current;
}

/**
 * `offmenu preview list [<app>]`: every preview record, its state and address; with cluster access, awake or asleep.
 * With previews on it also writes, as every run that writes claims: it removes stale slot claims
 * (by the server's clock) and adopts records without one. No read-only caller runs it (the MCP server and
 * the portal never do).
 */
async function previewList(app: string | undefined, values: Values, ctx: Context, log: Log) {
  const { platform, gcloud } = ctx;
  const apps = loadApps(values.apps, platform);
  if (app !== undefined && !apps.has(app)) throw new UsageError(`unknown app ${app}: no valid ${app}.yaml in ${values.apps}`, { code: "unknown_app" });
  const read = await settleClaims(ctx, await readPreviewRecords(platform.manifests.bucket, { gcloud, config: platform }), log, false);
  const decision = decidePreviews(
    {
      records: read.records,
      claims: read.claims?.claims ?? [],
      created: read.created,
      manifests: [...apps.values()],
      published: null,
      content: null,
      images: null,
      problems: read.problems,
    },
    Date.now(),
  );
  const me = await deployerOf(ctx).catch(() => null);
  const entries: PreviewEntry[] = [];
  for (const status of decision.previews.filter((p) => app === undefined || p.app === app)) {
    const r = read.records[status.key];
    const source = r.meta.source;
    const state = status.state === "live" ? await readDeployment(ctx.cluster, status.folder) : null;
    entries.push({
      app: status.app,
      number: status.number,
      slot: status.slot,
      namespace: status.folder,
      state: status.state,
      url: siteUrl(platform, previewHost(status.app, status.number, platform), platform.profile === "local" ? "/" : ""),
      kind: status.kind,
      updatedAt: status.updatedAt,
      expiresAt: status.expiresAt,
      deletedAt: status.deletedAt,
      prunedAt: status.prunedAt,
      freeFrom: status.freeFrom,
      reason: status.reason,
      source:
        source.kind === "laptop"
          ? { kind: "laptop", you: me !== null && source.deployer === me }
          : { kind: "github", repositoryId: source.repositoryId, pullRequest: source.pullRequest, sha: source.sha.slice(0, 12) },
      awake: state && state.found ? state.replicas > 0 : null,
    });
  }
  setResult<PreviewListResult>(ctx.report, { previews: entries, unreadable: read.problems });
  if (!entries.length) log(`no previews${app ? ` of ${app}` : ""}`);
  for (const e of entries) {
    const who =
      e.source.kind === "laptop"
        ? `laptop ${e.source.you ? "you" : "another account"}`
        : `github ${e.source.repositoryId} #${e.source.pullRequest} ${e.source.sha}`;
    log(
      `${e.app} ${e.number}: ${e.state}, slot ${e.namespace}, ${e.url}, ${e.kind}, updated ${e.updatedAt}, ` +
        (e.state === "live"
          ? `expires ${e.expiresAt}${e.awake === null ? "" : e.awake ? ", awake" : ", asleep"}`
          : `${e.reason}, slot free from ${e.freeFrom ?? "after the next publish"} (to clear it now: offmenu preview delete ${e.app} ${e.number})`) +
        `, ${who}`,
    );
  }
  for (const line of read.problems) log(`unreadable: ${line}`);
  return 0;
}

/**
 * `offmenu preview delete <app> <n>`: tombstone, publish, wait until the namespace is gone, delete the
 * slot's static content and image, then the record. The record goes at once when the namespace was seen gone (a wait of 60
 * minutes stands in for that check where the cluster cannot be seen); otherwise it stays until its slot
 * is free and the reaper deletes it.
 */
async function previewDelete(app: string, number: number, values: Values, ctx: Context, log: Log) {
  const { platform, gcloud } = ctx;
  const bucket = platform.manifests.bucket;
  const apps = loadApps(values.apps, platform);
  if (!apps.has(app)) throw new UsageError(`unknown app ${app}: no valid ${app}.yaml in ${values.apps}`, { code: "unknown_app" });
  const key = previewKey(app, number);
  let read = await readPreviewRecords(bucket, { gcloud, config: platform });
  const record = read.records[key];
  if (!record) throw new UsageError(`${app} has no preview ${number} (offmenu preview list ${app})`, { code: "preview_not_found" });
  if (!ctx.local) await checkCommitted(values.apps, values, log);
  // Stale slot claims removed and records without one adopted, as every run that writes claims.
  read = await settleClaims(ctx, read, log, false);
  const folder = previewName(app, record.slot);
  const result = setResult<PreviewDeleteResult>(ctx.report, {
    app,
    number,
    slot: record.slot,
    namespace: folder,
    steps: { tombstone: false, published: false, namespaceGone: null, content: "none", image: "none", record: "kept" },
  });
  if (record.deletedAt === null) {
    await writePreviewRecord(bucket, tombstoneOf(record, "deleted", Date.now()), read.generations[key], { gcloud, config: platform });
    log(`tombstone written: ${previewObject(app, number)} (reason deleted)`);
  } else log(`${key} is already being removed (${record.meta.reason}, since ${record.deletedAt})`);
  result.steps.tombstone = true;
  log("--- publish (the preview's folder leaves the published objects; Flux prunes its namespace)");
  await publishFromBucket({ ctx, appsDir: values.apps, values, log });
  result.steps.published = true;
  if (values["no-wait"]) log(`not waiting (--no-wait): the reaper finishes it (node reaper/act.ts --apps ${values.apps} --previews --apply)`);
  else {
    const gone = await waitForNamespaceGone(ctx.cluster, folder, { timeoutMs: Number(values.timeout) * 1000, log });
    result.steps.namespaceGone = gone.ok;
    log(gone.ok ? `namespace ${folder} is gone (${gone.seconds} s)` : `namespace ${folder} is still there after ${gone.seconds} s`);
  }
  const image = registryToolsOf(ctx);
  // The slot's content and image package go only when nothing else can need them (
  // generator/slots.ts slotContentRule): not while the slot's claim names another record, existing or not yet (a deploy
  // in progress pushes into the package before its record), nor while another record is on the slot; checked again
  // just before the delete.
  read = await readPreviewRecords(bucket, { gcloud, config: platform });
  let rule = read.records[key] ? slotContentRule(key, read.records, read.claims?.claims ?? [], read.created) : "leave";
  let why =
    rule === "leave"
      ? read.records[key]
        ? `another record keeps slot ${folder} (${read.claims?.claims.find((c) => c.app === app && c.slot === record.slot)?.record ?? slotHolders(app, read.records, [], read.created).get(record.slot)})`
        : `${key} is gone: another run removed it`
      : `the claim of slot ${folder} names a deploy in progress, or another record is on the slot`;
  if (rule === "delete") {
    const busy = await slotContentClear(gcloudStore(gcloud), bucket, app, record.slot, number, { claims: Boolean(read.claims) });
    if (busy) [rule, why] = ["wait", busy];
  }
  if (rule !== "delete") {
    result.steps.content = "kept";
    result.steps.image = "kept";
    log(`static content and image of ${folder} kept: ${why}`);
  } else {
    const objects = await deleteSlotContent(platform, folder, gcloud);
    result.steps.content = objects ? "deleted" : "none";
    log(`static content of ${folder}/: ${objects} object(s) deleted`);
    result.steps.image =
      record.kind === "container"
        ? await deleteSlotImage(platform, folder, image, slotDigests([record, ...Object.values(read.records)], folder, platform))
        : "none";
    log(`image ${folder}: ${result.steps.image}`);
  }
  read = await readPreviewRecords(bucket, { gcloud, config: platform });
  const now = read.records[key];
  if (!now) result.steps.record = "deleted";
  else if (rule === "wait") {
    result.steps.record = "kept";
    log(`record kept with the slot's content: the reaper finishes it once the slot is clear (node reaper/act.ts --apps ${values.apps} --previews --apply)`);
  } else {
    const free = freeFrom(now);
    if (result.steps.namespaceGone === true || (free !== null && Date.now() >= Date.parse(free))) {
      // The slot's claim first, and only while it names this record (release by the body).
      if (read.claims) await releaseClaim(gcloudStore(gcloud), bucket, app, now.slot, key);
      await deletePreviewRecord(bucket, app, number, read.generations[key], { gcloud });
      result.steps.record = "deleted";
      log(`record deleted: slot ${folder} is free`);
    } else {
      result.steps.record = `kept-until ${free ?? "after the next publish"}`;
      log(
        `record kept until ${free ?? "60 minutes after the publish that removes the folder"}; the reaper deletes it then (node reaper/act.ts --previews --apply)`,
      );
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// status (read-only)

async function publishedImage({ platform, gcloud }: Context, app: string): Promise<string | null> {
  let read;
  try {
    read = await gcloudStore(gcloud).get(platform.manifests.bucket, `${DEFAULT_PREFIX}/${app}/deployment-${app}.yaml`);
  } catch (error) {
    if (error instanceof StoreError) return null;
    throw error;
  }
  return read ? JSON.parse(read.body.toString("utf8")).spec.template.spec.containers[0].image : null;
}

const timeOrNull = (value: string | null | undefined): string | null => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? null : isoOf(ms);
};

/** The app's address, for a web app: the same address the deploy prints. */
const urlOf = (ctx: Context, m: NormalizedManifest): string | null => (m.kind === "web" ? appUrlLine(ctx, m.name) : null);

const sourceOf = (m: NormalizedManifest): AppStatus["source"] => (m.source.laptop ? "laptop" : "github");

async function status(app: string | undefined, values: Values, ctx: Context, log: Log) {
  const { platform, gcloud, cluster } = ctx;
  const apps = loadApps(values.apps, platform);
  if (app && !apps.has(app)) throw new UsageError(`unknown app ${app}: no valid ${app}.yaml in ${values.apps}`, { code: "unknown_app" });
  const me = await deployerOf(ctx);
  const result = setResult<StatusResult>(ctx.report, { apps: [], orphanReleases: [] });
  const { releases, errors } = await readReleases(platform.manifests.bucket, { gcloud });
  for (const error of errors) log(`warning: ${error}`);
  const names = app ? [app] : [...apps.keys()].sort();
  if (!names.length) log(`no app manifests in ${values.apps}`);
  // Flux's last sync of each app, from one read of flux-system's Kustomizations.
  const kustomizations = names.length ? await readKustomizations(cluster) : null;
  for (const name of names) {
    // Every name is a key of apps (checked above for one app).
    const m = apps.get(name)!;
    const flux = fluxSyncOf(kustomizations, kustomizationOf(platform, name));
    if (m.type === "static") {
      result.apps.push(await statusStatic(name, m, ctx, log, flux));
      continue;
    }
    // As the bucket holds it: checkRelease below reports one that is not a release (valid false).
    const release = (releases[name] ?? null) as ReleaseRecord | null;
    let valid = true;
    try {
      if (release) checkRelease(name, release, platform);
    } catch (error) {
      valid = false;
      log(`warning: ${error.message}`);
    }
    const bucketImage = await publishedImage(ctx, name);
    const live = await readDeployment(cluster, name);
    const digests = live.found ? await runningDigests(cluster, name) : [];
    log(`${name}`);
    if (ctx.local && m.kind === "web") log(`  url:       ${appUrlLine(ctx, name)}`);
    log(
      `  manifest:  ${m.type} ${m.kind}, source ${m.source.laptop ? "laptop" : `github ${m.source.githubRepositoryId}`}, access ${accessOf(m)}, resources ${m.resources}`,
    );
    if (release) {
      // Undefined in a record that failed checkRelease (valid false).
      const s = release.meta?.source;
      log(`  release:   ${release.image}${valid ? "" : " (INVALID)"}`);
      if (release.meta && s?.kind === "recipe") {
        // A recipe's release names the recipe, its version and the upstream image.
        log(
          `             deployed ${release.meta.deployedAt} by ${describeDeployer(release.meta.deployer, me)}; recipe ${s.recipe} version ${s.version}, tag ${s.tag}`,
        );
        log(`             upstream ${s.upstream} (${s.platform})`);
        log(`             previous ${release.meta.previousImage ?? "none"}`);
      } else if (release.meta) {
        const laptop = s?.kind === "laptop" ? s : undefined;
        log(
          `             deployed ${release.meta.deployedAt} by ${describeDeployer(release.meta.deployer, me)}; tag ${s?.tag ?? "none"}, revision ${laptop?.revision ?? "none"}${laptop?.revision ? (laptop.dirty ? " (dirty)" : " (clean)") : ""}`,
        );
        log(`             previous ${release.meta.previousImage ?? "none"}`);
      }
    } else log("  release:   none (no deploy yet: no Deployment is generated)");
    log(`  published: ${bucketImage ?? "no Deployment in the bucket"}`);
    if (live.found) {
      log(
        `  running:   ${live.image}, ${live.ready} ready, ${live.available ? "Available" : "NOT available"}${live.upToDate ? "" : ", rolling out"}, owner ${live.owner}`,
      );
      log(`             pod image ${digests.join(", ") || "(no pod)"}`);
    } else log(`  running:   no Deployment${live.error ? ` (${live.error})` : ""}`);
    const [state, verdict] = !release
      ? ["not_deployed", "not deployed"]
      : bucketImage !== release.image
        ? ["not_published", "release NOT published yet (offmenu publish)"]
        : !live.found || live.image !== release.image
          ? ["not_applied", "published; Flux has not applied it yet"]
          : live.available && live.upToDate
            ? ["in_sync", "in sync: running the recorded release"]
            : ["rolling_out", "rolling out"];
    log(`  state:     ${verdict}`);
    log(`  ${describeFluxSync(flux)}`);
    let backupShape: AppStatus["backup"] = null;
    if (m.database === "sqlite") {
      const url = `gs://${platform.sqlite.backupBucket}/${name}/`;
      const pod = live.found ? await readPod(cluster, name) : null;
      const objects = await listBackup(platform.sqlite.backupBucket, name, { log, gcloud });
      const sidecar = pod ? litestreamPodState(pod) : null;
      const backup = describeBackup({
        url,
        objects,
        pod: sidecar,
        localTxid: pod && sidecar?.sidecar?.ready && needsPosition(objects) ? await readLitestreamTxid(cluster, name, pod) : null,
      });
      for (const line of backup.lines) log(`  ${line}`);
      if (backup.verdict) log(`  backup:    ${backup.verdict}`);
      backupShape = { verdict: backup.verdict, lines: backup.lines };
    }
    const s = release?.meta?.source;
    const laptop = s?.kind === "laptop" ? s : undefined;
    result.apps.push({
      name,
      type: m.type,
      kind: m.kind,
      url: urlOf(ctx, m),
      source: sourceOf(m),
      access: accessOf(m),
      resources: m.resources,
      state,
      stateText: verdict,
      release: release
        ? {
            image: release.image,
            valid,
            deployedAt: timeOrNull(release.meta?.deployedAt),
            deployedBy: release.meta ? (!release.meta.deployer ? null : release.meta.deployer === me ? "you" : "another") : null,
            tag: s?.tag ?? null,
            revision: laptop?.revision ?? null,
            dirty: laptop?.revision ? (laptop.dirty ?? null) : null,
            previousImage: release.meta?.previousImage ?? null,
          }
        : null,
      publishedImage: bucketImage,
      running: live.found
        ? { image: live.image, ready: live.ready, available: live.available, upToDate: live.upToDate, owner: live.owner, podImages: digests }
        : null,
      asleep: live.found && live.replicas === 0,
      backup: backupShape,
      pointer: null,
      serving: null,
      flux,
    });
  }
  const orphans = Object.keys(releases)
    .filter((name) => !apps.has(name))
    .sort();
  if (!app && orphans.length) log(`releases without a manifest (ignored by publish): ${orphans.join(", ")}`);
  result.orphanReleases = app ? [] : orphans;
  return 0;
}

async function statusStatic(name: string, m: NormalizedManifest, ctx: Context, log: Log, flux: FluxSync | null): Promise<AppStatus> {
  const { platform, cluster } = ctx;
  log(`${name}`);
  if (ctx.local) log(`  url:       ${appUrlLine(ctx, name)}`);
  log(
    `  manifest:  static web, source ${m.source.laptop ? "laptop" : `github ${m.source.githubRepositoryId}`}, access ${accessOf(m)}, resources ${m.resources}`,
  );
  let pointer = null;
  try {
    pointer = await readStaticPointer(ctx, name);
  } catch (error) {
    log(`  warning: ${error.message}`);
  }
  const shape = await publishedImage(ctx, name);
  log(
    `  published: ${shape === platform.static.image ? "static pod (nginx + fetch)" : shape ? `an older pod shape (${shape})` : "no Deployment in the bucket"}`,
  );
  const live = await readDeployment(cluster, name);
  if (live.found)
    log(`  running:   ${live.ready} ready, ${live.available ? "Available" : "NOT available"}${live.upToDate ? "" : ", rolling out"}, owner ${live.owner}`);
  else log(`  running:   no Deployment${live.error ? ` (${live.error})` : ""}`);
  const status = live.found && live.image === platform.static.image ? await readFetchStatus(cluster, name) : null;
  const serving = describeServing({ pointer, status });
  for (const line of serving.lines) log(line);
  log(`  state:     ${serving.verdict}`);
  log(`  ${describeFluxSync(flux)}`);
  return {
    name,
    type: "static",
    kind: "web",
    url: urlOf(ctx, m),
    source: sourceOf(m),
    access: accessOf(m),
    resources: m.resources,
    state: serving.state,
    stateText: serving.verdict,
    release: null,
    publishedImage: shape,
    running: live.found ? { image: live.image, ready: live.ready, available: live.available, upToDate: live.upToDate, owner: live.owner, podImages: [] } : null,
    asleep: live.found && live.replicas === 0,
    backup: null,
    pointer: pointer ? { digest: `sha256:${pointer.digest}`, deployedAt: timeOrNull(pointer.deployedAt), revision: pointer.revision ?? null } : null,
    serving: status
      ? {
          digest: status.served ? `sha256:${status.served}` : null,
          since: timeOrNull(status.servedSince),
          checkedAt: timeOrNull(status.checkedAt),
          error: status.error || null,
        }
      : null,
    flux,
  };
}

// ---------------------------------------------------------------------------------------------
// log (read-only)

async function logCommand(app: string, values: Values, ctx: Context, log: Log) {
  const { platform, gcloud } = ctx;
  // A removed app keeps its records, so the app need not have a manifest; if it has one, the
  // records are also checked against it.
  const { apps } = validateAll(values.apps, { settings: settingsFrom(platform) });
  const manifest = apps.find((a) => a.manifest.name === app)?.manifest ?? null;
  const me = values.who ? null : await deployerOf(ctx);
  const bucket = platform.deployLog.bucket;
  const { total, entries } = await readLog(bucket, app, { limit: Number(values.limit), manifest, gcloud });
  setResult<LogResult>(ctx.report, {
    app,
    bucket,
    total,
    shown: entries.length,
    entries: entries.map((e) => ({
      created: timeOrNull(e.created),
      object: e.name,
      time: e.record ? timeOrNull(e.record.time) : null,
      kind: e.record?.kind ?? null,
      digest: e.record?.digest ?? null,
      revision: e.record?.revision ?? null,
      source: e.record?.source ?? null,
      deployerKind: !e.record || !me ? null : e.record.source === "github" ? "github" : e.record.deployer.toLowerCase() === me ? "you" : "another",
      deployer: values.who && e.record ? e.record.deployer : null,
      problems: e.problems,
    })),
  });
  const storeName = ctx.local ? "the store" : undefined;
  for (const line of formatLog({ bucket, app, total, entries, me, who: values.who, storeName })) log(line);
  log(
    `  The creation time and the folder are ${ctx.local ? "the store's" : "Cloud Storage's"}; every other field is what the deployer wrote.` +
      (manifest?.source?.githubRepositoryId ? ` Only repository ${manifest.source.githubRepositoryId} and project editors can create records in ${app}/.` : ""),
  );
  const withProblems = entries.filter((e) => e.problems.length).length;
  if (withProblems)
    ctx.report.failure = {
      code: "records_problem",
      message: `${withProblems} of the ${entries.length} deploy record(s) shown have problems (see the problems of each entry)`,
    };
  return withProblems ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// init

/** The identity provider the trusted preview workflow signs in through. */
export const previewProvider = (platform: PlatformConfig): string =>
  `projects/${gcpGroup(platform, "the preview workflow's sign-in").projectNumber}/locations/global/workloadIdentityPools/${platform.github.workloadIdentityPool}-previews/providers/previews`;

/**
 * Writes the GitHub workflow of a static app built on GitHub into its repository folder (local files only). Release
 * For an app with previews: true also the two preview workflows (cli/lib/static.ts previewWorkflowFiles),
 * which need the repository's <owner>/<name> (--github-repository).
 */
async function init(app: string, values: Values, ctx: Context, log: Log) {
  const { platform } = ctx;
  const apps = loadApps(values.apps, platform);
  const manifest = apps.get(app);
  if (!manifest)
    throw new UsageError(`unknown app ${app}: no valid ${app}.yaml in ${values.apps}. Register the app first (a manifest change).`, { code: "unknown_app" });
  if (manifest.type !== "static")
    throw new UsageError(`${app} is type: ${manifest.type}; only static apps deploy from GitHub (container apps: offmenu deploy)`);
  if (!manifest.source.githubRepositoryId)
    throw new UsageError(`${app} is laptop-built; give it source.githubRepositoryId first (a manifest change and a Terraform plan)`);
  if (!values.repo || !values.build || !values.out) throw new UsageError('init needs --repo <folder>, --build "<command>" and --out <site folder>');
  const previews = manifest.previews === true;
  if (previews && platform.previews === undefined)
    throw new UsageError(
      `${app} has previews: true, but this installation's preview grants are not applied yet (no previews group in its configuration): init writes no preview workflow until then`,
      { code: "previews_not_prepared" },
    );
  if (previews && !values["github-repository"])
    throw new UsageError(`${app} has previews: true: init also writes its preview workflows, and needs --github-repository <owner>/<name>`);
  // The workflow's sign-in and uploads are Google's (google-github-actions/auth, gcloud storage). The S3
  // steps need the AWS sign-in action pinned by commit, which a person checks first.
  if (platform.providers.storage !== "gcs")
    throw new UsageError(
      `offmenu init: the deploy workflow for providers.storage ${platform.providers.storage} is not written yet: its sign-in action must first be pinned by commit`,
    );
  let text;
  let previewFiles: { caller: string; trusted: string } | null = null;
  try {
    if (previews) {
      const minutes = platform.previews!.stepMinutes;
      previewFiles = previewWorkflowFiles({
        app,
        domain: platform.domain,
        branch: platform.github.deployBranch,
        repository: values["github-repository"]!,
        bucket: platform.manifests.bucket,
        provider: previewProvider(platform),
        build: values.build!,
        out: values.out!,
        stepMinutes: minutes,
        stepWords: previewStepWords(minutes),
      });
    }
    text = workflow({
      app,
      domain: platform.domain,
      branch: platform.github.deployBranch,
      bucket: platform.static.bucket,
      logBucket: platform.deployLog.bucket,
      provider: githubProvider(platform),
      build: values.build,
      out: values.out,
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const repo = existing(values.repo, "--repo");
  const target = join(repo, WORKFLOW_PATH);
  const extra: [string, string][] = previewFiles
    ? [
        [join(repo, PREVIEW_CALLER_PATH), previewFiles.caller],
        [join(repo, PREVIEW_TRUSTED_PATH), previewFiles.trusted],
      ]
    : [];
  const result = setResult<InitResult>(ctx.report, {
    app,
    dryRun: Boolean(values["dry-run"]),
    file: target,
    written: false,
    repositoryId: manifest.source.githubRepositoryId,
    branch: platform.github.deployBranch,
    workflow: null,
    previewFiles: extra.map(([file]) => file),
  });
  if (values["dry-run"]) {
    log(`dry run: would write ${target}:\n${text}`);
    for (const [file, content] of extra) log(`dry run: would write ${file}:\n${content}`);
    result.workflow = text;
    return 0;
  }
  for (const file of [target, ...extra.map(([f]) => f)])
    if (existsSync(file) && !values.force) throw new UsageError(`${file} exists; pass --force to replace it`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  for (const [file, content] of extra) writeFileSync(file, content);
  result.written = true;
  log(`wrote ${target}`);
  for (const [file] of extra) log(`wrote ${file}`);
  if (extra.length)
    log(
      `previews: commit both preview workflows to ${platform.github.deployBranch} first; pull requests into ${platform.github.deployBranch} then get a preview at https://${app}-pr-<n>.${platform.domain} within ${previewStepWords(platform.previews!.stepMinutes)}`,
    );
  log(
    `registered repository ID ${manifest.source.githubRepositoryId}: the workflow works only from that repository, on push to ${platform.github.deployBranch} or a manual run`,
  );
  log("next: commit and push it in the app repository; each run uploads the site, and the pod serves it within about a minute");
  return 0;
}

// ---------------------------------------------------------------------------------------------
// publish

async function publishCommand(values: Values, ctx: Context, log: Log) {
  const { platform } = ctx;
  const apps = loadApps(values.apps, platform);
  if (!ctx.local) await checkCommitted(values.apps, values, log);
  const result = await publishFromBucket({ ctx, appsDir: values.apps, values, log, dryRun: values["dry-run"] });
  const shape = setResult<PublishResultShape>(ctx.report, {
    dryRun: Boolean(values["dry-run"]),
    target: `gs://${platform.manifests.bucket}/${DEFAULT_PREFIX}/`,
    plan: planShape(result.plan),
    uploaded: result.uploaded,
    publishedAt: result.publishedAt,
    portalIndex: result.index ?? null,
    fluxAsked: ctx.local !== undefined && result.uploaded,
    rollouts: [],
  });
  if (!values.wait || values["dry-run"] || !result.uploaded) return 0;
  // Static apps run the static image whatever their (old) release record says; one with no
  // upload yet stays not ready, so only those with a pointer are waited for.
  const imageOf = async (name: string) => {
    // The publish generated from every record, so each passed checkRelease.
    if (apps.get(name)?.type !== "static") return (result.releases[name] as ReleaseRecord | undefined)?.image ?? null;
    if (platform.static.imageIsPlaceholder) return null;
    return (await readStaticPointer(ctx, name)) ? platform.static.image : null;
  };
  const waitFor = [];
  for (const name of [...result.plan.appsAdded, ...result.plan.appsChanged]) {
    const image = await imageOf(name);
    if (image) waitFor.push([name, image]);
    else if (apps.get(name)?.type === "static") log(`${name}: no upload yet, so its pod waits (not ready) for the first one`);
  }
  let ok = true;
  for (const [name, image] of waitFor) {
    log(`--- rollout of ${name}`);
    // The image alone cannot tell: a change of access or resources keeps it, so the old Deployment would count as done.
    const applied = await waitForApplied(ctx.cluster, kustomizationOf(platform, name), result.publishedAt!, { timeoutMs: ROLLOUT_LIMIT_SECONDS * 1000, log });
    if (applied.ok) log(`  applied by Flux after ${applied.seconds} s`);
    const rollout = applied.ok ? await waitForRollout(ctx.cluster, name, image, { timeoutMs: (ROLLOUT_LIMIT_SECONDS - applied.seconds) * 1000, log }) : null;
    const done = rollout?.ok === true;
    const seconds = applied.seconds + (rollout?.seconds ?? 0);
    const line = done ? `${name}: rolled out in ${seconds} s` : `${name}: ${applied.ok ? "NOT rolled out" : "NOT applied by Flux"} after ${seconds} s`;
    log(line);
    shape.rollouts.push({ app: name, ok: done, seconds });
    if (!done && ok) ctx.report.failure = { code: "rollout_failed", message: line };
    ok &&= done;
  }
  return ok ? 0 : 1;
}

// ---------------------------------------------------------------------------------------------

/**
 * `secret set` stores the value from stdin (the tool reads it from its own stdin: the value is never an
 * argument and never printed); `secret list` reads metadata only. The secrets provider decides
 * where (Secret Manager, or the app's Kubernetes Secret), and `secret delete` removes one key (Kubernetes only).
 */
async function secretCommand(
  { app, action, name, values }: SecretCommand,
  { platform, cluster, report }: Pick<Context, "platform" | "cluster" | "report">,
  log: Log,
  stdin: StdinLike,
  tools: SecretsTools,
) {
  const provider = secretsProvider(platform);
  const manifests = loadApps(values.apps, platform);
  if (action === "list") {
    const manifest = manifests.get(app);
    if (!manifest) throw new UsageError(`no app named ${app} in the manifests`, { code: "unknown_app" });
    const declared = manifest.tier === 1 ? (manifest.secrets ?? []) : [];
    for (const n of declared) secretTarget(manifests, app, n, provider.secretId);
    const listing = declared.length ? await provider.list(app, declared, platform, tools) : { secrets: [], undeclared: [] };
    log(formatSecretStates(app, listing.secrets));
    if (listing.undeclared.length)
      log(`warning: ${app}'s Secret also holds ${listing.undeclared.join(", ")}, which apps/${app}.yaml does not declare: the pod never mounts them`);
    setResult<SecretResult>(report, { action: "list", app, secrets: listing.secrets });
    return 0;
  }
  const restart = `kubectl --kubeconfig ${cluster.kubeconfig} --context ${cluster.context} -n ${app} delete pod -l app.kubernetes.io/name=${app}`;
  if (action === "delete") {
    if (provider.name === "secret-manager") throw new UsageError(removeRefusal(app, name));
    // A key the Secret holds may be removed even when the manifest no longer declares it, which
    // `list` warns about; the app must still have a manifest. `set` stays strict.
    const target = await removalTarget(manifests, app, name, async () => (await provider.list(app, [], platform, tools)).undeclared, provider.secretId);
    const shape = setResult<SecretResult>(report, { action: "delete", app, name, secretId: target.id, dryRun: Boolean(values["dry-run"]), removed: false });
    if (values["dry-run"]) {
      log(`dry run: would remove ${target.id} in ${app}; nothing sent`);
      return 0;
    }
    const removed = await provider.remove(app, name, platform, tools);
    if (shape.action === "delete") shape.removed = removed;
    log(
      !removed
        ? `${target.id} has no value: nothing to remove`
        : declaredName(manifests, app, name)
          ? `removed ${target.id}; the other keys are unchanged. ${app}'s pod no longer starts until ${name} has a value again`
          : `removed ${target.id}, which apps/${app}.yaml does not declare; the other keys are unchanged`,
    );
    return 0;
  }
  const target = secretTarget(manifests, app, name, provider.secretId);
  const value = checkValue(await readStdin(stdin));
  const shape = setResult<SecretResult>(report, {
    action: "set",
    app,
    name,
    secretId: target.id,
    bytes: value.length,
    dryRun: Boolean(values["dry-run"]),
    versionAdded: false,
  });
  if (values["dry-run"]) {
    log(
      provider.name === "secret-manager"
        ? `dry run: would add a version of ${target.id} in ${gcpGroup(platform, "Secret Manager").project} (${value.length} bytes from stdin); nothing sent`
        : `dry run: would set ${target.id} in ${app} (${value.length} bytes from stdin); nothing sent`,
    );
    return 0;
  }
  await provider.set(app, name, value, platform, tools);
  if (shape.action === "set") shape.versionAdded = true;
  log(
    provider.name === "secret-manager"
      ? `added a version of ${target.id} (${value.length} bytes). ${app} reads it at its next start:\n` +
          `  kubectl --context ${cluster.context} -n ${app} delete pod -l app.kubernetes.io/name=${app}`
      : `set ${target.id} (${value.length} bytes); the other keys are unchanged. The kubelet updates the file within about a minute; ` +
          `an app that reads it only at start needs a restart:\n  ${restart}`,
  );
  return 0;
}

/**
 * `secret` in the local profile, only with providers.secrets kubernetes (commandConfig), only on the
 * installation `offmenu up` made (requireInstallation). kubectl is the installation's own: its state folder's
 * kubeconfig and the pinned context, on every call (LocalTools); no other kubeconfig is ever read.
 */
async function localSecret(parsed: SecretCommand, log: Log, report: Report, stdin: StdinLike): Promise<number> {
  const install = await requireInstallation(parsed.platform, "offmenu secret");
  const cluster = { context: install.names.context, kubeconfig: install.paths.kubeconfig };
  return secretCommand(parsed, { platform: parsed.platform, cluster, report }, log, stdin, {
    kubectl: (args, options) => install.tools.kubectl(args, options),
  });
}

/** `up` and `down`: their own options, the local profile only (cli/lib/local.ts). */
export function parseLocalCommand(argv: string[]): { command: "up" | "down"; config: string | undefined; verbose: boolean } {
  const [command, ...rest] = argv;
  if (command !== "up" && command !== "down") throw new UsageError(`unknown command ${command}\n${USAGE}`);
  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: { config: { type: "string" }, verbose: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    throw new UsageError(`${error.message}\n${USAGE}`);
  }
  if (values.help) throw new UsageError(USAGE);
  return { command, config: values.config, verbose: values.verbose === true };
}

/**
 * Runs one command and returns its exit code, printing its lines through `log`; a refusal or an error is thrown. With
 * `--json` (anywhere in `argv`) it prints one JSON document through `emit` instead, never throws, and sends the
 * progress lines to `log` (standard error by default, so standard output holds the document only).
 */
export async function main(
  argv: string[],
  log?: Log,
  given?: StdinLike,
  emit: (text: string) => void = (text) => void process.stdout.write(text),
): Promise<number> {
  // The MCP server owns standard input and output for its whole life (cli/lib/mcp.ts); its tools run this file's runJson.
  // It reads fd 0 itself, so process.stdin is not touched before this line.
  if (argv[0] === "mcp") return mcpCommand(argv.slice(1), runJson);
  const stdin = given ?? process.stdin;
  if (!argv.includes("--json")) return execute(argv, log ?? console.log, stdin, newReport(), false);
  const { exitCode, doc } = await runJson(
    argv.filter((arg) => arg !== "--json"),
    log ?? console.error,
    stdin,
  );
  emit(jsonText(doc));
  return exitCode;
}

/** What an MCP tool or any other caller runs: the `--json` form, as data. Never throws. */
export async function runJson(
  argv: string[],
  progress: Log,
  stdin: StdinLike = process.stdin,
): Promise<{ exitCode: number; doc: ReturnType<typeof document> }> {
  const started = Date.now();
  const report = newReport();
  const command = Object.hasOwn(OPTIONS, argv[0] ?? "") || ["new", "install", "up", "down"].includes(argv[0]) || isOffline(argv[0]) ? argv[0] : null;
  const log: Log = (line) => {
    if (/^\s*warning: /.test(line)) report.warnings.push(line.trim().replace(/^warning: /, ""));
    progress(line);
  };
  let exitCode: number;
  try {
    exitCode = await execute(argv, log, stdin, report, true);
  } catch (error) {
    const failed = failureOf(error);
    exitCode = failed.exitCode;
    report.failure = failed.failure;
    // A refusal happened before anything changed: there is no result to report.
    if (exitCode === EXIT.usage) report.result = {};
  }
  return { exitCode, doc: document(command, exitCode, report, started) };
}

async function execute(argv: string[], log: Log, stdin: StdinLike, report: Report, json: boolean): Promise<number> {
  if (argv[0] === "new") return newCommand(argv.slice(1), log, { report });
  // Both profiles; the deploy part runs in the profile's own context, as deploy does.
  if (argv[0] === "install")
    return installCommand(argv.slice(1), log, {
      report,
      withContext: (platform, use) => withProfileContext(platform, platform.cluster.context, report, json, log, "offmenu install", use),
      deploy,
      publish: publishFolder,
    });
  if (argv[0] === "up" || argv[0] === "down") {
    const { command, config, verbose } = parseLocalCommand(argv);
    return localCommand(command, config, log, process.env, {
      verbose,
      report,
      // Step 11 of up is `offmenu deploy portal`: this same main, with the build context up assembled.
      deployPortal: ({ configPath, context, dockerfile, apps }, indented) =>
        main(
          [
            "deploy",
            "portal",
            "--config",
            configPath,
            "--apps",
            apps,
            "--context",
            context,
            "--dockerfile",
            dockerfile,
            ...(verbose && !json ? ["--verbose"] : ["--quiet-build"]),
          ],
          indented,
        ),
    });
  }
  if (isOffline(argv[0])) return offlineCommand(parseOfflineCommand(argv, USAGE), log, report, process.env, json);
  const parsed = parseCommand(argv);
  if (parsed.command === "secret" && parsed.platform.profile === "local") return localSecret(parsed, log, report, stdin);
  if (parsed.platform.profile === "local") return localMain(parsed as Exclude<ParsedCommand, SecretCommand>, log, report, json);
  const ctx = contextOf(parsed.platform, parsed.values, process.env, { report, json, progress: log });
  if (parsed.command === "secret") return secretCommand(parsed, ctx, log, stdin, { gcloud: gcloudTool });
  return dispatch(parsed as Exclude<ParsedCommand, SecretCommand>, ctx, log);
}

function dispatch(parsed: Exclude<ParsedCommand, SecretCommand>, ctx: Context, log: Log): Promise<number> {
  const { command, app, values } = parsed;
  if (parsed.command === "preview")
    return parsed.action === "list" ? previewList(parsed.app, values, ctx, log) : previewDelete(parsed.app, Number(parsed.name), values, ctx, log);
  // parseCommand: deploy, init and log have exactly one app.
  if (command === "deploy") return values.preview !== undefined ? deployPreview(app!, values, ctx, log) : deploy(app!, values, ctx, log);
  if (command === "status") return status(app, values, ctx, log);
  if (command === "init") return init(app!, values, ctx, log);
  if (command === "log") return logCommand(app!, values, ctx, log);
  return publishCommand(values, ctx, log);
}

/**
 * deploy, status, publish and log in the local profile: only on the installation `offmenu up`
 * made (requireInstallation), with the state folder's kubeconfig and the context kind-offmenu-local, and with storage
 * through a port-forward to the S3 server for the life of the command. No gcloud is ever run: the context's `gcloud`
 * is a store runner, which refuses every gcloud list and carries the S3 store the callers use.
 */
async function localMain(parsed: Exclude<ParsedCommand, SecretCommand>, log: Log, report: Report, json: boolean): Promise<number> {
  return withProfileContext(parsed.platform, parsed.values["kube-context"], report, json, log, `offmenu ${parsed.command}`, (ctx) =>
    dispatch(parsed, ctx, log),
  );
}

/**
 * Runs `use` in the context of the configuration's profile: in the local profile, only on the installation `offmenu up`
 * made (requireInstallation), with storage through the port-forward and no gcloud (localMain); in the cloud profile,
 * gcloud bound to the configuration's project (contextOf, gcloudFor). One choke point for deploy and install.
 */
async function withProfileContext(
  platform: PlatformConfig,
  kubeContext: string,
  report: Report,
  json: boolean,
  log: Log,
  command: string,
  use: (ctx: Context) => Promise<number>,
): Promise<number> {
  if (platform.profile !== "local") {
    requireCloudProfile(platform, command);
    return use(contextOf(platform, { "kube-context": kubeContext }, process.env, { report, json, progress: log }));
  }
  const install = await requireInstallation(platform, command);
  return withStorageForward(
    platform,
    (storageBase) =>
      use({
        platform,
        gcloud: storageGcloudFor(platform, { base: storageBase }),
        cluster: { context: install.names.context, kubeconfig: install.paths.kubeconfig },
        local: { install, storageBase },
        report,
        json,
      }),
    { kubeconfig: install.paths.kubeconfig },
  );
}

if (process.argv[1]?.endsWith("/cli/offmenu.ts")) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof UsageError ? error.message : `error: ${error.message}`);
      process.exitCode = error instanceof UsageError ? EXIT.usage : EXIT.failed;
    },
  );
}
