// Helpers for the scripts: run, entry, privateDir, privateWrite.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, requireCloudProfile } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { gcpGroup, LOCAL_PINNED } from "../../generator/records.ts";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const TERRAFORM_ROOT = join(REPO, "infra/terraform");
export const APP_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
process.umask(0o077);

/** run()'s options; every field is optional. */
export interface RunOptions {
  /** Written to the child's stdin, which is then closed. */
  input?: string | Buffer;
  /** Added to the cleaned environment (cleanEnv). */
  env?: Record<string, string>;
  cwd?: string;
  /** The child's stdout and stderr go to this process's; the result's are then "". */
  inherit?: boolean;
  /** A failure's error leaves out stderr. */
  sensitive?: boolean;
  /** A non-zero exit resolves with its code instead of rejecting. */
  allowFailure?: boolean;
  /** Milliseconds until the child is sent SIGTERM. */
  timeout?: number;
}

/** run()'s result. `code` is null when a signal ended the child (resolved only with allowFailure). */
export interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** gcloud()'s signature, for callers that take a stand-in. */
export type Gcloud = (args: string[], options?: RunOptions) => Promise<RunResult>;

/** gcloud storage's stderr when the object, prefix or bucket is not there. */
export const notFound = (stderr: string): boolean => /not found: 404|No URLs matched|matched no objects/i.test(stderr);

/** Writes `content` as `name` in a new temporary folder, returns use(path), then removes the folder. */
export async function withTempFile<T>(prefix: string, name: string, content: string | Buffer, use: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    const file = join(dir, name);
    writeFileSync(file, content);
    return await use(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Drop anything that could change what Terraform plans or leak request bodies into logs.
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(TF_LOG|TF_CLI_ARGS|TF_VAR_|TF_DATA_DIR|TF_WORKSPACE)/.test(key) ||
      /^(https?_proxy|all_proxy|no_proxy)$/i.test(key) ||
      /^(GOOGLE_PROJECT|GOOGLE_CLOUD_PROJECT|CLOUDSDK_CORE_PROJECT)$/.test(key) ||
      /^(CLOUDSDK_CORE_LOG_HTTP|CLOUDSDK_LOG_HTTP|GRPC_TRACE|GRPC_VERBOSITY)$/.test(key)
    ) {
      delete env[key];
    }
  }
  return {
    ...env,
    CLOUDSDK_CORE_LOG_HTTP: "false",
    TF_IN_AUTOMATION: "1",
    ...extra,
  };
}

export async function run(
  command: string,
  args: string[],
  { input, env = {}, cwd = REPO, inherit = false, sensitive = false, allowFailure = false, timeout = 300_000 }: RunOptions = {},
): Promise<RunResult> {
  return new Promise<RunResult>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: cleanEnv(env),
      stdio: ["pipe", inherit ? "inherit" : "pipe", inherit ? "inherit" : "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (data) => {
      stdout += data;
    });
    child.stderr?.setEncoding("utf8").on("data", (data) => {
      stderr += data;
    });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeout);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0 && !allowFailure) {
        reject(new Error(`${command} failed (${signal ?? code})${sensitive ? "; sensitive output withheld" : `: ${stderr.trim()}`}`));
      } else {
        resolvePromise({ stdout, stderr, code });
      }
    });
    child.stdin!.end(input);
  });
}

export async function privateDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

export async function privateWrite(path: string, content: string | Buffer): Promise<void> {
  await privateDir(dirname(path));
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
  await chmod(path, 0o600);
}

export async function sha256File(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

/**
 * gcloud for the project of one platform configuration; the project is always explicit and the gcloud
 * configuration itself is never changed. A run builds its runner from the configuration it loaded, so
 * its buckets and its project cannot come from two different files.
 */
export const gcloudFor = (platform: Pick<PlatformConfig, "gcp" | "profile"> & { providers?: Partial<PlatformConfig["providers"]> }): Gcloud => {
  // The one way the tools run gcloud; a local configuration never reaches Google Cloud.
  requireCloudProfile(platform, "gcloud");
  return async (args, options) => {
    requireCloudProfile(platform, "gcloud");
    // The one choke point for `gcloud storage`. With another storage provider
    // a Cloud Storage bucket of the same name may be anyone's, so no storage list ever runs; S3's route is the store.
    const storage = platform.providers?.storage ?? "gcs";
    if (storage !== "gcs" && args[0] === "storage")
      throw new Error(`gcloud storage: refused: this installation's storage is ${storage}, not Cloud Storage; nothing was run`);
    return run("gcloud", [...args, `--project=${gcpGroup(platform, "gcloud").project}`, "--quiet"], options);
  };
};

/**
 * Whether a kube context may be acted on for this cluster: it is the configured context, or its name
 * contains the cluster's name (cluster.name has at least 3 characters). The same rule as cli/offmenu.ts.
 * In the cloud profile never a kind cluster's context (`kind-<name>`), which is
 * where the local profile runs: its context `kind-offmenu-local` contains the default cloud cluster's name.
 */
export const contextAllowed = (context: string, cluster: { name: string; context: string }, profile: PlatformConfig["profile"] = "cloud"): boolean =>
  !(profile === "cloud" && (context.startsWith("kind-") || context === LOCAL_PINNED["cluster.context"])) &&
  (context === cluster.context || context.includes(cluster.name));

// The configuration the loader finds, read when `gcloud` is first called and not before: importing this
// file reads nothing, so a module that only imports it (the deploy action) never depends on $OFFMENU_CONFIG.
let found: PlatformConfig | undefined;

/** gcloud for the configuration the loader finds. Entry points that hold a configuration use gcloudFor(config). */
export async function gcloud(args: string[], options?: RunOptions): Promise<RunResult> {
  found ??= loadConfig();
  return gcloudFor(found)(args, options);
}

export async function entry(main: () => unknown): Promise<void> {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
