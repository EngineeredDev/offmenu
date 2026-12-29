// The commands that need no cluster, no cloud and no installation: `validate`, `schema` and `doctor`.
// They take any profile's configuration, so they do not go through cli/offmenu.ts's commandConfig, which refuses the
// local profile for the commands that reach Google Cloud.
import { parseArgs } from "node:util";

import { configPath, loadConfig } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { UsageError } from "./deploy.ts";
import { doctor } from "./doctor.ts";
import { probeStorage } from "./probe-storage.ts";
import type { Report } from "./json.ts";
import { schemaCommand, validateCommand } from "./manifests.ts";
import { templatesCommand } from "./new.ts";

type Log = (line: string) => void;

export const OFFLINE_COMMANDS = ["validate", "schema", "doctor", "templates"] as const;
export type OfflineName = (typeof OFFLINE_COMMANDS)[number];

export interface OfflineParsed {
  command: OfflineName;
  target?: string;
  config?: string;
  apps?: string;
  online: boolean;
  /** `doctor --probe-storage`. */
  probeStorage: boolean;
  only: "table" | "schema" | null;
}

export const isOffline = (command: string | undefined): command is OfflineName => OFFLINE_COMMANDS.includes(command as OfflineName);

const OPTIONS = {
  validate: { config: { type: "string" }, help: { type: "boolean", short: "h" } },
  schema: { config: { type: "string" }, table: { type: "boolean" }, schema: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  doctor: {
    config: { type: "string" },
    apps: { type: "string" },
    online: { type: "boolean" },
    "probe-storage": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
  templates: { help: { type: "boolean", short: "h" } },
} as const;

/** Parses `validate <file|folder>`, `schema`, `doctor` and `templates`. Throws UsageError. */
export function parseOfflineCommand(argv: string[], usage: string): OfflineParsed {
  const [command, ...rest] = argv as [OfflineName, ...string[]];
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: OPTIONS[command], allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(`${error.message}\n${usage}`);
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (values.help) throw new UsageError(usage);
  const positionals = parsed.positionals;
  const wanted = command === "validate" ? 1 : 0;
  if (positionals.length !== wanted) {
    throw new UsageError(`${command}: ${wanted ? "exactly one manifest file or folder" : "no argument"} expected\n${usage}`);
  }
  if (values.table && values.schema) throw new UsageError(`schema: give --table or --schema, not both\n${usage}`);
  return {
    command,
    target: positionals[0],
    config: values.config as string | undefined,
    apps: values.apps as string | undefined,
    online: values.online === true,
    probeStorage: values["probe-storage"] === true,
    only: values.table ? "table" : values.schema ? "schema" : null,
  };
}

/** The configuration `validate` and `schema` read: --config, else $OFFMENU_CONFIG, else today's file. Any profile. Throws UsageError. */
function loadAny(config: string | undefined, env: NodeJS.ProcessEnv): { platform: PlatformConfig; path: string } {
  try {
    return { platform: loadConfig({ path: config, env }), path: configPath({ path: config, env }) };
  } catch (error) {
    throw new UsageError(error.message, { code: "config_invalid" });
  }
}

export async function offlineCommand(parsed: OfflineParsed, log: Log, report: Report, env: NodeJS.ProcessEnv = process.env, json = false): Promise<number> {
  if (parsed.command === "templates") return templatesCommand(log, report);
  if (parsed.command === "doctor" && parsed.probeStorage) return probeStorage({ config: parsed.config, env }, log, report);
  if (parsed.command === "doctor") return doctor({ config: parsed.config, apps: parsed.apps, online: parsed.online, env }, log, report);
  const { platform, path } = loadAny(parsed.config, env);
  if (parsed.command === "validate") return validateCommand(parsed.target, platform, log, report);
  // With --json the schema's lines are the document itself: printing the 25 KB again on standard error helps nobody.
  return schemaCommand(platform, path, parsed.only, json ? () => {} : log, report);
}
