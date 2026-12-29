// `offmenu new`: copies a starter template (templates/) into a new app folder and writes the
// app's manifest into the manifest folder. It reads and writes local files only: no cluster, no cloud, no gcloud,
// no kubectl. The manifest is checked by the real validator before anything is written.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { siteUrl } from "../../generator/records.ts";
import { REPO } from "../../infra/scripts/lib.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { crossCheck, formatError, loadManifestText, parseYaml } from "../../manifest/validate.ts";
import type { ManifestError, ParsedFile } from "../../manifest/validate.ts";
import { UsageError } from "./deploy.ts";
import { setResult } from "./json.ts";
import type { NewResult, Report, TemplateInfo } from "./json.ts";
import { QUICKSTART_APPS } from "./local.ts";

type Log = (line: string) => void;

export const TEMPLATES_DIR = join(REPO, "templates");
/** The template's own manifest: the source of the real one, not copied into the app folder. */
export const TEMPLATE_MANIFEST = "manifest.yaml";

export const NEW_USAGE = `  offmenu new <name> --template <template> [--dir <folder>] [--owner <email>] [--apps <manifest folder>] [--config <file>]
               (copies templates/<template> into --dir (default: ./<name>, which must be empty or absent) and writes
                <name>.yaml into the manifest folder (default in the local profile: examples/quickstart/apps; the cloud
                profile needs --apps); checks the manifest first; no cluster and no cloud needed)`;

/** The templates, by name: each folder of templates/ that holds a manifest.yaml. */
export function listTemplates(dir: string = TEMPLATES_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, TEMPLATE_MANIFEST)))
    .map((entry) => entry.name)
    .sort();
}

export interface NewArgs {
  name: string;
  template: string;
  dir: string | undefined;
  owner: string | undefined;
  apps: string | undefined;
  config: string | undefined;
}

export function parseNewCommand(argv: string[]): NewArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        template: { type: "string" },
        dir: { type: "string" },
        owner: { type: "string" },
        apps: { type: "string" },
        config: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(`${error.message}\n${NEW_USAGE}`);
  }
  const { values, positionals } = parsed;
  if (values.help) throw new UsageError(NEW_USAGE);
  if (positionals.length !== 1) throw new UsageError(`new: exactly one app name expected\n${NEW_USAGE}`);
  if (!values.template) throw new UsageError(`new: give --template <${listTemplates().join("|")}>\n${NEW_USAGE}`);
  return { name: positionals[0], template: values.template, dir: values.dir, owner: values.owner, apps: values.apps, config: values.config };
}

/** One file of a template, relative to its folder, with its text. */
export interface TemplateFile {
  path: string;
  text: string;
}

/** The template's files (all but its manifest) and the manifest's text. Throws on a link or a file that is not text. */
export function readTemplate(template: string, dir: string = TEMPLATES_DIR): { files: TemplateFile[]; manifest: string } {
  const root = join(dir, template);
  const files: TemplateFile[] = [];
  const walk = (abs: string, rel: string) => {
    for (const entry of readdirSync(abs).sort()) {
      const childAbs = join(abs, entry);
      const childRel = rel ? `${rel}/${entry}` : entry;
      const stat = lstatSync(childAbs);
      if (stat.isDirectory()) walk(childAbs, childRel);
      else if (stat.isFile()) {
        if (childRel === TEMPLATE_MANIFEST) continue;
        const bytes = readFileSync(childAbs);
        if (bytes.includes(0)) throw new Error(`templates/${template}/${childRel}: not a text file`);
        files.push({ path: childRel, text: bytes.toString("utf8") });
      } else throw new Error(`templates/${template}/${childRel}: not a regular file`);
    }
  };
  walk(root, "");
  return { files, manifest: readFileSync(join(root, TEMPLATE_MANIFEST), "utf8") };
}

/** A value for the manifest's text: as it is when it is plain, else in double quotes, so the validator (not the YAML parser) judges it. */
const yamlValue = (value: string): string => {
  const clean = value.replace(/[\x00-\x1f\x7f]/g, "?");
  return /^[A-Za-z0-9][A-Za-z0-9._+@-]*$/.test(clean) ? clean : `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
};

export interface Tokens {
  name: string;
  owner: string;
  portal: string;
}

/** Fills {{name}}, {{owner}} and {{portal}}. `quote` writes name and owner as YAML values. */
export function fill(text: string, { name, owner, portal }: Tokens, quote = false): string {
  const value = (v: string) => (quote ? yamlValue(v) : v);
  return text
    .replaceAll("{{name}}", () => value(name))
    .replaceAll("{{owner}}", () => value(owner))
    .replaceAll("{{portal}}", () => portal);
}

/**
 * The owner: --owner; else the address in `git config user.email` when it ends in the owner domain; else, in the local
 * profile, the quickstart's sample user alice; else an error that says to pass --owner.
 */
export function chooseOwner({ flag, platform, gitEmail }: { flag: string | undefined; platform: PlatformConfig; gitEmail: () => string | undefined }): string {
  if (flag !== undefined) return flag;
  const domain = platform.manifests.ownerEmailDomain;
  const git = gitEmail()?.trim().toLowerCase();
  if (git?.endsWith(`@${domain}`)) return git;
  if (platform.profile === "local") return `alice@${domain}`;
  throw new UsageError(`no owner: pass --owner <your address ending in @${domain}> (git config user.email is not one)`, { code: "owner_required" });
}

export const gitUserEmail = (): string | undefined => {
  const result = spawnSync("git", ["config", "user.email"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
};

const sh = (value: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/** A path as the next commands should show it: relative to the folder the command ran in when it is below it. */
const shown = (path: string, cwd: string): string => {
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
};

export interface NewDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  gitEmail?: () => string | undefined;
  templatesDir?: string;
  /** The manifest folder of the local profile when --apps is not given; tests point it at a scratch copy. */
  quickstartApps?: string;
  /** What `--json` prints (cli/lib/json.ts): `new` fills it in once it has written the plan. */
  report?: Report;
}

/** What `new` decided, before it writes anything. */
export interface NewPlan {
  name: string;
  template: string;
  owner: string;
  dir: string;
  manifestFile: string;
  manifestText: string;
  files: TemplateFile[];
  kind: "static" | "container";
  platform: PlatformConfig;
  apps: string;
  appsGiven: boolean;
  configGiven: string | undefined;
  dirShown: string;
}

const errorEntry = (error: ManifestError) => ({ file: error.file ?? "", path: error.path, message: error.message, line: formatError(error) });

/** Every refusal, in order, with nothing written. Throws UsageError; the validator's lines are passed on unchanged. */
export function planNew(args: NewArgs, deps: NewDeps = {}): NewPlan {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const templatesDir = deps.templatesDir ?? TEMPLATES_DIR;
  let platform: PlatformConfig;
  try {
    platform = loadConfig({ path: args.config, env });
  } catch (error) {
    throw new UsageError(error.message, { code: "config_invalid" });
  }
  const templates = listTemplates(templatesDir);
  if (!templates.includes(args.template))
    throw new UsageError(`unknown template ${args.template}; the templates are: ${templates.join(", ")}`, { code: "unknown_template" });

  let appsDir: string;
  if (args.apps !== undefined) appsDir = resolve(cwd, args.apps);
  else if (platform.profile === "local") appsDir = deps.quickstartApps ?? QUICKSTART_APPS;
  else {
    throw new UsageError(
      "the cloud profile has no default manifest folder: pass --apps <checkout of the manifest repository>/apps " +
        "(for the laptop installation: export OFFMENU_CONFIG=~/.local/state/offmenu-local/config.json first)",
      { code: "apps_required" },
    );
  }
  if (!statSync(appsDir, { throwIfNoEntry: false })?.isDirectory())
    throw new UsageError(`--apps ${args.apps ?? appsDir}: no such folder`, { code: "apps_not_found" });

  const owner = chooseOwner({ flag: args.owner, platform, gitEmail: deps.gitEmail ?? gitUserEmail });
  const tokens: Tokens = { name: args.name, owner, portal: siteUrl(platform, `portal.${platform.domain}`, "/whoami") };
  const { files, manifest } = readTemplate(args.template, templatesDir);
  const manifestText = fill(manifest, tokens, true);
  const manifestFile = join(appsDir, `${args.name.replace(/[\x00-\x1f\x7f/]/g, "?")}.yaml`);
  const label = shown(manifestFile, cwd);

  const loaded = loadManifestText(label, manifestText, { settings: settingsFrom(platform) });
  // The template lists the owner under access.users too: one bad owner is one line, not two.
  const errors = loaded.errors.filter((e) => !(e.path === "access.users[0]" && loaded.errors.some((other) => other.path === "owner")));
  if (errors.length) throw new UsageError(errors.map(formatError).join("\n"), { code: "invalid_manifest", details: { errors: errors.map(errorEntry) } });
  const parsed = loaded.manifest as Record<string, unknown>;

  const taken = [...readdirSync(appsDir)]
    .filter((entry) => entry.endsWith(".yaml") && join(appsDir, entry) !== manifestFile)
    .flatMap((entry): ParsedFile[] => {
      try {
        return [{ file: shown(join(appsDir, entry), cwd), manifest: parseYaml(readFileSync(join(appsDir, entry), "utf8")) }];
      } catch {
        return [];
      }
    });
  const clash = crossCheck([...taken, { file: label, manifest: parsed }], shown(appsDir, cwd)).filter((e) => e.file === label && e.path === "name");
  if (clash.length) throw new UsageError(clash.map(formatError).join("\n"), { code: "name_taken", details: { errors: clash.map(errorEntry) } });
  if (existsSync(manifestFile)) throw new UsageError(`${label}: already exists; not overwriting it`, { code: "manifest_exists" });

  const dirShown = args.dir ?? args.name;
  const dir = resolve(cwd, dirShown);
  const stat = statSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new UsageError(`${dirShown}: exists and is not a folder; pick another --dir`, { code: "dir_not_folder" });
  if (stat && readdirSync(dir).length)
    throw new UsageError(`${dirShown}: is not empty; pick another --dir or empty it (nothing was written)`, { code: "dir_not_empty" });

  const filled = files.map((file) => ({ path: file.path, text: fill(file.text, tokens) }));
  for (const file of [...filled, { path: TEMPLATE_MANIFEST, text: manifestText }]) {
    const left = file.text.match(/\{\{[^}]*\}\}/);
    if (left) throw new Error(`templates/${args.template}/${file.path}: ${left[0]} is not a token \`new\` fills in`);
  }
  return {
    name: args.name,
    template: args.template,
    owner,
    dir,
    manifestFile,
    manifestText,
    files: filled,
    kind: parsed.type === "static" ? "static" : "container",
    platform,
    apps: appsDir,
    appsGiven: args.apps !== undefined,
    configGiven: args.config,
    dirShown,
  };
}

/** Writes the plan: the app folder, then the manifest. If a write fails, what this call made is removed. */
export function writePlan(plan: NewPlan): void {
  const madeDir = !existsSync(plan.dir);
  const written: string[] = [];
  try {
    mkdirSync(plan.dir, { recursive: true });
    chmodSync(plan.dir, 0o755);
    for (const file of plan.files) {
      const target = join(plan.dir, file.path);
      for (let at = dirname(target); at !== plan.dir && !existsSync(at); at = dirname(at)) {
        mkdirSync(at);
        chmodSync(at, 0o755);
      }
      writeFileSync(target, file.text, { flag: "wx", mode: 0o644 });
      chmodSync(target, 0o644);
      written.push(target);
    }
    writeFileSync(plan.manifestFile, plan.manifestText, { flag: "wx", mode: 0o644 });
    chmodSync(plan.manifestFile, 0o644);
  } catch (error) {
    rmSync(plan.manifestFile, { force: true });
    if (madeDir) rmSync(plan.dir, { recursive: true, force: true });
    else for (const path of written) rmSync(path, { force: true });
    throw error;
  }
}

/** The lines `new` prints after it wrote the plan: what it made and the next commands, for the configuration in use. */
export function nextSteps(plan: NewPlan, cwd: string = process.cwd()): string[] {
  const { platform, name } = plan;
  const local = platform.profile === "local";
  const target = plan.kind === "static" ? `--dist ${sh(join(plan.dirShown, "site"))}` : `--context ${sh(plan.dirShown)}`;
  const config = plan.configGiven === undefined ? "" : ` --config ${sh(plan.configGiven)}`;
  const apps = ` --apps ${sh(shown(plan.apps, cwd))}`;
  const url = siteUrl(platform, `${name}.${platform.domain}`, local ? "/" : "");
  const lines = [
    `created app folder: ${plan.dirShown}`,
    `created manifest:   ${shown(plan.manifestFile, cwd)}  (template ${plan.template}, owner ${plan.owner})`,
    "next:",
  ];
  if (local) {
    lines.push(`  mise exec -- node cli/offmenu.ts deploy ${name} ${target}${config}${plan.appsGiven ? apps : ""}`);
    lines.push(`then open ${url}`);
    lines.push(`  (the manifest lets ${plan.owner} in; choose who you are first at ${siteUrl(platform, platform.domain, "/.offmenu/identity")})`);
  } else {
    lines.push(
      `  1. commit the manifest in the manifest repository and open a pull request: registering an app is a pull request. After it merges, update your checkout.`,
    );
    lines.push(`  2. mise exec -- node cli/offmenu.ts deploy ${name} ${target}${config}${apps} --allow-uncommitted`);
    lines.push(`then open ${url}`);
  }
  return lines;
}

/**
 * The line that checks the manifest `new` wrote, before the deploy. It does not start with `  mise exec -- `: that is
 * how cli/test/local-templates.sh and the tests find the one command that deploys.
 */
export function validateStep(plan: NewPlan, cwd: string = process.cwd()): string {
  const config = plan.configGiven === undefined ? "" : ` --config ${sh(plan.configGiven)}`;
  return `  check first: mise exec -- node cli/offmenu.ts validate ${sh(shown(plan.manifestFile, cwd))}${config}`;
}

/** What `new` prints: nextSteps with the validate line right after "next:". */
export function printedSteps(plan: NewPlan, cwd: string = process.cwd()): string[] {
  const lines = nextSteps(plan, cwd);
  lines.splice(lines.indexOf("next:") + 1, 0, validateStep(plan, cwd));
  return lines;
}

/** `offmenu new`: plan, write, print. Returns 0; a refusal is a UsageError and nothing was written. */
export function newCommand(argv: string[], log: Log, deps: NewDeps = {}): number {
  const args = parseNewCommand(argv);
  const plan = planNew(args, deps);
  writePlan(plan);
  const lines = printedSteps(plan, deps.cwd ?? process.cwd());
  for (const line of lines) log(line);
  if (deps.report) {
    setResult<NewResult>(deps.report, {
      name: plan.name,
      template: plan.template,
      kind: plan.kind,
      owner: plan.owner,
      dir: plan.dir,
      manifestFile: plan.manifestFile,
      files: plan.files.map((file) => file.path),
      url: siteUrl(plan.platform, `${plan.name}.${plan.platform.domain}`, plan.platform.profile === "local" ? "/" : ""),
      nextSteps: lines,
    });
  }
  return 0;
}

/** Each template with what an author chooses by: from its manifest (the one place its description and database are stated). */
export function describeTemplates(dir: string = TEMPLATES_DIR): TemplateInfo[] {
  return listTemplates(dir).map((name) => {
    const { files, manifest } = readTemplate(name, dir);
    const parsed = parseYaml(fill(manifest, { name: "app", owner: "owner@example.com", portal: "" }, true));
    return {
      name,
      kind: parsed.type === "static" ? "static" : "container",
      description: String(parsed.description ?? ""),
      keepsData: parsed.database === "sqlite" || parsed.services !== undefined,
      files: files.map((file) => file.path),
    };
  });
}

/** `offmenu templates`: one line per template. */
export function templatesCommand(log: Log, report: Report, dir: string = TEMPLATES_DIR): number {
  const templates = describeTemplates(dir);
  setResult(report, { templates });
  const width = Math.max(...templates.map((t) => t.name.length));
  for (const t of templates)
    log(`${t.name.padEnd(width)}  ${t.kind.padEnd(9)}  ${t.keepsData ? "keeps data" : "no data   "}  ${t.description}  (files: ${t.files.join(", ")})`);
  return 0;
}
