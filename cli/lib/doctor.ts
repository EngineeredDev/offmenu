// `offmenu doctor`: what must be true before the other commands work, one finding per line, each
// with the one thing to do about it. It changes nothing: it reads the tools' versions, the configuration, the state
// folder, Docker's and the local cluster's state (observe, judgeUp in ./local.ts) and one answer from the stand-in.
// It never runs gcloud and never talks to a real cluster unless `--online` is given, and only for the cloud profile.
import { existsSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";

import { configPath as findConfig, expandHome, loadConfig, refuseExample } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { validateAll } from "../../manifest/validate.ts";
import { REPO, run } from "../../infra/scripts/lib.ts";
import type { Finding, FindingLevel, DoctorResult, Report } from "./json.ts";
import { setResult } from "./json.ts";
import { judgeUp, KIND_VERSION, LocalTools, localNames, localPaths, observe, portFree, QUICKSTART_APPS } from "./local.ts";
import type { Exec } from "./local.ts";

type Log = (line: string) => void;

export interface DoctorOptions {
  /** --config */
  config?: string;
  /** --apps: the manifest folder to check (default: the profile's own). */
  apps?: string;
  /** --online: also run gcloud and talk to the cluster (the cloud profile only). */
  online?: boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Runs every tool; tests stand it in. */
  exec?: Exec;
  portFree?: (port: number) => Promise<boolean>;
  /** One GET to the stand-in's identity page on the loopback address; tests stand it in. */
  probe?: (url: string, host: string) => Promise<{ status: number } | { error: string }>;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  repo?: string;
}

/** The default probe: node:http, so the Host header can name the local domain while the connection goes to 127.0.0.1. */
export function probeStandin(url: string, host: string): Promise<{ status: number } | { error: string }> {
  return new Promise((resolvePromise) => {
    const req = request(url, { method: "GET", headers: { host }, timeout: 5000 }, (response) => {
      response.resume();
      resolvePromise({ status: response.statusCode ?? 0 });
    });
    req.on("timeout", () => req.destroy(new Error("no answer in 5 s")));
    req.on("error", (error) => resolvePromise({ error: error.message }));
    req.end();
  });
}

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** The line `offmenu doctor` prints for one finding. */
export const formatFinding = ({ id, level, message, fix }: Finding): string =>
  `${(level === "problem" ? "PROBLEM" : level).padEnd(8)} ${id}: ${message}${fix ? ` Fix: ${fix}` : ""}`;

export async function doctor(options: DoctorOptions, log: Log, report: Report): Promise<number> {
  const { env = process.env, exec = run, online = false, repo = REPO } = options;
  const findings: Finding[] = [];
  const add = (id: string, level: FindingLevel, message: string, fix: string | null = null) =>
    findings.push({ id, level, message, fix: level === "ok" ? null : fix });
  const answer = async (command: string, args: string[], extraEnv: Record<string, string> = {}) => {
    try {
      return await exec(command, args, { allowFailure: true, timeout: 30_000, env: extraEnv });
    } catch (error) {
      return { stdout: "", stderr: error.message, code: 127 };
    }
  };

  // The configuration: found, valid, which profile.
  const path = findConfig({ path: options.config, env });
  let platform: PlatformConfig | null = null;
  const configState = { path, found: true, valid: false };
  try {
    platform = loadConfig({ path: options.config, env });
    configState.valid = true;
    const own = options.config || env.OFFMENU_CONFIG;
    add(
      "configuration",
      "ok",
      `${path}, profile ${platform.profile}${own ? "" : " (the default, an example that the cloud commands refuse; for the laptop quickstart use --config examples/config/local.json, or the file `up` wrote)"}`,
    );
  } catch (error) {
    const unreadable = /cannot read the platform configuration/.test(error.message);
    configState.found = !unreadable;
    add(
      "configuration",
      "problem",
      `${firstLine(error.message)}`,
      unreadable
        ? "pass --config <file> or set OFFMENU_CONFIG; the laptop quickstart's file is examples/config/local.json"
        : `run \`node config/load.ts ${path}\` to see every problem`,
    );
  }
  const profile = platform?.profile ?? null;
  const local = profile === "local";

  // The tools.
  const mise = await answer("mise", ["--version"]);
  if (mise.code === 0) add("mise", "ok", `mise ${firstLine(mise.stdout)}`);
  else
    add(
      "mise",
      "warning",
      "mise does not answer, so the pinned tool versions are not guaranteed",
      "install mise from https://mise.jdx.dev, then run mise install",
    );
  const pin = /^node = "([^"]+)"/m.exec(existsSync(join(repo, "mise.toml")) ? readFileSync(join(repo, "mise.toml"), "utf8") : "")?.[1];
  const running = options.nodeVersion ?? process.version;
  if (!pin) add("node", "ok", `node ${running} (mise.toml pins no version)`);
  else if (running === `v${pin}`) add("node", "ok", `node ${running}, the version mise.toml pins`);
  else add("node", "warning", `node ${running} is running, mise.toml pins v${pin}`, "run commands as `mise exec -- node cli/offmenu.ts ...`");

  const needed: FindingLevel = local ? "problem" : "warning";
  const docker = await answer("docker", ["version", "--format", "{{.Server.Version}}"]);
  const engine = docker.stdout.trim();
  let dockerAnswers = docker.code === 0 && engine !== "";
  if (!dockerAnswers) {
    add(
      "docker",
      needed,
      `Docker does not answer (${firstLine(docker.stderr) || "no output"})`,
      "start Docker (Docker Desktop, OrbStack or the docker service)",
    );
  } else if ((options.platform ?? process.platform) === "linux" && Number(engine.split(".")[0]) < 28) {
    add("docker", needed, `Docker ${engine} on Linux publishes 127.0.0.1 ports to the local network`, "install Docker 28 or later");
    dockerAnswers = true;
  } else add("docker", "ok", `Docker ${engine} answers`);
  const versionOf = async (id: string, command: string, args: string[], want: (out: string) => boolean, fix: string, level: FindingLevel) => {
    const result = await answer(command, args);
    const out = firstLine(result.stdout) || firstLine(result.stderr);
    if (result.code !== 0 || !want(result.stdout)) add(id, level, `${command} is missing or not the pinned version (${out || "no output"})`, fix);
    else add(id, "ok", out);
  };
  await versionOf("kubectl", "kubectl", ["version", "--client"], () => true, "run mise install", needed);
  if (local) {
    await versionOf(
      "kind",
      "kind",
      ["version"],
      (out) => out.startsWith(`kind v${KIND_VERSION.replace(/^v/, "")} `),
      `run mise install (kind ${KIND_VERSION} is the pinned version)`,
      "problem",
    );
    await versionOf("helm", "helm", ["version", "--short"], () => true, "run mise install", "problem");
  }

  // The manifests.
  if (platform) {
    const apps = resolve(options.apps ?? (local ? QUICKSTART_APPS : join(repo, "apps")));
    if (!statSync(apps, { throwIfNoEntry: false })?.isDirectory()) add("manifests", "problem", `${apps} is not a folder`, "pass --apps <folder of manifests>");
    else {
      const checked = validateAll(apps, { settings: settingsFrom(platform) });
      if (checked.errors.length) add("manifests", "problem", `${checked.errors.length} error(s) in ${apps}`, `run \`offmenu validate ${apps}\` to see them`);
      else add("manifests", "ok", `${checked.apps.length} manifest(s) valid in ${apps}`);
    }
  }

  if (platform && local) await checkLocal(platform, options, { add, dockerAnswers, exec });
  else if (platform) await checkCloud(platform, { env, online, add, answer });

  const summary = {
    ok: findings.filter((f) => f.level === "ok").length,
    warnings: findings.filter((f) => f.level === "warning").length,
    problems: findings.filter((f) => f.level === "problem").length,
  };
  setResult<DoctorResult>(report, { profile, config: configState, online, findings, summary });
  for (const finding of findings) log(formatFinding(finding));
  const line = summary.problems
    ? `doctor: ${summary.problems} problem(s), ${summary.warnings} warning(s)`
    : `doctor: nothing blocks${summary.warnings ? `, ${summary.warnings} warning(s)` : ""}`;
  log(line);
  if (summary.problems) {
    report.failure = { code: "doctor_problems", message: line, details: { problems: findings.filter((f) => f.level === "problem").map((f) => f.id) } };
    return 1;
  }
  return 0;
}

type Add = (id: string, level: FindingLevel, message: string, fix?: string | null) => void;

/** The local profile: the state folder, the ids, the cluster and registry, the laptop ports, the stand-in. */
async function checkLocal(
  config: PlatformConfig,
  options: DoctorOptions,
  { add, dockerAnswers, exec }: { add: Add; dockerAnswers: boolean; exec: Exec },
): Promise<void> {
  const names = localNames(config);
  const paths = localPaths(config, options.home);
  const settings = config.local!;
  const up = "run `mise exec -- node cli/offmenu.ts up`";
  if (!dockerAnswers) {
    add("installation", "problem", "not checked: Docker does not answer, so the cluster and the registry cannot be looked at", "start Docker first");
    return;
  }
  const tools = new LocalTools({ kubeconfig: paths.kubeconfig, context: config.cluster.context, cluster: config.cluster.name, exec });
  let observed;
  try {
    observed = await observe(tools, names, paths);
  } catch (error) {
    add("installation", "problem", `Docker could not be inspected (${firstLine(error.message)})`, "check that Docker answers: docker ps");
    return;
  }
  const verdict = judgeUp(names, paths, observed);
  if (verdict.act === "refuse") {
    const text = verdict.lines[0].replace(/^offmenu up: (refuses: )?/, "").replace(/\. Nothing was changed.*$/, "");
    const [message, direct] = text.split("; delete it with ");
    add(
      "installation",
      "problem",
      message,
      direct
        ? `delete it with ${direct}`
        : `if none of it is yours to keep, remove it by hand: ${verdict.lines
            .slice(1)
            .map((l) => l.trim())
            .join("; ")}`,
    );
  } else if (verdict.act === "create") {
    add("installation", "problem", `no local installation yet (nothing at ${paths.stateDir}, no cluster ${names.cluster}, no container ${names.registry})`, up);
  } else add("installation", "ok", `installation ${verdict.id}: the state folder, the cluster and the registry carry the same id`);

  const ours = verdict.act === "resume";
  if (ours) {
    const own = (() => {
      try {
        return readFileSync(paths.configJson, "utf8");
      } catch {
        return null;
      }
    })();
    if (own === null) add("config-file", "problem", `${paths.configJson} is missing: the installation is incomplete`, up);
    else {
      let same = false;
      try {
        same = JSON.stringify(loadConfig({ path: paths.configJson })) === JSON.stringify(config);
      } catch {
        same = false;
      }
      if (same) add("config-file", "ok", "the configuration in use is the installation's own");
      else add("config-file", "problem", "the configuration in use is not the one the installation wrote", `export OFFMENU_CONFIG=${paths.configJson}`);
    }
  }

  if (observed.cluster.exists) {
    if (!observed.cluster.running) add("cluster", "problem", `the kind cluster ${names.cluster} is stopped`, `docker start ${names.node}`);
    else if (!observed.cluster.ports.includes(`127.0.0.1:${settings.port}`))
      add(
        "cluster",
        "problem",
        `the cluster publishes ${observed.cluster.ports.join(", ") || "no port"}, the configuration says 127.0.0.1:${settings.port}`,
        "run offmenu down first, or use the same local.port",
      );
    else add("cluster", "ok", `the kind cluster ${names.cluster} runs, 127.0.0.1:${settings.port} reaches it`);
  }
  if (observed.registry.exists) {
    if (!observed.registry.running) add("registry", "problem", `the registry container ${names.registry} is stopped`, `docker start ${names.registry}`);
    else if (!observed.registry.ports.includes(`127.0.0.1:${settings.registryPort}`))
      add(
        "registry",
        "problem",
        `the registry publishes ${observed.registry.ports.join(", ") || "no port"}, the configuration says 127.0.0.1:${settings.registryPort}`,
        "run offmenu down first, or use the same local.registryPort",
      );
    else add("registry", "ok", `the registry container ${names.registry} runs on 127.0.0.1:${settings.registryPort}`);
  }

  const isFree = options.portFree ?? portFree;
  for (const [port, key, held] of [
    [settings.port, "local.port", observed.cluster.exists],
    [settings.registryPort, "local.registryPort", observed.registry.exists],
  ] as const) {
    if (held) continue;
    if (await isFree(port)) add(`port-${port}`, "ok", `127.0.0.1:${port} (${key}) is free`);
    else
      add(
        `port-${port}`,
        "problem",
        `127.0.0.1:${port} (${key}) is in use by another program`,
        "put another port in a copy of examples/config/local.json and pass --config <copy>",
      );
  }

  if (observed.cluster.running && observed.cluster.ports.includes(`127.0.0.1:${settings.port}`)) {
    const probe = options.probe ?? probeStandin;
    const url = `http://127.0.0.1:${settings.port}/.offmenu/identity`;
    const seen = await probe(url, config.domain);
    if ("error" in seen)
      add("stand-in", "problem", `the stand-in does not answer on 127.0.0.1:${settings.port} (${seen.error})`, `${up} (it is safe to run again)`);
    else if (seen.status !== 200)
      add("stand-in", "problem", `the stand-in answers ${seen.status} on 127.0.0.1:${settings.port}, not 200`, `${up} (it is safe to run again)`);
    else add("stand-in", "ok", `the identity page answers on 127.0.0.1:${settings.port}`);
  }
}

/** The cloud profile: only what the laptop can see, unless `online`. */
async function checkCloud(
  platform: PlatformConfig,
  {
    env,
    online,
    add,
    answer,
  }: {
    env: NodeJS.ProcessEnv;
    online: boolean;
    add: Add;
    answer: (command: string, args: string[], env?: Record<string, string>) => Promise<{ stdout: string; stderr: string; code: number | null }>;
  },
): Promise<void> {
  const kubeconfig = env.KUBECONFIG || expandHome(platform.cluster.kubeconfig);
  if (existsSync(kubeconfig)) add("kubeconfig", "ok", `${kubeconfig} exists`);
  else add("kubeconfig", "warning", `${kubeconfig} does not exist`, "run infra/scripts/kubeconfig.sh");
  if (!online) {
    add("online", "ok", "Google Cloud and the cluster were not contacted; --online checks them");
    return;
  }
  try {
    refuseExample(platform, "doctor --online");
  } catch (error) {
    add("online", "problem", error.message, "nothing was contacted; run it again with your own configuration file");
    return;
  }
  const account = await answer("gcloud", ["config", "get-value", "account"]);
  const who = account.stdout.trim();
  if (account.code === 0 && who && who !== "(unset)") add("gcloud", "ok", "gcloud has an active account");
  else add("gcloud", "problem", "gcloud has no active account", "run gcloud auth login");
  const cluster = await answer("kubectl", ["--context", platform.cluster.context, "--request-timeout=10s", "get", "--raw", "/readyz"], {
    KUBECONFIG: kubeconfig,
  });
  if (cluster.code === 0) add("cluster", "ok", `the cluster answers on context ${platform.cluster.context}`);
  else
    add(
      "cluster",
      "problem",
      `the cluster does not answer on context ${platform.cluster.context} (${firstLine(cluster.stderr) || "no output"})`,
      "check that the Twingate Client is connected and the kubeconfig is current",
    );
}
