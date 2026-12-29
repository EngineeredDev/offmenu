// Recipes: load a recipe folder, check it, fill its
// template and render the manifest `offmenu install` writes. Only node: modules and this repository's own code.
//
// The loader's checks run in stages; a stage that finds a problem ends the load, so each problem is one line in the
// validator's form `<file>: <field path>: <what is wrong>. <what is allowed>`:
//   0. the folder: recipe.yaml, manifest.yaml, README.md and an optional tools/ folder, nothing else, no links;
//   1. recipe.yaml against recipes/schema.json (closed at every level);
//   2. the folder name, README's sections, the tools/ table, allowPaths explained, parameters;
//   3. the template's blocks and tokens (known, inside single quotes, only where a value may stand, shell-safe in
//      commands) and the fields a template may not set;
//   4. the template filled twice with sample values (every optional parameter set; none set), each checked by the
//      manifest validator;
//   5. signIn against env and identity; 6. secrets against the template and the tier.
//
// Usage: node recipes/recipes.ts check [--config <platform configuration>] <recipe folder>...
//   (read-only: prints each problem on one line, exits 1 when there is one; it never installs anything)
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { CATALOG } from "../manifest/services.ts";
import { loadSettings } from "../manifest/settings.ts";
import type { ManifestRules } from "../manifest/settings.ts";
import { formatError, parseYaml, validateManifest, YamlError } from "../manifest/validate.ts";
import type { ManifestError, YamlMapping } from "../manifest/validate.ts";
import {
  blockProblem,
  FillError,
  INSTALLER_TOKENS,
  isCommandPlace,
  isTokenPlace,
  knownToken,
  looksLikeSecretParam,
  compilePattern,
  paramValueProblem,
  patternChars,
  patternFirst,
  setOverlap,
  SHELL_SET,
  VALUE_UNSAFE_SET,
  setHas,
  renderManifest,
  scanTemplate,
  SHELL_UNSAFE,
  shown,
} from "./fill.ts";
import type { FillContext, FillRecipe, InstallerInput, ManifestAccess, ParamDef, Pattern, Rendered, TokenPlace } from "./fill.ts";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const RECIPES_DIR = join(REPO, "recipes");
export const RECIPE_FILE = "recipe.yaml";
export const TEMPLATE_FILE = "manifest.yaml";
export const README_FILE = "README.md";
export const TOOLS_DIR = "tools";
/** The README's sections, each a `##` heading, in this order. */
export const README_SECTIONS = [
  "What it is",
  "Upstream",
  "Image",
  "Sign-in",
  "Data",
  "Settings",
  "Tier and credentials",
  "Outbound calls",
  "Install",
  "After install",
  "Upgrade and remove",
  "Limits",
  "Checked",
];
/** The fields the installer owns; a template sets none of them. */
export const INSTALLER_FIELDS = ["name", "description", "owner", "coOwner", "source", "access"];
/** The tokens that may fill a sign-in setting's env line: the platform's own values, never one an installer chooses. */
export const SETTING_TOKENS = ["podRange", "origin", "host"];
/** At most this many parameters may have `#@if` blocks: the loader fills every combination of them (2^4 = 16). */
export const MAX_BLOCK_PARAMS = 4;
/** The manifest fields a parameter may never change: the same in every filling of a template. */
export const FIXED_FIELDS = [
  "tier",
  "type",
  "kind",
  "port",
  "command",
  "processes",
  "release",
  "identity",
  "database",
  "services",
  "resources",
  "bucket",
  "secretsEnv",
];
/** The fields nobody sets through a recipe. */
export const NOBODY_FIELDS = ["uses", "renewedOn", "platform", "llm", "mcp"];

/** recipes/schema.json, as the checker below reads it. */
type SchemaNode = boolean | { [keyword: string]: any };
export const SCHEMA = JSON.parse(readFileSync(new URL("./schema.json", import.meta.url), "utf8")) as { [keyword: string]: any };

export interface SecretDef {
  from: "generate" | "person";
  bytes?: number;
  encoding?: "hex" | "base64";
  description: string;
  if?: string;
}

/** recipe.yaml, once it passed the schema. */
export interface Recipe extends FillRecipe {
  format: 1;
  title: string;
  upstream: { homepage: string; source: string; license: string; docs: string[]; checkedOn: string };
  image: { repository: string; tag: string; digest: string; platforms: string[]; allowPaths?: string[]; sizeLimitMiB?: number; smokeTest?: boolean };
  rolloutTimeoutSeconds?: number;
  signIn: { mode: "header" | "none"; headers?: string[]; settings?: string[]; autoCreate?: true; localLogin?: "off" | "none" };
  access?: { requireGroup: true };
  parameters?: Record<string, ParamDef>;
  secrets?: Record<string, SecretDef>;
}

/** A recipe that passed every check. The fields after `sections` come from the template filled with sample values. */
export interface LoadedRecipe {
  dir: string;
  /** The folder as messages name it: relative to the repository when inside it. */
  label: string;
  recipe: Recipe;
  template: string;
  readme: string;
  /** The files of tools/, relative to it. */
  tools: string[];
  /** README's `##` sections: heading to text. */
  sections: Record<string, string>;
  tier: number;
  kind: "web" | "worker";
  database: string;
  services: Record<string, number>;
  bucket: boolean;
  identity: { id: boolean; groups: boolean };
  /** egress.hosts with every optional parameter set, tokens as written. */
  egressHosts: string[];
}

export interface LoadResult {
  loaded: LoadedRecipe | null;
  /** One line each, in the validator's form. */
  errors: string[];
}

/** A refusal that names what to do; `code` is the stable string `offmenu install --json` reports. */
export class RecipeRefusal extends Error {
  declare code: string;
  declare details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** A path as messages show it: relative to the repository (or `from`) when it is inside, else absolute. */
export function labelOf(path: string, from: string = REPO): string {
  const rel = relative(from, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

// ---------------------------------------------------------------------------------------------
// The schema checker: the JSON Schema keywords recipes/schema.json uses, and no other.

export const SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$comment",
  "$defs",
  "$ref",
  "title",
  "description",
  "type",
  "const",
  "enum",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "properties",
  "patternProperties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "contains",
  "allOf",
  "not",
  "if",
  "then",
  "else",
]);

interface Problem {
  path: string;
  message: string;
}

const jsonType = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value === "number" ? "number" : typeof value;
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical((value as YamlMapping)[k])}`)
          .join(",")}}`
      : JSON.stringify(value);
const show = (value: unknown): string => {
  const text = value === null ? "nothing" : (JSON.stringify(value) ?? String(value));
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};
const joinPath = (path: string, key: string | number): string => (typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key);
const resolveRef = (ref: string): SchemaNode => SCHEMA.$defs[ref.slice("#/$defs/".length)];
const describe = (node: SchemaNode | undefined): string | undefined =>
  typeof node === "object" ? (node.description ?? (node.$ref ? describe(resolveRef(node.$ref)) : undefined)) : undefined;
const isObject = (value: unknown): value is YamlMapping => jsonType(value) === "object";

function checkNode(node: SchemaNode, value: unknown, path: string, out: Problem[], owner?: { [keyword: string]: any }): void {
  if (node === true) return;
  if (node === false) {
    out.push({ path, message: "is not allowed" });
    return;
  }
  if (node.$ref) checkNode(resolveRef(node.$ref), value, path, out, owner);
  const note = node === SCHEMA ? undefined : node.description;
  const fail = (message: string) => out.push({ path, message: note ? `${message}. ${note}` : message });
  if (node.type && !(jsonType(value) === node.type || (node.type === "number" && jsonType(value) === "integer"))) {
    fail(
      `must be ${["integer", "array", "object"].includes(node.type) ? "an" : "a"} ${node.type} (got ${value === null ? "nothing" : `${jsonType(value)} ${show(value)}`})`,
    );
    return;
  }
  if ("const" in node && canonical(node.const) !== canonical(value)) fail(`must be ${show(node.const)} (got ${show(value)})`);
  if (node.enum && !node.enum.some((v: unknown) => canonical(v) === canonical(value))) fail(`must be one of: ${node.enum.join(", ")} (got ${show(value)})`);
  if (typeof value === "string") {
    const length = [...value].length;
    if (node.minLength !== undefined && length < node.minLength) fail(`must be at least ${node.minLength} characters (got ${length})`);
    if (node.maxLength !== undefined && length > node.maxLength) fail(`must be at most ${node.maxLength} characters (got ${length})`);
    if (node.pattern !== undefined && !new RegExp(node.pattern, "u").test(value)) fail(`has the wrong format (got ${show(value)})`);
  }
  if (typeof value === "number") {
    if (node.minimum !== undefined && value < node.minimum) fail(`must be at least ${node.minimum} (got ${value})`);
    if (node.maximum !== undefined && value > node.maximum) fail(`must be at most ${node.maximum} (got ${value})`);
  }
  const fields = node.properties || node.patternProperties ? node : owner;
  if (isObject(value)) {
    for (const key of node.required ?? []) {
      if (Object.hasOwn(value, key)) continue;
      const about = describe(node.properties?.[key] ?? owner?.properties?.[key]) ?? note;
      out.push({ path: joinPath(path, key), message: about ? `is required. ${about}` : "is required" });
    }
    const patterns = Object.entries((node.patternProperties ?? {}) as Record<string, SchemaNode>);
    for (const key of Object.keys(value)) {
      const at = joinPath(path, key);
      if (node.properties && Object.hasOwn(node.properties, key)) {
        const sub = node.properties[key] as SchemaNode;
        if (sub === false) out.push({ path: at, message: note ? `is not allowed. ${note}` : "is not allowed" });
        else checkNode(sub, value[key], at, out);
        continue;
      }
      const matching = patterns.filter(([pattern]) => new RegExp(pattern, "u").test(key));
      if (matching.length) for (const [, sub] of matching) checkNode(sub, value[key], at, out);
      else if (node.additionalProperties === false)
        out.push({
          path: at,
          message: patterns.length
            ? `is not an allowed name. ${note ?? ""}`.trim()
            : `is not an allowed field. Allowed: ${Object.keys(node.properties ?? {}).join(", ")}.`,
        });
    }
    const count = Object.keys(value).length;
    if (node.minProperties !== undefined && count < node.minProperties) fail(`must have at least ${node.minProperties} entries`);
    if (node.maxProperties !== undefined && count > node.maxProperties) fail(`must have at most ${node.maxProperties} entries (got ${count})`);
  }
  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) fail(`must have at least ${node.minItems} item(s)`);
    if (node.maxItems !== undefined && value.length > node.maxItems) fail(`must have at most ${node.maxItems} item(s) (got ${value.length})`);
    if (node.uniqueItems) {
      const seen = new Set<string>();
      value.forEach((item, i) => {
        if (seen.has(canonical(item))) out.push({ path: joinPath(path, i), message: `repeats ${show(item)}` });
        seen.add(canonical(item));
      });
    }
    if (node.items !== undefined) value.forEach((item, i) => checkNode(node.items, item, joinPath(path, i), out));
    if (node.contains !== undefined && !value.some((item) => valid(node.contains, item))) fail(`must list ${show(node.contains.const)}`);
  }
  for (const sub of node.allOf ?? []) checkNode(sub, value, path, out, fields);
  if (node.not !== undefined && valid(node.not, value)) out.push({ path, message: note ?? "is not allowed" });
  if (node.if !== undefined) {
    const branch = valid(node.if, value) ? node.then : node.else;
    if (branch !== undefined) checkNode(branch, value, path, out, fields);
  }
}

function valid(node: SchemaNode, value: unknown): boolean {
  const out: Problem[] = [];
  checkNode(node, value, "", out);
  return out.length === 0;
}

/** recipe.yaml's problems against recipes/schema.json, each `{ path, message }`. */
export function checkRecipeSchema(recipe: unknown): Problem[] {
  const out: Problem[] = [];
  checkNode(SCHEMA, recipe, "", out);
  return out;
}

/** What recipes/schema.json uses that the checker does not implement, and every object node that is not closed. */
export function schemaProblems(schema: SchemaNode = SCHEMA, at = "#"): string[] {
  if (typeof schema === "boolean") return [];
  const problems: string[] = [];
  for (const key of Object.keys(schema)) if (!SCHEMA_KEYWORDS.has(key)) problems.push(`${at}: unsupported keyword ${key}`);
  if (schema.type === "object" && schema.additionalProperties !== false) problems.push(`${at}: an object that is not closed (additionalProperties: false)`);
  for (const map of ["properties", "patternProperties", "$defs"])
    for (const [name, sub] of Object.entries(schema[map] ?? {})) problems.push(...schemaProblems(sub as SchemaNode, `${at}/${map}/${name}`));
  for (const key of ["items", "not", "if", "then", "else", "contains"])
    if (schema[key] !== undefined) problems.push(...schemaProblems(schema[key], `${at}/${key}`));
  (schema.allOf ?? []).forEach((sub: SchemaNode, i: number) => problems.push(...schemaProblems(sub, `${at}/allOf/${i}`)));
  return problems;
}

{
  const problems = schemaProblems().filter((p) => p.includes("unsupported keyword"));
  if (problems.length) throw new Error(`recipes/schema.json uses what recipes.ts does not implement:\n  ${problems.join("\n  ")}`);
}

// ---------------------------------------------------------------------------------------------
// Sample values: what the loader fills a template with to check it (rule 4), and what the catalog shows.

const STRING_SAMPLES = ["example", "a", "1", "a1", "example-1", "1,2", "Example"];

/** A value of the parameter's type: its default, else a fixed sample. Null when no sample fits a string's pattern. */
export function sampleValue(def: ParamDef): string | null {
  if (def.default !== undefined) return def.default;
  const fixed: Partial<Record<ParamDef["type"], string>> = { integer: "1", email: "someone@example.com", host: "example.com", url: "https://example.com" };
  if (def.type === "enum") return def.values?.[0] ?? null;
  if (def.type !== "string") return fixed[def.type]!;
  return STRING_SAMPLES.find((v) => paramValueProblem(def, v) === null) ?? null;
}

const SAMPLE_CONTEXT = (settings: ManifestRules): FillContext => ({
  domain: settings.domain,
  profile: "cloud",
  podRange: "10.0.0.0/16",
  filesProject: "example-project",
});

/** The installer's input for a sample filling: every optional parameter set, or none. */
export function sampleInput(recipe: Recipe, settings: ManifestRules, everyOptional: boolean): InstallerInput {
  const params: Record<string, string> = {};
  for (const [key, def] of Object.entries(recipe.parameters ?? {})) {
    if (def.default !== undefined) continue;
    if (!def.required && !everyOptional) continue;
    const value = sampleValue(def);
    if (value !== null) params[key] = value;
  }
  return {
    name: recipe.name,
    owner: `owner@${settings.ownerEmailDomain}`,
    groups: recipe.access?.requireGroup ? ["recipe-sample-group"] : [],
    users: [],
    everyone: false,
    serviceAccounts: [],
    params,
  };
}

/** Throws unless the rendered text holds exactly the installer's fields and the filled template's: no value added a field. */
export function checkRendering(rendered: Rendered, input: InstallerInput, recipe: FillRecipe): YamlMapping {
  const all = parseYaml(rendered.text);
  const template = parseYaml(rendered.filledTemplate);
  const installer: YamlMapping = {
    name: input.name,
    description: input.description ?? recipe.summary,
    owner: input.owner,
    ...(input.coOwner ? { coOwner: input.coOwner } : {}),
    source: { laptop: true },
    ...(rendered.access ? { access: rendered.access as unknown as YamlMapping } : {}),
  };
  const expected = { ...template, ...installer };
  const keys = Object.keys(all).sort();
  if (canonical(keys) !== canonical(Object.keys(expected).sort()))
    throw new Error(`the rendering has the fields ${keys.join(", ")}, not those of the template and the installer`);
  for (const key of keys) if (canonical(all[key]) !== canonical(expected[key])) throw new Error(`the rendering changed the field ${key}`);
  return all;
}

// ---------------------------------------------------------------------------------------------
// The loader.

/** README's `##` sections, heading to text; fenced code is not read for headings. */
export function readmeSections(text: string): { headings: string[]; sections: Record<string, string> } {
  const headings: string[] = [];
  const sections: Record<string, string> = {};
  let fence = false;
  let current: string | null = null;
  for (const line of text.split("\n")) {
    if (/^(```|~~~)/.test(line)) fence = !fence;
    const heading = fence ? null : line.match(/^## (.+?)\s*$/);
    if (heading) {
      current = heading[1];
      headings.push(current);
      sections[current] = "";
    } else if (current !== null) sections[current] += `${line}\n`;
  }
  return { headings, sections };
}

/** A README section with nothing in it but blank lines, or the one word None. */
export const emptySection = (text: string | undefined): boolean => !text || /^\s*(none\.?)?\s*$/i.test(text);

/** Every file under `dir`, relative, sorted; links and special files are named in `odd`. */
function walk(dir: string, rel = "", odd: string[] = []): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    const name = rel ? `${rel}/${entry}` : entry;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) odd.push(name);
    else if (stat.isDirectory()) files.push(...walk(path, name, odd));
    else files.push(name);
  }
  return files;
}

/** The pattern of a string parameter, parsed (the loader refused one that is not of the format before this runs). */
const patternOf = (def: ParamDef): Pattern | null => (def.type === "string" && def.pattern !== undefined ? compilePattern(def.pattern).pattern : null);

/** Why a parameter's values could form shell syntax in a command, or null when they cannot. */
export function shellProblem(def: ParamDef): string | null {
  if (def.type === "integer" || def.type === "email") return null;
  if (def.type === "enum") {
    const bad = (def.values ?? []).find((v) => SHELL_UNSAFE.test(v));
    return bad === undefined ? null : `its value ${shown(bad)} holds a space or shell syntax`;
  }
  if (def.type !== "string") return null;
  const pattern = patternOf(def);
  if (!pattern) return "its pattern is not of the pattern format";
  const admitted = setOverlap(patternChars(pattern), SHELL_SET);
  return admitted === null ? null : `its pattern admits ${shown(String.fromCodePoint(admitted))}`;
}

/** The raw value of the template's line `line` (after "KEY: "), for the sign-in setting rule. */
const settingValue = (scan: ReturnType<typeof scanTemplate>, line: number): string | undefined =>
  scan.text
    .split("\n")
    .at(line - 1)
    ?.replace(/^ *[A-Za-z][A-Za-z0-9_-]*: /, "")
    .trim();

/** Why a parameter's value could start with - (an option, when it starts a command argument), or null. */
export function leadingDashProblem(def: ParamDef): string | null {
  if (def.type === "integer") return "an integer may be negative, and a value that starts with - reads as an option";
  if (def.type === "enum") return (def.values ?? []).some((v) => v.startsWith("-")) ? "a value starts with -, which reads as an option" : null;
  if (def.type !== "string") return null;
  const pattern = patternOf(def);
  if (!pattern) return "its pattern is not of the pattern format";
  return setHas(patternFirst(pattern), "-".codePointAt(0)!) ? "its pattern admits a value that starts with -, which reads as an option" : null;
}

/** Where each token stands according to the real parser: the template with every token replaced by a marker, parsed. */
function parsedPlaces(template: string): Map<number, string> | null {
  let n = 0;
  const marked = template.replace(/\{\{[^{}]*\}\}/g, () => `zzrecipetoken${n++}zz`);
  let parsed: YamlMapping;
  try {
    parsed = parseYaml(marked);
  } catch {
    return null;
  }
  const places = new Map<number, string>();
  const visit = (value: unknown, path: string) => {
    if (typeof value === "string") for (const m of value.matchAll(/zzrecipetoken(\d+)zz/g)) places.set(Number(m[1]), path);
    else if (Array.isArray(value)) for (const item of value) visit(item, `${path}[]`);
    else if (isObject(value)) for (const [key, inner] of Object.entries(value)) visit(inner, path ? `${path}.${key}` : key);
  };
  visit(parsed, "");
  return places;
}

/**
 * Loads and checks the recipe in `dir`. `settings`: the installation's domain and owner email domain, which the sample
 * fillings are validated with. `label`: how messages name the folder (default: relative to the repository).
 */
export function loadRecipe(dir: string, { settings: manifestSettings, label = labelOf(dir) }: { settings: ManifestRules; label?: string }): LoadResult {
  const rf = `${label}/${RECIPE_FILE}`;
  const mf = `${label}/${TEMPLATE_FILE}`;
  const rd = `${label}/${README_FILE}`;
  const fail = (errors: string[]): LoadResult => ({ loaded: null, errors });

  // 0. The folder.
  const top = lstatSync(dir, { throwIfNoEntry: false });
  if (!top || top.isSymbolicLink() || !top.isDirectory()) return fail([`${label}: (folder): is not a folder. A recipe is a folder of recipes/.`]);
  const errors: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const stat = lstatSync(join(dir, entry));
    if ([RECIPE_FILE, TEMPLATE_FILE, README_FILE].includes(entry)) {
      if (!stat.isFile() || stat.isSymbolicLink()) errors.push(`${label}/${entry}: (file): is not a regular file. Recipe files are regular files, not links.`);
    } else if (entry === TOOLS_DIR && stat.isDirectory() && !stat.isSymbolicLink()) continue;
    else
      errors.push(
        `${label}/${entry}: (file): is not part of a recipe. A recipe folder holds recipe.yaml, manifest.yaml, README.md and an optional tools/ folder, nothing else.`,
      );
  }
  for (const file of [RECIPE_FILE, TEMPLATE_FILE, README_FILE])
    if (!lstatSync(join(dir, file), { throwIfNoEntry: false }))
      errors.push(`${label}/${file}: (file): is missing. A recipe folder holds recipe.yaml, manifest.yaml and README.md.`);
  const odd: string[] = [];
  const tools = lstatSync(join(dir, TOOLS_DIR), { throwIfNoEntry: false })?.isDirectory() ? walk(join(dir, TOOLS_DIR), "", odd) : [];
  for (const name of odd) errors.push(`${label}/${TOOLS_DIR}/${name}: (file): is not a regular file. tools/ holds regular files and folders, not links.`);
  if (errors.length) return fail(errors);

  // 1. recipe.yaml against the schema.
  const recipeText = readFileSync(join(dir, RECIPE_FILE), "utf8");
  const template = readFileSync(join(dir, TEMPLATE_FILE), "utf8");
  const readme = readFileSync(join(dir, README_FILE), "utf8");
  let raw: YamlMapping;
  try {
    raw = parseYaml(recipeText);
  } catch (error) {
    if (!(error instanceof YamlError)) throw error;
    return fail([`${rf}: (top level): not valid recipe YAML: ${error.message}. recipe.yaml is written in the manifest's YAML subset.`]);
  }
  const schema = checkRecipeSchema(raw);
  if (schema.length) return fail(schema.map((p) => `${rf}: ${p.path || "(top level)"}: ${p.message}`));
  const recipe = raw as unknown as Recipe;

  // 2. The folder name, README, tools/, allowPaths, parameters.
  if (recipe.name !== basename(dir))
    errors.push(`${rf}: name: is ${recipe.name}, but the folder is ${basename(dir)}. A recipe's name equals its folder's name.`);
  const { headings, sections } = readmeSections(readme);
  const sectionProblem = (() => {
    for (let i = 0; i < Math.max(headings.length, README_SECTIONS.length); i += 1) {
      if (headings[i] === README_SECTIONS[i]) continue;
      if (headings[i] === undefined) return `"${README_SECTIONS[i]}" is missing`;
      if (README_SECTIONS[i] === undefined) return `"${headings[i]}" after "Checked" is not one of them`;
      return `heading ${i + 1} is "${headings[i]}", expected "${README_SECTIONS[i]}"`;
    }
    return null;
  })();
  if (sectionProblem) errors.push(`${rd}: ## headings: ${sectionProblem}. Required, in this order: ${README_SECTIONS.join(", ")}.`);
  const tableRows = readme.split("\n").filter((line) => line.startsWith("|"));
  for (const file of tools)
    if (!tableRows.some((row) => row.includes(`\`${TOOLS_DIR}/${file}\``)))
      errors.push(
        `${rd}: ${TOOLS_DIR}/${file}: is not in a table row of README.md. List every tools/ file in a table, with what it does; install never runs it.`,
      );
  for (const row of tableRows)
    for (const m of row.matchAll(/`tools\/([^`]+)`/g))
      if (!tools.includes(m[1])) errors.push(`${rd}: ${TOOLS_DIR}/${m[1]}: is listed but is not in tools/. Remove the row or add the file.`);
  (recipe.image.allowPaths ?? []).forEach((path, i) => {
    if (!(sections.Image ?? "").includes(`\`${path}\``))
      errors.push(
        `${rf}: image.allowPaths[${i}]: ${path} is not explained in README.md's Image section. Give the reason for each allowed path there, as \`${path}\`.`,
      );
  });
  const defs = recipe.parameters ?? {};
  for (const [key, def] of Object.entries(defs)) {
    const at = `${rf}: parameters.${key}`;
    if (looksLikeSecretParam(key)) {
      errors.push(`${at}: looks like the name of a secret. A secret is never a parameter: declare it under secrets (tier 1).`);
      continue;
    }
    if (def.type === "string") {
      const compiled = compilePattern(def.pattern!);
      if (compiled.pattern === null) {
        errors.push(`${at}.pattern: ${compiled.problem}. A pattern is written in the recipe pattern format, so it is fast on any input.`);
        continue;
      }
      const admitted = setOverlap(patternChars(compiled.pattern), VALUE_UNSAFE_SET);
      if (admitted !== null)
        errors.push(
          `${at}.pattern: admits ${shown(String.fromCodePoint(admitted))}. A parameter value may hold no quote, no newline and no control character.`,
        );
    }
    if (def.default !== undefined) {
      const problem = paramValueProblem(def, def.default);
      if (problem) errors.push(`${at}.default: ${problem}. ${def.description}`);
    } else if (sampleValue(def) === null)
      errors.push(`${at}: none of ${STRING_SAMPLES.join(", ")} matches the pattern. Give it a default, so the loader can fill the template to check it.`);
  }
  for (const [name, secret] of Object.entries(recipe.secrets ?? {})) {
    if (secret.if === undefined) continue;
    const def = Object.hasOwn(defs, secret.if) ? defs[secret.if] : undefined;
    if (!def || def.default !== undefined || def.required)
      errors.push(
        `${rf}: secrets.${name}.if: ${secret.if} is not an optional parameter of this recipe. The secret exists only when an optional parameter (no default, not required) is set.`,
      );
  }
  if (errors.length) return fail(errors);

  // 3. The template's blocks, tokens and fields.
  let parsedTemplate: YamlMapping;
  try {
    parsedTemplate = parseYaml(template);
  } catch (error) {
    if (!(error instanceof YamlError)) throw error;
    return fail([`${mf}: (top level): not valid manifest YAML: ${error.message}. manifest.yaml is a manifest without the installer's fields.`]);
  }
  for (const key of Object.keys(parsedTemplate)) {
    if (INSTALLER_FIELDS.includes(key)) errors.push(`${mf}: ${key}: is set by install, not by the recipe. The installer owns ${INSTALLER_FIELDS.join(", ")}.`);
    if (NOBODY_FIELDS.includes(key))
      errors.push(
        `${mf}: ${key}: may not be in a recipe template. A recipe calls no other app (uses), workers renew by pull request (renewedOn), platform is the portal's, llm and mcp are not built.`,
      );
  }
  if (parsedTemplate.type !== undefined && parsedTemplate.type !== "container") errors.push(`${mf}: type: must be container. A recipe runs an upstream image.`);
  if (errors.length) return fail(errors);
  let scanned: ReturnType<typeof scanTemplate>;
  try {
    scanned = scanTemplate(template);
  } catch (error) {
    if (!(error instanceof FillError)) throw error;
    return fail([`${mf}: ${error.message.replace(/^(line \d+): /, "$1: ")}. A block is "#@if param.<key>" and "#@end" on lines of their own, not nested.`]);
  }
  const optional = (key: string) => Object.hasOwn(defs, key) && defs[key].default === undefined && !defs[key].required;
  for (const block of scanned.blocks)
    if (!optional(block.param))
      errors.push(
        `${mf}: line ${block.start - 1}: #@if param.${block.param}: ${block.param} is not an optional parameter. A block's parameter has no default and is not required.`,
      );
  const blocked = blockProblem(scanned);
  if (blocked) return fail([`${mf}: line ${blocked.line}: ${blocked.problem}.`]);
  const blockParams = [...new Set(scanned.blocks.map((b) => b.param))];
  if (blockParams.length > MAX_BLOCK_PARAMS)
    return fail([
      `${mf}: (blocks): ${blockParams.length} parameters have #@if blocks. At most ${MAX_BLOCK_PARAMS}: the loader checks every combination of them.`,
    ]);
  const settings = new Set(recipe.signIn.settings ?? []);
  for (const line of scanned.lines)
    if (line.block !== null && line.path.startsWith("env.") && settings.has(line.path.slice(4)))
      errors.push(`${mf}: line ${line.line}: ${line.path} is a sign-in setting (signIn.settings) inside an #@if block. A sign-in setting is always there.`);
  const real = parsedPlaces(template);
  const tokenList = `{{${INSTALLER_TOKENS.join("}}, {{")}}} and {{param.<key>}} for this recipe's parameters`;
  scanned.places.forEach((place: TokenPlace, i) => {
    const where = place.path ?? `line ${place.line}`;
    const token = `{{${place.token}}}`;
    if (!knownToken(place.token, recipe)) {
      errors.push(
        `${mf}: ${where}: ${place.token === "{{" || place.token === "}}" ? `a stray ${place.token}` : `${token} is not a token`}. Tokens: ${tokenList}.`,
      );
      return;
    }
    if (place.path === null) {
      errors.push(`${mf}: ${where}: ${token} is in a comment. A token stands only inside a single-quoted value.`);
      return;
    }
    if (!place.quoted) {
      errors.push(
        `${mf}: ${where}: ${token} is not inside a single-quoted value. Write the whole value in single quotes ('...'), so the filler can escape what it puts in.`,
      );
      return;
    }
    if (real && real.get(i) !== place.path) {
      errors.push(
        `${mf}: line ${place.line}: ${token}: the parser places it at ${real.get(i) ?? "no field"}, not ${place.path}. Write the line as a plain "key: '...'" or "- '...'".`,
      );
      return;
    }
    if (!isTokenPlace(place.path)) {
      errors.push(
        `${mf}: ${where}: ${token} may not stand here. A token fills only values inside env, command, processes.*.command, release.command and egress.hosts.`,
      );
      return;
    }
    if (place.token === "group" && !recipe.access?.requireGroup) errors.push(`${mf}: ${where}: {{group}} needs access.requireGroup: true in recipe.yaml.`);
    if (place.token.startsWith("param.")) {
      const key = place.token.slice(6);
      if (optional(key) && place.block === null)
        errors.push(
          `${mf}: ${where}: ${token}: ${key} is optional, so it stands only inside an "#@if param.<key>" block. Give it a default, or put the line in a block.`,
        );
    }
    // {{group}} may be a setting's whole value: it is the first --group, the group the access rule admits (Envoy enforces
    // it and the merge gate holds a new one), so it narrows the tool to the app's own visitors and widens nothing.
    const wholeGroup = place.token === "group" && settingValue(scanned, place.line) === "'{{group}}'";
    if (place.path.startsWith("env.") && settings.has(place.path.slice(4)) && !SETTING_TOKENS.includes(place.token) && !wholeGroup)
      errors.push(
        `${mf}: ${where}: ${token} fills a sign-in setting (signIn.settings). Only {{${SETTING_TOKENS.join("}}, {{")}}}, or '{{group}}' as the whole value, may stand there: an installer must not change how the tool trusts the header or its own login.`,
      );
    if (isCommandPlace(place.path)) {
      const def = place.token.startsWith("param.") ? defs[place.token.slice(6)] : undefined;
      const problem =
        place.token === "group" ? "a group name may hold a space" : def ? (shellProblem(def) ?? (place.atStart ? leadingDashProblem(def) : null)) : null;
      if (problem)
        errors.push(
          `${mf}: ${where}: ${token} may not stand in a command: ${problem}. A value in a command may hold no space and none of ;&|$\`'"\\<>(){}*?![]#, and may not start an argument with -.`,
        );
    }
  });
  if (errors.length) return fail(errors);

  // 4. The template filled with sample values: every optional parameter set, none set, and each combination of the
  // parameters that have blocks (at most 2^MAX_BLOCK_PARAMS), each checked by the validator.
  const fillings: { what: string; input: InstallerInput; manifest: YamlMapping; problems: string[] }[] = [];
  const combinations: { what: string; input: InstallerInput }[] = [
    { what: "every optional parameter set", input: sampleInput(recipe, manifestSettings, true) },
    { what: "no optional parameter set", input: sampleInput(recipe, manifestSettings, false) },
  ];
  for (let mask = 1; mask < 2 ** blockParams.length - 1; mask += 1) {
    const on = blockParams.filter((_, i) => mask & (2 ** i));
    const input = sampleInput(recipe, manifestSettings, true);
    for (const key of blockParams) if (!on.includes(key)) delete input.params[key];
    combinations.push({ what: `optional parameters set: ${on.join(", ")}`, input });
  }
  for (const { what, input } of combinations) {
    let rendered: Rendered;
    try {
      rendered = renderManifest(recipe, template, input, SAMPLE_CONTEXT(manifestSettings));
    } catch (error) {
      if (!(error instanceof FillError)) throw error;
      return fail([`${mf}: (sample filling, ${what}): ${error.message}.`]);
    }
    let manifest: YamlMapping;
    try {
      manifest = checkRendering(rendered, input, recipe);
    } catch (error) {
      if (!(error instanceof YamlError)) {
        if (/^the rendering/.test(error.message)) return fail([`${mf}: (sample filling, ${what}): ${error.message}.`]);
        throw error;
      }
      return fail([`${mf}: (sample filling, ${what}): not valid manifest YAML: ${error.message}.`]);
    }
    // The recipe's format only: whether this installation holds tier 1 is unsupportedReason's.
    const problems = validateManifest(manifest, { settings: { ...manifestSettings, tier1: undefined } }).map((e: ManifestError) =>
      formatError({ ...e, file: mf }),
    );
    if (scanned.places.some((p) => p.token === "bucket") && manifest.bucket !== true)
      problems.push(`${mf}: bucket: {{bucket}} is used, so the template sets bucket: true.`);
    fillings.push({ what, input, manifest, problems });
  }
  // A problem of both fillings is one line; one of a single filling says which.
  for (const { what, problems } of fillings)
    for (const line of problems) {
      const both = fillings.every((f) => f.problems.includes(line));
      const shownLine = both ? line : `${line} (sample filling, ${what})`;
      if (!errors.includes(shownLine)) errors.push(shownLine);
    }
  if (errors.length) return fail(errors);

  // 5. signIn against the template; 6. secrets against the template and the tier. A block adds only env lines, egress
  // hosts and secret names, and no sign-in setting is in a block (stage 3), so every other field is the same in every
  // filling; the loop below checks that, so the facts read from the bare filling hold for every combination.
  const bare = fillings[1].manifest;
  for (const { what, manifest } of fillings)
    for (const field of FIXED_FIELDS)
      if (canonical(manifest[field]) !== canonical(bare[field]))
        errors.push(`${mf}: ${field}: differs between fillings (${what}). Only env lines, egress hosts and secret names may depend on a parameter.`);
  for (const { manifest } of fillings)
    for (const name of recipe.signIn.settings ?? [])
      if (canonical(((manifest.env ?? {}) as YamlMapping)[name]) !== canonical(((bare.env ?? {}) as YamlMapping)[name]))
        errors.push(`${mf}: env.${name}: a sign-in setting differs between fillings. A sign-in setting does not depend on a parameter.`);
  if (errors.length) return fail([...new Set(errors)]);
  const env = (bare.env ?? {}) as YamlMapping;
  const identity = (bare.identity ?? {}) as { id?: boolean; groups?: boolean };
  const kind = bare.kind === "worker" ? "worker" : "web";
  if (kind === "worker" && recipe.signIn.mode !== "none") errors.push(`${rf}: signIn.mode: a worker has no visitors, so its signIn.mode is none.`);
  (recipe.signIn.settings ?? []).forEach((name, i) => {
    if (!Object.hasOwn(env, name))
      errors.push(`${rf}: signIn.settings[${i}]: ${name} is not in the template's env. Each setting is an env line of manifest.yaml.`);
  });
  const headers = recipe.signIn.headers ?? [];
  for (const [header, field] of [
    ["X-User-Id", "id"],
    ["X-User-Groups", "groups"],
  ] as const) {
    const listed = headers.includes(header);
    const given = identity[field] === true;
    if (listed && !given)
      errors.push(
        `${rf}: signIn.headers: lists ${header}, but the template has no identity.${field}: true. Envoy sends ${header} only to an app whose manifest asks for it.`,
      );
    if (given && !listed)
      errors.push(
        `${rf}: signIn.headers: does not list ${header}, but the template sets identity.${field}: true. List every identity header the tool reads, and no other.`,
      );
  }
  const tier = Number(bare.tier ?? 0);
  const declared = Object.keys(recipe.secrets ?? {});
  if (declared.length && tier !== 1)
    errors.push(`${rf}: secrets: the template is tier ${tier}. Only a tier 1 recipe has secrets; a tier 0 tool keeps its own keys in its own data.`);
  else
    for (const { what, input, manifest } of fillings) {
      const want = declared.filter((name) => {
        const condition = Object.hasOwn(recipe.secrets!, name) ? recipe.secrets![name].if : undefined;
        return condition === undefined || Object.hasOwn(input.params, condition);
      });
      const have = (manifest.secrets ?? []) as string[];
      if (canonical([...want].sort()) !== canonical([...have].sort())) {
        errors.push(
          `${rf}: secrets: names ${want.join(", ") || "none"}, but the template's secrets (${what}) are ${have.join(", ") || "none"}. They are the same names (with if: for a name inside an #@if block).`,
        );
        break;
      }
    }
  if (errors.length) return fail(errors);

  return {
    loaded: {
      dir,
      label,
      recipe,
      template,
      readme,
      tools,
      sections,
      tier,
      kind,
      database: String(bare.database ?? "none"),
      services: (bare.services ?? {}) as Record<string, number>,
      bucket: bare.bucket === true,
      identity: { id: identity.id === true, groups: identity.groups === true },
      egressHosts: (((parsedTemplate.egress ?? {}) as YamlMapping).hosts ?? []) as string[],
    },
    errors: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Finding a recipe, and what an installation can run.

/** The recipes: each folder of recipes/ (not a link, not testdata) that holds a recipe.yaml. Sorted. */
export function listRecipes(dir: string = RECIPES_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "testdata" && lstatSync(join(dir, entry.name, RECIPE_FILE), { throwIfNoEntry: false })?.isFile())
    .map((entry) => entry.name)
    .sort();
}

/**
 * The folder of recipe `name`. Only a name of `dir` (this repository's recipes/) is a recipe: a path, a URL, "..", a name
 * with "/", testdata, a link and a folder outside `dir` are refused with RecipeRefusal("unknown_recipe").
 */
export function findRecipe(name: string, dir: string = RECIPES_DIR): string {
  const known = listRecipes(dir);
  const refuse = (why: string): never => {
    throw new RecipeRefusal(
      "unknown_recipe",
      `${why}. A recipe is a name from offmenu install --list (${known.join(", ") || "none"}): only this repository's recipes/ folder is a recipe source.`,
    );
  };
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name) || name.length > 20)
    refuse(`${shown(name)} is not a recipe name (a path, a URL or a name with / is refused)`);
  if (name === "testdata") refuse("testdata holds test recipes, not recipes");
  const path = join(dir, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) refuse(`no recipe ${name}`);
  if (stat!.isSymbolicLink()) refuse(`recipes/${name} is a symbolic link, not a folder of this repository`);
  if (!stat!.isDirectory() || !known.includes(name)) refuse(`recipes/${name} is not a recipe`);
  const real = realpathSync(path);
  if (relative(realpathSync(dir), real) !== name) refuse(`recipes/${name} resolves outside recipes/`);
  return path;
}

/** Why this installation cannot run the recipe (tier 1 locally, a platform, a retired service), or null. */
export function unsupportedReason(loaded: LoadedRecipe, profile: "cloud" | "local", platform: string | null): string | null {
  const mf = `${loaded.label}/${TEMPLATE_FILE}`;
  if (loaded.tier === 1 && profile === "local") return `${mf}: tier: 1 needs Secret Manager; the local profile has none. Install it in a real installation.`;
  for (const [service, major] of Object.entries(loaded.services)) {
    if (CATALOG.services[service]?.majors[String(major)]?.retired)
      return `${mf}: services.${service}: ${major} is retired (manifest/services.json); new apps may not start on it. The recipe needs a new version.`;
  }
  if (platform !== null && !loaded.recipe.image.platforms.includes(platform))
    return `${loaded.label}/${RECIPE_FILE}: image.platforms: lists ${loaded.recipe.image.platforms.join(", ")}, and this cluster runs ${platform}. Install does not emulate another platform; install it where ${loaded.recipe.image.platforms.join(" or ")} runs.`;
  return null;
}

/** The manifest for an install: rendered (recipes/fill.ts), then checked to hold only the installer's and the template's fields. */
export function renderInstall(loaded: LoadedRecipe, input: InstallerInput, context: FillContext): { rendered: Rendered; manifest: YamlMapping } {
  const rendered = renderManifest(loaded.recipe, loaded.template, input, context);
  return { rendered, manifest: checkRendering(rendered, input, loaded.recipe) };
}

/** The installer's input that keeps an existing manifest's own fields (name, description, owner, coOwner, access). */
export function inputFromManifest(existing: YamlMapping, params: Record<string, string>, recipe: Recipe): InstallerInput {
  const access = (existing.access ?? {}) as ManifestAccess;
  const description = typeof existing.description === "string" && existing.description !== recipe.summary ? existing.description : undefined;
  return {
    name: String(existing.name),
    owner: String(existing.owner),
    ...(typeof existing.coOwner === "string" ? { coOwner: existing.coOwner } : {}),
    ...(description !== undefined ? { description } : {}),
    groups: access.groups ?? [],
    users: access.users ?? [],
    everyone: access.everyone === true,
    serviceAccounts: access.serviceAccounts ?? [],
    params,
  };
}

export { canonical };

if (process.argv[1]?.endsWith("/recipes/recipes.ts")) {
  const usage = "usage: node recipes/recipes.ts check [--config <platform configuration>] <recipe folder>...";
  try {
    const { values, positionals } = parseArgs({ options: { config: { type: "string" } }, allowPositionals: true, strict: true });
    const [action, ...folders] = positionals;
    if (action !== "check" || !folders.length) throw new Error(usage);
    const settings = loadSettings({ path: values.config });
    let failed = false;
    for (const folder of folders) {
      const dir = resolve(folder);
      const { errors } = loadRecipe(dir, { settings, label: labelOf(dir, process.cwd()) });
      for (const line of errors) console.error(line);
      if (errors.length) failed = true;
      else console.log(`${labelOf(dir, process.cwd())}: a valid recipe`);
    }
    process.exitCode = failed ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
