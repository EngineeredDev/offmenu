// Run: mise exec -- npx vitest run cli/local.test.ts
// `offmenu up` and `offmenu down`, offline. Docker, kind, kubectl and helm are
// stood in by a recording fake, so these tests show what the commands would run: the configuration
// they write, the kind configuration, the id checks (a disagreement refuses and runs nothing that
// changes anything), the one runner (every kubectl, helm and kind call names the state folder's
// kubeconfig and the local context), what down may remove, and the order of the steps.
// cli/test/local-up-down.sh runs the real commands end to end.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { loadConfig, parseConfig } from "../config/load.ts";
import type { RunOptions, RunResult } from "../infra/scripts/lib.ts";
import { render } from "../platform/render.ts";
import { main, parseLocalCommand } from "./offmenu.ts";
import {
  down,
  imageTags,
  portalContext,
  withoutLitestreamKey,
  QUICKSTART_APPS,
  requestReconcile,
  requireInstallation,
  INSTALL_LABEL,
  judgeDown,
  judgeUp,
  loadLocalTemplate,
  localConfig,
  localNames,
  localPaths,
  LocalTools,
  sleepDeployment,
  UP_STEPS,
  up,
} from "./lib/local.ts";
import type { Observed, PortalRequest } from "./lib/local.ts";
import { fakeS3 } from "../providers/storage/testdata/fake-s3.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const LOCAL_FILE = here("../examples/config/local.json");
const RAW = JSON.parse(readFileSync(LOCAL_FILE, "utf8"));
const TEMPLATE = loadConfig({ path: LOCAL_FILE });
const VALUES = {
  nodeRange: "192.168.97.0/24",
  apiServer: "192.168.97.2",
  staticBase: `sha256:${"1".repeat(64)}`,
  litestream: `sha256:${"2".repeat(64)}`,
  litestreamKey: { accessKeyId: "LITESTREAM0123456789", secretAccessKey: "k".repeat(40) },
};
const homes: string[] = [];
const newHome = () => {
  const home = mkdtempSync(join(tmpdir(), "offmenu-up-home-"));
  homes.push(home);
  return home;
};
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The local configuration.

test("the configuration up writes: every placeholder overwritten, the placeholder flags off, and the loader accepts it", () => {
  const { raw, config } = localConfig(RAW, VALUES, "config.json");
  const reloaded = parseConfig(JSON.stringify(raw), "config.json");
  assert.deepEqual(reloaded, config);
  assert.equal(config.cluster.nodeRange, "192.168.97.0/24");
  assert.equal(config.cluster.apiServer, "192.168.97.2");
  assert.equal(config.static.image, `registry.offmenu.localhost/offmenu/static-base@${VALUES.staticBase}`);
  assert.equal(config.staticBaseImage, config.static.image);
  assert.equal(config.static.imageIsPlaceholder, false);
  assert.equal(config.staticBaseImageIsPlaceholder, false);
  assert.equal(config.sqlite.litestreamImage, `registry.offmenu.localhost/offmenu/litestream@${VALUES.litestream}`);
  const text = JSON.stringify(raw);
  for (const placeholder of ["192.0.2.", "0".repeat(64)]) assert.ok(!text.includes(placeholder), placeholder);
  // Everything else is the template's, and the template itself is unchanged.
  const without = (value: Record<string, unknown>) => {
    const copy = structuredClone(value) as Record<string, Record<string, unknown>>;
    for (const key of ["static", "staticBaseImage", "staticBaseImageIsPlaceholder", "sqlite"]) delete copy[key];
    delete copy.cluster.nodeRange;
    delete copy.local.litestreamKey;
    delete copy.cluster.apiServer;
    return copy;
  };
  assert.deepEqual(without(raw), without(RAW));
  assert.deepEqual(RAW, JSON.parse(readFileSync(LOCAL_FILE, "utf8")));
});

test("the configuration writer refuses a cloud template, a value the loader refuses, and a bad digest", () => {
  const acme = JSON.parse(readFileSync(here("../examples/config/acme.json"), "utf8"));
  assert.throws(() => localConfig(acme, VALUES, "acme.json"), /profile must be "local"/);
  assert.throws(() => localConfig(RAW, { ...VALUES, nodeRange: "not a range" }, "x.json"), /x\.json: cluster\.nodeRange: must match/);
  assert.throws(() => localConfig(RAW, { ...VALUES, staticBase: "sha256:abc" }, "x.json"), /not an image digest/);
});

test("up and down take a local template only: the cloud profile is one line, exit 2, before anything runs", async () => {
  for (const command of ["up", "down"] as const) {
    for (const file of ["../generator/platform.json", "../examples/config/acme.json"]) {
      assert.throws(
        () => loadLocalTemplate(command, here(file), {}),
        (error: Error) => {
          assert.match(error.message, new RegExp(`^offmenu ${command}: refuses .*: profile "cloud"; up and down act only on a local profile configuration`));
          assert.equal(error.message.split("\n").length, 1);
          return true;
        },
      );
    }
    // $OFFMENU_CONFIG is read like --config, and refused the same way.
    assert.throws(() => loadLocalTemplate(command, undefined, { OFFMENU_CONFIG: here("../generator/platform.json") }), /profile "cloud"/);
    assert.equal(loadLocalTemplate(command, undefined, {}).path, LOCAL_FILE);
  }
  const lines: string[] = [];
  await assert.rejects(
    main(["up", "--config", here("../generator/platform.json")], (l) => lines.push(l)),
    /profile "cloud"/,
  );
  assert.deepEqual(lines, []);
  assert.deepEqual(parseLocalCommand(["down", "--config", "x.json"]), { command: "down", config: "x.json", verbose: false });
  assert.deepEqual(parseLocalCommand(["up", "--verbose"]), { command: "up", config: undefined, verbose: true });
  assert.throws(() => parseLocalCommand(["up", "extra"]), /Unexpected argument|positional/i);
});

// ---------------------------------------------------------------------------------------------
// The kind configuration and the sleep controller's Deployment.

test("the kind configuration publishes the stand-in's node port on 127.0.0.1 only, on local.port", () => {
  const other = parseConfig(JSON.stringify({ ...RAW, local: { port: 18080, registryPort: 15001 } }), "other.json");
  for (const [config, port] of [
    [TEMPLATE, 80],
    [other, 18080],
  ] as const) {
    const kind = render(config).get("kind.yaml")!;
    assert.deepEqual(
      [...kind.matchAll(/listenAddress: "([^"]*)"/g)].map((m) => m[1]),
      ["127.0.0.1"],
    );
    assert.deepEqual(
      [...kind.matchAll(/hostPort: (\d+)/g)].map((m) => Number(m[1])),
      [port],
    );
    assert.deepEqual(
      [...kind.matchAll(/containerPort: (\d+)/g)].map((m) => Number(m[1])),
      [30080],
    );
    assert.match(kind, /^name: offmenu-local$/m);
  }
});

test("the sleep controller's Deployment: the rendered file with its image replaced by the built digest and the annotation prefix added", () => {
  const { config } = localConfig(RAW, VALUES, "config.json");
  const rendered = render(config).get("sleep/deployment.yaml")!;
  const digest = `sha256:${"9".repeat(64)}`;
  const out = sleepDeployment(rendered, config, digest);
  const before = rendered.split("\n");
  const after = out.split("\n");
  assert.equal(after.length, before.length + 2);
  const changed = after.filter((line) => !before.includes(line));
  assert.deepEqual(
    changed.map((line) => line.trim()),
    [`image: registry.offmenu.localhost/offmenu/offmenu-sleep@${digest}`, "- name: OFFMENU_ANNOTATION_PREFIX", 'value: "offmenu.localhost/"'],
  );
  const at = after.findIndex((line) => line.includes("OFFMENU_ANNOTATION_PREFIX"));
  assert.equal(after[at - 1].trim(), "env:", "the new variable opens the env list");
  assert.match(after[at + 2], /- name: OFFMENU_KUBE_TOKEN_FILE/);
  assert.equal(after[at].indexOf("-"), after[at + 2].indexOf("-"), "same indentation as the other variables");
  assert.throws(() => sleepDeployment(rendered.replace("offmenu-sleep@", "other@"), config, digest), /names 0 images/);
  assert.throws(() => sleepDeployment(rendered, config, "latest"), /not an image digest/);
  assert.throws(() => sleepDeployment(out, config, digest), /sets it already/);
});

test("the cloud render of the sleep controller names no annotation prefix: the live Deployment is unchanged", () => {
  const cloud = loadConfig({ path: here("../generator/platform.json") });
  assert.ok(!render(cloud).get("sleep/deployment.yaml")!.includes("OFFMENU_ANNOTATION_PREFIX"));
});

// ---------------------------------------------------------------------------------------------
// The id checks.

const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);
const NAMES = localNames(TEMPLATE);
const PATHS = localPaths(TEMPLATE, "/home/test");

type State = Observed["state"];
const STATES: [State, string | null][] = [
  ["absent", null],
  ["empty", null],
  ["ours", ID_A],
  ["foreign", null],
];
const CLUSTERS: Observed["cluster"][] = [
  { exists: false, running: false, id: null, ports: [] },
  { exists: true, running: true, id: ID_A, ports: ["127.0.0.1:80"] },
  { exists: true, running: true, id: ID_B, ports: ["127.0.0.1:80"] },
  { exists: true, running: true, id: null, ports: ["127.0.0.1:80"] },
  { exists: true, running: false, id: null, ports: ["127.0.0.1:80"] },
];
const REGISTRIES: Observed["registry"][] = [
  { exists: false, running: false, id: null, containerId: null, ports: [] },
  { exists: true, running: true, id: ID_A, containerId: "c1", ports: ["127.0.0.1:5001"] },
  { exists: true, running: false, id: ID_A, containerId: "c1", ports: ["127.0.0.1:5001"] },
  { exists: true, running: true, id: ID_B, containerId: "c1", ports: ["127.0.0.1:5001"] },
  { exists: true, running: true, id: null, containerId: "c1", ports: ["127.0.0.1:5001"] },
];

test("the id checks: up and down act only when every piece that exists carries the state folder's id; every other combination refuses", () => {
  let combinations = 0;
  for (const [state, stateId] of STATES)
    for (const cluster of CLUSTERS)
      for (const registry of REGISTRIES) {
        combinations++;
        const o: Observed = { state, stateId, cluster, registry };
        const clusterOurs = !cluster.exists || (cluster.running && cluster.id === stateId);
        const registryOurs = !registry.exists || registry.id === stateId;
        const agree = state !== "foreign" && clusterOurs && registryOurs && (stateId !== null || (!cluster.exists && !registry.exists));
        const u = judgeUp(NAMES, PATHS, o);
        const d = judgeDown(NAMES, PATHS, o);
        const where = JSON.stringify(o);
        if (!agree) {
          assert.equal(u.act, "refuse", where);
          assert.equal(d.act, "refuse", where);
          continue;
        }
        assert.equal(u.act, stateId ? "resume" : "create", where);
        if (u.act === "resume") assert.equal(u.id, ID_A);
        const nothing = state === "absent" && !cluster.exists && !registry.exists;
        assert.equal(d.act, nothing ? "nothing" : stateId ? "remove" : "refuse", where);
      }
  assert.equal(combinations, 100);
});

test("the refusals say what to run by hand; a foreign kind cluster alone is one line", () => {
  const foreign: Observed = { state: "absent", stateId: null, cluster: CLUSTERS[3], registry: REGISTRIES[0] };
  const u = judgeUp(NAMES, PATHS, foreign);
  assert.deepEqual(u, {
    act: "refuse",
    lines: ["offmenu up: a kind cluster offmenu-local exists that offmenu up did not create; delete it with `kind delete cluster --name offmenu-local`"],
  });
  const d = judgeDown(NAMES, PATHS, { state: "ours", stateId: ID_A, cluster: CLUSTERS[2], registry: REGISTRIES[3] });
  assert.equal(d.act, "refuse");
  if (d.act === "refuse") {
    assert.match(d.lines[0], /^offmenu down: refuses: .*carries installation id b+.*Nothing was deleted/);
    assert.deepEqual(d.lines.slice(1), [
      "  kind delete cluster --name offmenu-local",
      "  docker rm -f -v offmenu-local-registry",
      "  rm -rf /home/test/.local/state/offmenu-local",
    ]);
  }
});

// ---------------------------------------------------------------------------------------------
// The runner, and a whole up and down against a fake Docker, kind, kubectl and helm.

interface Call {
  command: string;
  args: string[];
  env: Record<string, string> | undefined;
  input?: string;
  sensitive?: boolean;
}

/** A Docker, kind, kubectl and helm that answer like the real ones for one installation, and record every call. */
function fakeWorld(home: string, labels: { registryLabel?: () => string; clusterId?: () => string } = {}) {
  const calls: Call[] = [];
  const world = { id: "", cluster: false, registry: false, released: false };
  const registryLabel = labels.registryLabel ?? (() => world.id);
  const clusterId = labels.clusterId ?? (() => world.id);
  const ok = (stdout = ""): RunResult => ({ stdout, stderr: "", code: 0 });
  const fail = (stderr: string): RunResult => ({ stdout: "", stderr, code: 1 });
  const exec = async (command: string, args: string[], options: RunOptions = {}): Promise<RunResult> => {
    calls.push({ command, args, env: options.env, input: typeof options.input === "string" ? options.input : undefined, sensitive: options.sensitive });
    const result = answer(command, args, options);
    if (result.code !== 0 && !options.allowFailure) throw new Error(`${command} failed (${result.code}): ${result.stderr}`);
    return result;
  };
  const answer = (command: string, args: string[], options: RunOptions): RunResult => {
    const line = args.join(" ");
    if (command === "docker") {
      if (args[0] === "version") return ok("29.4.0\n");
      if (args[0] === "info") return ok("aarch64\n");
      if (args[0] === "ps") return ok(world.cluster ? "node1\n" : "");
      if (args[0] === "inspect" && args.includes("node1")) return ok('true\t{"30080/tcp":[{"HostIp":"127.0.0.1","HostPort":"80"}]}\n');
      if (args[0] === "inspect" && line.includes(INSTALL_LABEL)) {
        if (!world.registry) return fail("Error: No such container: offmenu-local-registry");
        if (args.includes("--format") && line.includes("{{.Id}}"))
          return ok(`reg123\ttrue\t${registryLabel()}\t{"5000/tcp":[{"HostIp":"127.0.0.1","HostPort":"5001"}]}\n`);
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
      if (args[0] === "version") return ok("kind v0.30.0 go1.24.6 darwin/arm64\n");
      if (args[0] === "create") {
        world.cluster = true;
        writeFileSync(join(home, ".local/state/offmenu-local/kubeconfig"), "apiVersion: v1\n");
        return ok();
      }
      if (args[0] === "delete") {
        world.cluster = false;
        return ok();
      }
    }
    if (command === "kubectl") {
      const rest = args.slice(4);
      if (rest[0] === "get" && rest[1] === "configmap") return world.cluster ? ok(clusterId()) : fail("not found");
      if (rest[0] === "get" && rest[1] === "endpointslice") return ok("192.168.97.2 6443");
      if (rest[0] === "get" && rest[1] === "crd") return ok("crd/a\ncrd/b\n");
      if (rest[0] === "create") return fail('secrets "signing-key" already exists');
      if (rest[0] === "apply" && options.input?.toString().includes('"kind":"ConfigMap"') && options.input?.toString().includes("offmenu-local")) {
        world.id = JSON.parse(options.input.toString()).data.id;
      }
      return ok();
    }
    if (command === "helm") {
      if (args[0] === "template") return ok("apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: x\n");
      if (args[0] === "history") return world.released ? ok("[]") : fail("Error: release: not found");
      if (args[0] === "upgrade") {
        world.released = true;
        return ok();
      }
    }
    return fail(`fake: unexpected ${command} ${line}`);
  };
  const syncCalls: Call[] = [];
  const execSync = (command: string, args: string[], input?: string) => {
    syncCalls.push({ command, args, env: undefined, input });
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
  const storageForward = (async (_config: unknown, use: (base: string) => Promise<unknown>, options: { kubeconfig?: string }) => {
    calls.push({ command: "port-forward", args: ["--kubeconfig", options.kubeconfig ?? ""], env: undefined });
    return use("http://127.0.0.1:1");
  }) as never;
  const paths = localPaths(TEMPLATE, home);
  const tools = new LocalTools({ kubeconfig: paths.kubeconfig, context: "kind-offmenu-local", cluster: "offmenu-local", exec, execSync });
  return { calls, syncCalls, world, tools, fetchImpl, storageForward, paths };
}

/** Every recorded call of these tools names the state folder's kubeconfig, and the context where the tool takes one. */
function assertPinned(calls: Call[], kubeconfig: string): number {
  let checked = 0;
  for (const call of calls) {
    const at = (flag: string) => call.args[call.args.indexOf(flag) + 1];
    const where = `${call.command} ${call.args.join(" ")}`;
    if (call.command === "kubectl") {
      assert.deepEqual(call.args.slice(0, 4), ["--kubeconfig", kubeconfig, "--context", "kind-offmenu-local"], where);
    } else if (call.command === "helm") {
      assert.equal(at("--kubeconfig"), kubeconfig, where);
      assert.equal(at("--kube-context"), "kind-offmenu-local", where);
    } else if (call.command === "kind" && call.args[0] !== "version") {
      assert.deepEqual(call.args.slice(1, 6), ["cluster", "--name", "offmenu-local", "--kubeconfig", kubeconfig], where);
    } else if (call.command === "port-forward") {
      assert.equal(at("--kubeconfig"), kubeconfig, where);
    } else continue;
    if (call.env) assert.equal(call.env.KUBECONFIG, kubeconfig, where);
    checked++;
  }
  for (const call of calls) if (call.env) assert.equal(call.env.KUBECONFIG, kubeconfig, `${call.command}: KUBECONFIG`);
  return checked;
}

test("the runner: kubectl, helm and kind always name the state folder's kubeconfig and the local context, and it takes no other context", async () => {
  const home = newHome();
  const { calls, syncCalls, tools, paths } = fakeWorld(home);
  await tools.kubectl(["get", "pods"], { allowFailure: true });
  await tools.helm(["list"], { allowFailure: true });
  await tools.kind("delete");
  await tools.apply([{ file: "a.yaml" }, { kustomization: "dir" }]);
  tools.kubectlSync()(["get", "ns"]);
  assert.equal(assertPinned([...calls, ...syncCalls], paths.kubeconfig), 5);
  assert.ok(calls.find((c) => c.command === "kubectl" && c.args.includes("--server-side") && c.args.includes("--field-manager=offmenu")));
  assert.throws(() => new LocalTools({ kubeconfig: paths.kubeconfig, context: "offmenu", cluster: "offmenu-local" }), /only the context kind-offmenu-local/);
});

test("the runner is the only way the module runs kubectl, helm or kind", () => {
  const source = readFileSync(here("./lib/local.ts"), "utf8");
  const start = source.indexOf("export class LocalTools");
  const end = source.indexOf("\n}\n", start);
  const outside = source.slice(0, start) + source.slice(end);
  assert.ok(start > 0 && end > start);
  // "kind" also names Docker's network `kind`, so the tool is looked for as a command: exec("kind", ...).
  for (const tool of ['"kubectl"', '"helm"', 'exec("kind"', "spawn(", "spawnSync(", "run("]) {
    const hits = outside.split(tool).length - 1;
    assert.equal(hits, tool === "spawnSync(" ? 1 : 0, `${tool} outside LocalTools`);
  }
  // The one spawnSync outside the class is the default synchronous exec it is given.
  assert.match(source, /const spawnText: ExecSync = \(command, args, input\) => \{\n {2}const result = spawnSync\(command, args/);
});

test("a whole up against the fake: the steps in order, every tool call pinned, the state folder's files, and a second up that creates nothing", async () => {
  const home = newHome();
  const fake = fakeWorld(home);
  const lines: string[] = [];
  const options = {
    log: (l: string) => lines.push(l),
    home,
    fetchImpl: fake.fetchImpl,
    portFree: async () => true,
    newId: () => ID_A,
    storageForward: fake.storageForward,
  };
  const template = { raw: RAW, config: TEMPLATE, path: LOCAL_FILE };
  assert.equal(await up(template, fake.tools, options), 0, lines.join("\n"));
  const stepLines = lines.filter((l) => /^ ?\d+ {2}/.test(l)).map((l) => Number(l.trim().split(" ")[0]));
  assert.deepEqual(
    stepLines,
    UP_STEPS.map((s) => s.n),
  );
  assert.ok(lines.some((l) => /^up: done in \d+\.\d s$/.test(l)));
  assert.ok(lines.includes(`    export OFFMENU_CONFIG=${fake.paths.configJson}`));
  assert.ok(
    lines.some((l) => /^11 {2}portal: skipped: no deploy function/.test(l.trim() ? l.trim() : l)),
    "without a deploy function the portal step says it was skipped",
  );
  assert.ok(lines.includes("    mise exec -- node cli/offmenu.ts deploy site --dist examples/quickstart/site"));
  assert.ok(assertPinned([...fake.calls, ...fake.syncCalls], fake.paths.kubeconfig) > 20);

  const mutating = (calls: Call[]) =>
    calls.filter(
      (c) =>
        (c.command === "kind" && c.args[0] === "create") ||
        (c.command === "docker" && ["run", "start", "rm"].includes(c.args[0])) ||
        (c.command === "helm" && c.args[0] === "upgrade"),
    );
  assert.deepEqual(
    mutating(fake.calls).map((c) => `${c.command} ${c.args[0]}`),
    ["kind create", "docker run", "helm upgrade"],
  );
  const run = fake.calls.find((c) => c.command === "docker" && c.args[0] === "run")!;
  assert.deepEqual(run.args.slice(run.args.indexOf("-p"), run.args.indexOf("-p") + 4), ["-p", "127.0.0.1:5001:5000", "-l", `${INSTALL_LABEL}=${ID_A}`]);
  const up1 = JSON.parse(readFileSync(fake.paths.upJson, "utf8"));
  assert.equal(up1.id, ID_A);
  assert.deepEqual(up1.images, imageTags(TEMPLATE));
  assert.deepEqual(imageTags(TEMPLATE), [
    "127.0.0.1:5001/offmenu/static-base:local",
    "127.0.0.1:5001/offmenu/offmenu-sleep:local",
    "127.0.0.1:5001/offmenu/litestream:local",
  ]);
  const written = loadConfig({ path: fake.paths.configJson });
  assert.equal(written.cluster.nodeRange, "192.168.97.0/24");
  assert.equal(written.static.image, `registry.offmenu.localhost/offmenu/static-base@sha256:${"7".repeat(64)}`);
  assert.ok(existsSync(join(fake.paths.platform, "flux/kustomization.yaml")));
  for (const absent of ["twingate", "accesslog", "egress"]) {
    assert.ok(!fake.calls.some((c) => c.args.some((a) => a.includes(`/platform/${absent}/`))), `${absent} is never applied`);
  }

  // A second up: everything exists and is ours, so nothing is created and no state file is rewritten.
  const before = new Map(["up.json", "config.json", "kind.yaml", "sleep-deployment.yaml"].map((f) => [f, readFileSync(join(fake.paths.stateDir, f), "utf8")]));
  fake.calls.length = 0;
  lines.length = 0;
  fake.world.released = true;
  // helm history answers with the release up made, so up keeps it.
  const description = `offmenu up: values sha256:`;
  const realExec = fake.tools.exec;
  const tools2 = new LocalTools({
    kubeconfig: fake.paths.kubeconfig,
    context: "kind-offmenu-local",
    cluster: "offmenu-local",
    execSync: fake.tools.execSync,
    exec: async (command, args, opts) => {
      if (command === "helm" && args[0] === "history") {
        const values = readFileSync(join(fake.paths.platform, "envoy/values-envoy-gateway.yaml"));
        const { createHash } = await import("node:crypto");
        fake.calls.push({ command, args, env: opts?.env });
        return {
          stdout: JSON.stringify([
            { status: "deployed", chart: "gateway-helm-v1.10.0", description: `${description}${createHash("sha256").update(values).digest("hex")}` },
          ]),
          stderr: "",
          code: 0,
        };
      }
      return realExec(command, args, opts);
    },
  });
  assert.equal(await up(template, tools2, { ...options, newId: () => ID_B }), 0, lines.join("\n"));
  assert.deepEqual(mutating(fake.calls), []);
  assert.ok(lines.some((l) => l.includes(`installation ${ID_A} found, resuming`)));
  assert.ok(lines.some((l) => l.includes("Envoy Gateway kept")));
  for (const [file, text] of before) assert.equal(readFileSync(join(fake.paths.stateDir, file), "utf8"), text, file);
  assertPinned(fake.calls, fake.paths.kubeconfig);
});

test("up refuses what it did not create and runs nothing that changes anything", async () => {
  for (const [what, prepare] of [
    ["a foreign kind cluster", (w: ReturnType<typeof fakeWorld>) => (w.world.cluster = true)],
    ["a registry container without our state folder", (w: ReturnType<typeof fakeWorld>) => (w.world.registry = true)],
    [
      "a state folder that up did not write",
      (w: ReturnType<typeof fakeWorld>) => {
        mkdirSync(w.paths.stateDir, { recursive: true });
        writeFileSync(join(w.paths.stateDir, "notes.txt"), "mine\n");
      },
    ],
  ] as const) {
    const home = newHome();
    const fake = fakeWorld(home);
    prepare(fake);
    const lines: string[] = [];
    const code = await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake.tools, {
      log: (l) => lines.push(l),
      home,
      fetchImpl: fake.fetchImpl,
      portFree: async () => true,
      storageForward: fake.storageForward,
    });
    assert.equal(code, 1, what);
    assert.match(lines.join("\n"), /^offmenu up: /, what);
    const allowed = (c: Call) =>
      (c.command === "docker" && ["version", "ps", "inspect"].includes(c.args[0])) ||
      (c.command === "kind" && c.args[0] === "version") ||
      (c.command === "kubectl" && c.args[4] === "get");
    assert.deepEqual(
      fake.calls.filter((c) => !allowed(c)).map((c) => `${c.command} ${c.args.join(" ")}`),
      [],
      what,
    );
    assert.ok(!existsSync(fake.paths.upJson), what);
  }
});

test("down removes what carries our id, and nothing without it: a changed label leaves the registry in place", async () => {
  const home = newHome();
  const fake = fakeWorld(home);
  const options = { log: () => {}, home, fetchImpl: fake.fetchImpl, portFree: async () => true, newId: () => ID_A, storageForward: fake.storageForward };
  assert.equal(await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake.tools, options), 0);

  // Ids that disagree: down deletes nothing.
  for (const [what, cluster, registry] of [
    ["the cluster's id differs", ID_B, ID_A],
    ["the registry's label differs", ID_A, ID_B],
  ] as const) {
    const other = fakeWorld(home, { clusterId: () => cluster, registryLabel: () => registry });
    Object.assign(other.world, { cluster: true, registry: true });
    const lines: string[] = [];
    assert.equal(await down({ config: TEMPLATE }, other.tools, { log: (l) => lines.push(l), home }), 1, what);
    assert.match(lines[0], /^offmenu down: refuses: .*Nothing was deleted/, what);
    assert.deepEqual(
      other.calls.filter((c) => (c.command === "kind" && c.args[0] === "delete") || (c.command === "docker" && ["rm", "image"].includes(c.args[0]))),
      [],
      what,
    );
    assert.ok(existsSync(fake.paths.upJson), what);
  }

  // The label changes between the check and the removal: the registry stays, and down says so.
  let inspections = 0;
  const racing = fakeWorld(home, { registryLabel: () => (++inspections > 1 ? ID_B : ID_A) });
  Object.assign(racing.world, { cluster: true, registry: true, id: ID_A });
  const lines: string[] = [];
  assert.equal(await down({ config: TEMPLATE }, racing.tools, { log: (l) => lines.push(l), home }), 1);
  assert.ok(!racing.calls.some((c) => c.command === "docker" && c.args[0] === "rm"));
  assert.ok(lines.some((l) => l.includes("its label changed since it was checked; left in place")));
  assert.ok(racing.calls.some((c) => c.command === "kind" && c.args[0] === "delete"));
  assertPinned(racing.calls, fake.paths.kubeconfig);
});

test("down with everything ours: the cluster, the registry by its id, the image tags up built, the state folder; the kind network stays", async () => {
  const home = newHome();
  const fake = fakeWorld(home);
  assert.equal(
    await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake.tools, {
      log: () => {},
      home,
      fetchImpl: fake.fetchImpl,
      portFree: async () => true,
      newId: () => ID_A,
      storageForward: fake.storageForward,
    }),
    0,
  );
  fake.calls.length = 0;
  const lines: string[] = [];
  assert.equal(await down({ config: TEMPLATE }, fake.tools, { log: (l) => lines.push(l), home }), 0, lines.join("\n"));
  const changes = fake.calls
    .filter((c) => (c.command === "kind" && c.args[0] === "delete") || (c.command === "docker" && ["rm", "image", "network"].includes(c.args[0])))
    .map((c) => `${c.command} ${c.args.join(" ")}`);
  assert.deepEqual(changes, [
    `kind delete cluster --name offmenu-local --kubeconfig ${fake.paths.kubeconfig}`,
    "docker rm -f -v reg123",
    ...imageTags(TEMPLATE).map((tag) => `docker image rm ${tag}`),
  ]);
  assert.ok(!existsSync(fake.paths.stateDir));
  assert.ok(lines.some((l) => l.includes("left in place: the docker network kind")));
  assert.ok(lines.some((l) => /^down: done in /.test(l)));
  assertPinned(fake.calls, fake.paths.kubeconfig);
  // A second down: nothing there, nothing to do.
  lines.length = 0;
  assert.equal(await down({ config: TEMPLATE }, fake.tools, { log: (l) => lines.push(l), home }), 0);
  assert.match(lines[0], /^down: nothing to remove/);
});

// ---------------------------------------------------------------------------------------------
// The portal step, the commands' refusal without an installation, the reconcile request.

const upOptions = (home: string, fake: ReturnType<typeof fakeWorld>, lines: string[], more: object = {}) => ({
  log: (l: string) => lines.push(l),
  home,
  fetchImpl: fake.fetchImpl,
  portFree: async () => true,
  newId: () => ID_A,
  storageForward: fake.storageForward,
  ...more,
});

test("up's last step is `offmenu deploy portal` with a build context that carries this installation's configuration", async () => {
  const home = newHome();
  const fake = fakeWorld(home);
  const lines: string[] = [];
  const requests: { request: PortalRequest; files: string[]; config: string; mode: number }[] = [];
  const deployPortal = async (request: PortalRequest, log: (l: string) => void) => {
    requests.push({
      request,
      files: [
        "Dockerfile",
        "portal/Dockerfile",
        "portal/Dockerfile.dockerignore",
        "portal/server.ts",
        "config/load.ts",
        "generator/records.ts",
        "generator/platform.json",
      ].filter((f) => existsSync(join(request.context, f))),
      config: readFileSync(join(request.context, "generator/platform.json"), "utf8"),
      mode: statSync(join(request.context, "generator/platform.json")).mode & 0o777,
    });
    log("deploy portal: pretend");
    return 0;
  };
  assert.equal(await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake.tools, upOptions(home, fake, lines, { deployPortal })), 0, lines.join("\n"));
  assert.equal(requests.length, 1);
  const [{ request, files, config, mode }] = requests;
  assert.equal(request.configPath, fake.paths.configJson);
  assert.equal(request.apps, QUICKSTART_APPS);
  assert.equal(request.dockerfile, join(request.context, "portal/Dockerfile"));
  assert.deepEqual(files, [
    "portal/Dockerfile",
    "portal/Dockerfile.dockerignore",
    "portal/server.ts",
    "config/load.ts",
    "generator/records.ts",
    "generator/platform.json",
  ]);
  const written = readFileSync(fake.paths.configJson, "utf8");
  const key = JSON.parse(written).local.litestreamKey;
  assert.equal(config, withoutLitestreamKey(written), "generator/platform.json in the context is the configuration up wrote, less Litestream's key");
  assert.ok(!config.includes(key.secretAccessKey) && !config.includes(key.accessKeyId), "the portal's image holds no key");
  assert.equal(mode, 0o644, "readable by the image's uid 10001");
  assert.ok(!existsSync(request.context), "the context is removed afterwards");
  const portal = lines.find((l) => /^11 {2}portal: /.test(l.trim()) || /^11 {2}portal/.test(l))!;
  assert.match(portal, /deployed by offmenu deploy portal; http:\/\/portal\.offmenu\.localhost\//);
  assert.ok(!lines.some((l) => l.includes("deploy portal: pretend")), "its output is held back unless the step fails or --verbose is given");
  assert.ok(lines.some((l) => l.includes(`portal:        http://portal.offmenu.localhost/`)));

  const home3 = newHome();
  const fake3 = fakeWorld(home3);
  const lines3: string[] = [];
  const talkative = async (_request: PortalRequest, log: (l: string) => void) => {
    log("deploy portal: pretend");
    return 0;
  };
  assert.equal(
    await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake3.tools, upOptions(home3, fake3, lines3, { deployPortal: talkative, verbose: true })),
    0,
  );
  assert.ok(
    lines3.some((l) => l === "    deploy portal: pretend"),
    "with verbose its output is shown, indented",
  );

  // A failing deploy fails the step, and says which; its held-back output is shown.
  const home2 = newHome();
  const fake2 = fakeWorld(home2);
  const lines2: string[] = [];
  const failing = async (_request: PortalRequest, log: (l: string) => void) => {
    log("deploy portal: it broke");
    return 1;
  };
  assert.equal(await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake2.tools, upOptions(home2, fake2, lines2, { deployPortal: failing })), 1);
  assert.ok(lines2.includes("    deploy portal: it broke"), "a failure shows what the deploy printed");
  assert.ok(
    lines2.some((l) => l.startsWith("up failed at step 11 (portal)")),
    lines2.join("\n"),
  );
});

test("the portal's build context: the files the cloud Dockerfile copies, only those, the local configuration in place of generator/platform.json, and the Dockerfile itself untouched", () => {
  const into = join(newHome(), "ctx");
  const { context, dockerfile } = portalContext('{"profile":"local"}\n', into);
  const listed = readFileSync(here("../portal/Dockerfile.dockerignore"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("!"))
    .map((l) => l.slice(1));
  const found: string[] = [];
  const walk = (dir: string, rel = "") => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      if (e.isDirectory()) walk(dir, join(rel, e.name));
      else found.push(join(rel, e.name));
    }
  };
  walk(context);
  assert.deepEqual(found.sort(), [...listed, "portal/Dockerfile", "portal/Dockerfile.dockerignore"].sort());
  assert.equal(readFileSync(dockerfile, "utf8"), readFileSync(here("../portal/Dockerfile"), "utf8"), "the cloud image's Dockerfile, byte for byte");
  assert.equal(readFileSync(join(context, "generator/platform.json"), "utf8"), '{"profile":"local"}\n');
  assert.equal(readFileSync(join(context, "portal/server.ts"), "utf8"), readFileSync(here("../portal/server.ts"), "utf8"));
  for (const f of found) assert.equal(statSync(join(context, f)).mode & 0o777, 0o644, f);
  assert.equal(statSync(join(context, "portal")).mode & 0o777, 0o755);
  assert.equal(statSync(join(context, "recipes")).mode & 0o777, 0o755);
  assert.equal(statSync(join(context, "recipes")).mtimeMs, 0, "the recipes folder has the fixed time too");
  // Same inputs, same bytes and times: the same layers.
  const again = portalContext('{"profile":"local"}\n', join(newHome(), "ctx2"));
  for (const f of found) assert.equal(statSync(join(again.context, f)).mtimeMs, statSync(join(context, f)).mtimeMs, f);
});

test("a command on the local profile needs the installation up made: its configuration, its cluster and registry with one id", async () => {
  const home = newHome();
  const fake = fakeWorld(home);
  const config = TEMPLATE;
  const refusal = (what: string) => async () => {
    await assert.rejects(requireInstallation(config, "offmenu status", { home, tools: fake.tools }), (error: Error) => {
      assert.ok(error.constructor.name === "UsageError", what);
      assert.match(error.message, /^offmenu status: .*; run `mise exec -- node cli\/offmenu\.ts up`$/s, what);
      assert.equal(error.message.split("\n").length, 1, `${what}: one line`);
      return true;
    });
  };
  await refusal("nothing exists")();
  assert.equal(fake.calls.length, 0, "no tool is called before the configuration file is found");

  const lines: string[] = [];
  assert.equal(await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake.tools, upOptions(home, fake, lines)), 0, lines.join("\n"));
  const own = loadConfig({ path: fake.paths.configJson });
  const found = await requireInstallation(own, "offmenu status", { home, tools: fake.tools });
  assert.equal(found.paths.kubeconfig, fake.paths.kubeconfig);
  assert.equal(found.names.context, "kind-offmenu-local");

  // The template is not the installation's configuration (its digests and ranges are placeholders).
  await assert.rejects(
    requireInstallation(TEMPLATE, "offmenu deploy", { home, tools: fake.tools }),
    /this is not the configuration of the local installation; use the file up wrote: export OFFMENU_CONFIG=/,
  );
  // A different installation id on the cluster or on the registry, a stopped registry: refused.
  const clusterOther = fakeWorld(home, { clusterId: () => ID_B });
  clusterOther.world.id = ID_A;
  clusterOther.world.cluster = true;
  clusterOther.world.registry = true;
  await assert.rejects(requireInstallation(own, "offmenu log", { home, tools: clusterOther.tools }), /carries installation id b+/);
  const registryOther = fakeWorld(home, { registryLabel: () => ID_B });
  registryOther.world.id = ID_A;
  registryOther.world.cluster = true;
  registryOther.world.registry = true;
  await assert.rejects(requireInstallation(own, "offmenu publish", { home, tools: registryOther.tools }), /carries dev\.offmenu\.install=b+/);
  // The cloud profile's name is never the local tool's.
  await assert.rejects(
    requireInstallation(loadConfig({ path: here("../generator/platform.json") }), "offmenu status", { home, tools: fake.tools }),
    /the local profile only/,
  );
  // The folder is gone but the cluster remains: down's message, not a command.
  rmSync(fake.paths.stateDir, { recursive: true, force: true });
  await refusal("the state folder is gone")();
});

test("the reconcile request: the Bucket first, the Kustomization once the Bucket has handled it, both through the one runner", async () => {
  const home = newHome();
  const fake = fakeWorld(home);
  const seen: string[] = [];
  let handled = "";
  const tools = new LocalTools({
    kubeconfig: fake.paths.kubeconfig,
    context: "kind-offmenu-local",
    cluster: "offmenu-local",
    exec: async (command, args, options) => {
      seen.push(`${command} ${args.slice(4).join(" ")}`);
      fake.calls.push({ command, args, env: options?.env });
      const rest = args.slice(4);
      if (rest[0] === "-n" && rest[2] === "annotate" && rest[3] === "bucket/offmenu-manifests") handled = rest[4].split("=")[1];
      if (rest[2] === "get") return { stdout: handled, stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  const lines: string[] = [];
  await requestReconcile(tools, (l) => lines.push(l), { now: () => "12345", pause: 1 });
  assert.deepEqual(seen, [
    "kubectl -n flux-system annotate bucket/offmenu-manifests reconcile.fluxcd.io/requestedAt=12345 --overwrite",
    "kubectl -n flux-system get bucket offmenu-manifests -o jsonpath={.status.lastHandledReconcileAt}",
    "kubectl -n flux-system annotate kustomization/offmenu-apps reconcile.fluxcd.io/requestedAt=12345 --overwrite",
  ]);
  assert.match(lines[0], /^asked Flux to reconcile now: the Bucket read the manifests after \d+\.\d s/);
  assertPinned(fake.calls, fake.paths.kubeconfig);
  // A Bucket that never answers: reported, and the Kustomization is still asked; Flux's own interval takes over.
  handled = "";
  seen.length = 0;
  const silent = new LocalTools({
    kubeconfig: fake.paths.kubeconfig,
    context: "kind-offmenu-local",
    cluster: "offmenu-local",
    exec: async (command, args) => {
      seen.push(`${command} ${args.slice(4).join(" ")}`);
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  lines.length = 0;
  await requestReconcile(silent, (l) => lines.push(l), { now: () => "9", pause: 1, timeoutMs: 20 });
  assert.match(lines[0], /the Bucket did not answer in 0\.02 s; Flux will read it at its own interval/);
  assert.ok(seen.at(-1)!.includes("annotate kustomization/offmenu-apps"));
});

test("down removes only the tags up builds for this configuration, even if up.json lists others", async () => {
  const home = newHome();
  const fake = fakeWorld(home);
  const lines: string[] = [];
  assert.equal(await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake.tools, upOptions(home, fake, lines)), 0, lines.join("\n"));
  const record = JSON.parse(readFileSync(fake.paths.upJson, "utf8"));
  record.images = [...record.images, "ubuntu:latest", "127.0.0.1:5001/offmenu/notes:abc", "registry.example/x@sha256:" + "0".repeat(64)];
  writeFileSync(fake.paths.upJson, JSON.stringify(record));
  fake.calls.length = 0;
  lines.length = 0;
  assert.equal(await down({ config: TEMPLATE }, fake.tools, { log: (l) => lines.push(l), home }), 0, lines.join("\n"));
  const removed = fake.calls.filter((c) => c.command === "docker" && c.args[0] === "image" && c.args[1] === "rm").map((c) => c.args[2]);
  assert.deepEqual(removed, imageTags(TEMPLATE));
  assert.ok(
    lines.some((l) => l.includes("not removed: ubuntu:latest, 127.0.0.1:5001/offmenu/notes:abc, registry.example/x@sha256:")),
    lines.join("\n"),
  );
});

test("the steps of up, in order", () => {
  assert.deepEqual(
    UP_STEPS.map((s) => `${s.n} ${s.key}`),
    [
      "0 preflight",
      "1 cluster",
      "2 registry",
      "3 images",
      "4 crds",
      "5 config",
      "6 policies",
      "7 workloads",
      "8 gateway",
      "9 storage",
      "10 sleep",
      "11 portal",
    ],
  );
});

// The S3 server's sign-in goes to kubectl on stdin only, applied as sensitive, so
// a failure's error carries no stderr (run() withholds it); no argument names its values.
test("up applies the storage-config Secret on stdin, sensitive, and no argument holds the key pair", async () => {
  const home = newHome();
  try {
    const fake = fakeWorld(home);
    const code = await up({ raw: RAW, config: TEMPLATE, path: LOCAL_FILE }, fake.tools, {
      log: () => {},
      home,
      fetchImpl: fake.fetchImpl,
      portFree: async () => true,
      newId: () => ID_A,
      storageForward: fake.storageForward,
    });
    assert.equal(code, 0);
    const secret = fake.calls.filter((c) => c.input?.includes('"name":"storage-config"'));
    assert.equal(secret.length, 1);
    assert.equal(secret[0].sensitive, true);
    const key = JSON.parse(readFileSync(join(home, ".local/state/offmenu-local/storage-credentials.json"), "utf8"));
    assert.ok(fake.calls.every((c) => !c.args.join(" ").includes(key.secretAccessKey) && !c.args.join(" ").includes(key.accessKeyId)));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
