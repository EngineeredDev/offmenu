// The platform configuration loader: the one way a tool reads the installation's
// values. node: imports only, so it travels unchanged into the exported trees (the manifest
// repository's platform/, the deploy action) and into images.
//
//   node config/load.ts [<file>]        check a configuration: prints "<file>: ok", or one line per problem and exits 1
//   node config/load.ts --cloud <tool>  requireCloudProfile for a shell script: prints nothing, or the refusal and exits 1
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { platformConfigProblems, withDefaults } from "../generator/records.ts";
import type { PlatformConfig } from "../generator/records.ts";

export type { PlatformConfig };

/** Today's configuration. A `new URL` literal, so the export builders copy it beside this module. */
export const DEFAULT_CONFIG = fileURLToPath(new URL("../generator/platform.json", import.meta.url));
export const CONFIG_ENV = "OFFMENU_CONFIG";

export interface ConfigOptions {
  /** An explicit file, from a tool's own flag (`--config`). */
  path?: string;
  env?: Record<string, string | undefined>;
}

/** The file a tool reads: the explicit path, else $OFFMENU_CONFIG, else DEFAULT_CONFIG. */
export function configPath({ path, env = process.env }: ConfigOptions = {}): string {
  return path || env[CONFIG_ENV] || DEFAULT_CONFIG;
}

/**
 * Checks a parsed configuration and returns it with every derived and defaulted key filled in.
 * Throws one line per problem, `<source>: <key>: <what is wrong>`.
 */
export function resolveConfig(value: unknown, source: string): PlatformConfig {
  const problems = platformConfigProblems(value, "file");
  if (problems.length) throw new Error(problems.map((problem) => `${source}: ${problem}`).join("\n"));
  return withDefaults(value);
}

/** resolveConfig for the text of a configuration file. */
export function parseConfig(text: string, source: string): PlatformConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${source}: not valid JSON: ${error.message}`, { cause: error });
  }
  return resolveConfig(value, source);
}

/** Reads, checks and completes the configuration that configPath() names. */
export function loadConfig(options: ConfigOptions = {}): PlatformConfig {
  const path = configPath(options);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`${path}: cannot read the platform configuration (${error.code ?? error.message})`, { cause: error });
  }
  return parseConfig(text, path);
}

/** Set to 1 by the tests, whose fixtures are the example configuration and whose cloud tools are fakes. */
export const EXAMPLE_OK_ENV = "OFFMENU_EXAMPLE_CONFIG_OK";

/**
 * generator/platform.json as this repository ships it is an example (`"example": true`), and it is what a tool reads
 * when nobody chose a file. Nothing may act on it. Its project ID and
 * bucket names contain "google", which Google Cloud allows in neither, so nobody can own them. The mark
 * is in the file, because an exported tree keeps a real installation's values at the same path.
 */
export function refuseExample(
  config: { example?: boolean },
  tool: string,
  fix = `write your own configuration file, without the line "example": true, and name it with --config, where the command takes it, or ${CONFIG_ENV}`,
): void {
  if (config.example && process.env[EXAMPLE_OK_ENV] !== "1")
    throw new Error(`${tool}: refuses the example configuration, which names no real installation: ${fix}`);
}

/** The one line requireCloudProfile throws for another profile. */
export const cloudProfileRefusal = (tool: string, profile: string): string =>
  `${tool}: refuses a configuration with profile "${profile}": it reaches Google Cloud, GitHub, a Twingate tenant or a real cluster, which only the cloud profile has`;

/**
 * Anything that reaches Google Cloud (gcloud, a Google token, a bucket),
 * GitHub, a Twingate tenant or a real cluster refuses a local configuration, with one line, before it
 * runs anything. A local configuration's project and bucket names are not reserved: anyone can create them.
 */
export function requireCloudProfile(config: Pick<PlatformConfig, "profile" | "example">, tool: string): void {
  if (config.profile !== "cloud") throw new Error(cloudProfileRefusal(tool, config.profile));
  refuseExample(config, tool);
}

/**
 * A tool that reaches Cloud Storage only (gcloud storage or its JSON API) refuses
 * a cloud configuration on another storage provider, with one line, before it runs anything. The local profile's tools
 * reach their own S3 server through the store route instead.
 */
export function requireCloudStorage(
  config: Pick<PlatformConfig, "profile" | "example"> & { providers?: Partial<PlatformConfig["providers"]> },
  tool: string,
): void {
  const storage = config.providers?.storage ?? "gcs";
  if (config.profile === "cloud" && storage !== "gcs")
    throw new Error(`${tool}: refuses providers.storage "${storage}": it reaches Cloud Storage only, and its S3 route is not built yet`);
  if (config.profile === "cloud") refuseExample(config, tool);
}

/** A path from the configuration (`cluster.stateDir`, `cluster.kubeconfig`) with a leading `~` made the home folder. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
}

if (process.argv[1]?.endsWith("/config/load.ts")) {
  const [first, tool] = process.argv.slice(2);
  const cloud = first === "--cloud";
  const path = configPath({ path: cloud ? undefined : first });
  try {
    const config = loadConfig({ path });
    if (cloud) requireCloudProfile(config, tool ?? "this script");
    else console.log(`${path}: ok`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
