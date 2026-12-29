// Docker for `offmenu deploy`: builds (linux/amd64, loaded into the local engine), the image
// contract checks, the local smoke test under the cluster's restrictions, and the push. See
//
// Docker and gcloud configuration are never changed. Every docker call runs with a temporary
// DOCKER_CONFIG (deleted afterwards) and DOCKER_HOST taken from the current Docker
// context. The registry login, when one is needed, goes into that
// temporary folder through the registry provider: a
// short-lived `gcloud auth print-access-token` on stdin for Artifact Registry, the person's own
// credential for that one host for an OCI registry. buildx is a CLI plugin found through the Docker
// config folder, so the temporary folder links to it.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";

import { run } from "../../infra/scripts/lib.ts";
import type { RunOptions, RunResult } from "../../infra/scripts/lib.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import type { RegistryProvider, RegistryTools } from "../../providers/registry/index.ts";
import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import { LIMITS, secretReason } from "./deploy.ts";

type Log = (line: string) => void;

/** One docker command in the session's environment (lib.ts run options apply). */
export type DockerRun = (args: string[], options?: RunOptions) => Promise<RunResult>;

/** What openDocker returns. */
export interface DockerSession {
  host: string;
  docker: DockerRun;
  env: Record<string, string>;
  /** The session's temporary DOCKER_CONFIG folder (openDocker always sets it). */
  config?: string;
  /** Signs in to the registry host through the session's registry provider, once per host. */
  login(registryHost: string): Promise<void>;
  close(): void;
}

/** How a session signs in to the registry: the configuration's provider and the tools it reads. */
export interface SessionRegistry {
  provider: RegistryProvider;
  config: PlatformConfig;
  tools: RegistryTools;
}

/** The fields of `docker image inspect` read here. */
interface ImageInspect {
  Id: string;
  Os: string;
  Architecture: string;
  Size: number;
  Config?: { User?: string; ExposedPorts?: Record<string, object> };
}

/** checkImage's result. */
export interface ImageCheck {
  warnings: string[];
  files: number;
  size: number;
  id: string;
  user: string;
}

export const PLATFORM = "linux/amd64";
// The static image runs as uid 101 in the cluster; the smoke test uses another uid on purpose, to
// prove that any non-root uid works.
export const SMOKE_STATIC_UID = 54321;
// Container apps run as exactly this uid in the cluster (generator/generate.ts CONTAINER).
export const SMOKE_CONTAINER_UID = 10001;

/**
 * A Docker session with its own throwaway config folder. Call close() in a finally. `registry` gives the session's
 * login its provider (the CLI passes the configuration's, with gcloud bound to its project); without it the session
 * cannot log in.
 */
export async function openDocker({ log = console.log, registry }: { log?: Log; registry?: SessionRegistry } = {}): Promise<DockerSession> {
  const host = process.env.DOCKER_HOST || (await run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])).stdout.trim();
  const plugins = (await run("docker", ["info", "--format", '{{range .ClientInfo.Plugins}}{{.Name}} {{.Path}}{{"\\n"}}{{end}}'])).stdout;
  const buildx = plugins
    .split("\n")
    .find((line) => line.startsWith("buildx "))
    ?.slice("buildx ".length)
    .trim();
  if (!buildx || !existsSync(buildx)) throw new Error("docker buildx is not installed (docker info lists no buildx plugin)");
  const config = mkdtempSync(join(tmpdir(), "offmenu-docker-"));
  mkdirSync(join(config, "cli-plugins"));
  symlinkSync(buildx, join(config, "cli-plugins", "docker-buildx"));
  const env = { DOCKER_CONFIG: config, DOCKER_HOST: host, DOCKER_CLI_HINTS: "false", BUILDX_NO_DEFAULT_ATTESTATIONS: "1" };
  const docker: DockerRun = (args, options = {}) => run("docker", args, { env, timeout: 1_800_000, ...options });
  const loggedIn = new Set<string>();
  return {
    host,
    docker,
    env,
    config,
    /** Logs in to a registry host with a short-lived credential. Read access suffices for a dry run. */
    async login(registryHost) {
      if (loggedIn.has(registryHost)) return;
      if (!registry) throw new Error("this Docker session has no registry to log in to");
      const signedIn = await registry.provider.login({ docker, config }, registryHost, registry.config, registry.tools);
      loggedIn.add(registryHost);
      if (signedIn) log(`docker: logged in to ${registryHost} in a temporary config (removed at exit)`);
    },
    close() {
      rmSync(config, { recursive: true, force: true });
    },
  };
}

export async function imageExists(session: DockerSession, ref: string): Promise<boolean> {
  return (await session.docker(["image", "inspect", ref], { allowFailure: true })).code === 0;
}

export async function inspectImage(session: DockerSession, ref: string): Promise<ImageInspect> {
  const [image] = JSON.parse((await session.docker(["image", "inspect", ref])).stdout) as ImageInspect[];
  return image;
}

/** docker buildx build for `platform` (the cloud's linux/amd64 unless the local profile passes its node's), no provenance, loaded into the local engine. */
export async function build(
  session: DockerSession,
  {
    context,
    dockerfile,
    tag,
    buildArgs = [],
    platform = PLATFORM,
    quiet = false,
  }: { context: string; dockerfile?: string; tag: string; buildArgs?: [string, string][]; platform?: string; quiet?: boolean },
): Promise<void> {
  const args = ["buildx", "build", "--platform", platform, "--provenance=false", "--load", "--tag", tag];
  if (dockerfile) args.push("--file", dockerfile);
  // Plain build arguments only (parseBuildArgs refuses secret-looking ones).
  for (const [name, value] of buildArgs) args.push("--build-arg", `${name}=${value}`);
  args.push(context);
  // quiet: the log is held and only a failure shows it (the error carries docker's stderr).
  await session.docker(args, { inherit: !quiet });
}

/** Lists every path in the image's merged filesystem (docker create + export, no run). */
export async function listImageFiles(session: DockerSession, ref: string, platform: string = PLATFORM): Promise<string[]> {
  const id = (await session.docker(["create", "--platform", platform, ref])).stdout.trim();
  try {
    return await new Promise<string[]>((resolvePromise, reject) => {
      const exporter = spawn("docker", ["export", id], { env: { ...process.env, ...session.env }, stdio: ["ignore", "pipe", "pipe"] });
      const tar = spawn("tar", ["-tf", "-"], { stdio: ["pipe", "pipe", "pipe"] });
      exporter.stdout.pipe(tar.stdin);
      let names = "";
      let errors = "";
      tar.stdout.setEncoding("utf8").on("data", (chunk) => (names += chunk));
      exporter.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
      tar.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
      tar.on("close", (code) => {
        if (code !== 0) reject(new Error(`listing ${ref} failed: ${errors.trim()}`));
        else resolvePromise(names.split("\n").filter(Boolean));
      });
      exporter.on("error", reject);
      tar.on("error", reject);
    });
  } finally {
    await session.docker(["rm", id], { allowFailure: true });
  }
}

/**
 * The platform contract, checked on the local image before anything is pushed. Returns
 * { warnings } and throws with every problem. `baseFiles` (static apps): the base image's own
 * file list, so only what the app added is screened strictly.
 */
export async function checkImage(
  session: DockerSession,
  ref: string,
  {
    type,
    baseFiles = null,
    allowPaths = [],
    platform = PLATFORM,
    sizeLimit = LIMITS.imageBytes,
  }: { type: NormalizedManifest["type"]; baseFiles?: string[] | null; allowPaths?: string[]; platform?: string; sizeLimit?: number },
): Promise<ImageCheck> {
  const image = await inspectImage(session, ref);
  const problems: string[] = [];
  const warnings: string[] = [];
  if (`${image.Os}/${image.Architecture}` !== platform) problems.push(`platform is ${image.Os}/${image.Architecture}, the cluster runs ${platform}`);
  // A recipe may raise the limit (image.sizeLimitMiB, at most 2 GiB).
  if (image.Size > sizeLimit) problems.push(`size ${image.Size} bytes is more than ${sizeLimit}`);
  else if (image.Size > LIMITS.imageWarnBytes) warnings.push(`size ${image.Size} bytes is large for an internal tool`);
  const user = image.Config?.User ?? "";
  const root = user === "" || /^(0|root)(:|$)/.test(user);
  if (type === "static" && root) problems.push(`USER is ${JSON.stringify(user)}; the static base runs as 101`);
  if (type === "container" && root) {
    warnings.push(`USER is ${JSON.stringify(user)} (root); the cluster runs the container as uid ${SMOKE_CONTAINER_UID} anyway, so it must not need root`);
  }
  if (type === "static" && !Object.hasOwn(image.Config?.ExposedPorts ?? {}, "8080/tcp"))
    problems.push("does not expose 8080 (not built from the static base?)");

  const files = await listImageFiles(session, ref, platform);
  const base = baseFiles ? new Set(baseFiles) : null;
  const secrets = files
    .filter((file) => !base || !base.has(file))
    .map((file): [string, string | null] => [file, secretReason(file, { image: true })])
    .filter(([, reason]) => reason);
  // --allow-path accepts a flagged file the deployer has looked at; one that is not
  // flagged is an error, so an allowance never outlives the file it was for.
  const allowed = new Set(allowPaths);
  for (const [file, reason] of secrets) {
    if (allowed.has(file)) warnings.push(`${file}: ${reason}, accepted by --allow-path`);
    else problems.push(`${file}: ${reason} (if you have looked and it holds no secret: --allow-path ${file})`);
  }
  for (const path of allowed) if (!secrets.some(([file]) => file === path)) problems.push(`--allow-path ${path}: not flagged in this image (remove it)`);
  if (problems.length) throw new Error(`the image breaks the platform contract:\n  ${problems.join("\n  ")}`);
  return { warnings, files: files.length, size: image.Size, id: image.Id, user };
}

const sleep = (ms: number) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));

async function waitFor<T>(check: () => Promise<T>, { timeoutMs, everyMs = 1000 }: { timeoutMs: number; everyMs?: number }): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: Error | undefined;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out${last ? `: ${last.message}` : ""}`);
}

const tcpOpen = (host: string, port: number) =>
  new Promise<boolean>((resolvePromise) => {
    const socket = connect({ host, port, timeout: 1000 });
    socket.on("connect", () => {
      socket.destroy();
      resolvePromise(true);
    });
    socket.on("error", () => resolvePromise(false));
    socket.on("timeout", () => {
      socket.destroy();
      resolvePromise(false);
    });
  });

/**
 * Runs the image as the cluster would and checks it answers: read-only root filesystem, /tmp as
 * a small tmpfs (the cluster's emptyDir), every capability dropped, no privilege escalation, a
 * non-root uid, 127.0.0.1 only. Static: GET /healthz, /, a deep link (index.html fallback), and
 * POST refused. Container web: the port accepts TCP (the cluster's readiness probe). Worker: still
 * running after 10 seconds. The container is removed whatever happens.
 */
export async function smokeTest(
  session: DockerSession,
  ref: string,
  {
    type,
    kind,
    port,
    command = null,
    env = {},
    log = console.log,
    platform = PLATFORM,
  }: {
    type: NormalizedManifest["type"];
    kind: NormalizedManifest["kind"];
    port?: number | null;
    command?: string[] | null;
    env?: Record<string, string>;
    log?: Log;
    platform?: string;
  },
): Promise<string[]> {
  const isStatic = type === "static";
  const uid = isStatic ? SMOKE_STATIC_UID : SMOKE_CONTAINER_UID;
  const containerPort = isStatic ? 8080 : port;
  const args = [
    "run",
    "--detach",
    "--platform",
    platform,
    "--read-only",
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${isStatic ? "32m" : "128m"}`,
    "--user",
    `${uid}:${uid}`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    isStatic ? "256m" : "1g",
    "--label",
    "dev.offmenu.smoke-test=1",
  ];
  if (containerPort) args.push("--publish", `127.0.0.1::${containerPort}`);
  // The manifest's plain env and command, as the cluster runs them.
  for (const [name, value] of Object.entries(env)) args.push("--env", `${name}=${value}`);
  if (command) args.push("--entrypoint", command[0]);
  args.push(ref);
  if (command) args.push(...command.slice(1));
  const id = (await session.docker(args)).stdout.trim();
  const results: string[] = [];
  try {
    const running = async () => (await session.docker(["inspect", "--format", "{{.State.Running}}", id])).stdout.trim() === "true";
    if (kind === "worker") {
      await sleep(10_000);
      if (!(await running())) throw new Error("the worker exited within 10 seconds");
      results.push("worker still running after 10 s");
    } else {
      const mapped = (await session.docker(["port", id, `${containerPort}/tcp`])).stdout.trim().split("\n")[0];
      const [host, hostPort] = [mapped.slice(0, mapped.lastIndexOf(":")), Number(mapped.slice(mapped.lastIndexOf(":") + 1))];
      if (isStatic) {
        const base = `http://${host}:${hostPort}`;
        await waitFor(async () => (await fetch(`${base}/healthz`)).status === 200, { timeoutMs: 60_000 });
        const expect = async (method: string, path: string, status: number, check?: (response: Response, body: string) => void) => {
          const response = await fetch(`${base}${path}`, { method, redirect: "manual" });
          const body = await response.text();
          if (response.status !== status) throw new Error(`${method} ${path}: ${response.status}, expected ${status}`);
          if (check) check(response, body);
          results.push(`${method} ${path} ${response.status}`);
        };
        await expect("GET", "/healthz", 200, (_, body) => {
          if (body !== "ok\n") throw new Error(`GET /healthz: body ${JSON.stringify(body)}`);
        });
        const html = (response: Response) => {
          if (!/^text\/html/.test(response.headers.get("content-type") ?? "")) throw new Error("not text/html");
        };
        await expect("GET", "/", 200, html);
        await expect("GET", "/offmenu-smoke-test/deep/link", 200, html);
        await expect("POST", "/", 405);
      } else {
        await waitFor(() => tcpOpen(host, hostPort), { timeoutMs: 60_000 });
        await sleep(2000);
        if (!(await running())) throw new Error("the container exited after opening its port");
        results.push(`TCP ${containerPort} open`);
      }
    }
    log(`smoke test passed as uid ${uid}, read-only root, no capabilities: ${results.join(", ")}`);
  } catch (error) {
    const logs = await session.docker(["logs", "--tail", "30", id], { allowFailure: true });
    throw new Error(`smoke test failed: ${error.message}\n--- container log (last 30 lines)\n${(logs.stdout + logs.stderr).trim()}`);
  } finally {
    await session.docker(["rm", "--force", id], { allowFailure: true });
  }
  return results;
}

/**
 * Whether the engine keeps images in containerd's store, where a pull of one platform of an index keeps the index: a
 * push of it then needs `--platform` (Docker 28 and later), or Docker tries to push platforms it does not have.
 */
export async function containerdStore(session: DockerSession): Promise<boolean> {
  const status = await session.docker(["info", "--format", "{{json .DriverStatus}}"], { allowFailure: true });
  return status.code === 0 && status.stdout.includes("io.containerd.snapshotter");
}

/**
 * CHANGES STATE (the registry). Pushes a local tag; returns the digest docker reports. `platform`:
 * the one platform of a pulled index to push, passed as --platform when the engine keeps the index.
 */
export async function push(session: DockerSession, tag: string, { platform }: { platform?: string } = {}): Promise<string | null> {
  const args = ["push", tag];
  if (platform && (await containerdStore(session))) {
    const client = (await session.docker(["version", "--format", "{{.Client.Version}}"], { allowFailure: true })).stdout.trim();
    if (Number(client.split(".")[0]) < 28)
      throw new Error(
        `docker push --platform needs a Docker client of version 28 or later with the containerd image store (this one is ${client || "unknown"})`,
      );
    args.splice(1, 0, "--platform", platform);
  }
  const result = await session.docker(args);
  const match = result.stdout.match(/digest: (sha256:[0-9a-f]{64})/);
  return match ? match[1] : null;
}
