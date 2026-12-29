// `offmenu mcp`: the Model Context Protocol server, over standard input and output, with no
// dependencies. Each line on standard input is one JSON-RPC 2.0 message; each line on standard output is one reply.
// Protocol version 2026-07-28 (per-request `_meta`, `server/discover`), and 2025-11-25 for clients that open with
// `initialize`. Six tools, each the `--json` form of one command (runJson in cli/offmenu.ts): its document is the
// tool's result. The server's own checks (paths, the merge gate's holds, secret-looking values) come before or after
// that call and never replace it.
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { configPath, loadConfig } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { REPO } from "../../infra/scripts/lib.ts";
import { ALWAYS_REVIEWED_APPS, classify } from "../../manifest/checks.ts";
import type { Tree } from "../../manifest/gitdata.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { parseYaml } from "../../manifest/validate.ts";
import type { YamlMapping } from "../../manifest/validate.ts";
import { isWithin, secretReason } from "./deploy.ts";
import { JSON_VERSION, secondsOf } from "./json.ts";
import type { JsonDocument } from "./json.ts";
import { localPaths, QUICKSTART_APPS } from "./local.ts";
import { chooseOwner, gitUserEmail, listTemplates, parseNewCommand, planNew, TEMPLATES_DIR } from "./new.ts";
import type { NewPlan } from "./new.ts";
import type { StdinLike } from "./secret.ts";

type Log = (line: string) => void;
export type RunJson = (argv: string[], progress: Log, stdin?: StdinLike) => Promise<{ exitCode: number; doc: JsonDocument }>;

/** The version this server implements: per-request metadata, no handshake. */
export const MODERN_VERSION = "2026-07-28";
/** The handshake version served to a client that opens with `initialize`. */
export const LEGACY_VERSION = "2025-11-25";
export const SUPPORTED_VERSIONS = [MODERN_VERSION, LEGACY_VERSION];
export const SERVER_INFO = { name: "offmenu", title: "offmenu", version: "1.0.0" };

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER = "io.modelcontextprotocol/serverInfo";
/** The request's and result's metadata member. */
const META = "_meta";

export const ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedVersion: -32022,
} as const;

export const MCP_USAGE = `  offmenu mcp [--config <file>] [--apps <manifest folder>] [--workspace <folder>] [--owner <email>]
               (the MCP server for agents, on standard input and output; codes in docs/error-codes.md)`;

const INSTRUCTIONS =
  "offmenu hosts small internal web apps that only signed-in people reach; each app gets the visitor's address in the X-User header. " +
  "Workflow: list_templates, new_app, validate_manifest, deploy (returns the app's url), then status and deploy_log. " +
  "Every result is the JSON document of the offmenu command of the same name (codes in docs/error-codes.md): read ok, error.code and result. " +
  "Tier 1 apps, access changes, the portal and anything else the manifest repository's merge gate holds for a person are refused.";

// ---------------------------------------------------------------------------------------------
// The tools.

type Schema = Record<string, unknown>;
interface ToolDef {
  name: string;
  title: string;
  /** The `offmenu` command it runs: the document's `command`. */
  command: string;
  description: string;
  inputSchema: Schema;
  annotations: Record<string, boolean | string>;
}

const APP_PATTERN = "^[a-z][a-z0-9]*(-[a-z0-9]+)*$";
/** A manifest file's name without `.yaml`: loose on purpose, so the validator, not the schema, says what is wrong with a name. */
const FILE_STEM_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$";
const PATH_PATTERN = "^[^\\u0000-\\u001f\\u007f]+$";

const appName = (description: string) => ({ type: "string", pattern: APP_PATTERN, maxLength: 63, description });
const folder = (description: string) => ({ type: "string", minLength: 1, maxLength: 512, pattern: PATH_PATTERN, description });

/** What every tool returns as structuredContent: the envelope. */
export const OUTPUT_SCHEMA: Schema = {
  type: "object",
  properties: {
    version: { const: JSON_VERSION },
    ok: { type: "boolean" },
    command: { type: ["string", "null"] },
    durationSeconds: { type: "number" },
    warnings: { type: "array", items: { type: "string" } },
    result: { type: ["object", "null"] },
    error: { type: ["object", "null"] },
  },
  required: ["version", "ok", "command", "durationSeconds", "warnings", "result", "error"],
};

export function toolDefinitions(templates: string[]): ToolDef[] {
  return [
    {
      name: "list_templates",
      title: "List starter templates",
      command: "templates",
      description:
        "List the starter templates new_app can copy: name, kind (static or container), whether it keeps data, its files. Call it first to choose a template. Reads local files only.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "new_app",
      title: "Create an app from a template",
      command: "new",
      description:
        "Create an app: copy a starter template into a new app folder in the server's workspace and write its manifest <name>.yaml into the server's manifest folder. " +
        "Nothing is built, deployed or published. The owner, who alone may open the app at first, is chosen by the server. " +
        "Next: validate_manifest, then deploy with the folder from result.dir (a static app deploys <dir>/site). " +
        "In a real installation (cloud profile) the manifest goes into a checkout of the manifest repository, and a person registers the app with a pull request.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            pattern: FILE_STEM_PATTERN,
            description: "The app's name: 2 to 20 lower-case letters, digits and single hyphens, starting with a letter. The app's address is <name>.<domain>.",
          },
          template: { type: "string", enum: templates, description: "A template from list_templates." },
          dir: folder("The new app folder, relative to the server's workspace; it must be absent or empty. Default: <name>."),
        },
        required: ["name", "template"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: "validate_manifest",
      title: "Check manifests",
      command: "validate",
      description:
        "Check app manifests with the platform's own validator; needs no cluster, cloud or Docker. With app: <app>.yaml in the server's manifest folder. " +
        "Without: every manifest there, and the checks across them that deploy also runs. Each error is one line, <file>: <field>: <what is wrong>, " +
        "in error.details.errors[].line. Call it after new_app and after you edit a manifest.",
      inputSchema: {
        type: "object",
        properties: {
          app: {
            type: "string",
            pattern: FILE_STEM_PATTERN,
            description: "The manifest to check: <app>.yaml in the manifest folder. Leave out to check the whole folder.",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "deploy",
      title: "Deploy an app",
      command: "deploy",
      description:
        "Build an app and deploy it to the local installation (offmenu up), then wait until it runs; result.url is its address. " +
        "A static app: dist, its built folder with index.html (<app folder>/site for the static template). A container app: context, its folder with a Dockerfile. " +
        "Takes a few minutes. Refused: the cloud profile, tier 1, the portal, a change to any manifest's tier or access since the server started, " +
        "and anything else the manifest repository's merge gate holds for a person.",
      inputSchema: {
        type: "object",
        properties: {
          app: appName("The app's name, as in its manifest."),
          dist: folder("A static app: the built folder to serve, relative to the server's workspace."),
          context: folder("A container app: the folder with its Dockerfile, relative to the server's workspace."),
          dryRun: { type: "boolean", description: "Check and build everything, push and publish nothing." },
          timeoutSeconds: { type: "integer", minimum: 30, maximum: 1800, description: "How long to wait for the app to run. Default 300." },
        },
        required: ["app"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: "status",
      title: "Show what runs",
      command: "status",
      description:
        "What runs now, per app: the manifest's shape, the release, the published and the running image, and one state (result.apps[].state: in_sync, not_deployed, rolling_out, ...). " +
        "result.apps[].url is the address. Read-only.",
      inputSchema: {
        type: "object",
        properties: { app: appName("One app; leave out for every app in the manifest folder.") },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "deploy_log",
      title: "Show an app's deploys",
      command: "log",
      description:
        "The app's deploy records, newest last: time, digest, revision, and whether you deployed it. A record with a problem makes ok false. Read-only; deployers' addresses are never shown.",
      inputSchema: {
        type: "object",
        properties: {
          app: appName("The app's name."),
          limit: { type: "integer", minimum: 1, maximum: 9999, description: "How many of the newest records. Default 20." },
        },
        required: ["app"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
  ];
}

/** The tool as tools/list shows it. */
const listed = ({ name, title, description, inputSchema, annotations }: ToolDef) => ({
  name,
  title,
  description,
  inputSchema,
  outputSchema: OUTPUT_SCHEMA,
  annotations,
});

/**
 * Checks arguments against a tool's closed input schema (the subset the six schemas use: string, integer, boolean,
 * enum, pattern, length and range, required, additionalProperties false). Returns one line per problem.
 */
export function checkArguments(schema: Schema, args: Record<string, unknown>): string[] {
  const properties = schema.properties as Record<string, Schema>;
  const problems: string[] = [];
  for (const key of Object.keys(args)) if (!Object.hasOwn(properties, key)) problems.push(`${key}: not an argument of this tool`);
  for (const key of (schema.required as string[] | undefined) ?? []) if (!Object.hasOwn(args, key)) problems.push(`${key}: required`);
  for (const [key, spec] of Object.entries(properties)) {
    if (!Object.hasOwn(args, key)) continue;
    const value = args[key];
    if (spec.type === "string") {
      if (typeof value !== "string") problems.push(`${key}: must be a string`);
      else if (typeof spec.minLength === "number" && value.length < spec.minLength) problems.push(`${key}: must not be empty`);
      else if (typeof spec.maxLength === "number" && value.length > spec.maxLength) problems.push(`${key}: at most ${spec.maxLength} characters`);
      else if (Array.isArray(spec.enum) && !spec.enum.includes(value)) problems.push(`${key}: one of ${spec.enum.join(", ")}`);
      else if (typeof spec.pattern === "string" && !new RegExp(spec.pattern, "u").test(value)) problems.push(`${key}: does not match ${spec.pattern}`);
    } else if (spec.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) problems.push(`${key}: must be a whole number`);
      else if ((typeof spec.minimum === "number" && value < spec.minimum) || (typeof spec.maximum === "number" && value > spec.maximum))
        problems.push(`${key}: from ${spec.minimum} to ${spec.maximum}`);
    } else if (spec.type === "boolean" && typeof value !== "boolean") problems.push(`${key}: must be true or false`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Values that look like secrets never leave in a result.

const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|ACCESS_KEY|_KEY$)/i;
const SECRET_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*(PRIVATE KEY|CERTIFICATE|KEY)-----[\s\S]*?(-----END [A-Z0-9 ]*-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];
export const REMOVED = "[removed: looked like a secret]";

/**
 * The exact values to remove wherever they appear: environment variables with a secret-looking name, and in the local
 * profile the keys and certificates of the installation's kubeconfig. The cloud profile's kubeconfig is never read.
 */
export function secretValues(env: NodeJS.ProcessEnv, platform: PlatformConfig, home: string = homedir()): string[] {
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && value && value.length >= 8 && !value.startsWith("/") && !/^\d+$/.test(value))
    .map(([, value]) => value as string);
  if (platform.profile === "local") {
    try {
      const text = readFileSync(localPaths(platform, home).kubeconfig, "utf8");
      for (const match of text.matchAll(/^\s*(client-key-data|client-certificate-data|certificate-authority-data|token):\s*"?([^\s"]{16,})/gm))
        values.push(match[2]);
    } catch {
      // No installation yet: nothing to look for.
    }
  }
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/** `text` with every secret-looking part replaced; `count` is how many were replaced. */
export function scrubText(text: string, values: string[]): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const value of values) {
    if (out.includes(value)) {
      count += out.split(value).length - 1;
      out = out.split(value).join(REMOVED);
    }
  }
  for (const shape of SECRET_SHAPES) {
    out = out.replace(shape, () => {
      count += 1;
      return REMOVED;
    });
  }
  return { text: out, count };
}

/** A copy of the document with every secret-looking string replaced, and a warning that says so when anything was. */
export function scrubDocument(doc: JsonDocument, values: string[]): JsonDocument {
  let total = 0;
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const { text, count } = scrubText(value, values);
      total += count;
      return text;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    return value;
  };
  const clean = walk(doc) as JsonDocument;
  if (total) clean.warnings = [...clean.warnings, `the server removed ${total} value(s) that looked like a secret from this result`];
  return clean;
}

// ---------------------------------------------------------------------------------------------
// Paths an agent names: inside the workspace, never through a link out of it, never a folder that holds credentials.

export class Refusal extends Error {
  code: string;
  details?: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** Folders whose files a deploy must never take in: the home folder's credential folders and the installation's state. */
function credentialFolders(platform: PlatformConfig, home: string): string[] {
  const folders = [".ssh", ".kube", ".docker", ".aws", ".gnupg", ".config", ".local/state", ".npmrc", ".netrc"].map((f) => join(home, f));
  if (platform.profile === "local") folders.push(localPaths(platform, home).stateDir);
  return folders;
}

/**
 * The path as the file system names it: links resolved and, on a file system that ignores letter case (macOS), the
 * letters as stored, so two names for one folder compare equal. The part that does not exist yet is kept as given.
 * Throws when a link on the way leads nowhere.
 */
export function canonical(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  while (!lstatSync(existing, { throwIfNoEntry: false }) && existing !== dirname(existing)) existing = dirname(existing);
  return join(realpathSync.native(existing), relative(existing, absolute));
}

/**
 * The canonical path of `value` (relative to the workspace, or absolute inside it): inside the workspace once links
 * are resolved, never in a `.git` folder, never inside one of `notInside`. Throws Refusal.
 */
export function workspacePath(
  workspace: string,
  value: string,
  option: string,
  { folderMustExist = false, notInside = [] }: { folderMustExist?: boolean; notInside?: [folder: string, what: string][] } = {},
): string {
  if (value.split(/[\\/]+/).includes(".."))
    throw new Refusal("path_refused", `${option} ${value}: no ".." in paths; name a folder inside the server's workspace (${workspace})`);
  let real: string;
  try {
    real = canonical(resolve(workspace, value));
  } catch {
    throw new Refusal("path_refused", `${option} ${value}: goes through a link that leads nowhere`);
  }
  if (!isWithin(real, workspace))
    throw new Refusal("path_refused", `${option} ${value}: outside the server's workspace (${workspace}), or through a link that leads out of it`);
  if (real.split(sep).includes(".git")) throw new Refusal("path_refused", `${option} ${value}: inside a .git folder`);
  for (const [kept, what] of notInside)
    if (isWithin(real, kept)) throw new Refusal("path_refused", `${option} ${value}: inside ${what} (${kept}); name a folder of its own`);
  if (folderMustExist && !statSync(real, { throwIfNoEntry: false })?.isDirectory())
    throw new Refusal("path_refused", `${option} ${value}: no such folder in the server's workspace`);
  return real;
}

const SCREEN_LIMIT = 20_000;

/**
 * Refuses a build folder that holds, or is, a place for credentials: the same file names the image screen refuses
 * (cli/lib/deploy.ts secretReason), a kubeconfig, or one of the credential folders. The image is screened again after
 * the build by the deploy itself.
 */
export function screenBuildFolder(dir: string, option: string, platform: PlatformConfig, home: string = homedir()): void {
  for (const credentials of credentialFolders(platform, home)) {
    if (isWithin(credentials, dir) || isWithin(dir, credentials))
      throw new Refusal("path_refused", `${option}: refusing a folder that is or holds ${credentials}, where credentials live`);
  }
  if (isWithin(home, dir)) throw new Refusal("path_refused", `${option}: refusing a folder that holds your home folder`);
  const problems: string[] = [];
  let seen = 0;
  const walk = (abs: string, rel: string) => {
    for (const entry of readdirSync(abs).sort()) {
      if (++seen > SCREEN_LIMIT) throw new Refusal("path_refused", `${option}: more than ${SCREEN_LIMIT} files to screen; name the app's own folder`);
      const childRel = rel ? `${rel}/${entry}` : entry;
      const stat = lstatSync(join(abs, entry));
      const reason = /^kubeconfig$/i.test(entry) ? "a kubeconfig" : secretReason(stat.isDirectory() ? `${childRel}/` : childRel, { image: true });
      if (reason) problems.push(`${childRel}: ${reason}`);
      else if (stat.isDirectory()) walk(join(abs, entry), childRel);
    }
  };
  walk(dir, "");
  if (problems.length)
    throw new Refusal(
      "path_refused",
      `${option}: refusing a folder with secret-looking files: ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? "; ..." : ""}`,
      {
        files: problems,
      },
    );
}

// ---------------------------------------------------------------------------------------------
// What the merge gate would hold for a person.

/** The manifest folder's files, name -> text. Throws Refusal on anything that is not a plain file (a link could read any file). */
export function readManifestFolder(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return files;
  for (const entry of readdirSync(dir).sort()) {
    const stat = lstatSync(join(dir, entry));
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
      throw new Refusal("path_refused", `${join(dir, entry)}: not a plain file; the server reads only plain files in the manifest folder`);
    if (stat.isFile() && (entry.endsWith(".yaml") || entry.endsWith(".yml"))) files.set(entry, readFileSync(join(dir, entry), "utf8"));
  }
  return files;
}

const blob = (text: string) => ({ mode: "100644", type: "blob", oid: createHash("sha1").update(text).digest("hex"), size: Buffer.byteLength(text), text });
const treeOf = (files: Map<string, string>): Tree => new Map([...files].map(([name, text]) => [`apps/${name}`, blob(text)]));

const parsed = (text: string | undefined): YamlMapping | null => {
  if (text === undefined) return null;
  try {
    return parseYaml(text);
  } catch {
    return null;
  }
};

/** Who may open the app and what of the visitor it receives: the fields an access change touches. */
const accessKey = (m: YamlMapping) => JSON.stringify({ access: m.access ?? null, identity: m.identity ?? null, platform: m.platform ?? null });

/** The author the gate is told about: the server's owner, as the one entry of the repository's github-users.json. */
export const AUTHOR = { id: 1, login: "offmenu-mcp" };

/** Who owns the app: the fields an ownership change touches. */
const ownersKey = (m: YamlMapping) => JSON.stringify({ owner: m.owner ?? null, coOwner: m.coOwner ?? null });

/**
 * The reasons the manifest repository's checks (manifest/checks.ts classify) would hold the change from `before` to
 * `after` for a code owner, every check included. The change's author is the server's owner (`author`): the gate holds
 * any changed manifest that person does not own or co-own, before and after. With no owner every change is held.
 */
export function gateHolds(before: Map<string, string>, after: Map<string, string>, platform: PlatformConfig, author: string | null): string[] {
  const users = author === null ? null : blob(JSON.stringify({ users: [{ ...AUTHOR, email: author }] }));
  const tree = (files: Map<string, string>) => {
    const t = treeOf(files);
    if (users) t.set("github-users.json", users);
    return t;
  };
  return classify({ settings: settingsFrom(platform), base: tree(before), merged: tree(after), author: author === null ? null : AUTHOR }).human;
}

type Hold = { code: "tier_refused" | "access_change_refused" | "review_required"; reason: string };

const ORDER: Hold["code"][] = ["tier_refused", "access_change_refused", "review_required"];
function refusalOf(holds: Hold[], what: string): Refusal | null {
  if (!holds.length) return null;
  const code = ORDER.find((c) => holds.some((h) => h.code === c))!;
  const first = holds.find((h) => h.code === code)!;
  return new Refusal(code, `${what} refused: ${first.reason}. A person decides this: in a real installation through the manifest repository's merge gate`, {
    reasons: holds.map((h) => h.reason),
  });
}

/** new_app: the manifest the command would write must be tier 0, open to its owner only, and pass the gate unheld. */
export function newAppHolds(plan: NewPlan, baseline: Map<string, string>, platform: PlatformConfig, author: string | null): Hold[] {
  const holds: Hold[] = [];
  const manifest = parsed(plan.manifestText);
  const file = plan.manifestFile.split("/").pop()!;
  if (!manifest) return holds;
  if (manifest.tier !== 0)
    holds.push({ code: "tier_refused", reason: `the template makes a tier ${JSON.stringify(manifest.tier)} app; only tier 0 is self-serve` });
  if (accessKey(manifest) !== accessKey({ access: { users: [plan.owner] } }))
    holds.push({
      code: "access_change_refused",
      reason: `the template opens the app to more than its owner (${plan.owner}) or passes more of the visitor's identity`,
    });
  for (const reason of gateHolds(baseline, new Map([...baseline, [file, plan.manifestText]]), platform, author))
    holds.push({ code: "review_required", reason });
  return holds;
}

/**
 * deploy: the manifests as they are on disk now, against the baseline (the folder when the server started, plus what
 * new_app wrote since). A deploy publishes every manifest in the folder, so a change anywhere counts, not only the
 * app's own.
 */
export function deployHolds(app: string, baseline: Map<string, string>, now: Map<string, string>, platform: PlatformConfig, author: string | null): Hold[] {
  const holds: Hold[] = [];
  const own = parsed(now.get(`${app}.yaml`));
  if (own && own.tier !== 0)
    holds.push({ code: "tier_refused", reason: `${app}.yaml is tier ${JSON.stringify(own.tier)}; only tier 0 apps deploy through this server` });
  if (ALWAYS_REVIEWED_APPS.includes(app) || (own && "platform" in own))
    holds.push({ code: "review_required", reason: `${app} reads platform data about every app; deploying its code is for a person` });
  for (const file of [...new Set([...baseline.keys(), ...now.keys()])].sort()) {
    const before = baseline.get(file);
    const after = now.get(file);
    if (before === after) continue;
    if (before === undefined) {
      holds.push({
        code: "review_required",
        reason: `${file} was added after the server started, not by new_app; registering an app goes through new_app or a person`,
      });
      continue;
    }
    if (after === undefined) {
      holds.push({ code: "review_required", reason: `${file} was removed after the server started; removing an app needs a person` });
      continue;
    }
    const [old, current] = [parsed(before), parsed(after)];
    if (!old || !current) continue;
    if (old.tier !== current.tier)
      holds.push({ code: "tier_refused", reason: `${file} changes tier from ${JSON.stringify(old.tier)} to ${JSON.stringify(current.tier)}` });
    if (accessKey(old) !== accessKey(current))
      holds.push({
        code: "access_change_refused",
        reason: `${file} changes who may open the app or what of the visitor it receives (access, identity or platform)`,
      });
    if (ownersKey(old) !== ownersKey(current)) holds.push({ code: "review_required", reason: `${file} changes the app's owner or co-owner` });
  }
  for (const reason of gateHolds(baseline, now, platform, author)) holds.push({ code: "review_required", reason });
  return holds;
}

// ---------------------------------------------------------------------------------------------
// The server.

export interface McpOptions {
  /** The configuration file (`--config`, else $OFFMENU_CONFIG, else the default). Read once: see createServer. */
  config: string;
  /** `--apps`, when given: the manifest folder for every tool. */
  apps?: string;
  /** The folder app folders, `dist` and `context` must be in. */
  workspace: string;
  /** `--owner`: the owner new_app writes, instead of the command's own choice. */
  owner?: string;
  /** One protocol message, with its newline. */
  write: (text: string) => void;
  /** Progress lines of the commands, and the server's own notes: standard error. */
  progress: Log;
  runJson: RunJson;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Tests only: the templates new_app's checks read (the command itself reads templates/). */
  templatesDir?: string;
  /** Tests only: what `git config user.email` answers, for the owner the command would choose. */
  gitEmail?: () => string | undefined;
}

type Id = string | number;
type Params = Record<string, unknown>;
interface Era {
  version: string;
  modern: boolean;
}

/** The longest message the server reads: a longer line is answered -32700 and dropped up to its newline. */
export const MAX_MESSAGE_BYTES = 1_048_576;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const emptyStdin: StdinLike = (async function* () {})();

/** Every occurrence of each `from` in the document's strings replaced by its `to`. */
function renamed<T>(value: T, pairs: [from: string, to: string][]): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return pairs.reduce((text, [from, to]) => text.split(from).join(to), item);
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]));
    return item;
  };
  return walk(value) as T;
}

/**
 * The server. It reads the configuration file once and runs every command with a private copy of that text, so a
 * file changed after the start cannot change the profile or the folders the commands use. A deploy publishes a
 * private copy of the manifests the server checked, so an edit during the deploy is not published. Both copies live
 * in one folder (mode 0700, outside the workspace) that close() removes.
 */
export function createServer(options: McpOptions) {
  const env = options.env ?? process.env;
  const home = canonical(options.home ?? homedir());
  const workspace = realpathSync.native(options.workspace);
  const configShown = resolve(options.config);
  const configText = readFileSync(configShown, "utf8");
  const privateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "offmenu-mcp-")));
  const close = () => rmSync(privateRoot, { recursive: true, force: true });
  const privateConfig = join(privateRoot, "config.json");
  let platform: PlatformConfig;
  try {
    if (isWithin(privateRoot, workspace)) throw new Error(`the workspace ${workspace} holds the temporary folder ${privateRoot}; choose another --workspace`);
    writeFileSync(privateConfig, configText, { mode: 0o600 });
    platform = loadConfig({ path: privateConfig, env });
  } catch (error) {
    close();
    throw new Error(String(error.message).split(privateConfig).join(configShown), { cause: error });
  }
  const appsGiven = options.apps !== undefined;
  let appsDir: string;
  let templatesDir: string;
  let tools: ToolDef[];
  let baseline: Map<string, string>;
  try {
    appsDir = canonical(options.apps ?? (platform.profile === "local" ? QUICKSTART_APPS : join(REPO, "apps")));
    templatesDir = canonical(options.templatesDir ?? TEMPLATES_DIR);
    tools = toolDefinitions(listTemplates(templatesDir));
    baseline = readManifestFolder(appsDir);
  } catch (error) {
    close();
    throw error;
  }
  /** The change's author for the gate: the owner new_app writes, as the command chooses it. Null: every change is held. */
  let owner: string | null = null;
  try {
    owner = chooseOwner({ flag: options.owner, platform, gitEmail: options.gitEmail ?? gitUserEmail });
  } catch {
    // No owner the command could choose (the cloud profile without --owner): the gate holds every change.
  }
  let legacyVersion: string | null = null;
  /** The ids of tool calls queued or running: only those can be cancelled. */
  const active = new Set<Id>();
  const cancelled = new Set<Id>();
  let queue: Promise<void> = Promise.resolve();
  let copies = 0;

  // JSON.stringify leaves U+2028 and U+2029 as they are; a reader that ends lines at them would split the message.
  const send = (message: Record<string, unknown>) =>
    options.write(
      `${JSON.stringify({ jsonrpc: "2.0", ...message })
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029")}\n`,
    );
  const fail = (id: Id | undefined, code: number, message: string, data?: unknown) =>
    send({ ...(id === undefined ? {} : { id }), error: { code, message, ...(data === undefined ? {} : { data }) } });
  const reply = (id: Id, era: Era | null, result: Record<string, unknown>) =>
    send({ id, result: era?.modern ? { resultType: "complete", ...result, [META]: { [META_SERVER]: SERVER_INFO } } : result });
  // Read again at most every two seconds: a kubeconfig appears with `up`, and a deploy prints many lines.
  let secrets = { at: 0, values: [] as string[] };
  const secretsNow = () => {
    if (Date.now() - secrets.at > 2000) secrets = { at: Date.now(), values: secretValues(env, platform, home) };
    return secrets.values;
  };
  /** The private copies' paths, as the person knows them: the configuration file and the manifest folder. */
  const shownPaths = (extra: [string, string][] = []): [string, string][] => [...extra, [privateConfig, configShown]];

  const refusalDoc = (command: string, started: number, refusal: Refusal): JsonDocument => ({
    version: JSON_VERSION,
    ok: false,
    command,
    durationSeconds: secondsOf(Date.now() - started),
    warnings: [],
    result: null,
    error: { code: refusal.code, message: refusal.message, ...(refusal.details ? { details: refusal.details } : {}) },
  });
  const run = async (argv: string[], extra: [string, string][] = []) => {
    const pairs = shownPaths(extra);
    const progress: Log = (line) => options.progress(scrubText(renamed(line, pairs), secretsNow()).text);
    return renamed((await options.runJson(argv, progress, emptyStdin)).doc, pairs);
  };

  /** Runs one tool to its document. Never throws: a refusal and an unexpected error are documents too. */
  async function runTool(tool: ToolDef, args: Record<string, unknown>): Promise<JsonDocument> {
    const started = Date.now();
    const problems = checkArguments(tool.inputSchema, args);
    if (problems.length) return refusalDoc(tool.command, started, new Refusal("invalid_arguments", `${tool.name}: ${problems.join("; ")}`, { problems }));
    try {
      return await callTool(tool.name, args);
    } catch (error) {
      if (error instanceof Refusal) return refusalDoc(tool.command, started, error);
      return refusalDoc(tool.command, started, new Refusal("error", `${tool.name}: ${error?.message ?? String(error)}`));
    }
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<JsonDocument> {
    const config = ["--config", privateConfig];
    const apps = ["--apps", appsDir];
    if (name === "list_templates") return run(["templates"]);
    if (name === "validate_manifest") {
      readManifestFolder(appsDir);
      if (args.app === undefined) return run(["validate", appsDir, ...config]);
      return run(["validate", join(appsDir, `${args.app as string}.yaml`), ...config]);
    }
    if (name === "status") return run(["status", ...(args.app === undefined ? [] : [args.app as string]), ...config, ...apps]);
    if (name === "deploy_log")
      return run(["log", args.app as string, ...(args.limit === undefined ? [] : ["--limit", String(args.limit)]), ...config, ...apps]);
    // The cloud profile has no default manifest folder for new: without --apps the command says so (apps_required).
    if (name === "new_app") return newApp(args, config, appsGiven || platform.profile === "local" ? apps : []);
    return deploy(args, config);
  }

  async function newApp(args: Record<string, unknown>, config: string[], apps: string[]): Promise<JsonDocument> {
    const app = args.name as string;
    const dir = workspacePath(workspace, (args.dir as string | undefined) ?? app, "dir", {
      notInside: [
        [appsDir, "the manifest folder"],
        [templatesDir, "the templates folder"],
      ],
    });
    const argv = ["new", app, "--template", args.template as string, "--dir", dir, ...config, ...apps, ...(options.owner ? ["--owner", options.owner] : [])];
    readManifestFolder(appsDir);
    let plan: NewPlan | null = null;
    try {
      plan = planNew(parseNewCommand(argv.slice(1)), { env, templatesDir: options.templatesDir });
    } catch {
      // The command refuses the same way, with its own document.
    }
    if (plan) {
      const refusal = refusalOf(newAppHolds(plan, baseline, platform, owner), `new_app ${app}`);
      if (refusal) throw refusal;
    }
    const doc = await run(argv);
    if (doc.ok && plan) baseline.set(plan.manifestFile.split("/").pop()!, plan.manifestText);
    return doc;
  }

  async function deploy(args: Record<string, unknown>, config: string[]): Promise<JsonDocument> {
    const app = args.app as string;
    if ((args.dist === undefined) === (args.context === undefined))
      throw new Refusal("invalid_arguments", "deploy: give dist (a static app's built folder) or context (a container app's folder), not both and not neither");
    if (platform.profile !== "local")
      throw new Refusal(
        "cloud_deploy_refused",
        "deploy: this server deploys only to the local installation (offmenu up). In a real installation a person deploys with their own sign-in: mise exec -- node cli/offmenu.ts deploy",
      );
    const checked = readManifestFolder(appsDir);
    const option = args.dist === undefined ? "context" : "dist";
    const folderPath = workspacePath(workspace, (args.dist ?? args.context) as string, option, { folderMustExist: true });
    screenBuildFolder(folderPath, option, platform, home);
    const refusal = refusalOf(deployHolds(app, baseline, checked, platform, owner), `deploy ${app}`);
    if (refusal) throw refusal;
    // The command publishes the manifests it is given: exactly the texts checked above, whatever the folder holds later.
    const copy = join(privateRoot, `apps-${++copies}`);
    mkdirSync(copy, { mode: 0o700 });
    try {
      for (const [file, text] of checked) writeFileSync(join(copy, file), text, { mode: 0o600 });
      const argv = [
        "deploy",
        app,
        `--${option}`,
        folderPath,
        ...config,
        "--apps",
        copy,
        ...(args.dryRun === true ? ["--dry-run"] : []),
        ...(args.timeoutSeconds === undefined ? [] : ["--timeout", String(args.timeoutSeconds)]),
      ];
      return await run(argv, [[copy, appsDir]]);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  }

  /** The era of a request: from its `_meta`, else the handshake's. Sends the error and returns null when there is none. */
  function eraOf(id: Id, method: string, params: Params): Era | null {
    const meta = params[META];
    const version = isObject(meta) ? meta[META_VERSION] : undefined;
    if (version !== undefined) {
      if (typeof version !== "string") {
        fail(id, ERROR.invalidParams, `_meta ${META_VERSION} must be a string`);
        return null;
      }
      if (!SUPPORTED_VERSIONS.includes(version)) {
        fail(id, ERROR.unsupportedVersion, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested: version });
        return null;
      }
      if (!isObject((meta as Params)[META_CAPABILITIES])) {
        fail(id, ERROR.invalidParams, `_meta ${META_CAPABILITIES} is required (an object, {} for none)`);
        return null;
      }
      return { version, modern: version === MODERN_VERSION };
    }
    if (legacyVersion) return { version: legacyVersion, modern: false };
    fail(
      id,
      ERROR.invalidParams,
      `${method}: no protocol version: put _meta ${META_VERSION} ("${MODERN_VERSION}") and ${META_CAPABILITIES} in the request, or send initialize first ("${LEGACY_VERSION}")`,
      { supported: SUPPORTED_VERSIONS },
    );
    return null;
  }

  function request(id: Id, method: string, params: Params): void {
    if (method === "initialize") {
      if (typeof params.protocolVersion !== "string") return fail(id, ERROR.invalidParams, "initialize: protocolVersion (a string) is required");
      // The server answers with the one handshake version it has; a client that cannot use it disconnects.
      legacyVersion = LEGACY_VERSION;
      return reply(id, null, { protocolVersion: LEGACY_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    if (method === "ping" && !isObject(params[META])) return reply(id, null, {});
    const era = eraOf(id, method, params);
    if (!era) return;
    if (method === "server/discover")
      return reply(id, era, {
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ttlMs: 3_600_000,
        cacheScope: "public",
      });
    if (method === "tools/list") {
      if (params.cursor !== undefined) return fail(id, ERROR.invalidParams, "tools/list: unknown cursor (every tool is on the first page)");
      return reply(id, era, { tools: tools.map(listed), ...(era.modern ? { ttlMs: 3_600_000, cacheScope: "public" } : {}) });
    }
    if (method === "tools/call") {
      if (typeof params.name !== "string") return fail(id, ERROR.invalidParams, "tools/call: name (a string) is required");
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return fail(id, ERROR.invalidParams, `Unknown tool: ${params.name}`);
      if (params.arguments !== undefined && !isObject(params.arguments)) return fail(id, ERROR.invalidParams, "tools/call: arguments must be an object");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      active.add(id);
      // One tool at a time, in the order asked: two deploys never run at once.
      queue = queue.then(async () => {
        try {
          if (cancelled.has(id)) return;
          const doc = scrubDocument(await runTool(tool, args), secretsNow());
          options.progress(`mcp: ${tool.name}: ${doc.ok ? "ok" : (doc.error?.code ?? "failed")} (${doc.durationSeconds} s)`);
          if (cancelled.has(id)) return;
          reply(id, era, { content: [{ type: "text", text: JSON.stringify(doc) }], structuredContent: doc, isError: !doc.ok });
        } catch (error) {
          fail(id, ERROR.internal, `internal error: ${error?.message ?? String(error)}`);
        } finally {
          cancelled.delete(id);
          active.delete(id);
        }
      });
      return;
    }
    return fail(id, ERROR.methodNotFound, `Method not found: ${method}${method === "ping" ? ` (ping is not part of ${MODERN_VERSION})` : ""}`);
  }

  function notification(method: string, params: Params): void {
    const target = params.requestId;
    // Only a call that is queued or running can be cancelled; a cancel for any other id is ignored, so it cannot drop a later request that reuses the id.
    if (method === "notifications/cancelled" && (typeof target === "string" || typeof target === "number") && active.has(target)) cancelled.add(target);
    // notifications/initialized and every other notification: nothing to answer.
  }

  /** One line of standard input. */
  function handleLine(line: string): void {
    const text = line.replace(/\r$/, "");
    if (!text.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch (error) {
      return fail(undefined, ERROR.parse, `Parse error: ${error.message}`);
    }
    if (!isObject(message)) return fail(undefined, ERROR.invalidRequest, "Invalid Request: one JSON-RPC object per line (MCP has no batches)");
    const id = message.id;
    const idOk = typeof id === "string" || (typeof id === "number" && Number.isInteger(id));
    const known = idOk ? (id as Id) : undefined;
    if (message.jsonrpc !== "2.0") return fail(known, ERROR.invalidRequest, 'Invalid Request: jsonrpc must be "2.0"');
    if (typeof message.method !== "string") {
      // A response: this server sends no requests, so there is nothing it could answer.
      if ("result" in message || "error" in message) return;
      return fail(known, ERROR.invalidRequest, "Invalid Request: no method");
    }
    if (message.params !== undefined && !isObject(message.params)) return fail(known, ERROR.invalidParams, "Invalid params: params must be an object");
    const params = (message.params ?? {}) as Params;
    if (!("id" in message)) return notification(message.method, params);
    if (!idOk) return fail(undefined, ERROR.invalidRequest, "Invalid Request: id must be a string or an integer");
    request(id as Id, message.method, params);
  }

  /** A line longer than MAX_MESSAGE_BYTES: one parse error, no id (none could be read). */
  const tooLong = () => fail(undefined, ERROR.parse, `Parse error: a message longer than ${MAX_MESSAGE_BYTES} bytes; ignored up to its newline`);

  /** Resolves when every tool call already read has answered. */
  const idle = async () => {
    for (;;) {
      if (active.size === 0) return;
      await queue;
    }
  };

  return { handleLine, tooLong, idle, close, tools, appsDir, workspace, platform, baseline, owner, privateConfig, privateRoot };
}

/**
 * The lines of a byte stream, split at "\n" only (a "\r" before it is the reader's to drop), each decoded as UTF-8
 * once whole. U+2028 and U+2029 are characters inside a message, not line ends. A line longer than `maxBytes` calls
 * `tooLong` once and is skipped up to its newline, so memory stays bounded. A last line with no newline is kept.
 */
export async function* messageLines(
  input: AsyncIterable<Buffer | string>,
  { maxBytes = MAX_MESSAGE_BYTES, tooLong }: { maxBytes?: number; tooLong: () => void },
): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  let size = 0;
  let skipping = false;
  for await (const chunk of input) {
    let rest = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (let at = rest.indexOf(0x0a); at !== -1; at = rest.indexOf(0x0a)) {
      const head = rest.subarray(0, at);
      rest = rest.subarray(at + 1);
      if (skipping) skipping = false;
      else if (size + head.length > maxBytes) tooLong();
      else yield Buffer.concat([...parts, head]).toString("utf8");
      parts = [];
      size = 0;
    }
    if (skipping || rest.length === 0) continue;
    if (size + rest.length > maxBytes) {
      tooLong();
      skipping = true;
      parts = [];
      size = 0;
    } else {
      parts.push(rest);
      size += rest.length;
    }
  }
  if (!skipping && size) yield Buffer.concat(parts).toString("utf8");
}

// ---------------------------------------------------------------------------------------------
// The command.

/**
 * Standard output carries protocol messages only. Anything else this process would write there (console.log, a stray
 * process.stdout.write) goes to standard error instead; the returned function is the only way to standard output.
 */
export function guardStdout(): (text: string) => void {
  const stdout = process.stdout;
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) =>
    process.stderr.write(chunk, encoding as BufferEncoding, callback)) as typeof stdout.write;
  stdout.on("error", () => process.exit(0));
  return (text) => {
    write(text);
  };
}

/**
 * `input` is standard input read with blocking reads on fd 0, never process.stdin: on macOS, process.stdin on a FIFO
 * never ends after the last writer closes (Node 26.13, macOS 27.2), so the server would not exit at end of input.
 * A read on fd 0 returns 0 at the end whatever fd 0 is: a pipe, a FIFO or a file.
 */
export async function mcpCommand(
  argv: string[],
  runJson: RunJson,
  env: NodeJS.ProcessEnv = process.env,
  input: AsyncIterable<Buffer | string> = createReadStream("", { fd: 0 }),
): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: "string" },
        apps: { type: "string" },
        workspace: { type: "string" },
        owner: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(`offmenu mcp: ${error.message}\nusage:\n${MCP_USAGE}\n`);
    return 2;
  }
  if (values.help) {
    process.stderr.write(`usage:\n${MCP_USAGE}\n`);
    return 0;
  }
  const config = resolve(configPath({ path: values.config, env }));
  const given = resolve(values.workspace ?? process.cwd());
  let server: ReturnType<typeof createServer>;
  try {
    if (!statSync(given, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--workspace ${given}: no such folder`);
    const workspace = realpathSync.native(given);
    if (isWithin(canonical(homedir()), workspace))
      throw new Error(`--workspace ${given}: give a folder for app folders, not the home folder or a folder that holds it`);
    const write = guardStdout();
    server = createServer({
      config,
      apps: values.apps === undefined ? undefined : resolve(values.apps),
      workspace,
      owner: values.owner,
      write,
      progress: (line) => process.stderr.write(`${line}\n`),
      runJson,
      env,
    });
  } catch (error) {
    process.stderr.write(`offmenu mcp: ${error.message}\n`);
    return 2;
  }
  const { close } = server;
  process.once("exit", close);
  // The private copies go on a stop signal too. A command's own handler (deploy's Ctrl-C cleanup) then ends the process.
  // Ending it is the hard part: input is read with a blocking read on fd 0 (see above), and a blocked read keeps
  // process.exit() from finishing (libuv joins its threads at exit), so the process would stay until its input ends. So
  // the last exit listener, added at the first signal and so after every other one, ends the process the way the
  // signal would have: it removes the handlers and sends the signal to itself with the default action, which the
  // operating system carries out at once. The status is then the signal (a shell shows 128 plus its number). By then
  // close() and every other listener have finished, and nothing but unsent replies is dropped.
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals) => {
    close();
    if (!stopping) {
      stopping = true;
      process.on("exit", () => {
        process.removeAllListeners(signal);
        process.kill(process.pid, signal);
      });
    }
    if (process.listenerCount(signal) === 0) process.exit(signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("SIGHUP", onSignal);
  process.stderr.write(
    `offmenu mcp: MCP ${MODERN_VERSION} (and ${LEGACY_VERSION} through initialize) on standard input and output; configuration ${config}, read once (profile ${server.platform.profile}); manifests ${server.appsDir}; workspace ${server.workspace}; owner ${server.owner ?? "none (every manifest change is held)"}\n`,
  );
  try {
    for await (const line of messageLines(input, { tooLong: server.tooLong })) server.handleLine(line);
    await server.idle();
  } finally {
    close();
  }
  return 0;
}
