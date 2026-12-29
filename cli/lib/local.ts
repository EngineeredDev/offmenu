// `offmenu up` and `offmenu down`, the local profile's lifecycle.
//
// up creates one kind cluster, one registry container and one state folder, all named from the local
// configuration, and installs the platform into the cluster in order. down removes
// exactly those. Both act only on what carries this installation's id (judgeUp, judgeDown), and every
// kubectl, helm and kind call goes through LocalTools, which names the state folder's kubeconfig and
// the local profile's context on each one, so no call can reach another cluster or read ~/.kube/config.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { expandHome, resolveConfig } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { MARKER, MARKER_TEXT } from "../../generator/cli.ts";
import { LOCAL_PINNED, fluxLayout, siteUrl } from "../../generator/records.ts";
import type { FluxLayout } from "../../generator/records.ts";
import { FLUX_MARKER, INDEX_KUSTOMIZATION, LEGACY_KUSTOMIZATION } from "../../generator/flux.ts";
import { REPO, run } from "../../infra/scripts/lib.ts";
import type { RunOptions, RunResult } from "../../infra/scripts/lib.ts";
import {
  bucketsByPurpose,
  DEPLOY_LOG_LOCK_DAYS,
  ensureLocalCredentials,
  newLitestreamKey,
  laptopS3Store,
  localBuckets,
  serverSecret,
  withStorageForward,
} from "../../infra/scripts/storage-local.ts";
import type { ApiFetch } from "../../providers/storage/gcs.ts";
import { probe, writeProbeRecord } from "../../providers/storage/probe.ts";
import type { BucketPurpose } from "../../providers/storage/probe.ts";
import { PreconditionFailed, StoreError } from "../../providers/storage/types.ts";
import { RegistryError, registryProvider } from "../../providers/registry/index.ts";
import { FIELD_MANAGER, setup } from "../../platform/local/identity/setup.ts";
import type { Kubectl } from "../../platform/local/identity/setup.ts";
import { render, writeTree } from "../../platform/render.ts";
import { UsageError } from "./deploy.ts";
import type { DownResult, Report, UpResult } from "./json.ts";

export { FIELD_MANAGER };

/** The checked-in local template. */
export const LOCAL_TEMPLATE = join(REPO, "examples/config/local.json");
/** The kind release this code was written and tested against; mise.toml pins it. */
export const KIND_VERSION = "v0.30.0";
/** The local registry (Apache-2.0), by digest. */
export const REGISTRY_IMAGE = "docker.io/library/registry:3.0.0@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e";
/** Litestream v0.5.18 as published upstream; up copies it into the local registry. */
export const LITESTREAM_UPSTREAM = "docker.io/litestream/litestream@sha256:0ba1cdbb2d0be8876e27b1e646dc031309b7e3928e0ed91503ebaa73ff7e2c5d";
/** The docker label that carries the installation id on the registry container. */
export const INSTALL_LABEL = "dev.offmenu.install";
/** The docker label kind puts on every node container of a cluster. */
export const KIND_CLUSTER_LABEL = "io.x-k8s.kind.cluster";
/** The node port of the stand-in's browser Service (platform/local/identity/services.yaml), mapped to 127.0.0.1:<local.port>. */
export const STANDIN_NODE_PORT = 30080;
/** The tag every image up builds or copies carries in the local registry. */
export const IMAGE_TAG = "local";
export const ENVOY_GATEWAY = {
  version: "v1.10.0",
  crdsChart: "oci://docker.io/envoyproxy/gateway-crds-helm",
  chart: "oci://docker.io/envoyproxy/gateway-helm",
  release: "eg",
  namespace: "envoy-gateway-system",
};
const ID = /^[0-9a-f]{32}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const UP_JSON = "up.json";

type Log = (line: string) => void;

// ---------------------------------------------------------------------------------------------
// The local configuration.

/** The template up and down work from: --config, else $OFFMENU_CONFIG, else examples/config/local.json. Refuses any other profile. */
export function loadLocalTemplate(
  command: "up" | "down",
  path: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { raw: Record<string, unknown>; config: PlatformConfig; path: string } {
  const file = path || env.OFFMENU_CONFIG || LOCAL_TEMPLATE;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new UsageError(`offmenu ${command}: ${file}: ${error.code ? `cannot read it (${error.code})` : `not valid JSON: ${error.message}`}`, {
      code: "config_invalid",
    });
  }
  if (raw?.profile !== "local")
    throw new UsageError(
      `offmenu ${command}: refuses ${file}: profile ${JSON.stringify(raw?.profile)}; up and down act only on a local profile configuration (examples/config/local.json), never on a real installation`,
      { code: "profile_refused" },
    );
  let config: PlatformConfig;
  try {
    config = resolveConfig(raw, file);
  } catch (error) {
    throw new UsageError(error.message, { code: "config_invalid" });
  }
  return { raw, config, path: file };
}

/** What only up can know, written over the template's placeholders. */
export interface UpValues {
  /** The `kind` docker network's IPv4 range. */
  nodeRange: string;
  /** The kind node's address, where the API server listens. */
  apiServer: string;
  /** The pair Litestream signs with on this installation's S3 server. */
  litestreamKey: { accessKeyId: string; secretAccessKey: string };
  /** Digests in the local registry. */
  staticBase: string;
  litestream: string;
}

/**
 * The local configuration up writes to <cluster.stateDir>/config.json: the template's stored keys with
 * the values only up knows, checked by the loader. Throws for anything but a local template.
 */
export function localConfig(raw: Record<string, unknown>, values: UpValues, source: string): { raw: Record<string, unknown>; config: PlatformConfig } {
  if (raw.profile !== "local") throw new Error(`${source}: profile must be "local": up writes a local configuration only`);
  for (const digest of [values.staticBase, values.litestream]) if (!DIGEST.test(digest)) throw new Error(`not an image digest: ${digest}`);
  const registry = raw.registry as string;
  const staticImage = `${registry}/static-base@${values.staticBase}`;
  const out = structuredClone(raw) as Record<string, any>;
  out.staticBaseImage = staticImage;
  out.staticBaseImageIsPlaceholder = false;
  out.static = { ...out.static, image: staticImage, imageIsPlaceholder: false };
  out.sqlite = { ...out.sqlite, litestreamImage: `${registry}/litestream@${values.litestream}` };
  out.cluster = { ...out.cluster, nodeRange: values.nodeRange, apiServer: values.apiServer };
  out.local = { ...out.local, litestreamKey: values.litestreamKey };
  return { raw: out, config: resolveConfig(out, source) };
}

/** The pair an earlier up wrote to config.json, so a second up changes nothing; null when there is none. */
function keptLitestreamKey(configJson: string): UpValues["litestreamKey"] | null {
  if (!existsSync(configJson)) return null;
  const key = (JSON.parse(readFileSync(configJson, "utf8")) as Partial<PlatformConfig>).local?.litestreamKey;
  return key ?? null;
}

/** The configuration's text without Litestream's key pair: what the portal's image holds, which signs nothing. */
export function withoutLitestreamKey(configText: string): string {
  const raw = JSON.parse(configText) as { local?: Record<string, unknown> };
  if (raw.local) delete raw.local.litestreamKey;
  return `${JSON.stringify(raw, null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Names and paths, all from the configuration.

export interface LocalNames {
  cluster: string;
  context: string;
  node: string;
  registry: string;
  configMap: { namespace: string; name: string };
}

export interface LocalPaths {
  stateDir: string;
  kubeconfig: string;
  upJson: string;
  configJson: string;
  platform: string;
  kindYaml: string;
  /** The sleep controller's Deployment with the digest built on this laptop (sleepDeployment). */
  sleep: string;
}

/** Refuses a configuration whose names are not the local profile's pinned ones (the shape check already does; this guards every caller). */
function checkLocal(config: PlatformConfig, home: string): void {
  if (config.profile !== "local") throw new Error("the local profile only");
  for (const key of ["cluster.name", "cluster.context", "cluster.stateDir"] as const) {
    const [group, name] = key.split(".") as ["cluster", "name" | "context" | "stateDir"];
    if (config[group][name] !== LOCAL_PINNED[key]) throw new Error(`${key} must be ${JSON.stringify(LOCAL_PINNED[key])}`);
  }
  if (resolve(expandHome(config.cluster.stateDir, home)) === resolve(expandHome("~/.local/state/offmenu", home)))
    throw new Error("cluster.stateDir is a cloud installation's folder");
}

export function localNames(config: PlatformConfig): LocalNames {
  const cluster = config.cluster.name;
  return {
    cluster,
    context: config.cluster.context,
    node: `${cluster}-control-plane`,
    registry: `${cluster}-registry`,
    configMap: { namespace: "kube-system", name: cluster },
  };
}

export function localPaths(config: PlatformConfig, home?: string): LocalPaths {
  const stateDir = resolve(expandHome(config.cluster.stateDir, home));
  return {
    stateDir,
    kubeconfig: join(stateDir, "kubeconfig"),
    upJson: join(stateDir, UP_JSON),
    configJson: join(stateDir, "config.json"),
    platform: join(stateDir, "platform"),
    kindYaml: join(stateDir, "kind.yaml"),
    sleep: join(stateDir, "sleep-deployment.yaml"),
  };
}

/** The local registry's host and path for the laptop's pushes: 127.0.0.1:<local.registryPort>/<path of the configured registry>. */
export function pushRepository(config: PlatformConfig, image: string): string {
  const path = config.registry.split("/").slice(1).join("/");
  return `127.0.0.1:${config.local!.registryPort}/${path}/${image}`;
}

/** The three images up makes: built from these folders, or copied from upstream. */
export const IMAGES = [
  { name: "static-base", context: "platform/static-base" },
  { name: "offmenu-sleep", context: "platform/sleep/controller" },
  { name: "litestream", upstream: LITESTREAM_UPSTREAM },
] as const;

export const imageTags = (config: PlatformConfig): string[] => IMAGES.map((image) => `${pushRepository(config, image.name)}:${IMAGE_TAG}`);

// ---------------------------------------------------------------------------------------------
// The one way up and down run kubectl, helm, kind and docker.

export type Exec = (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;
export type ExecSync = (command: string, args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };

const spawnText: ExecSync = (command, args, input) => {
  const result = spawnSync(command, args, { input, encoding: "utf8", maxBuffer: 1 << 24 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.error ? result.error.message : (result.stderr ?? "") };
};

/**
 * Runs the tools with the state folder's kubeconfig and the local context on every call: kubectl
 * `--kubeconfig <k> --context <c>`, helm `--kubeconfig <k> --kube-context <c>`, kind `--name <cluster>
 * --kubeconfig <k>`, and KUBECONFIG=<k> in every child's environment (docker's too).
 */
export class LocalTools {
  readonly kubeconfig: string;
  readonly context: string;
  readonly cluster: string;
  readonly exec: Exec;
  readonly execSync: ExecSync;
  constructor({
    kubeconfig,
    context,
    cluster,
    exec = run,
    execSync = spawnText,
  }: {
    kubeconfig: string;
    context: string;
    cluster: string;
    exec?: Exec;
    execSync?: ExecSync;
  }) {
    if (context !== LOCAL_PINNED["cluster.context"]) throw new Error(`the local tools use only the context ${LOCAL_PINNED["cluster.context"]}`);
    this.kubeconfig = kubeconfig;
    this.context = context;
    this.cluster = cluster;
    this.exec = exec;
    this.execSync = execSync;
  }
  private options(options: RunOptions = {}): RunOptions {
    return { ...options, env: { ...options.env, KUBECONFIG: this.kubeconfig } };
  }
  kubectlArgs(args: string[]): string[] {
    return ["--kubeconfig", this.kubeconfig, "--context", this.context, ...args];
  }
  kubectl(args: string[], options?: RunOptions): Promise<RunResult> {
    return this.exec("kubectl", this.kubectlArgs(args), this.options(options));
  }
  /** kubectl for platform/local/identity/setup.ts, which runs it synchronously. */
  kubectlSync(): Kubectl {
    return (args, input) => this.execSync("kubectl", this.kubectlArgs(args), input);
  }
  helm(args: string[], options?: RunOptions): Promise<RunResult> {
    return this.exec("helm", [...args, "--kubeconfig", this.kubeconfig, "--kube-context", this.context], this.options(options));
  }
  /** `kind create cluster` or `kind delete cluster`, always for this cluster and this kubeconfig. */
  kind(verb: "create" | "delete", args: string[] = [], options?: RunOptions): Promise<RunResult> {
    return this.exec("kind", [verb, "cluster", "--name", this.cluster, "--kubeconfig", this.kubeconfig, ...args], this.options(options));
  }
  /** The one kind call that names no cluster and reads no kubeconfig. */
  kindVersion(): Promise<RunResult> {
    return this.exec("kind", ["version"], this.options({ allowFailure: true, timeout: 20_000 }));
  }
  docker(args: string[], options?: RunOptions): Promise<RunResult> {
    return this.exec("docker", args, this.options(options));
  }
  /** Server-side apply of files or folders (`-k`), with the one field manager. */
  apply(sources: { file?: string; kustomization?: string; stdin?: string }[], options?: RunOptions): Promise<RunResult> {
    const args = ["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`];
    let input: string | undefined;
    for (const source of sources) {
      if (source.file) args.push("-f", source.file);
      else if (source.kustomization) args.push("-k", source.kustomization);
      else {
        args.push("-f", "-");
        input = source.stdin;
      }
    }
    return this.kubectl(args, { ...options, input });
  }
}

// ---------------------------------------------------------------------------------------------
// "A cluster I created": what exists, and whether it is ours.

export interface Observed {
  /** absent: no folder; empty: an empty folder; ours: up.json with an id; foreign: anything else. */
  state: "absent" | "empty" | "ours" | "foreign";
  stateId: string | null;
  cluster: { exists: boolean; running: boolean; id: string | null; ports: string[] };
  registry: { exists: boolean; running: boolean; id: string | null; containerId: string | null; ports: string[] };
}

export type UpVerdict = { act: "create" } | { act: "resume"; id: string } | { act: "refuse"; lines: string[] };
export type DownVerdict = { act: "nothing" } | { act: "remove"; id: string } | { act: "refuse"; lines: string[] };

const byHand = (names: LocalNames, paths: LocalPaths, o: Observed): string[] => [
  ...(o.cluster.exists ? [`  kind delete cluster --name ${names.cluster}`] : []),
  ...(o.registry.exists ? [`  docker rm -f -v ${names.registry}`] : []),
  ...(o.state !== "absent" ? [`  rm -rf ${paths.stateDir}`] : []),
];

/** The reasons what exists is not this installation's, one line each; none when every piece that exists carries the state folder's id. */
function disagreements(names: LocalNames, paths: LocalPaths, o: Observed): string[] {
  const lines: string[] = [];
  if (o.state === "foreign") lines.push(`${paths.stateDir} exists but holds no ${UP_JSON} written by offmenu up`);
  const id = o.stateId;
  if (o.cluster.exists) {
    if (!id) lines.push(`a kind cluster ${names.cluster} exists that offmenu up did not create (no ${UP_JSON} in ${paths.stateDir})`);
    else if (!o.cluster.running)
      lines.push(
        `the kind cluster ${names.cluster} is stopped, so its installation id cannot be read (docker start ${names.node}, then run the command again)`,
      );
    else if (o.cluster.id === null)
      lines.push(
        `a kind cluster ${names.cluster} exists without this installation's id (no ConfigMap ${names.configMap.namespace}/${names.configMap.name} readable with ${paths.kubeconfig})`,
      );
    else if (o.cluster.id !== id) lines.push(`the kind cluster ${names.cluster} carries installation id ${o.cluster.id}, the state folder ${id}`);
  }
  if (o.registry.exists) {
    if (!id) lines.push(`a container ${names.registry} exists that offmenu up did not create (no ${UP_JSON} in ${paths.stateDir})`);
    else if (o.registry.id !== id) lines.push(`the container ${names.registry} carries ${INSTALL_LABEL}=${o.registry.id ?? "(none)"}, the state folder ${id}`);
  }
  return lines;
}

/** up: create when nothing exists, resume when everything that exists is ours, refuse otherwise (and touch nothing). */
export function judgeUp(names: LocalNames, paths: LocalPaths, o: Observed): UpVerdict {
  const problems = disagreements(names, paths, o);
  if (problems.length) {
    const only = o.cluster.exists && !o.registry.exists && o.state !== "foreign" && !o.stateId;
    return {
      act: "refuse",
      lines: only
        ? [`offmenu up: a kind cluster ${names.cluster} exists that offmenu up did not create; delete it with \`kind delete cluster --name ${names.cluster}\``]
        : [`offmenu up: refuses: ${problems.join("; ")}. Nothing was changed. If none of it is yours to keep, remove it by hand:`, ...byHand(names, paths, o)],
    };
  }
  if (o.stateId) return { act: "resume", id: o.stateId };
  return { act: "create" };
}

/** down: remove only when everything that exists carries the state folder's id; with nothing there, nothing to do. */
export function judgeDown(names: LocalNames, paths: LocalPaths, o: Observed): DownVerdict {
  if (o.state === "absent" && !o.cluster.exists && !o.registry.exists) return { act: "nothing" };
  const problems = disagreements(names, paths, o);
  if (!o.stateId && !problems.length) problems.push(`${paths.stateDir} holds no ${UP_JSON}`);
  if (problems.length)
    return {
      act: "refuse",
      lines: [`offmenu down: refuses: ${problems.join("; ")}. Nothing was deleted. To remove it by hand:`, ...byHand(names, paths, o)],
    };
  return { act: "remove", id: o.stateId! };
}

function readState(paths: LocalPaths): Pick<Observed, "state" | "stateId"> & { up: UpRecord | null } {
  let entries: string[];
  try {
    entries = readdirSync(paths.stateDir);
  } catch (error) {
    if (error.code === "ENOENT") return { state: "absent", stateId: null, up: null };
    throw error;
  }
  if (!entries.length) return { state: "empty", stateId: null, up: null };
  try {
    const record = JSON.parse(readFileSync(paths.upJson, "utf8")) as UpRecord;
    if (typeof record?.id === "string" && ID.test(record.id)) return { state: "ours", stateId: record.id, up: record };
  } catch {
    // Not ours: no up.json, or not one up wrote.
  }
  return { state: "foreign", stateId: null, up: null };
}

const portsOf = (bindings: string, containerPort: string): string[] => {
  try {
    const parsed = JSON.parse(bindings) as Record<string, { HostIp: string; HostPort: string }[] | null> | null;
    return (parsed?.[containerPort] ?? []).map((b) => `${b.HostIp || "0.0.0.0"}:${b.HostPort}`);
  } catch {
    return [];
  }
};

/** Looks at Docker, the state folder and (only with the state folder's kubeconfig) the cluster's ConfigMap. Changes nothing. */
export async function observe(tools: LocalTools, names: LocalNames, paths: LocalPaths): Promise<Observed & { up: UpRecord | null }> {
  const state = readState(paths);
  const nodes = await tools.docker(["ps", "-a", "--filter", `label=${KIND_CLUSTER_LABEL}=${names.cluster}`, "--format", "{{.ID}}"], { timeout: 30_000 });
  const nodeIds = nodes.stdout.split("\n").filter(Boolean);
  const cluster: Observed["cluster"] = { exists: nodeIds.length > 0, running: false, id: null, ports: [] };
  if (cluster.exists) {
    const inspect = await tools.docker(["inspect", "--format", "{{.State.Running}}\t{{json .HostConfig.PortBindings}}", ...nodeIds], { timeout: 30_000 });
    const rows = inspect.stdout.split("\n").filter(Boolean);
    cluster.running = rows.length > 0 && rows.every((row) => row.startsWith("true\t"));
    cluster.ports = rows.flatMap((row) => portsOf(row.split("\t")[1], `${STANDIN_NODE_PORT}/tcp`));
    if (cluster.running && existsSync(paths.kubeconfig)) {
      const cm = await tools.kubectl(
        ["get", "configmap", "-n", names.configMap.namespace, names.configMap.name, "-o", "jsonpath={.data.id}", "--request-timeout=15s"],
        {
          allowFailure: true,
          timeout: 30_000,
        },
      );
      const id = cm.stdout.trim();
      cluster.id = cm.code === 0 && ID.test(id) ? id : null;
    }
  }
  const registry: Observed["registry"] = { exists: false, running: false, id: null, containerId: null, ports: [] };
  const reg = await tools.docker(
    [
      "inspect",
      "--type",
      "container",
      "--format",
      `{{.Id}}\t{{.State.Running}}\t{{index .Config.Labels "${INSTALL_LABEL}"}}\t{{json .HostConfig.PortBindings}}`,
      names.registry,
    ],
    { allowFailure: true, timeout: 30_000 },
  );
  if (reg.code === 0) {
    const [containerId, running, label, bindings] = reg.stdout.trim().split("\t");
    Object.assign(registry, {
      exists: true,
      running: running === "true",
      id: label && label !== "<no value>" ? label : null,
      containerId,
      ports: portsOf(bindings, "5000/tcp"),
    });
  }
  return { ...state, cluster, registry };
}

// ---------------------------------------------------------------------------------------------
// The commands that work on an installation (deploy, status, publish, log).

/** What a command on the local installation holds: the configuration up wrote, the names and paths, and the one tool runner. */
export interface Installation {
  config: PlatformConfig;
  names: LocalNames;
  paths: LocalPaths;
  tools: LocalTools;
}

/**
 * The installation `offmenu up` made, or a UsageError of one line that says to run it. Every command that
 * acts on the local profile calls this before anything else: the configuration must be the installation's own
 * (`<stateDir>/config.json`, with its digests and ranges, not the template), and the cluster, the registry
 * container and the state folder must exist, run, and carry the same installation id (observe, judgeUp).
 * Nothing here changes anything; no kubeconfig but the state folder's is read.
 */
export async function requireInstallation(
  config: PlatformConfig,
  command: string,
  { home, tools: given }: { home?: string; tools?: LocalTools } = {},
): Promise<Installation> {
  const refuse = (why: string): never => {
    throw new UsageError(`${command}: ${why}; run \`mise exec -- node cli/offmenu.ts up\``, { code: "no_installation" });
  };
  try {
    checkLocal(config, home ?? homedir());
  } catch (error) {
    throw new UsageError(`${command}: ${error.message}`);
  }
  const names = localNames(config);
  const paths = localPaths(config, home);
  let own: PlatformConfig;
  try {
    own = resolveConfig(JSON.parse(readFileSync(paths.configJson, "utf8")), paths.configJson);
  } catch (error) {
    return refuse(
      error.code === "ENOENT"
        ? `there is no local installation (no ${paths.configJson})`
        : `${paths.configJson} is not a configuration offmenu up wrote (${String(error.message).split("\n")[0]})`,
    );
  }
  if (JSON.stringify(own) !== JSON.stringify(config))
    return refuse(`this is not the configuration of the local installation; use the file up wrote: export OFFMENU_CONFIG=${paths.configJson}`);
  const tools = given ?? new LocalTools({ kubeconfig: paths.kubeconfig, context: config.cluster.context, cluster: config.cluster.name });
  if (tools.kubeconfig !== paths.kubeconfig) throw new Error(`the tools must use ${paths.kubeconfig}`);
  const observed = await observe(tools, names, paths);
  const verdict = judgeUp(names, paths, observed);
  if (verdict.act === "refuse") return refuse(verdict.lines[0].replace(/^offmenu up: (refuses: )?/, "").replace(/\. Nothing was changed.*$/, ""));
  if (verdict.act === "create" || !observed.cluster.exists) return refuse(`there is no local cluster ${names.cluster}`);
  if (!observed.cluster.running) return refuse(`the cluster ${names.cluster} is stopped`);
  if (!observed.registry.exists || !observed.registry.running) return refuse(`the registry container ${names.registry} is not running`);
  const local = config.local!;
  if (!observed.registry.ports.includes(`127.0.0.1:${local.registryPort}`))
    return refuse(`the registry publishes ${observed.registry.ports.join(", ") || "no port"}, the configuration says 127.0.0.1:${local.registryPort}`);
  return { config, names, paths, tools };
}

/**
 * CHANGES STATE (Flux's annotations only). Asks Flux to read the manifests bucket now instead of at its next
 * interval, then to apply it: the annotation `reconcile.fluxcd.io/requestedAt` on the Bucket, and, once the Bucket has
 * handled that request, on the Kustomization (design). A Bucket that does not answer in `timeoutMs`
 * is reported and left to Flux's own interval.
 */
export async function requestReconcile(
  tools: LocalTools,
  log: Log,
  {
    timeoutMs = 60_000,
    now = () => `${Date.now()}`,
    pause = 500,
    layout = "single",
  }: { timeoutMs?: number; now?: () => string; pause?: number; layout?: FluxLayout } = {},
): Promise<void> {
  const started = Date.now();
  const token = now();
  const annotate = (kind: string, name: string, allowFailure = false) =>
    tools.kubectl(["-n", "flux-system", "annotate", `${kind}/${name}`, `reconcile.fluxcd.io/requestedAt=${token}`, "--overwrite"], {
      timeout: 60_000,
      allowFailure,
    });
  await annotate("bucket", "offmenu-manifests");
  let handled = false;
  while (Date.now() - started < timeoutMs) {
    const seen = await tools.kubectl(["-n", "flux-system", "get", "bucket", "offmenu-manifests", "-o", "jsonpath={.status.lastHandledReconcileAt}"], {
      allowFailure: true,
      timeout: 30_000,
    });
    if (seen.code === 0 && seen.stdout.trim() === token) {
      handled = true;
      break;
    }
    await new Promise((r) => setTimeout(r, pause));
  }
  // In the per-app layout the index; a new Bucket revision starts every app Kustomization by itself.
  // During a move between layouts the configured one may not exist yet: reported, not an error.
  const kustomization = layout === "per-app" ? INDEX_KUSTOMIZATION : LEGACY_KUSTOMIZATION;
  const asked = await annotate("kustomization", kustomization, true);
  log(
    (handled
      ? `asked Flux to reconcile now: the Bucket read the manifests after ${seconds(Date.now() - started)} s, the Kustomization is asked to apply them`
      : `asked Flux to reconcile now: the Bucket did not answer in ${timeoutMs / 1000} s; Flux will read it at its own interval`) +
      (asked.code === 0 ? "" : `; the Kustomization ${kustomization} could not be asked (${asked.stderr.trim().split("\n").pop()})`),
  );
}

// ---------------------------------------------------------------------------------------------
// State files.

export interface UpRecord {
  id: string;
  createdAt: string;
  cluster: string;
  registryContainer: string;
  /** The image tags up builds or copies on the laptop; down removes exactly these. */
  images: string[];
  versions: { kind: string; envoyGateway: string; registry: string };
}

/** Writes `text` to `path` (mode 0600) only if it differs, so a second up leaves the state folder's files as they were. */
export function writeIfChanged(path: string, text: string): boolean {
  if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  return true;
}

function files(root: string, dir: string = root): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) for (const [k, v] of files(root, path)) out.set(k, v);
    else out.set(relative(root, path), readFileSync(path, "utf8"));
  }
  return out;
}

/** Renders platform/ for `config` into `out`, replacing it only when something differs. */
export function renderPlatform(config: PlatformConfig, out: string): boolean {
  const fresh = `${out}.new`;
  rmSync(fresh, { recursive: true, force: true });
  writeTree(config, fresh);
  const a = files(fresh);
  const b = files(out);
  if (a.size === b.size && [...a].every(([path, text]) => b.get(path) === text)) {
    rmSync(fresh, { recursive: true, force: true });
    return false;
  }
  rmSync(out, { recursive: true, force: true });
  renameSync(fresh, out);
  return true;
}

/**
 * The sleep controller's Deployment as rendered (platform/sleep/deployment.yaml), with the image this
 * laptop built, by digest (the template pins the cloud build and no configuration key
 * holds this image), and OFFMENU_ANNOTATION_PREFIX set to the configuration's annotationPrefix. Throws
 * unless the rendered file names exactly one such image.
 */
export function sleepDeployment(rendered: string, config: PlatformConfig, digest: string): string {
  if (!DIGEST.test(digest)) throw new Error(`not an image digest: ${digest}`);
  const image = `${config.registry}/offmenu-sleep@`;
  const pattern = new RegExp(`${image.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}sha256:[0-9a-f]{64}`, "g");
  const found = rendered.match(pattern) ?? [];
  if (found.length !== 1) throw new Error(`platform/sleep/deployment.yaml names ${found.length} images ${image}sha256:..., not one`);
  // The controller reads its annotation prefix from the environment (platform/sleep/controller/sleep.ts); the
  // live template sets none, so the cloud render is untouched and only this local copy names the prefix.
  const env = /^( *)env:\n( *)- name: OFFMENU_KUBE_TOKEN_FILE\n/m.exec(rendered);
  if (!env || rendered.includes("OFFMENU_ANNOTATION_PREFIX"))
    throw new Error("platform/sleep/deployment.yaml has no env list to add OFFMENU_ANNOTATION_PREFIX to, or sets it already");
  const prefix = `${env[2]}- name: OFFMENU_ANNOTATION_PREFIX\n${env[2]}  value: ${JSON.stringify(config.annotationPrefix)}\n`;
  return rendered.replace(pattern, `${image}${digest}`).replace(env[0], `${env[1]}env:\n${prefix}${env[2]}- name: OFFMENU_KUBE_TOKEN_FILE\n`);
}

/** The containerd mirror file in the node: the configured registry's host is the local registry container. */
export const hostsToml = (registryContainer: string): string => `[host."http://${registryContainer}:5000"]\n  capabilities = ["pull", "resolve"]\n`;

// ---------------------------------------------------------------------------------------------
// up

/** The steps of up, in order. */
export const UP_STEPS = [
  { n: 0, key: "preflight", title: "preflight", lookAt: "the line above; docker version; mise install" },
  { n: 1, key: "cluster", title: "kind cluster", lookAt: "docker logs <cluster>-control-plane; kind's output above" },
  { n: 2, key: "registry", title: "local registry and the node's mirror", lookAt: "docker logs <registry>" },
  { n: 3, key: "images", title: "images built and copied on the laptop, pushed", lookAt: "the docker build output above; docker buildx ls" },
  { n: 4, key: "crds", title: "CRDs: Gateway API, Envoy Gateway, Flux", lookAt: "kubectl get crd" },
  { n: 5, key: "config", title: "local configuration and platform render", lookAt: "<stateDir>/config.json; node config/load.ts <stateDir>/config.json" },
  { n: 6, key: "policies", title: "admission policies and the applier's RBAC", lookAt: "kubectl get validatingadmissionpolicy" },
  {
    n: 7,
    key: "workloads",
    title: "Envoy Gateway, Flux, S3 server, stand-in, network policies",
    lookAt: "kubectl get pods -A; helm -n envoy-gateway-system status eg",
  },
  { n: 8, key: "gateway", title: "Gateway programmed", lookAt: "kubectl -n envoy-gateway-system describe gateway offmenu" },
  {
    n: 9,
    key: "storage",
    title: "Flux, S3 server and stand-in ready; buckets; capability probe; sync",
    lookAt:
      "kubectl -n flux-system get bucket,kustomization; kubectl -n offmenu-storage logs deploy/storage; mise exec -- node cli/offmenu.ts doctor --probe-storage",
  },
  { n: 10, key: "sleep", title: "sleep controller", lookAt: "kubectl -n offmenu-sleep describe deploy controller" },
  { n: 11, key: "portal", title: "portal", lookAt: "" },
] as const;

export type StepKey = (typeof UP_STEPS)[number]["key"];

export interface UpOptions {
  log?: Log;
  home?: string;
  fetchImpl?: typeof fetch;
  /** Whether 127.0.0.1:<port> is free; tests stand it in. */
  portFree?: (port: number) => Promise<boolean>;
  newId?: () => string;
  platform?: NodeJS.Platform;
  /** The laptop's route to the local S3 server; tests stand it in. */
  storageForward?: typeof withStorageForward;
  /**
   * Step 11: `offmenu deploy portal` with the build context and the apps folder it is given (cli/offmenu.ts
   * passes its own main, so up and the command are one code path). Returns the command's exit code.
   */
  deployPortal?: (request: PortalRequest, log: Log) => Promise<number>;
  /** Show step 11's build log and publish plan; without it they are shown only when the step fails. */
  verbose?: boolean;
  /** What `--json` prints (cli/lib/json.ts): filled in as the steps run. */
  report?: Report;
}

/** What up asks `offmenu deploy portal` to do. */
export interface PortalRequest {
  /** The configuration up wrote (<stateDir>/config.json). */
  configPath: string;
  /** A build context holding the portal's files, with that configuration as generator/platform.json. */
  context: string;
  dockerfile: string;
  apps: string;
}

/** Whether nothing listens on 127.0.0.1:<port>. A port this process may not bind (below 1024 on Linux) counts as free: Docker binds it, not this process. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolvePort(error.code !== "EADDRINUSE"));
    server.listen(port, "127.0.0.1", () => server.close(() => resolvePort(true)));
  });
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);
const lastLines = (text: string, n = 6) => text.trim().split("\n").slice(-n).join("\n    ");

class StepFailure extends Error {}
/** A refusal: printed as it is, with nothing added. */
class Refusal extends Error {}

/** The URL of a host of the local domain, with :<local.port> when the port is not 80 (generator/records.ts siteUrl, the one helper). */
export const localUrl = (config: PlatformConfig, host: string, path = "/"): string => siteUrl(config, host, path);

interface Images {
  staticBase: string;
  sleep: string;
  litestream: string;
}

/**
 * The local registry's digest for `<registry path>/<image>:<tag>`, from its API (the Docker-Content-Digest header),
 * through the registry provider (`oci`, which in the local profile asks 127.0.0.1:<local.registryPort>).
 */
export async function registryDigest(fetchImpl: typeof fetch, config: PlatformConfig, image: string, tag: string = IMAGE_TAG): Promise<string> {
  const path = config.registry.split("/").slice(1).join("/");
  let digest: string | null;
  try {
    digest = await registryProvider(config).digestOf(`${config.registry}/${image}:${tag}`, config, { fetch: fetchImpl });
  } catch (error) {
    throw new Error(`the local registry does not show ${path}/${image}:${tag} (${error instanceof RegistryError ? error.message : "no answer"})`, {
      cause: error,
    });
  }
  if (!digest || !DIGEST.test(digest)) throw new Error(`the local registry does not show ${path}/${image}:${tag} (404)`);
  return digest;
}

async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${what} did not happen in ${timeoutMs / 1000} s`);
}

/**
 * CHANGES STATE. `offmenu up`: the steps of UP_STEPS, each idempotent; returns the exit code. Prints
 * one line per step with its duration and the total; on a failure, which step failed and what to look at.
 */
export async function up(
  template: { raw: Record<string, unknown>; config: PlatformConfig; path: string },
  tools: LocalTools,
  options: UpOptions = {},
): Promise<number> {
  const { log = console.log, home, fetchImpl = fetch, newId = () => randomBytes(16).toString("hex"), platform = process.platform } = options;
  const isFree = options.portFree ?? portFree;
  const started = Date.now();
  const { config: base } = template;
  checkLocal(base, home ?? homedir());
  const names = localNames(base);
  const paths = localPaths(base, home);
  if (tools.kubeconfig !== paths.kubeconfig) throw new Error(`the tools must use ${paths.kubeconfig}`);
  const local = base.local!;

  let id = "";
  let observed!: Awaited<ReturnType<typeof observe>>;
  let images: Promise<Images> | null = null;
  let imagesStarted = 0;
  let registryReady!: () => void;
  const registryUp = new Promise<void>((r) => (registryReady = r));
  let config!: PlatformConfig;
  let imagesDone: Images | null = null;
  let arch = "";
  let crdPolicies = "";

  const steps: UpResult["steps"] = [];
  const report = options.report;
  let resumed = false;
  const step = async (key: StepKey, body: () => Promise<string>): Promise<void> => {
    const meta = UP_STEPS.find((s) => s.key === key)!;
    const t0 = Date.now();
    let detail: string;
    try {
      detail = await body();
    } catch (error) {
      if (error instanceof Refusal) {
        log(error.message);
        if (report) report.failure = { code: "up_refused", message: error.message.split("\n")[0], details: { lines: error.message.split("\n") } };
        throw new StepFailure(error.message);
      }
      const look = meta.lookAt.replaceAll("<stateDir>", paths.stateDir).replaceAll("<cluster>", names.cluster).replaceAll("<registry>", names.registry);
      const failedLine = `up failed at step ${meta.n} (${meta.title}) after ${seconds(Date.now() - t0)} s: ${lastLines(String(error.message), 8)}`;
      if (report) {
        report.failure = { code: "up_failed", message: failedLine, details: { step: { n: meta.n, key: meta.key, title: meta.title }, lookAt: look || null } };
        report.result = { steps, stateDir: paths.stateDir, configPath: paths.configJson };
      }
      log(failedLine);
      if (look) log(`  look at: ${look}${meta.n >= 4 ? ` (kubectl --kubeconfig ${paths.kubeconfig} --context ${names.context} ...)` : ""}`);
      log(`  up is safe to run again once that is fixed; offmenu down removes everything it made`);
      throw new StepFailure(error.message);
    }
    log(`${String(meta.n).padStart(2)}  ${meta.title}: ${detail}  ${seconds(Date.now() - t0)} s`);
    steps.push({ n: meta.n, key: meta.key, title: meta.title, detail, seconds: Number(seconds(Date.now() - t0)) });
  };

  const startImages = (nodeArch: string) => {
    imagesStarted = Date.now();
    const platformName = `linux/${nodeArch}`;
    const prepare = IMAGES.map(async (image) => {
      const tag = `${pushRepository(base, image.name)}:${IMAGE_TAG}`;
      if ("upstream" in image) {
        const cached = await tools.docker(["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image.upstream], { allowFailure: true });
        if (cached.code !== 0 || cached.stdout.trim() !== platformName)
          await tools.docker(["pull", "-q", "--platform", platformName, image.upstream], { timeout: 600_000 });
        await tools.docker(["tag", image.upstream, tag]);
      } else {
        await tools.docker(["buildx", "build", "--platform", platformName, "--provenance=false", "--load", "-q", "-t", tag, join(REPO, image.context)], {
          timeout: 900_000,
        });
      }
      return tag;
    });
    images = (async () => {
      const tags = await Promise.all(prepare);
      await registryUp;
      await Promise.all(tags.map((tag) => tools.docker(["push", "-q", tag], { timeout: 600_000 })));
      const [staticBase, sleep, litestream] = await Promise.all(IMAGES.map((image) => registryDigest(fetchImpl, base, image.name)));
      return { staticBase, sleep, litestream };
    })();
    images.catch(() => {});
  };

  try {
    await step("preflight", async () => {
      const absent = (error: Error): RunResult => ({ stdout: "", stderr: error.message, code: 127 });
      const version = await tools.docker(["version", "--format", "{{.Server.Version}}"], { allowFailure: true, timeout: 30_000 }).catch(absent);
      if (version.code !== 0) throw new Error(`Docker does not answer (${lastLines(version.stderr, 1) || "no output"}): start Docker`);
      const engine = version.stdout.trim();
      if (platform === "linux" && Number(engine.split(".")[0]) < 28)
        throw new Error(`Docker ${engine} on Linux publishes 127.0.0.1 ports to the local network; the quickstart needs Docker 28 or later`);
      const kind = await tools.kindVersion().catch(absent);
      if (kind.code !== 0 || !kind.stdout.startsWith(`kind ${KIND_VERSION} `))
        throw new Error(
          `kind ${KIND_VERSION} is needed (${kind.code === 0 ? kind.stdout.trim() : "not found"}): run mise install, then mise exec -- node cli/offmenu.ts up`,
        );
      observed = await observe(tools, names, paths);
      const verdict = judgeUp(names, paths, observed);
      if (verdict.act === "refuse") throw new Refusal(verdict.lines.join("\n"));
      if (observed.cluster.exists && !observed.cluster.ports.includes(`127.0.0.1:${local.port}`))
        throw new Error(
          `the cluster publishes ${observed.cluster.ports.join(", ") || "no port"}, the configuration says 127.0.0.1:${local.port}: run offmenu down first, or use the same local.port`,
        );
      if (observed.registry.exists && !observed.registry.ports.includes(`127.0.0.1:${local.registryPort}`))
        throw new Error(
          `the registry publishes ${observed.registry.ports.join(", ") || "no port"}, the configuration says 127.0.0.1:${local.registryPort}: run offmenu down first, or use the same local.registryPort`,
        );
      for (const [port, key, ours] of [
        [local.port, "local.port", observed.cluster.exists],
        [local.registryPort, "local.registryPort", observed.registry.exists],
      ] as const) {
        if (!ours && !(await isFree(port)))
          throw new Error(
            `127.0.0.1:${port} (${key}) is in use by another program; put another port in a copy of examples/config/local.json and pass --config <copy>`,
          );
      }
      const dockerArch = (await tools.docker(["info", "--format", "{{.Architecture}}"], { timeout: 30_000 })).stdout.trim();
      arch = dockerArch === "aarch64" || dockerArch === "arm64" ? "arm64" : dockerArch === "x86_64" || dockerArch === "amd64" ? "amd64" : "";
      if (!arch) throw new Error(`Docker's architecture ${dockerArch} is not arm64 or amd64`);
      if (verdict.act === "create") {
        id = newId();
        mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
        const record: UpRecord = {
          id,
          createdAt: new Date().toISOString(),
          cluster: names.cluster,
          registryContainer: names.registry,
          images: imageTags(base),
          versions: { kind: KIND_VERSION, envoyGateway: ENVOY_GATEWAY.version, registry: REGISTRY_IMAGE },
        };
        writeIfChanged(paths.upJson, `${JSON.stringify(record, null, 2)}\n`);
      } else id = verdict.id;
      resumed = verdict.act === "resume";
      startImages(arch);
      return `Docker ${engine}, linux/${arch}, kind ${KIND_VERSION}; ${verdict.act === "create" ? `new installation ${id}` : `installation ${id} found, resuming`}`;
    });

    await step("cluster", async () => {
      if (observed.cluster.exists) return `${names.cluster} kept`;
      const kindYaml = render(base).get("kind.yaml");
      if (!kindYaml) throw new Error("platform/local/kind.yaml.tmpl rendered nothing");
      writeIfChanged(paths.kindYaml, kindYaml);
      await tools.kind("create", ["--config", paths.kindYaml, "--wait", "120s"], { timeout: 300_000 });
      await tools.apply([
        {
          stdin: JSON.stringify({
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: { name: names.configMap.name, namespace: names.configMap.namespace, labels: { "app.kubernetes.io/part-of": "offmenu-local" } },
            data: { id },
          }),
        },
      ]);
      return `${names.cluster} created, 127.0.0.1:${local.port} -> node port ${STANDIN_NODE_PORT}, installation id in ${names.configMap.namespace}/${names.configMap.name}`;
    });

    await step("registry", async () => {
      let what: string;
      if (!observed.registry.exists) {
        await tools.docker(
          [
            "run",
            "-d",
            "--name",
            names.registry,
            "--network",
            "kind",
            "-p",
            `127.0.0.1:${local.registryPort}:5000`,
            "-l",
            `${INSTALL_LABEL}=${id}`,
            REGISTRY_IMAGE,
          ],
          { timeout: 300_000 },
        );
        what = "started";
      } else if (!observed.registry.running) {
        await tools.docker(["start", observed.registry.containerId!]);
        what = "restarted";
      } else what = "kept";
      const registryHost = base.registry.split("/")[0];
      await tools.docker(
        ["exec", "-i", names.node, "sh", "-c", `mkdir -p /etc/containerd/certs.d/${registryHost} && cat >/etc/containerd/certs.d/${registryHost}/hosts.toml`],
        { input: hostsToml(names.registry) },
      );
      await waitFor(
        "the local registry answering",
        async () => (await fetchImpl(`http://127.0.0.1:${local.registryPort}/v2/`, { signal: AbortSignal.timeout(2000) })).ok,
        30_000,
      );
      registryReady();
      return `${names.registry} ${what} on 127.0.0.1:${local.registryPort}; the node reads ${registryHost} from it`;
    });

    await step(
      "images",
      async () =>
        `building static-base and offmenu-sleep, copying litestream (linux/${arch}) in the background since step 0; pushed once the registry answers, awaited at step 5`,
    );

    await step("crds", async () => {
      const crds = await tools.helm(
        [
          "template",
          "eg-crds",
          ENVOY_GATEWAY.crdsChart,
          "--version",
          ENVOY_GATEWAY.version,
          "--set",
          "crds.gatewayAPI.enabled=true",
          "--set",
          "crds.gatewayAPI.channel=standard",
          "--set",
          "crds.envoyGateway.enabled=true",
        ],
        { timeout: 180_000 },
      );
      const flux = readFileSync(join(REPO, "platform/flux/install/rendered.yaml"), "utf8")
        .split(/^---$/m)
        .filter((doc) => /^kind: CustomResourceDefinition$/m.test(doc))
        .join("---");
      crdPolicies = crds.stdout
        .split(/^---$/m)
        .filter((doc) => /^kind: ValidatingAdmissionPolicy(Binding)?$/m.test(doc))
        .join("---");
      await tools.apply([{ stdin: `${crds.stdout}\n---\n${flux}` }], { timeout: 180_000 });
      await tools.kubectl(["wait", "--for=condition=Established", "crd", "--all", "--timeout=120s"], { timeout: 180_000 });
      const count = (await tools.kubectl(["get", "crd", "-o", "name"])).stdout.split("\n").filter(Boolean).length;
      return `${count} CRDs established`;
    });

    await step("config", async () => {
      const waited = Date.now();
      imagesDone = await images!;
      const imageLine = `images ready after ${seconds(Date.now() - imagesStarted)} s in the background (waited ${seconds(Date.now() - waited)} s): static-base ${imagesDone.staticBase.slice(7, 19)}, offmenu-sleep ${imagesDone.sleep.slice(7, 19)}, litestream ${imagesDone.litestream.slice(7, 19)}`;
      const network = await tools.docker(["network", "inspect", "kind", "--format", "{{json .IPAM.Config}}"]);
      const ranges = (JSON.parse(network.stdout) as { Subnet?: string }[]).map((c) => c.Subnet ?? "").filter((s) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(s));
      if (ranges.length !== 1) throw new Error(`the kind docker network has ${ranges.length} IPv4 ranges, not one`);
      const slice = await tools.kubectl([
        "get",
        "endpointslice",
        "-n",
        "default",
        "-l",
        "kubernetes.io/service-name=kubernetes",
        "-o",
        "jsonpath={.items[0].endpoints[0].addresses[0]} {.items[0].ports[0].port}",
      ]);
      const [apiServer, apiPort] = slice.stdout.trim().split(" ");
      if (Number(apiPort) !== base.cluster.apiServerPort)
        throw new Error(`the API server listens on ${apiPort}, the configuration says ${base.cluster.apiServerPort}`);
      const written = localConfig(
        template.raw,
        {
          nodeRange: ranges[0],
          apiServer,
          staticBase: imagesDone!.staticBase,
          litestream: imagesDone!.litestream,
          litestreamKey: keptLitestreamKey(paths.configJson) ?? newLitestreamKey(),
        },
        paths.configJson,
      );
      config = written.config;
      const changed = writeIfChanged(paths.configJson, `${JSON.stringify(written.raw, null, 2)}\n`);
      const rendered = renderPlatform(config, paths.platform);
      writeIfChanged(paths.sleep, sleepDeployment(readFileSync(join(paths.platform, "sleep/deployment.yaml"), "utf8"), config, imagesDone!.sleep));
      return `${imageLine}; config.json ${changed ? "written" : "unchanged"} (node range ${ranges[0]}, API server ${apiServer}:${apiPort}); platform/ ${rendered ? "rendered" : "unchanged"}`;
    });

    const p = (path: string) => join(paths.platform, path);
    const policies = [{ file: p("flux/admission/policy.yaml") }, { file: p("flux/admission/binding.yaml") }, { file: p("sleep/admission.yaml") }];
    await step("policies", async () => {
      await tools.apply(policies);
      // The applier's ServiceAccount lives in flux-system: its Namespace, exactly as Flux's install declares it.
      const namespace = readFileSync(p("flux/install/rendered.yaml"), "utf8")
        .split(/^---$/m)
        .find((doc) => /^kind: Namespace$/m.test(doc) && /^ {2}name: flux-system$/m.test(doc));
      if (!namespace) throw new Error("flux/install/rendered.yaml declares no Namespace flux-system");
      await tools.apply([{ stdin: namespace }]);
      await tools.apply([{ file: p("flux/applier.yaml") }]);
      return "offmenu-applier and offmenu-sleep policies, then the applier's RBAC";
    });

    await step("workloads", async () => {
      const envoy = async () => {
        await tools.apply([{ file: p("envoy/namespaces.yaml") }]);
        await tools.apply([{ file: p("envoy/networkpolicies/envoy-gateway-system.yaml") }]);
        const values = p("envoy/values-envoy-gateway.yaml");
        const description = `offmenu up: values sha256:${createHash("sha256").update(readFileSync(values)).digest("hex")}`;
        const history = await tools.helm(["history", ENVOY_GATEWAY.release, "--namespace", ENVOY_GATEWAY.namespace, "--max", "1", "-o", "json"], {
          allowFailure: true,
        });
        let last: { status?: string; chart?: string; description?: string } = {};
        try {
          last = history.code === 0 ? ((JSON.parse(history.stdout) as (typeof last)[]).at(-1) ?? {}) : {};
        } catch {
          last = {};
        }
        if (last.status === "deployed" && last.chart === `gateway-helm-${ENVOY_GATEWAY.version}` && last.description === description) {
          await tools.kubectl(["-n", ENVOY_GATEWAY.namespace, "rollout", "status", "deploy/envoy-gateway", "--timeout=300s"], { timeout: 330_000 });
          return "Envoy Gateway kept";
        }
        await tools.helm(
          [
            "upgrade",
            "--install",
            ENVOY_GATEWAY.release,
            ENVOY_GATEWAY.chart,
            "--version",
            ENVOY_GATEWAY.version,
            "--namespace",
            ENVOY_GATEWAY.namespace,
            "--skip-crds",
            "-f",
            values,
            "--description",
            description,
            "--wait",
            "--timeout",
            "6m",
          ],
          { timeout: 420_000 },
        );
        return "Envoy Gateway installed";
      };
      const flux = async () => {
        await tools.apply([{ kustomization: p("flux") }]);
        await tools.apply([{ file: p("flux/networkpolicies.yaml") }]);
        return "Flux";
      };
      // The S3 server, then its sign-in: the installation's key pair (made once, kept in the state
      // folder with mode 0600) as a Secret the server reads, sent on kubectl's standard input, never as an argument.
      const storage = async () => {
        await tools.apply([{ file: p("storage/storage.yaml") }]);
        // Sensitive, so a failure's error says only that kubectl failed: the runner then leaves out
        // kubectl's stderr, which could echo what it was sent; the stdin itself is never part of an error or a log line.
        await tools.apply([{ stdin: serverSecret(config, ensureLocalCredentials(config, home)) }], { sensitive: true });
        return "S3 server";
      };
      const standin = async () => {
        const lines: string[] = [];
        setup(tools.kubectlSync(), config, { context: names.context, print: (line) => lines.push(line) });
        await tools.apply([{ kustomization: p("identity") }]);
        return `stand-in (${lines.find((l) => l.startsWith("signing key")) ?? "signing key"})`;
      };
      const sleepPolicies = async () => {
        await tools.apply([{ file: p("sleep/namespace.yaml") }]);
        await tools.apply([{ file: p("sleep/networkpolicies.yaml") }]);
        return "sleep network policies";
      };
      const results = await Promise.allSettled([envoy(), flux(), storage(), standin(), sleepPolicies()]);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
      // The API server writes each admission policy's status with server-side apply, once or twice
      // after the policy is created; the next apply of offmenu then moves its managedFields entry
      // last: a new resourceVersion with nothing else changed. Applied once more here, well after
      // step 6, that order settles in this run, so a second up changes nothing.
      await tools.kubectl(["wait", "--for=jsonpath={.status.typeChecking}", "validatingadmissionpolicy", "--all", "--timeout=60s"], { timeout: 90_000 });
      await tools.apply([...policies, ...(crdPolicies ? [{ stdin: crdPolicies }] : [])]);
      return (results as PromiseFulfilledResult<string>[]).map((r) => r.value).join(", ");
    });

    await step("gateway", async () => {
      await tools.apply([{ file: p("envoy/gateway.yaml") }]);
      const { name, namespace } = config.gatewayParentRef;
      await tools.kubectl(["-n", namespace, "wait", "--for=condition=Programmed", `gateway/${name}`, "--timeout=300s"], { timeout: 330_000 });
      return `${namespace}/${name} Programmed for *.${config.domain}`;
    });

    await step("storage", async () => {
      await Promise.all(
        [
          ["flux-system", "source-controller"],
          ["flux-system", "kustomize-controller"],
          ["offmenu-storage", "storage"],
          ["offmenu-identity", "standin"],
        ].map(([ns, deploy]) => tools.kubectl(["-n", ns, "rollout", "status", `deploy/${deploy}`, "--timeout=300s"], { timeout: 330_000 })),
      );
      // Through a port-forward, the installation's own key pair creates the five buckets (create
      // only; the deploy log's with Object Lock), runs the capability probe on each and records it, then a writer's
      // store (which reads those records first) writes the generator's marker. A bucket that fails the probe stops up.
      const buckets = bucketsByPurpose(config);
      const { created, probed, marker } = await (options.storageForward ?? withStorageForward)(
        config,
        async (endpoint) => {
          const admin = laptopS3Store(config, { endpoint, role: "probe", home, fetchImpl: fetchImpl as unknown as ApiFetch });
          const made: string[] = [];
          // The server's S3 port can answer before its filer is ready: the first bucket is retried for up to a minute.
          let first: "created" | "exists" | null = null;
          for (const until = Date.now() + 60_000; first === null;) {
            try {
              first = await admin.createBucket(buckets.manifests);
            } catch (error) {
              const refused = error instanceof StoreError && (error.status === 400 || error.status === 403);
              if (refused || Date.now() > until) throw error;
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
          if (first === "created") made.push(buckets.manifests);
          for (const [purpose, bucket] of Object.entries(buckets) as [BucketPurpose, string][]) {
            if (purpose === "manifests") continue;
            const result = await admin.createBucket(bucket, purpose === "deployLog" ? { objectLockDays: DEPLOY_LOG_LOCK_DAYS } : {});
            if (result === "created") made.push(bucket);
          }
          const passed: string[] = [];
          for (const [purpose, bucket] of Object.entries(buckets) as [BucketPurpose, string][]) {
            const result = await probe(admin, bucket, purpose, { profile: "local" });
            await writeProbeRecord(admin, buckets.manifests, result);
            if (!result.ok) throw new Error(`the capability probe failed on ${bucket}: ${result.lines.filter((l) => !l.endsWith(": ok")).join("; ")}`);
            passed.push(`${bucket} ${result.lines.length}/${result.lines.length}`);
          }
          const writer = laptopS3Store(config, { endpoint, home, fetchImpl: fetchImpl as unknown as ApiFetch });
          // The per-app layout's index reads offmenu/flux/, which holds a marker of its own.
          const markers = [MARKER, ...(fluxLayout(config) === "per-app" ? [FLUX_MARKER] : [])];
          let written = false;
          for (const file of markers) {
            try {
              await writer.put(buckets.manifests, `offmenu/${file}`, Buffer.from(MARKER_TEXT), { ifAbsent: true, contentType: "text/plain" });
              written = true;
            } catch (error) {
              if (error instanceof PreconditionFailed) continue;
              if (error instanceof StoreError) throw new Error(`writing offmenu/${file} in ${buckets.manifests}: ${error.status}`, { cause: error });
              throw error;
            }
          }
          return { created: made, probed: passed, marker: written ? "written" : "kept" };
        },
        { kubeconfig: paths.kubeconfig },
      );
      await tools.apply([{ file: p("flux/sync.yaml") }]);
      const kustomization = fluxLayout(config) === "per-app" ? INDEX_KUSTOMIZATION : LEGACY_KUSTOMIZATION;
      await tools.kubectl(
        ["-n", "flux-system", "wait", "--for=condition=Ready", "bucket/offmenu-manifests", `kustomization/${kustomization}`, "--timeout=180s"],
        {
          timeout: 210_000,
        },
      );
      return `buckets ${created.length ? `created: ${created.length}` : "kept"} of ${localBuckets(config).length}; capability probe passed (${probed.join(", ")}); generator marker ${marker}; Bucket and Kustomization Ready`;
    });

    await step("sleep", async () => {
      await tools.apply([{ file: p("sleep/rbac.yaml") }]);
      await tools.apply([{ file: paths.sleep }]);
      await tools.kubectl(["-n", "offmenu-sleep", "rollout", "status", "deploy/controller", "--timeout=300s"], { timeout: 330_000 });
      return `offmenu-sleep@${imagesDone!.sleep.slice(0, 19)}… running`;
    });

    await step("portal", async () => portalStep(config, paths, options.deployPortal, log, options.verbose === true));
  } catch (error) {
    if (error instanceof StepFailure) return 1;
    throw error;
  }

  if (report) {
    report.result = {
      configPath: paths.configJson,
      stateDir: paths.stateDir,
      kubeconfig: paths.kubeconfig,
      installationId: id,
      resumed,
      steps,
      urls: {
        identity: localUrl(config, config.domain, "/.offmenu/identity"),
        portal: localUrl(config, `portal.${config.domain}`),
        apps: localUrl(config, `<app>.${config.domain}`),
      },
      totalSeconds: Number(seconds(Date.now() - started)),
    } satisfies UpResult;
  }
  log(`up: done in ${seconds(Date.now() - started)} s`);
  log(`  identity page: ${localUrl(config, config.domain, "/.offmenu/identity")}  (choose a user and groups)`);
  log(`  portal:        ${localUrl(config, `portal.${config.domain}`)}`);
  log(
    `  apps:          ${localUrl(config, `<app>.${config.domain}`)}  (manifests in ${relative(REPO, QUICKSTART_APPS)}, the default --apps of the next commands)`,
  );
  log("  for later commands:");
  log(`    export OFFMENU_CONFIG=${paths.configJson}`);
  log("  deploy the samples (the first call prints each app's URL):");
  log("    mise exec -- node cli/offmenu.ts deploy site --dist examples/quickstart/site");
  log("    mise exec -- node cli/offmenu.ts deploy notes --context platform/sqlite/test/notes");
  log(`  kubectl:       kubectl --kubeconfig ${paths.kubeconfig} --context ${names.context} ...`);
  log("  remove everything: mise exec -- node cli/offmenu.ts down");
  return 0;
}

/** The manifests of the quickstart: the portal's, and the two samples (examples/quickstart/README.md); the default `--apps` of the local profile. */
export const QUICKSTART_APPS = join(REPO, "examples/quickstart/apps");

/**
 * The portal's build context for this installation: the files portal/Dockerfile
 * copies, as portal/Dockerfile.dockerignore lists them, with `config` written as generator/platform.json, so the image
 * carries the local configuration and portal/Dockerfile itself is the cloud image's, unchanged. Modes and times are
 * fixed, so the same inputs give the same layers and the same digest. Returns the context folder and the Dockerfile in it.
 */
export function portalContext(configText: string, into: string, repo: string = REPO): { context: string; dockerfile: string } {
  const listed = readFileSync(join(repo, "portal/Dockerfile.dockerignore"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("!"))
    .map((line) => line.slice(1));
  if (!listed.includes("generator/platform.json")) throw new Error("portal/Dockerfile.dockerignore no longer lets generator/platform.json in");
  const put = (path: string, content: string | Buffer) => {
    const target = join(into, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
    writeFileSync(target, content, { mode: 0o644 });
    chmodSync(target, 0o644);
    utimesSync(target, 0, 0);
  };
  for (const path of [...listed, "portal/Dockerfile", "portal/Dockerfile.dockerignore"]) {
    put(path, path === "generator/platform.json" ? configText : readFileSync(join(repo, path)));
  }
  for (const dir of ["portal", "config", "generator", "recipes"]) {
    chmodSync(join(into, dir), 0o755);
    utimesSync(join(into, dir), 0, 0);
  }
  chmodSync(into, 0o755);
  return { context: into, dockerfile: join(into, "portal/Dockerfile") };
}

/**
 * Step 11, the portal: the same code path as `offmenu deploy portal`, with the
 * quickstart's manifest folder and the portal's image built with this installation's configuration in it.
 * Throws when the deploy does not end well; a second up finds the same digest, so the release is unchanged and
 * nothing is uploaded.
 */
export async function portalStep(
  config: PlatformConfig,
  paths: LocalPaths,
  deployPortal: UpOptions["deployPortal"],
  log: Log,
  verbose = true,
): Promise<string> {
  if (!deployPortal) return "skipped: no deploy function was given (a test)";
  const work = mkdtempSync(join(tmpdir(), "offmenu-portal-"));
  try {
    const { context, dockerfile } = portalContext(withoutLitestreamKey(readFileSync(paths.configJson, "utf8")), work);
    const held: string[] = [];
    const show = (line: string) => (verbose ? log(`    ${line}`) : held.push(line));
    const code = await deployPortal({ configPath: paths.configJson, context, dockerfile, apps: QUICKSTART_APPS }, show);
    if (code !== 0) {
      for (const line of held) log(`    ${line}`);
      throw new Error(`offmenu deploy portal ended with exit code ${code}; its output is above`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return `deployed by offmenu deploy portal; ${localUrl(config, `portal.${config.domain}`)}`;
}

// ---------------------------------------------------------------------------------------------
// down

/**
 * CHANGES STATE. `offmenu down`: deletes only what carries this installation's
 * id, and reports anything it could not remove. Returns the exit code.
 */
export async function down(
  template: { config: PlatformConfig },
  tools: LocalTools,
  { log = console.log, home, env = process.env, report }: { log?: Log; home?: string; env?: NodeJS.ProcessEnv; report?: Report } = {},
): Promise<number> {
  const started = Date.now();
  const { config } = template;
  checkLocal(config, home ?? homedir());
  const names = localNames(config);
  const paths = localPaths(config, home);
  if (tools.kubeconfig !== paths.kubeconfig) throw new Error(`the tools must use ${paths.kubeconfig}`);
  const observed = await observe(tools, names, paths);
  const verdict = judgeDown(names, paths, observed);
  const removal: DownResult = { installationId: null, nothingToRemove: false, actions: [], problems: [], leftInPlace: [] };
  if (report) report.result = removal as unknown as Record<string, unknown>;
  if (verdict.act === "refuse") {
    for (const line of verdict.lines) log(line);
    if (report) report.failure = { code: "down_refused", message: verdict.lines[0], details: { byHand: verdict.lines.slice(1).map((line) => line.trim()) } };
    return 1;
  }
  if (verdict.act === "nothing") {
    log(`down: nothing to remove (no cluster ${names.cluster}, no container ${names.registry}, no ${paths.stateDir})`);
    removal.nothingToRemove = true;
    return 0;
  }
  removal.installationId = verdict.id;
  const problems: string[] = [];
  const attempt = async (what: string, body: () => Promise<void>) => {
    const t0 = Date.now();
    try {
      await body();
      log(`  ${what}  ${seconds(Date.now() - t0)} s`);
      removal.actions.push({ what, ok: true, seconds: Number(seconds(Date.now() - t0)), error: null });
    } catch (error) {
      problems.push(`${what}: ${error.message.split("\n")[0]}`);
      log(`  ${what}: FAILED: ${error.message.split("\n")[0]}`);
      removal.actions.push({ what, ok: false, seconds: null, error: error.message.split("\n")[0] });
    }
  };
  log(`down: installation ${verdict.id}`);
  if (observed.cluster.exists) await attempt(`kind cluster ${names.cluster} deleted`, async () => void (await tools.kind("delete", [], { timeout: 300_000 })));
  if (observed.registry.exists) {
    await attempt(`container ${names.registry} and its volume removed`, async () => {
      const again = await tools.docker(
        ["inspect", "--type", "container", "--format", `{{index .Config.Labels "${INSTALL_LABEL}"}}`, observed.registry.containerId!],
        {
          allowFailure: true,
        },
      );
      if (again.code !== 0 || again.stdout.trim() !== verdict.id) throw new Error("its label changed since it was checked; left in place");
      await tools.docker(["rm", "-f", "-v", observed.registry.containerId!]);
    });
  }
  // up.json is a file in the user's folder: only the tags up builds for this configuration are removed.
  const recorded = observed.up?.images ?? [];
  const expected = new Set(imageTags(config));
  const tags = recorded.filter((tag) => expected.has(tag));
  const foreign = recorded.filter((tag) => !expected.has(tag));
  if (foreign.length) log(`  not removed: ${foreign.join(", ")} (up.json lists them, but they are not tags offmenu up builds for this configuration)`);
  if (tags.length) {
    await attempt(`image tags removed (${tags.length})`, async () => {
      for (const tag of tags) {
        const result = await tools.docker(["image", "rm", tag], { allowFailure: true });
        if (result.code !== 0 && !/No such image/i.test(result.stderr)) throw new Error(`${tag}: ${result.stderr.trim()}`);
      }
    });
  }
  await attempt(`${paths.stateDir} removed`, async () => rmSync(paths.stateDir, { recursive: true, force: true }));

  const after = await observe(tools, names, paths);
  if (after.cluster.exists) problems.push(`the kind cluster ${names.cluster} still exists: kind delete cluster --name ${names.cluster}`);
  if (after.registry.exists) problems.push(`the container ${names.registry} still exists: docker rm -f -v ${names.registry}`);
  if (after.state !== "absent") problems.push(`${paths.stateDir} still exists: rm -rf ${paths.stateDir}`);
  log("  left in place: the docker network kind (kind creates it once and every kind cluster on this machine shares it); upstream images in Docker's cache");
  removal.problems = problems;
  removal.leftInPlace = ["the docker network kind", "upstream images in Docker's cache"];
  if (problems.length) {
    const line = `down: finished with ${problems.length} problem(s) in ${seconds(Date.now() - started)} s; not removed:`;
    log(line);
    for (const problem of problems) log(`  ${problem}`);
    if (report) report.failure = { code: "down_incomplete", message: line, details: { problems } };
    return 1;
  }
  log(`down: done in ${seconds(Date.now() - started)} s; nothing of this installation is left`);
  // Every offmenu command reads $OFFMENU_CONFIG when it starts, and that file is gone now.
  if (env.OFFMENU_CONFIG && resolve(env.OFFMENU_CONFIG).startsWith(`${paths.stateDir}/`))
    log(`  OFFMENU_CONFIG names a file down removed: unset OFFMENU_CONFIG`);
  return 0;
}

// ---------------------------------------------------------------------------------------------

/** `offmenu up|down [--config <local template>]`, from cli/offmenu.ts. */
export async function localCommand(
  command: "up" | "down",
  configPath: string | undefined,
  log: Log = console.log,
  env: NodeJS.ProcessEnv = process.env,
  options: Pick<UpOptions, "deployPortal" | "verbose" | "report"> = {},
): Promise<number> {
  const template = loadLocalTemplate(command, configPath, env);
  const paths = localPaths(template.config);
  const tools = new LocalTools({ kubeconfig: paths.kubeconfig, context: template.config.cluster.context, cluster: template.config.cluster.name });
  return command === "up" ? up(template, tools, { log, ...options }) : down(template, tools, { log, report: options.report });
}
