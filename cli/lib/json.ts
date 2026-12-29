// `--json`: the one document every command prints, the error shape, and the exit codes.
// The shapes are documented, with an example each; cli/testdata/json-shapes.ts holds the same
// shapes as data for the tests. A command fills `Report.result` as it learns things and sets `Report.failure` when it
// ends with a non-zero code; `document()` turns both into the one JSON line. Nothing here reads a secret: a result
// holds names, digests, paths, times and counts, never a value, a token, a cookie or a key.
import type { Plan } from "../../infra/scripts/publish-plan.ts";
import { PublishError } from "../../infra/scripts/publish.ts";
import { ReleaseConflict } from "../../infra/scripts/releases.ts";
import { UsageError } from "./deploy.ts";
import type { FluxSync } from "./cluster.ts";

/** What the process exits with. 130 is deploy's Ctrl-C handler, which prints no document. */
export const EXIT = { ok: 0, failed: 1, usage: 2, interrupted: 130 } as const;

/** The document's own version: changes only when a documented key is removed or changes meaning. */
export const JSON_VERSION = 1;

/** Why a command ended with a non-zero code. `message` is the text the human form prints (the usage block left out). */
export interface Failure {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** What a command collects while it runs. `result` is partial when the command failed half-way. */
export interface Report {
  result: Record<string, unknown>;
  failure?: Failure;
  /** Every `warning:` line the command printed, without the prefix. */
  warnings: string[];
}

export const newReport = (): Report => ({ result: {}, warnings: [] });

/** Makes `value` the report's result and returns it, so the command can keep filling it in with its own type. */
export function setResult<T extends object>(report: Report, value: T): T {
  report.result = value as Record<string, unknown>;
  return value;
}

/** The one document `--json` prints. */
export interface JsonDocument {
  version: typeof JSON_VERSION;
  ok: boolean;
  command: string | null;
  /** Seconds the command took (a number). */
  durationSeconds: number;
  warnings: string[];
  /** The command's result; on a failure what it had when it stopped, or null. */
  result: Record<string, unknown> | null;
  error: Failure | null;
}

/** ISO 8601 UTC, to the second and no more precision than the source has. */
export const isoOf = (value: number | string | Date): string => new Date(value).toISOString();

/** Seconds as a number with at most three decimals. */
export const secondsOf = (ms: number): number => Math.round(ms) / 1000;

/** The first line of a message, or the whole of a usage block. */
const withoutUsage = (message: string): string => {
  if (message.startsWith("usage:")) return message;
  const at = message.indexOf("\nusage:\n");
  return at === -1 ? message : message.slice(0, at);
};

/** The exit code and the failure of an error a command threw. */
export function failureOf(error: unknown): { exitCode: number; failure: Failure } {
  const e = error as Error;
  if (error instanceof UsageError) {
    return {
      exitCode: EXIT.usage,
      failure: {
        code: error.code ?? "usage",
        // When the details hold the errors one by one, the message is the headline only.
        message: error.details?.errors ? error.message.split("\n")[0] : withoutUsage(error.message),
        ...(error.details ? { details: error.details } : {}),
      },
    };
  }
  if (error instanceof PublishError) {
    const code = error.stage === "refused" ? "publish_refused" : error.stage === "upload" ? "publish_upload_failed" : "publish_generate_failed";
    return {
      exitCode: EXIT.failed,
      failure: {
        code,
        message: e.message,
        details: {
          stage: error.stage ?? null,
          uploaded: error.uploaded,
          ...(error.plan ? { refusals: error.plan.refusals, plan: planShape(error.plan) } : {}),
        },
      },
    };
  }
  if (error instanceof ReleaseConflict) return { exitCode: EXIT.failed, failure: { code: "release_conflict", message: e.message } };
  return { exitCode: EXIT.failed, failure: { code: "error", message: e?.message ?? String(error) } };
}

/** The document for a finished command. */
export function document(command: string | null, exitCode: number, report: Report, startedMs: number, now: number = Date.now()): JsonDocument {
  const failed = exitCode !== 0;
  const hasResult = Object.keys(report.result).length > 0;
  return {
    version: JSON_VERSION,
    ok: !failed,
    command,
    durationSeconds: secondsOf(now - startedMs),
    warnings: report.warnings,
    result: hasResult || !failed ? report.result : null,
    error: failed ? (report.failure ?? { code: "error", message: `the command ended with exit code ${exitCode}` }) : null,
  };
}

/** The text `--json` prints: one line and a newline. */
export const jsonText = (doc: JsonDocument): string => `${JSON.stringify(doc)}\n`;

// ---------------------------------------------------------------------------------------------
// The result of each command: what an agent needs to act next.

export interface DeployResult {
  app: string;
  profile: "cloud" | "local";
  type: "static" | "container";
  kind: "web" | "worker";
  mode: "dist" | "from" | "context" | "image";
  dryRun: boolean;
  /** A container: the registry's digest of the pushed image (null in a dry run). A static app: sha256:<the uploaded tarball's hash>. */
  digest: string | null;
  /** A container: `<registry>/<app>@<digest>` (null in a dry run). A static app: null. */
  image: string | null;
  sourceRevision: string | null;
  sourceDirty: boolean | null;
  /** A release record (container) or pointer (static) was written by this deploy. False in a dry run and when the image is the current release's. */
  newRelease: boolean;
  /** Container apps: what the publish did. "uploaded", "unchanged" (the bucket already matched), "skipped" (--no-publish), null (a dry run, or a static app that needed none). */
  publish: "uploaded" | "unchanged" | "skipped" | null;
  rollout: { waited: boolean; ok: boolean | null; seconds: number | null; runningImages: string[] };
  /** The app's address, for a web app. */
  url: string | null;
  deployedAt: string | null;
  /** Only for `deploy --preview <n>`. */
  preview?: {
    number: number;
    slot: number;
    namespace: string;
    host: string;
    /** The record is new (false: an update of the live preview with that number). */
    created: boolean;
    expiresAt: string;
    idleMinutes: number;
  };
}

/** One preview of `preview list`. */
export interface PreviewEntry {
  app: string;
  number: number;
  slot: number;
  namespace: string;
  state: "live" | "deleting";
  url: string;
  kind: "container" | "static";
  updatedAt: string;
  expiresAt: string;
  deletedAt: string | null;
  prunedAt: string | null;
  freeFrom: string | null;
  reason: string | null;
  source: { kind: "laptop"; you: boolean } | { kind: "github"; repositoryId: string; pullRequest: number; sha: string };
  /** With cluster access: the Deployment's replicas (1 awake, 0 asleep); null when not known. */
  awake: boolean | null;
}

export interface PreviewListResult {
  previews: PreviewEntry[];
  /** Records that could not be read: one line each, never their content. */
  unreadable: string[];
}

export interface PreviewDeleteResult {
  app: string;
  number: number;
  slot: number;
  namespace: string;
  steps: {
    tombstone: boolean;
    published: boolean;
    namespaceGone: boolean | null;
    /** "kept": another live preview holds the slot. */
    content: "deleted" | "none" | "kept";
    image: "deleted" | "none" | "kept";
    record: string;
  };
}

export interface AppStatus {
  name: string;
  type: "static" | "container";
  kind: "web" | "worker";
  url: string | null;
  source: "laptop" | "github";
  access: string;
  resources: string;
  /** A stable code: container apps not_deployed, not_published, not_applied, rolling_out, in_sync; static apps waiting_for_upload, pod_not_running, rejected, catching_up, in_sync. */
  state: string;
  stateText: string;
  release: {
    image: string;
    valid: boolean;
    deployedAt: string | null;
    deployedBy: "you" | "another" | null;
    tag: string | null;
    revision: string | null;
    dirty: boolean | null;
    previousImage: string | null;
  } | null;
  /** The image in the published Deployment (a static app: the pod shape), null when none is published. */
  publishedImage: string | null;
  running: { image: string | null; ready: string; available: boolean; upToDate: boolean; owner: "flux" | "not flux"; podImages: string[] } | null;
  asleep: boolean;
  backup: { verdict: string | null; lines: string[] } | null;
  pointer: { digest: string; deployedAt: string | null; revision: string | null } | null;
  serving: { digest: string | null; since: string | null; checkedAt: string | null; error: string | null } | null;
  /** Flux's last sync of the app (cli/lib/cluster.ts FluxSync); null when the cluster could not be read. */
  flux: FluxSync | null;
}

export interface StatusResult {
  apps: AppStatus[];
  orphanReleases: string[];
}

export interface LogEntryShape {
  created: string | null;
  object: string;
  time: string | null;
  kind: "container" | "static" | null;
  digest: string | null;
  revision: string | null;
  source: "laptop" | "github" | "recipe" | "preview" | null;
  deployerKind: "you" | "another" | "github" | null;
  /** The recorded deployer, only with --who. */
  deployer: string | null;
  problems: string[];
}

export interface LogResult {
  app: string;
  bucket: string;
  total: number;
  shown: number;
  entries: LogEntryShape[];
}

export interface PlanShape {
  appsAdded: string[];
  appsChanged: string[];
  appsRemoved: string[];
  deploymentsRemoved: string[];
  archived: string[];
  files: { added: string[]; changed: string[]; removed: string[] };
  unchanged: boolean;
}

/** What a publish plan changes, as data. */
export const planShape = (plan: Plan): PlanShape => ({
  appsAdded: plan.appsAdded,
  appsChanged: plan.appsChanged,
  appsRemoved: plan.appsRemoved,
  deploymentsRemoved: plan.deploymentsRemoved ?? [],
  archived: plan.archivedRemovals ?? [],
  files: { added: plan.added, changed: plan.changed, removed: plan.removed },
  unchanged: plan.unchanged,
});

export interface PublishResultShape {
  dryRun: boolean;
  target: string;
  plan: PlanShape;
  uploaded: boolean;
  publishedAt: string | null;
  portalIndex: "unchanged" | "written" | null;
  /** The local profile asks Flux to read the bucket at once; the cloud profile waits for Flux's own minute. */
  fluxAsked: boolean;
  rollouts: { app: string; ok: boolean; seconds: number }[];
}

export interface InitResult {
  app: string;
  dryRun: boolean;
  file: string;
  written: boolean;
  repositoryId: string;
  branch: string;
  /** The workflow text, only in a dry run. */
  workflow: string | null;
  /** The two preview workflow files, for an app with previews: true; else empty. */
  previewFiles: string[];
}

export type SecretResult =
  | { action: "set"; app: string; name: string; secretId: string; bytes: number; dryRun: boolean; versionAdded: boolean }
  /** providers.secrets kubernetes only. */
  | { action: "delete"; app: string; name: string; secretId: string; dryRun: boolean; removed: boolean }
  | {
      action: "list";
      app: string;
      secrets: { name: string; secretId: string; state: "set" | "no_value" | "no_secret"; version: string | null; addedAt: string | null }[];
    };

export interface UpResult {
  /** The configuration file the next commands use: export OFFMENU_CONFIG=<this>. */
  configPath: string;
  stateDir: string;
  kubeconfig: string;
  installationId: string;
  resumed: boolean;
  steps: { n: number; key: string; title: string; detail: string; seconds: number }[];
  urls: { identity: string; portal: string; apps: string };
  totalSeconds: number;
}

export interface DownResult {
  installationId: string | null;
  /** True when there was nothing to remove. */
  nothingToRemove: boolean;
  actions: { what: string; ok: boolean; seconds: number | null; error: string | null }[];
  problems: string[];
  leftInPlace: string[];
}

export interface ValidateResult {
  target: string;
  kind: "file" | "folder";
  /** A folder also runs the checks across files (names unique, `uses` targets exist). */
  crossChecked: boolean;
  valid: boolean;
  /** The manifests that passed. */
  manifests: { name: string; file: string; type: string; kind: string; tier: number }[];
  /** The errors themselves are in `error.details.errors`, each `{file, path, message, line}`. */
  errorCount: number;
}

export interface SchemaField {
  name: string;
  required: boolean;
  default: unknown;
  /** A short statement of what the schema allows (type, values, limits). */
  allowed: string;
  description: string;
}

export interface SchemaResult {
  config: { path: string; domain: string; ownerEmailDomain: string };
  schema: Record<string, unknown>;
  fields: SchemaField[];
  rules: string[];
}

export interface NewResult {
  name: string;
  template: string;
  kind: "static" | "container";
  owner: string;
  /** The app folder, absolute. */
  dir: string;
  /** The manifest `new` wrote, in the manifest folder. */
  manifestFile: string;
  /** The files copied into the app folder (the manifest is not one of them). */
  files: string[];
  url: string;
  /** The lines `new` printed after what it made, the validate line first. */
  nextSteps: string[];
}

export interface TemplateInfo {
  name: string;
  kind: "static" | "container";
  description: string;
  keepsData: boolean;
  files: string[];
}

export type FindingLevel = "ok" | "warning" | "problem";

export interface Finding {
  id: string;
  level: FindingLevel;
  message: string;
  /** The one thing to do; null for an ok finding. */
  fix: string | null;
}

export interface DoctorResult {
  profile: "cloud" | "local" | null;
  config: { path: string; found: boolean; valid: boolean };
  online: boolean;
  findings: Finding[];
  summary: { ok: number; warnings: number; problems: number };
}

/** `offmenu install`. Names only: never a secret value. */
export interface InstallResult {
  recipe: string;
  version: number;
  name: string;
  tier: number;
  /** Where the run ended; null when it failed before it ended. */
  stage: "pull_request" | "already_installed" | "deployed" | "dry_run" | null;
  dryRun: boolean;
  manifestFile: string;
  manifestWritten: boolean;
  /** The recipe's image; `platform` is the one pulled (null until the local cluster's platform is read). */
  upstream: { repository: string; tag: string; digest: string; platform: string | null };
  /** `<registry>/<app>@sha256:...` once pushed, or the current release's image when already installed. */
  image: string | null;
  /** Tier 1: each declared secret, once the run checked them. */
  secrets: { name: string; from: "generate" | "person"; state: "set" | "generated" | "missing" }[];
  /** Already installed: whether publishing the manifest folder uploaded something (a hand edit of it) or found it live. */
  publish: "uploaded" | "unchanged" | null;
  /** The deploy's own result, when the run deployed. */
  deploy: DeployResult | null;
  url: string;
  nextSteps: string[];
}

/** `offmenu install --list`. */
export interface InstallListResult {
  recipes: { name: string; title: string; summary: string; version: number; tier: number; platforms: string[]; cloudOnly: boolean }[];
}
