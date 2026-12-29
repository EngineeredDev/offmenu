// A recording Docker, kind, kubectl, helm and mise that answer like the real ones for one local installation: what
// `offmenu up`, `down` and `doctor` run, for cli/json.test.ts. The same answers as fakeWorld in cli/local.test.ts, plus
// the version queries `doctor` makes. Dev-only.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { RunOptions, RunResult } from "../../infra/scripts/lib.ts";
import { INSTALL_LABEL, LocalTools, localPaths } from "../lib/local.ts";
import type { Exec } from "../lib/local.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { fakeS3 } from "../../providers/storage/testdata/fake-s3.ts";

export interface Call {
  command: string;
  args: string[];
  env: Record<string, string> | undefined;
  input?: string;
}

export interface FakeWorldOptions {
  /** What `docker version` does: answers, or fails as when Docker is not running. */
  dockerDown?: boolean;
  registryLabel?: () => string;
  clusterId?: () => string;
  /** The host ports the cluster and the registry publish. */
  clusterPort?: string;
  registryPort?: string;
  kindVersion?: string;
}

export function fakeLocalWorld(config: PlatformConfig, home: string, options: FakeWorldOptions = {}) {
  const calls: Call[] = [];
  const world = { id: "", cluster: false, registry: false, released: false, running: true };
  const registryLabel = options.registryLabel ?? (() => world.id);
  const clusterId = options.clusterId ?? (() => world.id);
  const paths = localPaths(config, home);
  const ok = (stdout = ""): RunResult => ({ stdout, stderr: "", code: 0 });
  const fail = (stderr: string): RunResult => ({ stdout: "", stderr, code: 1 });
  const answer = (command: string, args: string[], input?: string): RunResult => {
    const line = args.join(" ");
    if (command === "mise") return ok("2026.6.1 macos-arm64\n");
    if (command === "docker") {
      if (args[0] === "version") return options.dockerDown ? fail("Cannot connect to the Docker daemon") : ok("29.4.0\n");
      if (options.dockerDown) return fail("Cannot connect to the Docker daemon");
      if (args[0] === "info") return ok("aarch64\n");
      if (args[0] === "ps") return ok(world.cluster ? "node1\n" : "");
      if (args[0] === "inspect" && args.includes("node1"))
        return ok(`${world.running}\t{"30080/tcp":[{"HostIp":"127.0.0.1","HostPort":"${options.clusterPort ?? "80"}"}]}\n`);
      if (args[0] === "inspect" && line.includes(INSTALL_LABEL)) {
        if (!world.registry) return fail("Error: No such container: offmenu-local-registry");
        if (args.includes("--format") && line.includes("{{.Id}}"))
          return ok(`reg123\ttrue\t${registryLabel()}\t{"5000/tcp":[{"HostIp":"127.0.0.1","HostPort":"${options.registryPort ?? "5001"}"}]}\n`);
        return ok(`${registryLabel()}\n`);
      }
      if (args[0] === "run") {
        world.registry = true;
        world.id = args[args.indexOf("-l") + 1].split("=")[1];
        return ok("reg123\n");
      }
      if (args[0] === "rm") {
        world.registry = false;
        return ok();
      }
      if (args[0] === "network") return ok('[{"Subnet":"192.168.97.0/24","Gateway":"192.168.97.1"},{"Subnet":"fc00:f853:ccd:e793::/64"}]\n');
      if (["exec", "buildx", "pull", "tag", "push", "start"].includes(args[0])) return ok();
      if (args[0] === "image") return fail("Error: No such image: x");
    }
    if (command === "kind") {
      if (args[0] === "version") return ok(`${options.kindVersion ?? "kind v0.30.0 go1.24.6 darwin/arm64"}\n`);
      if (args[0] === "create") {
        world.cluster = true;
        mkdirSync(dirname(paths.kubeconfig), { recursive: true });
        writeFileSync(paths.kubeconfig, "apiVersion: v1\n");
        return ok();
      }
      if (args[0] === "delete") {
        world.cluster = false;
        return ok();
      }
    }
    if (command === "kubectl") {
      if (args[0] === "version") return ok("Client Version: v1.36.6\n");
      const rest = args.slice(4);
      if (rest[0] === "get" && rest[1] === "configmap") return world.cluster ? ok(clusterId()) : fail("not found");
      if (rest[0] === "get" && rest[1] === "endpointslice") return ok("192.168.97.2 6443");
      if (rest[0] === "get" && rest[1] === "crd") return ok("crd/a\ncrd/b\n");
      if (rest[0] === "create") return fail('secrets "signing-key" already exists');
      if (rest[0] === "apply" && input?.includes('"kind":"ConfigMap"') && input.includes("offmenu-local")) world.id = JSON.parse(input).data.id;
      return ok();
    }
    if (command === "helm") {
      if (args[0] === "version") return ok("v4.3.1+gc0d08d0\n");
      if (args[0] === "template") return ok("apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: x\n");
      if (args[0] === "history") return world.released ? ok("[]") : fail("Error: release: not found");
      if (args[0] === "upgrade") {
        world.released = true;
        return ok();
      }
    }
    return fail(`fake: unexpected ${command} ${line}`);
  };
  const exec: Exec = async (command: string, args: string[], runOptions: RunOptions = {}) => {
    calls.push({ command, args, env: runOptions.env, input: typeof runOptions.input === "string" ? runOptions.input : undefined });
    const result = answer(command, args, typeof runOptions.input === "string" ? runOptions.input : undefined);
    if (result.code !== 0 && !runOptions.allowFailure) throw new Error(`${command} failed (${result.code}): ${result.stderr}`);
    return result;
  };
  const execSync = (command: string, args: string[], input?: string) => {
    calls.push({ command, args, env: undefined, input });
    if (args.includes("create")) return { status: 1, stdout: "", stderr: 'secrets "signing-key" already exists' };
    return { status: 0, stdout: "", stderr: "" };
  };
  // The port-forward's address (below) is a fake S3 server (the in-cluster SeaweedFS).
  const s3 = fakeS3({ buckets: [], host: "127.0.0.1:1" });
  const fetchImpl = (async (url: string, init: { method?: string } = {}) => {
    if (url.startsWith("http://127.0.0.1:1/")) return s3.fetchImpl(url, init);
    calls.push({ command: "fetch", args: [init.method ?? "GET", url], env: undefined });
    const headers = new Headers(url.includes("/manifests/") ? { "docker-content-digest": `sha256:${"7".repeat(64)}` } : {});
    return { ok: true, status: 200, headers, json: async () => ({}), text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  }) as unknown as typeof fetch;
  const storageForward = (async (_config: unknown, use: (base: string) => Promise<unknown>) => use("http://127.0.0.1:1")) as never;
  const tools = new LocalTools({ kubeconfig: paths.kubeconfig, context: config.cluster.context, cluster: config.cluster.name, exec, execSync });
  return { calls, world, tools, exec, fetchImpl, storageForward, paths };
}

export const stateFile = (config: PlatformConfig, home: string, name: string) => join(localPaths(config, home).stateDir, name);
