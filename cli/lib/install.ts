// `offmenu install`: a recipe of this repository's recipes/
// becomes an app. It renders the recipe's manifest, checks it with the real validator, writes it into the manifest
// folder, and deploys the recipe's upstream image through the deploy path (cli/offmenu.ts `deploy`). In the cloud profile
// a new or changed manifest stops at the pull request; after the merge the same command copies the image and deploys.
// It never asks a question. Nothing changes state before the manifest is written.
import { randomBytes as cryptoRandomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig, requireCloudProfile } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { secretId } from "../../generator/generate.ts";
import { gcpGroup, siteUrl } from "../../generator/records.ts";
import type { ReleaseRecord } from "../../generator/records.ts";
import { readRelease } from "../../infra/scripts/releases.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { crossCheck, formatError, parseYaml, validateManifest, YamlError } from "../../manifest/validate.ts";
import type { ManifestError, ParsedFile, YamlMapping } from "../../manifest/validate.ts";
import { catalogEntry } from "../../recipes/catalog.ts";
import type { CatalogEntry } from "../../recipes/catalog.ts";
import { FillError, headerOf, installCommandLine, PARAM_KEY } from "../../recipes/fill.ts";
import type { FillContext, InstallerInput } from "../../recipes/fill.ts";
import {
  canonical,
  emptySection,
  findRecipe,
  INSTALLER_FIELDS,
  inputFromManifest,
  labelOf,
  listRecipes,
  loadRecipe,
  RecipeRefusal,
  RECIPES_DIR,
  renderInstall,
  unsupportedReason,
} from "../../recipes/recipes.ts";
import type { LoadedRecipe } from "../../recipes/recipes.ts";
import type { Context, Values } from "../offmenu.ts";
import { readNodeArchitecture } from "./cluster.ts";
import { APP_NAME, recipeTag, UsageError } from "./deploy.ts";
import type { RecipeImage } from "./deploy.ts";
import { PLATFORM } from "./docker.ts";
import { newReport, setResult } from "./json.ts";
import type { DeployResult, InstallResult, Report } from "./json.ts";
import { QUICKSTART_APPS } from "./local.ts";
import { chooseOwner, gitUserEmail } from "./new.ts";
import { addSecretVersion, listSecretVersions } from "./secret.ts";
import type { SecretVersion } from "./secret.ts";

type Log = (line: string) => void;

export const INSTALL_USAGE = `  offmenu install <recipe> --name <app> [--param <key>=<value> ...] [--owner <email>] [--co-owner <email>]
                  [--description <text>] [--group <name> ...] [--user <email> ...] [--everyone] [--service-account <id> ...]
                  [--upgrade] [--dry-run] [--no-wait] [--apps <folder>] [--allow-uncommitted] [--config <file>]
               (a recipe of recipes/ as an app: writes <app>.yaml into the manifest folder and deploys the recipe's
                upstream image; the cloud profile stops at the pull request until the manifest is merged)
  offmenu install --list | --help <recipe>
               (the recipes; one recipe's parameters, secrets and needs)`;

/** The default rollout limit when a recipe sets none (as `deploy --timeout`). */
const ROLLOUT_SECONDS = 300;

export interface InstallArgs {
  recipe: string | undefined;
  list: boolean;
  helpRecipe: string | undefined;
  name: string | undefined;
  params: Record<string, string>;
  owner: string | undefined;
  coOwner: string | undefined;
  description: string | undefined;
  groups: string[];
  users: string[];
  everyone: boolean;
  serviceAccounts: string[];
  upgrade: boolean;
  dryRun: boolean;
  noWait: boolean;
  apps: string | undefined;
  allowUncommitted: boolean;
  config: string | undefined;
}

/** Parses `install`'s arguments. Throws UsageError (code usage or param_invalid). */
export function parseInstallCommand(argv: string[]): InstallArgs {
  const rest = [...argv];
  let helpRecipe: string | undefined;
  const help = rest.findIndex((arg) => arg === "--help" || arg === "-h");
  if (help !== -1) {
    const next = rest[help + 1];
    if (next === undefined || next.startsWith("-")) throw new UsageError(INSTALL_USAGE);
    helpRecipe = next;
    rest.splice(help, 2);
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: {
        name: { type: "string" },
        param: { type: "string", multiple: true },
        owner: { type: "string" },
        "co-owner": { type: "string" },
        description: { type: "string" },
        group: { type: "string", multiple: true },
        user: { type: "string", multiple: true },
        everyone: { type: "boolean", default: false },
        "service-account": { type: "string", multiple: true },
        upgrade: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "no-wait": { type: "boolean", default: false },
        apps: { type: "string" },
        "allow-uncommitted": { type: "boolean", default: false },
        config: { type: "string" },
        list: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(`${error.message}\n${INSTALL_USAGE}`);
  }
  const { values, positionals } = parsed;
  // No prototype: a key such as __proto__ or toString is only a key (and PARAM_KEY refuses the first).
  const params: Record<string, string> = Object.create(null);
  for (const item of values.param ?? []) {
    const at = item.indexOf("=");
    const key = at > 0 ? item.slice(0, at) : item;
    if (at <= 0) throw new UsageError(`--param ${JSON.stringify(item.slice(0, 60))}: <key>=<value> expected`, { code: "param_invalid" });
    if (!PARAM_KEY.test(key)) throw new UsageError(`--param ${JSON.stringify(key.slice(0, 60))}: not a parameter name`, { code: "param_invalid" });
    if (Object.hasOwn(params, key)) throw new UsageError(`--param ${key}: given twice`, { code: "param_invalid" });
    params[key] = item.slice(at + 1);
  }
  const args: InstallArgs = {
    recipe: positionals[0],
    list: values.list === true,
    helpRecipe,
    name: values.name,
    params,
    owner: values.owner,
    coOwner: values["co-owner"],
    description: values.description,
    groups: values.group ?? [],
    users: values.user ?? [],
    everyone: values.everyone === true,
    serviceAccounts: values["service-account"] ?? [],
    upgrade: values.upgrade === true,
    dryRun: values["dry-run"] === true,
    noWait: values["no-wait"] === true,
    apps: values.apps,
    allowUncommitted: values["allow-uncommitted"] === true,
    config: values.config,
  };
  if (args.list || args.helpRecipe) {
    if (positionals.length) throw new UsageError(`install ${args.list ? "--list" : "--help <recipe>"} takes no other recipe\n${INSTALL_USAGE}`);
    return args;
  }
  if (positionals.length !== 1) throw new UsageError(`install: exactly one recipe expected\n${INSTALL_USAGE}`);
  if (args.name === undefined) throw new UsageError(`install: give --name <app>, the app's name\n${INSTALL_USAGE}`);
  if (!APP_NAME.test(args.name) || args.name.length > 20) throw new UsageError(`not an app name: ${JSON.stringify(args.name.slice(0, 60))}`);
  return args;
}

/** What install needs from cli/offmenu.ts and the world; tests stand each one in. */
export interface InstallDeps {
  report?: Report;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  gitEmail?: () => string | undefined;
  /** In-process only (tests): another folder of recipes. No option or variable reaches it. */
  recipesDir?: string;
  /** The local profile's manifest folder when --apps is not given; tests point it at a scratch copy. */
  quickstartApps?: string;
  /** Runs `use` with the profile's context: the local installation (checked) or the cloud configuration. */
  withContext: (platform: PlatformConfig, use: (ctx: Context) => Promise<number>) => Promise<number>;
  /** cli/offmenu.ts `publishFolder`: publishes the manifest folder (as deploy does); true when something was uploaded. */
  publish: (values: Values, ctx: Context, log: Log) => Promise<boolean>;
  /** cli/offmenu.ts `deploy`, with the recipe's image. */
  deploy: (app: string, values: Values, ctx: Context, log: Log, recipe: RecipeImage) => Promise<number>;
  /** The local cluster's platform (linux/<node architecture>). */
  nodePlatform?: (ctx: Context) => Promise<string>;
  randomBytes?: (size: number) => Buffer;
  secretVersions?: (project: string, id: string) => Promise<SecretVersion[] | null>;
  addSecret?: (project: string, id: string, value: Buffer) => Promise<void>;
}

/** The command that repeats this install, every option that changes the manifest included, quoted for a shell. */
export const repeatCommand = (recipe: string, input: InstallerInput, config: string, apps: string): string =>
  `mise exec -- node cli/offmenu.ts ${installCommandLine(recipe, input).replace(/^offmenu /, "")}${config}${apps}`;

/** A path as the next commands show it: relative to the folder the command ran in when it is below it. */
const shownPath = (path: string, cwd: string): string => {
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
};
const sh = (value: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);
const errorEntry = (error: ManifestError) => ({ file: error.file ?? "", path: error.path, message: error.message, line: formatError(error) });
const refusal = (error: unknown): never => {
  if (error instanceof RecipeRefusal) throw new UsageError(error.message, { code: error.code, ...(error.details ? { details: error.details } : {}) });
  if (error instanceof FillError) throw new UsageError(error.message, { code: error.code === "template" ? "recipe_invalid" : error.code });
  // The rendering is parsed back to check it: a value the parser refuses is the installer's to change.
  if (error instanceof YamlError)
    throw new UsageError(`the manifest install would write is not valid YAML (${error.message}); check the values given`, { code: "usage" });
  throw error;
};

function configOf(path: string | undefined, env: NodeJS.ProcessEnv): PlatformConfig {
  try {
    return loadConfig({ path, env });
  } catch (error) {
    throw new UsageError(error.message, { code: "config_invalid" });
  }
}

function loadOrRefuse(dir: string, platform: PlatformConfig): LoadedRecipe {
  const { loaded, errors } = loadRecipe(dir, { settings: settingsFrom(platform), label: labelOf(dir) });
  if (!loaded) throw new UsageError(errors.join("\n"), { code: "recipe_invalid", details: { errors } });
  return loaded;
}

/** `install --list`: one line per recipe. */
function listCommand(args: InstallArgs, log: Log, deps: InstallDeps, report: Report): number {
  const platform = configOf(args.config, deps.env ?? process.env);
  const dir = deps.recipesDir ?? RECIPES_DIR;
  const entries = listRecipes(dir).map((name) => catalogEntry(loadOrRefuse(join(dir, name), platform)));
  setResult(report, {
    recipes: entries.map((e) => ({
      name: e.name,
      title: e.title,
      summary: e.summary,
      version: e.version,
      tier: e.tier,
      platforms: e.image.platforms,
      cloudOnly: e.cloudOnly,
    })),
  });
  const width = Math.max(0, ...entries.map((e) => e.name.length));
  for (const e of entries)
    log(
      `${e.name.padEnd(width)}  ${e.title}: ${e.summary} (tier ${e.tier}, recipe version ${e.version}, ${e.image.platforms.join(", ")}${e.cloudOnly && platform.profile === "local" ? ", cloud only" : ""})`,
    );
  if (!entries.length) log("no recipes in recipes/");
  return 0;
}

/** `install --help <recipe>`: what the recipe needs and takes. */
function helpCommand(args: InstallArgs, log: Log, deps: InstallDeps, report: Report): number {
  const platform = configOf(args.config, deps.env ?? process.env);
  const dir = (() => {
    try {
      return findRecipe(args.helpRecipe!, deps.recipesDir ?? RECIPES_DIR);
    } catch (error) {
      return refusal(error);
    }
  })();
  const entry: CatalogEntry = catalogEntry(loadOrRefuse(dir, platform));
  setResult(report, { recipe: entry });
  const needs = entry.needs;
  log(`${entry.name}: ${entry.title}, recipe version ${entry.version}. ${entry.summary}`);
  log(`  image:    ${entry.image.repository}:${entry.image.tag} (${entry.image.digest}), ${entry.image.platforms.join(", ")}; licence ${entry.license}`);
  log(`  tier:     ${entry.tier}${entry.cloudOnly ? " (cloud only: the local profile has no secret store)" : ""}; ${entry.kind}`);
  log(`  sign-in:  ${entry.signIn.mode === "header" ? `header ${entry.signIn.headers.join(", ")}` : "none: the tool has no accounts"}`);
  const data =
    needs.database === "sqlite"
      ? "SQLite"
      : Object.keys(needs.services).length
        ? Object.entries(needs.services)
            .map(([s, m]) => `${s} ${m}`)
            .join(", ")
        : "no data";
  log(
    `  needs:    ${data}${needs.bucket ? ", a bucket" : ""}${needs.identity.id || needs.identity.groups ? ", identity headers" : ""}${needs.egressHosts.length ? `, outbound ${needs.egressHosts.join(", ")}` : ""}`,
  );
  if (entry.access.requireGroup) log("  access:   --group is required (the first one fills {{group}})");
  for (const [key, def] of Object.entries(entry.parameters))
    log(
      `  --param ${key}=<${def.type}>${def.required ? " (required)" : def.default !== undefined ? ` (default ${def.default})` : " (optional)"}: ${def.description}`,
    );
  for (const s of needs.secrets)
    log(
      `  secret ${s.name}: ${s.from === "generate" ? "generated by install" : "you provide it (offmenu secret set)"}${s.if ? `, with --param ${s.if}` : ""}: ${s.description}`,
    );
  log(`  read ${labelOf(dir)}/README.md`);
  return 0;
}

/** What steps 4 and 5 decided: the manifest to write (or that the folder already holds it). */
interface ManifestPlan {
  file: string;
  label: string;
  text: string;
  manifest: YamlMapping;
  /** False when the folder's file already equals the rendering in every field the recipe owns. */
  write: boolean;
  /** The folder holds a file of that name (a regular file: a link or anything else is refused). */
  exists: boolean;
}

/** Steps 4 and 5: render, check with the validator and the folder, compare with the folder's file. Nothing is written. */
function planManifest(
  loaded: LoadedRecipe,
  input: InstallerInput,
  context: FillContext,
  appsDir: string,
  args: InstallArgs,
  platform: PlatformConfig,
  cwd: string,
): ManifestPlan {
  const settings = settingsFrom(platform);
  const file = join(appsDir, `${input.name}.yaml`);
  const label = shownPath(file, cwd);
  const render = (from: InstallerInput) => {
    let out;
    try {
      out = renderInstall(loaded, from, context);
    } catch (error) {
      return refusal(error);
    }
    const errors = validateManifest(out.manifest, { file: label, settings });
    if (errors.length) throw new UsageError(errors.map(formatError).join("\n"), { code: "invalid_manifest", details: { errors: errors.map(errorEntry) } });
    return out;
  };
  let { rendered, manifest } = render(input);
  const others = readdirSync(appsDir)
    .filter((entry) => entry.endsWith(".yaml") && join(appsDir, entry) !== file)
    .flatMap((entry): ParsedFile[] => {
      try {
        return [{ file: shownPath(join(appsDir, entry), cwd), manifest: parseYaml(readFileSync(join(appsDir, entry), "utf8")) }];
      } catch {
        return [];
      }
    });
  const clash = crossCheck([...others, { file: label, manifest }], shownPath(appsDir, cwd)).filter((e) => e.file === label && e.path === "name");
  if (clash.length) throw new UsageError(clash.map(formatError).join("\n"), { code: "name_taken", details: { errors: clash.map(errorEntry) } });
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { file, label, text: rendered.text, manifest, write: true, exists: false };
  const found = notRegular(stat);
  if (found) throw notFile(label, found);

  const text = readFileSync(file, "utf8");
  const header = headerOf(text);
  if (!header || header.recipe !== loaded.recipe.name) {
    const line = `${label}: name: ${input.name} is another app, not one installed from recipe ${loaded.recipe.name}. Choose another --name.`;
    throw new UsageError(line, { code: "name_taken", details: { errors: [{ file: label, path: "name", message: line.slice(label.length + 8), line }] } });
  }
  let existing: YamlMapping;
  try {
    existing = parseYaml(text);
  } catch (error) {
    throw new UsageError(`${label}: (top level): not valid manifest YAML: ${error.message}. Fix it or remove it first.`, { code: "invalid_manifest" });
  }
  // The file as it is must be a valid manifest of this app (its name is the file's and --name): nothing read back from
  // it is trusted before that.
  const invalid = validateManifest(existing, { file: label, settings });
  if (invalid.length) throw new UsageError(invalid.map(formatError).join("\n"), { code: "invalid_manifest", details: { errors: invalid.map(errorEntry) } });
  const keys = [...new Set([...Object.keys(existing), ...Object.keys(manifest)])].filter((key) => !INSTALLER_FIELDS.includes(key));
  const differs = keys.find((key) => canonical(existing[key]) !== canonical(manifest[key]));
  if (differs === undefined) return { file, label, text, manifest, write: false, exists: true };
  if (!args.upgrade)
    throw new UsageError(
      `${label}: ${differs}: differs from what recipe ${loaded.recipe.name} version ${loaded.recipe.version} renders with these options. Run the same command with --upgrade to write the recipe's version (it keeps name, description, owner, coOwner and access), or undo the change.`,
      { code: "manifest_differs" },
    );
  ({ rendered, manifest } = render(inputFromManifest(existing, input.params, loaded.recipe)));
  return { file, label, text: rendered.text, manifest, write: true, exists: true };
}

/** What a path is when it is not a regular file with one name: a link, a folder, a second hard link, something else. */
const notRegular = (stat: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean; nlink: number | bigint }): string | null =>
  stat.isSymbolicLink()
    ? "a symbolic link"
    : stat.isDirectory()
      ? "a folder"
      : !stat.isFile()
        ? "something other than a regular file (a FIFO, a socket or a device)"
        : Number(stat.nlink) > 1
          ? "a file with another hard link"
          : null;
const notFile = (label: string, found: string): UsageError =>
  new UsageError(
    `${label}: is ${found}. Install reads and writes only a regular file of the manifest folder with no other name: remove it, or choose another --name.`,
    {
      code: "manifest_not_file",
    },
  );

/**
 * CHANGES STATE (the manifest folder). A new manifest is created only if nothing of that name exists (`wx`: a link,
 * dangling or not, is not followed). An existing one is opened without following a link and without waiting (a FIFO
 * is refused, not opened for good), then checked through the open file: a regular file with one name, or nothing is
 * written. Only then is it emptied and written. So the write never lands outside the manifest folder.
 */
export function writeManifest(plan: Pick<ManifestPlan, "file" | "label" | "text" | "exists">): void {
  if (!plan.exists) {
    writeFileSync(plan.file, plan.text, { flag: "wx", mode: 0o644 });
    chmodSync(plan.file, 0o644);
    return;
  }
  let fd: number;
  try {
    fd = openSync(plan.file, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const stat = lstatSync(plan.file, { throwIfNoEntry: false });
    throw notFile(plan.label, (stat && notRegular(stat)) ?? `not writable now (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
  }
  try {
    const found = notRegular(fstatSync(fd));
    if (found) throw notFile(plan.label, found);
    ftruncateSync(fd, 0);
    writeSync(fd, plan.text, 0);
  } finally {
    closeSync(fd);
  }
}

/**
 * `offmenu install`: the steps. Returns the exit code; a refusal is a
 * UsageError and nothing was changed.
 */
export async function installCommand(argv: string[], log: Log, deps: InstallDeps): Promise<number> {
  const args = parseInstallCommand(argv);
  const report = deps.report ?? newReport();
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  if (args.list) return listCommand(args, log, deps, report);
  if (args.helpRecipe) return helpCommand(args, log, deps, report);
  const name = args.name!;

  // 1. Configuration and the manifest folder.
  const platform = configOf(args.config, env);
  let appsDir: string;
  if (args.apps !== undefined) appsDir = resolve(cwd, args.apps);
  else if (platform.profile === "local") appsDir = deps.quickstartApps ?? QUICKSTART_APPS;
  else
    throw new UsageError(
      "the cloud profile has no default manifest folder: pass --apps <checkout of the manifest repository>/apps " +
        "(for the laptop installation: export OFFMENU_CONFIG=~/.local/state/offmenu-local/config.json first)",
      { code: "apps_required" },
    );
  if (!statSync(appsDir, { throwIfNoEntry: false })?.isDirectory())
    throw new UsageError(`--apps ${args.apps ?? appsDir}: no such folder`, { code: "apps_not_found" });

  // 2. The recipe, and the loader's checks.
  let dir: string;
  try {
    dir = findRecipe(args.recipe!, deps.recipesDir ?? RECIPES_DIR);
  } catch (error) {
    return refusal(error);
  }
  const loaded = loadOrRefuse(dir, platform);
  const { recipe } = loaded;

  // 3. What this installation can run (the local node's platform is read once the installation is checked, below).
  const cloudPlatform = platform.profile === "cloud" ? PLATFORM : null;
  const unsupported = unsupportedReason(loaded, platform.profile, cloudPlatform);
  if (unsupported) throw new UsageError(unsupported, { code: "recipe_unsupported" });
  const owner = chooseOwner({ flag: args.owner, platform, gitEmail: deps.gitEmail ?? gitUserEmail });

  // 4 and 5. Render, check, compare.
  const input: InstallerInput = {
    name,
    owner,
    ...(args.coOwner !== undefined ? { coOwner: args.coOwner } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
    groups: args.groups,
    users: args.users,
    everyone: args.everyone,
    serviceAccounts: args.serviceAccounts,
    params: args.params,
  };
  const context: FillContext = {
    domain: platform.domain,
    profile: platform.profile,
    localPort: platform.local?.port,
    podRange: platform.cluster.podRange,
    filesProject: platform.tier1.secretsProject,
  };
  const plan = planManifest(loaded, input, context, appsDir, args, platform, cwd);

  const url = siteUrl(platform, `${name}.${platform.domain}`, platform.profile === "local" ? "/" : "");
  const result = setResult<InstallResult>(report, {
    recipe: recipe.name,
    version: recipe.version,
    name,
    tier: loaded.tier,
    stage: null,
    dryRun: args.dryRun,
    manifestFile: plan.file,
    manifestWritten: false,
    upstream: { repository: recipe.image.repository, tag: recipe.image.tag, digest: recipe.image.digest, platform: cloudPlatform },
    image: null,
    secrets: [],
    publish: null,
    deploy: null,
    url,
    nextSteps: [],
  });
  const say = (line: string) => {
    log(line);
    result.nextSteps.push(line);
  };
  log(
    `install ${recipe.name} (recipe version ${recipe.version}) as ${name}: ${recipe.image.repository}:${recipe.image.tag} (${recipe.image.digest}), tier ${loaded.tier}`,
  );
  const config = args.config === undefined ? "" : ` --config ${sh(args.config)}`;
  const appsOption = args.apps === undefined ? "" : ` --apps ${sh(shownPath(appsDir, cwd))}`;

  // 6. The cloud profile: a new or changed manifest goes through a pull request first.
  if (platform.profile === "cloud" && plan.write) {
    if (args.dryRun) log(`dry run: would write ${plan.label}; nothing written`);
    else {
      writeManifest(plan);
      result.manifestWritten = true;
      log(`wrote ${plan.label}`);
    }
    result.stage = args.dryRun ? "dry_run" : "pull_request";
    const waits = [
      loaded.tier === 1 ? "an administrator's Terraform step for its secrets and bucket (infra/scripts/tier1-apps.ts)" : null,
      loaded.database === "sqlite" ? "an administrator's Terraform step for its backup (infra/scripts/sqlite-apps.ts)" : null,
    ].filter(Boolean);
    say("next:");
    say(`  1. commit ${plan.label} in the manifest repository and open a pull request: registering an app is a pull request.`);
    say(
      `  2. after it merges${waits.length ? ` and after ${waits.join(" and ")}` : ""}, update your checkout and run the same command again; it copies the image and deploys:`,
    );
    say(`     ${repeatCommand(recipe.name, input, config, appsOption)} --allow-uncommitted`);
    for (const [secret, def] of Object.entries(recipe.secrets ?? {}))
      say(
        `  secret ${secret}: ${def.from === "generate" ? "install generates it in that run" : "you provide it with offmenu secret set; that run prints the command"}${def.if ? ` (with --param ${def.if})` : ""}`,
      );
    return 0;
  }

  return deps.withContext(platform, async (ctx) => {
    // 3, continued: the local cluster's platform.
    if (platform.profile === "local") {
      const nodePlatform = await (deps.nodePlatform ?? (async (c: Context) => `linux/${await readNodeArchitecture(c.cluster)}`))(ctx);
      result.upstream.platform = nodePlatform;
      const reason = unsupportedReason(loaded, platform.profile, nodePlatform);
      if (reason) throw new UsageError(reason, { code: "recipe_unsupported" });
    }
    const values: Values = {
      apps: appsDir,
      config: args.config,
      "kube-context": platform.cluster.context,
      "allow-uncommitted": args.allowUncommitted,
      help: false,
      "dry-run": args.dryRun,
      "no-publish": false,
      "no-wait": args.noWait,
      "skip-smoke-test": false,
      "allow-prune": false,
      "keep-work": false,
      "quiet-build": false,
      verbose: false,
      timeout: String(recipe.rolloutTimeoutSeconds ?? ROLLOUT_SECONDS),
    };
    let scratch: string | null = null;
    try {
      // 6. The local profile writes the manifest and goes on at once. A dry run deploys from a copy of the folder.
      if (plan.write) {
        if (args.dryRun) {
          scratch = mkdtempSync(join(tmpdir(), "offmenu-install-"));
          cpSync(appsDir, scratch, { recursive: true, filter: (src) => src === appsDir || src.endsWith(".yaml") });
          writeFileSync(join(scratch, `${name}.yaml`), plan.text);
          values.apps = scratch;
          log(`dry run: would write ${plan.label}; the deploy below reads a copy of the folder that holds it`);
        } else {
          writeManifest(plan);
          result.manifestWritten = true;
          log(`wrote ${plan.label}`);
        }
      } else log(`${plan.label}: already holds this recipe's manifest (every field the recipe owns is the same)`);

      // 7. Secrets: tier 1, the cloud profile only.
      if (loaded.tier === 1) {
        requireCloudProfile(platform, "offmenu install (secrets)");
        result.secrets = await secretsStep(name, loaded, plan, platform, args, cwd, appsDir, log, deps);
      }

      // 8. The current release already names this recipe version and upstream image: nothing to do.
      const upstream = `${recipe.image.repository}@${recipe.image.digest}`;
      if (!plan.write) {
        const current = (await readRelease(platform.manifests.bucket, name, { gcloud: ctx.gcloud })).record as ReleaseRecord | null;
        const source = current?.meta?.source;
        if (source?.kind === "recipe" && source.recipe === recipe.name && source.version === recipe.version && source.upstream === upstream) {
          result.image = current!.image;
          result.stage = "already_installed";
          log(`already installed: the release of ${name} names recipe ${recipe.name} version ${recipe.version} and ${upstream}; nothing pulled or pushed`);
          // A hand edit of the installer's fields (access, owners, description) is in the folder but not yet live: the
          // folder is published, as deploy would; when it matches what is published, nothing is uploaded.
          if (args.dryRun) log("dry run: the manifest folder is not published");
          else {
            const uploaded = await deps.publish(values, ctx, log);
            result.publish = uploaded ? "uploaded" : "unchanged";
            log(uploaded ? "published the manifest folder: it differed from what was published" : "the published state already matches the manifest folder");
          }
          say(`url: ${url}`);
          return 0;
        }
      }

      // 9. Deploy: the deploy path, with the recipe's image.
      const image: RecipeImage = {
        recipe: recipe.name,
        version: recipe.version,
        repository: recipe.image.repository,
        digest: recipe.image.digest,
        platforms: recipe.image.platforms,
        allowPaths: recipe.image.allowPaths ?? [],
        sizeLimitBytes: (recipe.image.sizeLimitMiB ?? 1024) * 1024 * 1024,
        smokeTest: recipe.image.smokeTest !== false,
      };
      log(`--- deploy (image tag ${recipeTag(image)})`);
      const inner = newReport();
      let code: number;
      try {
        code = await deps.deploy(name, values, { ...ctx, report: inner }, log, image);
      } finally {
        result.deploy = Object.keys(inner.result).length ? (inner.result as unknown as DeployResult) : null;
        result.image = result.deploy?.image ?? null;
      }
      if (inner.failure) report.failure = inner.failure;
      if (code !== 0) return code;
      result.stage = args.dryRun ? "dry_run" : "deployed";
      say(`url: ${url}`);
      if (!emptySection(loaded.sections["After install"])) say(`read ${loaded.label}/README.md, After install: steps a person does by hand`);
      return 0;
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  });
}

/**
 * Step 7: every secret must exist (the Terraform step after the merge); a missing
 * person-provided value stops the run (secrets_missing) before anything changes; a missing generated value is made here
 * and handed to gcloud's standard input. A name with a value is left alone: a second install never rotates a secret.
 */
async function secretsStep(
  app: string,
  loaded: LoadedRecipe,
  plan: ManifestPlan,
  platform: PlatformConfig,
  args: InstallArgs,
  cwd: string,
  appsDir: string,
  log: Log,
  deps: InstallDeps,
): Promise<InstallResult["secrets"]> {
  const project = gcpGroup(platform, "Secret Manager").project;
  // The rendering's names, for the app named by --name: never a name read back from the file.
  const names = (plan.manifest.secrets ?? []) as string[];
  const versionsOf = deps.secretVersions ?? listSecretVersions;
  const states = [];
  for (const secret of names) {
    const versions = await versionsOf(project, secretId(app, secret));
    if (!Object.hasOwn(loaded.recipe.secrets ?? {}, secret)) throw new Error(`${secret}: not a secret of recipe ${loaded.recipe.name}`);
    states.push({ name: secret, def: loaded.recipe.secrets![secret], versions, enabled: (versions ?? []).some((v) => v.state === "ENABLED") });
  }
  const notCreated = states.filter((s) => s.versions === null).map((s) => s.name);
  if (notCreated.length)
    throw new UsageError(
      `the secrets ${notCreated.join(", ")} of ${app} do not exist yet: an administrator's Terraform step comes first (infra/scripts/tier1-apps.ts), then run the same command again`,
      { code: "secrets_not_provisioned", details: { missing: notCreated } },
    );
  const missing = states.filter((s) => !s.enabled && s.def.from === "person");
  if (missing.length) {
    const options = `${args.apps === undefined ? "" : ` --apps ${sh(shownPath(appsDir, cwd))}`}${args.config === undefined ? "" : ` --config ${sh(args.config)}`}`;
    const lines = missing.map((s) => `  <value> | mise exec -- node cli/offmenu.ts secret set ${app} ${s.name}${options}    # ${s.def.description}`);
    throw new UsageError(
      `${app} needs ${missing.length} secret value(s) you provide; set each from your own pipe, then run the same command again:\n${lines.join("\n")}`,
      {
        code: "secrets_missing",
        details: { missing: missing.map((s) => s.name) },
      },
    );
  }
  const out: InstallResult["secrets"] = [];
  for (const s of states) {
    if (s.enabled) {
      out.push({ name: s.name, from: s.def.from, state: "set" });
      continue;
    }
    if (args.dryRun) {
      log(`dry run: would generate ${s.name} (${s.def.bytes} random bytes, ${s.def.encoding})`);
      out.push({ name: s.name, from: s.def.from, state: "missing" });
      continue;
    }
    const value = Buffer.from((deps.randomBytes ?? cryptoRandomBytes)(s.def.bytes!).toString(s.def.encoding!));
    await (deps.addSecret ?? addSecretVersion)(project, secretId(app, s.name), value);
    value.fill(0);
    log(`generated ${s.name}: a new version of ${secretId(app, s.name)} (the value went to gcloud's standard input only)`);
    out.push({ name: s.name, from: s.def.from, state: "generated" });
  }
  return out;
}
