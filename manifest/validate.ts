// App manifest validator: a strict YAML subset parser, a JSON Schema (2020-12) checker for exactly
// the keywords schema.json uses, and the checks a schema cannot express (file name, owner vs
// coOwner, self-use, cross-file `uses`). No dependencies.
//
// Usage: node manifest/validate.ts <dir or file>...
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

import { PREVIEW } from "../generator/records.ts";
import type { ArchiveRecord, PreviewRecord } from "../generator/records.ts";
import type { NormalizedManifest } from "./manifest-types.ts";
import type { ManifestRules } from "./settings.ts";
import { loadSettings, loadValidatorSettings } from "./settings.ts";

/** One node of schema.json: only the keywords in SUPPORTED_KEYWORDS (checkSchema() refuses others). */
export type Schema = boolean | SchemaObject;
export interface SchemaObject {
  $schema?: string;
  title?: string;
  description?: string;
  default?: unknown;
  $comment?: string;
  $defs?: Record<string, SchemaObject>;
  $ref?: string;
  type?: string;
  const?: unknown;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, SchemaObject>;
  patternProperties?: Record<string, SchemaObject>;
  required?: string[];
  additionalProperties?: false;
  minProperties?: number;
  maxProperties?: number;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  allOf?: Schema[];
  not?: Schema;
  if?: Schema;
  then?: Schema;
  else?: Schema;
}
/** schema.json itself: its top level always has properties and $defs. */
export type RootSchema = SchemaObject & { properties: Record<string, SchemaObject>; $defs: Record<string, SchemaObject> };

/** A mapping the YAML subset parsed: field names to values not yet checked. */
export type YamlMapping = Record<string, unknown>;
/** What one scalar of the YAML subset can be (`[]` is the empty list). */
export type YamlScalar = string | number | boolean | null | never[];
type Token = { line: number; indent: number; kind: "item"; value: YamlScalar } | { line: number; indent: number; kind: "pair"; key: string; value: YamlScalar };

/** A manifest problem; formatError() gives the CI line. `file` is absent for a manifest checked without one. */
export interface ManifestError {
  file?: string;
  path: string;
  message: string;
}
/** A ManifestError that names its file: what loadManifest(), validateAll() and crossCheck() return. */
export type ManifestFileError = ManifestError & { file: string };
/** A problem found inside one manifest, before validateManifest() adds the file. */
export type ManifestProblem = Omit<ManifestError, "file">;
/** loadManifest() and loadManifestText(): the parsed manifest (null when it is not valid YAML) and its errors. */
export interface LoadedManifest {
  manifest: YamlMapping | null;
  errors: ManifestFileError[];
}
/** One parsed file, as crossCheck() takes it. */
export interface ParsedFile {
  file: string;
  manifest: YamlMapping;
}
/** One valid app from validateAll(): its file and its normalized manifest. */
export interface ValidApp {
  file: string;
  manifest: NormalizedManifest;
}
/** validateAll(): the valid apps, normalized and sorted by file, and every error. */
export interface ValidateAllResult {
  apps: ValidApp[];
  errors: ManifestFileError[];
}

export const SCHEMA = JSON.parse(readFileSync(new URL("./schema.json", import.meta.url), "utf8")) as RootSchema;

// What each `resources` value maps to, per container. small is the baseline LimitRange default.
// Two pods of either size (a rolling update) fit the baseline ResourceQuota; the test checks it.
export const RESOURCES = {
  small: {
    requests: { cpu: "50m", memory: "128Mi", "ephemeral-storage": "100Mi" },
    limits: { cpu: "500m", memory: "256Mi", "ephemeral-storage": "1Gi" },
  },
  medium: {
    requests: { cpu: "250m", memory: "512Mi", "ephemeral-storage": "200Mi" },
    limits: { cpu: "1", memory: "1Gi", "ephemeral-storage": "1Gi" },
  },
};

const MAX_FILE_BYTES = 16 * 1024;
const MAX_DEPTH = 4;

// ---------------------------------------------------------------------------------------------
// YAML subset. Block mappings with plain keys, block sequences of scalars, the empty list `[]`,
// plain, single- and double-quoted scalars, comments, one optional leading `---`. Anything else
// (anchors, aliases, tags, flow collections, block or multi-line scalars, several documents,
// tabs, duplicate keys, YAML 1.1 booleans and non-decimal numbers) is an error, never a guess.

export class YamlError extends Error {
  declare line: number;
  constructor(line: number, message: string) {
    super(line ? `line ${line}: ${message}` : message);
    this.line = line;
  }
}

// C0 and C1 controls except LF, DEL, zero-width and bidi controls, BOM. They can hide text in a
// review diff, so they are rejected anywhere in the file, comments included.
const FORBIDDEN_CHAR = /[\x00-\x09\x0b-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩﻿]/u;
const KEY = /^([A-Za-z][A-Za-z0-9_-]*):(?:( +)(.*))?$/;
const YAML11_BOOL = /^(y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF|True|TRUE|False|FALSE)$/;
const NUMBER_LIKE =
  /^[-+]?(\d[\d_]*(\.\d*)?([eE][-+]?\d+)?|\.\d[\d_]*([eE][-+]?\d+)?|\.(inf|Inf|INF|nan|NaN|NAN)|0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*(:[0-5]?\d)+(\.\d*)?)$/;
const DECIMAL_INT = /^-?(0|[1-9][0-9]*)$/;

function scalar(raw: string, line: number): YamlScalar {
  let text = raw;
  if (text.startsWith('"') || text.startsWith("'")) {
    const quote = text[0];
    let out = "";
    let i = 1;
    for (;;) {
      if (i >= text.length) {
        throw new YamlError(line, "unterminated quoted string (quotes must close on the same line)");
      }
      const c = text[i];
      if (quote === "'" && c === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        break;
      }
      if (quote === '"' && c === "\\") {
        const next = text[i + 1];
        if (next !== '"' && next !== "\\") {
          throw new YamlError(line, `unsupported escape \\${next ?? ""} (only \\" and \\\\ are allowed)`);
        }
        out += next;
        i += 2;
        continue;
      }
      if (quote === '"' && c === '"') {
        break;
      }
      out += c;
      i += 1;
    }
    const rest = text.slice(i + 1);
    if (rest !== "" && !/^ +(#.*)?$/.test(rest)) {
      throw new YamlError(line, `unexpected text after the closing quote: ${rest.trim()}`);
    }
    return out;
  }

  // Plain scalar: a comment starts at `#` that begins the value or follows a space.
  const comment = text.startsWith("#") ? 0 : text.indexOf(" #");
  if (comment >= 0) {
    text = text.slice(0, comment);
  }
  text = text.trimEnd();
  if (text === "" || text === "~" || text === "null") {
    return null;
  }
  if (text === "[]") {
    return [];
  }
  if (/^[[\]{}&*!|>%@`,?:'"]/.test(text) || /^-(?![0-9])/.test(text)) {
    throw new YamlError(
      line,
      `unsupported YAML syntax at "${text}" (anchors, aliases, tags, flow collections and block scalars are not allowed; quote the value if it is text)`,
    );
  }
  if (text.includes(": ") || text.endsWith(":")) {
    throw new YamlError(line, `unquoted ": " in "${text}"; quote the value`);
  }
  if (text === "true") {
    return true;
  }
  if (text === "false") {
    return false;
  }
  if (YAML11_BOOL.test(text) || text === "Null" || text === "NULL") {
    throw new YamlError(line, `ambiguous value "${text}": write true, false, or quote it`);
  }
  if (DECIMAL_INT.test(text)) {
    const value = Number(text);
    if (!Number.isSafeInteger(value)) {
      throw new YamlError(line, `number ${text} is too large; quote it`);
    }
    return value;
  }
  if (NUMBER_LIKE.test(text)) {
    throw new YamlError(line, `ambiguous number "${text}": write a plain decimal integer, or quote it if it is text`);
  }
  return text;
}

function tokenize(text: string): Token[] {
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
    throw new YamlError(0, `file is larger than ${MAX_FILE_BYTES} bytes`);
  }
  const lines = text.split("\n");
  const tokens: Token[] = [];
  let sawDocumentStart = false;
  lines.forEach((source, index) => {
    const line = index + 1;
    const content0 = source.endsWith("\r") ? source.slice(0, -1) : source;
    if (content0.includes("\r")) {
      throw new YamlError(line, "carriage return inside a line");
    }
    if (content0.includes("\t")) {
      throw new YamlError(line, "tab character; indent with spaces");
    }
    const bad = content0.match(FORBIDDEN_CHAR);
    if (bad) {
      const code = bad[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
      throw new YamlError(line, `control or invisible character U+${code} is not allowed`);
    }
    const indent = content0.length - content0.trimStart().length;
    const content = content0.trim();
    if (content === "" || content.startsWith("#")) {
      return;
    }
    if (content === "---" && indent === 0 && tokens.length === 0 && !sawDocumentStart) {
      sawDocumentStart = true;
      return;
    }
    if (content.startsWith("---") || content.startsWith("...") || content.startsWith("%")) {
      throw new YamlError(line, "one document per file; directives and document markers are not allowed");
    }
    if (content === "-" || content.startsWith("- ")) {
      const value = content.slice(1).trimStart();
      if (value === "" || value.startsWith("- ") || value === "-" || KEY.test(value) || /^[A-Za-z][A-Za-z0-9_-]*: /.test(value)) {
        throw new YamlError(line, "list items must be single values; nested lists and lists of mappings are not allowed");
      }
      tokens.push({ line, indent, kind: "item", value: scalar(value, line) });
      return;
    }
    const match = content.match(KEY);
    if (!match) {
      throw new YamlError(line, `expected "key: value" (keys are letters, digits, _ and -, then ": "; values fit on one line)`);
    }
    tokens.push({ line, indent, kind: "pair", key: match[1], value: scalar(match[3] ?? "", line) });
  });
  return tokens;
}

export function parseYaml(text: string): YamlMapping {
  const tokens = tokenize(text);
  if (tokens.length === 0) {
    throw new YamlError(0, "the file is empty");
  }
  if (tokens[0].indent !== 0) {
    throw new YamlError(tokens[0].line, "the first line must not be indented");
  }
  if (tokens[0].kind !== "pair") {
    throw new YamlError(tokens[0].line, "the file must be a mapping of fields, not a list");
  }
  let pos = 0;

  function mapping(indent: number, depth: number): YamlMapping {
    const out: YamlMapping = {};
    while (pos < tokens.length) {
      const token = tokens[pos];
      if (token.indent < indent) {
        break;
      }
      if (token.indent > indent) {
        throw new YamlError(token.line, "unexpected indentation");
      }
      if (token.kind !== "pair") {
        throw new YamlError(token.line, `expected "key: value", found a list item`);
      }
      if (Object.hasOwn(out, token.key)) {
        throw new YamlError(token.line, `duplicate key "${token.key}"`);
      }
      pos += 1;
      const { value } = token;
      const next = tokens[pos];
      const opensBlock = next && (next.indent > indent || (next.indent === indent && next.kind === "item"));
      if (value !== null || !opensBlock) {
        if (next && next.indent > indent) {
          throw new YamlError(next.line, "unexpected indentation (multi-line values are not allowed)");
        }
        out[token.key] = value;
        continue;
      }
      if (depth + 1 > MAX_DEPTH) {
        throw new YamlError(next.line, `nesting deeper than ${MAX_DEPTH} levels`);
      }
      out[token.key] = next.kind === "item" ? sequence(next.indent, next.indent === indent) : mapping(next.indent, depth + 1);
    }
    return out;
  }

  // A compact sequence sits at its key's indentation and ends at the next key.
  function sequence(indent: number, compact: boolean): YamlScalar[] {
    const out: YamlScalar[] = [];
    while (pos < tokens.length) {
      const token = tokens[pos];
      if (token.indent < indent) {
        break;
      }
      if (token.indent > indent) {
        throw new YamlError(token.line, "unexpected indentation");
      }
      if (token.kind !== "item") {
        if (compact) {
          break;
        }
        throw new YamlError(token.line, `expected "- value" in this list`);
      }
      pos += 1;
      const { value } = token;
      if (value === null || Array.isArray(value)) {
        throw new YamlError(token.line, "list items must be single values");
      }
      out.push(value);
    }
    return out;
  }

  const result = mapping(0, 1);
  if (pos < tokens.length) {
    throw new YamlError(tokens[pos].line, "unexpected indentation");
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// JSON Schema subset. Every keyword in schema.json must be in one of these sets; checkSchema()
// fails at load time (and in the test) if one is not, so the schema cannot silently grow a rule
// this checker ignores.

const ANNOTATIONS = new Set(["$schema", "title", "description", "default", "$comment", "$defs"]);
export const SUPPORTED_KEYWORDS = new Set([
  ...ANNOTATIONS,
  "$ref",
  "type",
  "const",
  "enum",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "properties",
  // Maps whose keys the owner chooses (env names, process names). Each key must match one
  // pattern; additionalProperties stays false, so any other key is refused.
  "patternProperties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "allOf",
  "not",
  "if",
  "then",
  "else",
]);

export function checkSchema(schema: unknown): string[] {
  const problems: string[] = [];
  const walk = (node: unknown, at: string): void => {
    if (typeof node === "boolean") {
      return;
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      problems.push(`${at}: not a schema`);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (!SUPPORTED_KEYWORDS.has(key)) {
        problems.push(`${at}: unsupported keyword ${key}`);
        continue;
      }
      if (key === "properties" || key === "$defs" || key === "patternProperties") {
        for (const [name, sub] of Object.entries(value)) {
          if (key === "patternProperties") {
            try {
              new RegExp(name, "u");
            } catch (error) {
              problems.push(`${at}/${key}: bad pattern ${name}: ${error.message}`);
            }
          }
          walk(sub, `${at}/${key}/${name}`);
        }
      } else if (key === "allOf") {
        value.forEach((sub: unknown, i: number) => walk(sub, `${at}/allOf/${i}`));
      } else if (["items", "not", "if", "then", "else"].includes(key)) {
        walk(value, `${at}/${key}`);
      } else if (key === "additionalProperties" && value !== false) {
        problems.push(`${at}: additionalProperties must be false`);
      } else if (key === "$ref" && !/^#\/\$defs\/[A-Za-z]+$/.test(value)) {
        problems.push(`${at}: only local #/$defs/ references are supported`);
      } else if (key === "pattern") {
        try {
          new RegExp(value, "u");
        } catch (error) {
          problems.push(`${at}: bad pattern: ${error.message}`);
        }
      }
    }
  };
  walk(schema, "#");
  return problems;
}

{
  const problems = checkSchema(SCHEMA);
  if (problems.length) {
    throw new Error(`manifest/schema.json uses what validate.ts does not implement:\n  ${problems.join("\n  ")}`);
  }
}

function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function typeMatches(type: string, value: unknown): boolean {
  const actual = jsonType(value);
  return actual === type || (type === "number" && actual === "integer");
}

// Key-sorted JSON, so equal values compare equal whatever their key order.
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as YamlMapping)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function show(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

const joinPath = (path: string, key: string | number): string => (typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key);

const list = (values: unknown[]): string => values.map((v) => (typeof v === "string" ? v : show(v))).join(", ");

function resolveRef(ref: string): SchemaObject {
  return SCHEMA.$defs[ref.slice("#/$defs/".length)];
}

// schema.json is the same for every installation. Where a description names the installation, it
// holds one of these tokens, and every message that quotes a description fills it in.
const describe = (text: string, rules: ManifestRules): string =>
  text.replaceAll("{domain}", rules.domain).replaceAll("{ownerEmailDomain}", rules.ownerEmailDomain);

/**
 * The rules of schema.json that depend on the installation, run where a definition is referenced
 * so that the error comes at the same place, in the same words, as a schema rule would give it:
 * an email address must end in the owner email domain, and an egress host may not be the app
 * domain or below it. A line the definition already raised for the value is not repeated.
 */
function installationRule(ref: string, definition: SchemaObject, value: unknown, path: string, errors: ManifestProblem[], rules: ManifestRules): void {
  if (typeof value !== "string") return;
  let message: string | null = null;
  if (ref === "#/$defs/email" && !value.endsWith(`@${rules.ownerEmailDomain}`)) {
    message = `has the wrong format (got ${show(value)}). ${describe(definition.description ?? "", rules)}`;
  } else if (ref === "#/$defs/egressHost" && (value === rules.domain || value.endsWith(`.${rules.domain}`))) {
    message = describe((definition.allOf?.[0] as SchemaObject | undefined)?.description ?? "", rules);
  }
  if (message && !errors.some((error) => error.path === path && error.message === message)) errors.push({ path, message });
}

function check(schema: Schema, value: unknown, path: string, errors: ManifestProblem[], rules: ManifestRules): void {
  if (schema === true) {
    return;
  }
  // A subschema's description says what is allowed. It is added to every error the subschema
  // raises itself, except at the top level, whose description is the whole manifest's.
  const fail = (message: string, at = path, described: Schema | undefined = schema) => {
    const note = described !== SCHEMA && (described as SchemaObject | undefined)?.description;
    errors.push({ path: at, message: note ? `${message}. ${describe(note, rules)}` : message });
  };
  if (schema === false) {
    fail("is not allowed");
    return;
  }
  if (schema.$ref) {
    const definition = resolveRef(schema.$ref);
    check(definition, value, path, errors, rules);
    installationRule(schema.$ref, definition, value, path, errors, rules);
  }
  if (schema.type && !typeMatches(schema.type, value)) {
    const article = ["integer", "array", "object"].includes(schema.type) ? "an" : "a";
    const got = value === null ? "nothing" : `${jsonType(value)} ${show(value)}`;
    fail(`must be ${article} ${schema.type} (got ${got})`);
    return;
  }
  if ("const" in schema && canonical(schema.const) !== canonical(value)) {
    fail(`must be ${show(schema.const)} (got ${show(value)})`);
  }
  if (schema.enum && !schema.enum.some((v) => canonical(v) === canonical(value))) {
    fail(`must be one of: ${list(schema.enum)} (got ${show(value)})`);
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      fail(`must be at least ${schema.minLength} characters (got ${length})`);
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      fail(`must be at most ${schema.maxLength} characters (got ${length})`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
      fail(schema.description ? `has the wrong format (got ${show(value)})` : `must match ${schema.pattern} (got ${show(value)})`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      fail(`must be at least ${schema.minimum} (got ${value})`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      fail(`must be at most ${schema.maximum} (got ${value})`);
    }
  }
  if (jsonType(value) === "object") {
    const keys = Object.keys(value as YamlMapping);
    const named = Object.keys(schema.properties ?? {});
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value as YamlMapping, key)) {
        // A conditional rule explains itself; otherwise say what the missing field is.
        let described: SchemaObject | undefined = schema;
        if (schema === SCHEMA || !schema.description) {
          const property = schema.properties?.[key] ?? SCHEMA.properties[key];
          described = property?.$ref ? resolveRef(property.$ref) : property;
        }
        fail("is required", joinPath(path, key), described);
      }
    }
    const patterns = Object.entries(schema.patternProperties ?? {});
    for (const key of keys) {
      const matching = patterns.filter(([pattern]) => new RegExp(pattern, "u").test(key));
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        check(schema.properties[key], (value as YamlMapping)[key], joinPath(path, key), errors, rules);
      } else if (matching.length) {
        for (const [, sub] of matching) check(sub, (value as YamlMapping)[key], joinPath(path, key), errors, rules);
      } else if (schema.additionalProperties === false) {
        errors.push({
          path: joinPath(path, key),
          message: patterns.length
            ? `is not an allowed name${schema.description ? `. ${describe(schema.description, rules)}` : ""}`
            : `is not an allowed field (allowed: ${named.join(", ")})`,
        });
      }
    }
    const among = named.length ? ` of: ${named.join(", ")}` : " field(s)";
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
      fail(`must set at least ${schema.minProperties}${among}`);
    }
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) {
      fail(`must set at most ${schema.maxProperties}${among} (got ${keys.join(", ")})`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      fail(`must have at least ${schema.minItems} item(s)`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      fail(`must have at most ${schema.maxItems} item(s) (got ${value.length})`);
    }
    if (schema.uniqueItems) {
      const seen = new Set<string>();
      value.forEach((item, i) => {
        const key = canonical(item);
        if (seen.has(key)) {
          fail(`repeats ${show(item)}`, joinPath(path, i));
        }
        seen.add(key);
      });
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => check(schema.items!, item, joinPath(path, i), errors, rules));
    }
  }
  for (const sub of schema.allOf ?? []) {
    check(sub, value, path, errors, rules);
  }
  if (schema.not !== undefined && isValid(schema.not, value, rules)) {
    errors.push({
      path,
      message: schema.description ? describe(schema.description, rules) : `must not match ${JSON.stringify(schema.not)}`,
    });
  }
  if (schema.if !== undefined) {
    const branch = isValid(schema.if, value, rules) ? schema.then : schema.else;
    if (branch !== undefined) {
      check(branch, value, path, errors, rules);
    }
  }
}

function isValid(schema: Schema, value: unknown, rules: ManifestRules): boolean {
  const errors: ManifestProblem[] = [];
  check(schema, value, "", errors, rules);
  return errors.length === 0;
}

// ---------------------------------------------------------------------------------------------
// The names a preview takes, checked against the app name
// rules above (schema.json $defs.appName), so a parent can never have a preview whose namespace <name>-pv<k> or host
// label <name>-pr-<n> is a name or prefix the platform reserves. Read from the schema, not copied.

interface NameRule {
  description: string;
  not: { enum?: string[]; pattern?: string };
}
const APP_NAME = SCHEMA.$defs.appName as unknown as { pattern: string; maxLength: number; allOf: NameRule[] };
// The two reserved endings themselves (a preview's host and slot): the one rule a preview's own names may break.
const ENDINGS = new Set(["-pr-[0-9]+$", "-pv[0-9]$"]);
const RULES = APP_NAME.allOf.map((rule) => {
  if (rule.not?.enum) return { description: rule.description, refuses: (name: string) => rule.not.enum!.includes(name), ending: false };
  if (rule.not?.pattern) {
    const pattern = new RegExp(rule.not.pattern, "u");
    return { description: rule.description, refuses: (name: string) => pattern.test(name), ending: ENDINGS.has(rule.not.pattern) };
  }
  throw new Error(`manifest/validate.ts does not know the app name rule ${JSON.stringify(rule)}`);
});
const APP_PATTERN = new RegExp(APP_NAME.pattern, "u");

/** Which of the app name rules, except the reserved endings, `name` breaks: their descriptions. */
function brokenRules(name: string): string[] {
  return RULES.filter((rule) => !rule.ending && rule.refuses(name)).map((rule) => rule.description);
}

/**
 * Why a parent named `name` cannot have previews because of the names they take, or null: one of <name>-pv1 to
 * <name>-pv5 (its slot namespaces) or <name>-pr-<n> (its hosts) is a reserved name or starts with a reserved prefix.
 * A reserved name that ends like a host (<name>-pr-<digits>) counts for every number.
 */
export function previewNameProblem(name: string): string | null {
  const slots = [1, 2, 3, 4, 5].map((k) => `${name}-pv${k}`);
  for (const candidate of [...slots, `${name}-pr-1`]) {
    const broken = brokenRules(candidate);
    if (broken.length) return `its preview name ${candidate} would be reserved for the platform (${broken[0]})`;
  }
  for (const rule of APP_NAME.allOf) {
    const hit = rule.not?.enum?.find((reserved) => new RegExp(`^${name}-pr-[0-9]+$`, "u").test(reserved));
    if (hit) return `its preview host ${hit} would be reserved for the platform (${rule.description})`;
  }
  return null;
}

/**
 * Why `folder` is not a valid slot namespace, or null: it ends in -pv1 to -pv5, has at most the app name's length,
 * matches the app name pattern, and breaks no app name rule but the slot ending (no reserved name, no reserved
 * prefix). The admission policy's appNameOk applies the same rules to every namespace.
 */
export function slotNameProblem(folder: string): string | null {
  if (!/-pv[1-5]$/.test(folder)) return `${folder} does not end in -pv1 to -pv5`;
  if ([...folder].length > APP_NAME.maxLength) return `${folder} has more than ${APP_NAME.maxLength} characters`;
  if (!APP_PATTERN.test(folder)) return `${folder} is not of the app name form`;
  const broken = brokenRules(folder);
  return broken.length ? `${folder}: ${broken[0]}` : null;
}

/** What previewParentProblem reads of a parent's manifest (manifest/manifest-types.ts Manifest). */
export interface PreviewParent {
  name: string;
  tier: number;
  kind?: string;
  type: string;
  previews?: true;
  platform?: unknown;
  secrets?: unknown;
  egress?: unknown;
  secretsEnv?: unknown;
  bucket?: unknown;
  llm?: unknown;
  mcp?: unknown;
}

/** Why a preview's parent cannot have it: the tombstone reason and one line, or null (the left-out rules). */
export function previewParentProblem(
  record: Pick<PreviewRecord, "app" | "kind">,
  parent: PreviewParent | undefined | null,
  archived: Record<string, ArchiveRecord> = {},
): { reason: "parent-gone" | "previews-off" | "tier" | "parent-changed"; message: string } | null {
  const { app } = record;
  if (!parent) return { reason: "parent-gone", message: `${app} has no valid manifest` };
  if (Object.hasOwn(archived, app) && archived[app].restoredAt === null) return { reason: "parent-gone", message: `${app} is archived` };
  if (parent.previews !== true) return { reason: "previews-off", message: `${app} does not set previews: true` };
  if (parent.tier !== 0) return { reason: "tier", message: `${app} is tier ${parent.tier}; previews are for tier 0 apps only` };
  if ((parent.kind ?? "web") !== "web") return { reason: "tier", message: `${app} is a worker; previews are for web apps only` };
  if (parent.platform !== undefined) return { reason: "tier", message: `${app} declares platform access; it cannot have previews` };
  for (const field of ["secrets", "egress", "secretsEnv", "bucket", "llm", "mcp"] as const) {
    if (parent[field] !== undefined) return { reason: "tier", message: `${app} holds the tier 1 field ${field}` };
  }
  if (parent.name.length > PREVIEW.maxParentName) return { reason: "tier", message: `${app} has more than ${PREVIEW.maxParentName} characters` };
  const names = previewNameProblem(parent.name);
  if (names) return { reason: "tier", message: `${app} cannot have previews: ${names}` };
  if (parent.type !== record.kind) return { reason: "parent-changed", message: `${app} is type ${parent.type}; the preview is ${record.kind}` };
  return null;
}

/**
 * Why a preview from a pull request can no
 * longer stand, or null: its parent is not built from the repository the preview came from, or that repository is
 * registered for another app too (the request grant is per repository). A laptop preview has no such rule.
 */
export function previewSourceProblem(
  record: Pick<PreviewRecord, "app" | "meta">,
  parent: { name: string; source?: { githubRepositoryId?: string } } | undefined | null,
  manifests: { name: string; source?: { githubRepositoryId?: string } }[],
): { reason: "parent-changed"; message: string } | null {
  const source = record.meta.source;
  if (source.kind !== "github") return null;
  const id = parent?.source?.githubRepositoryId;
  if (id !== source.repositoryId)
    return { reason: "parent-changed", message: `${record.app} is no longer built from repository ${source.repositoryId}, where the preview came from` };
  const other = manifests.find((m) => m.name !== record.app && m.source?.githubRepositoryId === id);
  if (other) return { reason: "parent-changed", message: `${record.app} shares repository ${id} with ${other.name}; previews need a repository of their own` };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Manifest API. Errors are { file, path, message }; formatError() gives the CI line.

export function formatError({ file, path, message }: ManifestError): string {
  return `${file ?? "<manifest>"}: ${path || "(top level)"}: ${message}`;
}

/** What a validation may be given besides the manifest. Without `settings` the platform configuration decides (settings.ts). */
export interface ValidateOptions {
  file?: string;
  settings?: ManifestRules;
}

/**
 * Checks one parsed manifest. With `file`, also checks that the file is <name>.yaml (only once
 * the name itself is valid, so a bad name gives one error, not two). `settings` carries the
 * installation's domain and owner email domain; without it they are read from the platform
 * configuration (`loadSettings`), so a caller that checks many manifests passes them once.
 */
export function validateManifest(manifest: unknown, options: ValidateOptions & { file: string }): ManifestFileError[];
export function validateManifest(manifest: unknown, options?: ValidateOptions): ManifestError[];
// any: the input is untrusted (parsed YAML, or any value); jsonType() checks that it is an object
// before a field is read, which TypeScript cannot follow.
export function validateManifest(manifest: any, { file, settings = loadSettings() }: ValidateOptions = {}): ManifestError[] {
  const errors: ManifestProblem[] = [];
  check(SCHEMA, manifest, "", errors, settings);
  if (jsonType(manifest) === "object") {
    const nameOk = isValid({ $ref: "#/$defs/appName" }, manifest.name, settings);
    if (file && nameOk && basename(file) !== `${manifest.name}.yaml`) {
      errors.push({
        path: "name",
        message: `the file must be named ${manifest.name}.yaml (got ${basename(file)})`,
      });
    }
    // A parent's preview names (<name>-pv<k>, <name>-pr-<n>) must not be reserved names or prefixes.
    const previewName = nameOk && manifest.previews === true ? previewNameProblem(manifest.name) : null;
    if (previewName) errors.push({ path: "name", message: `previews: an app named ${manifest.name} cannot have previews: ${previewName}` });
    if (typeof manifest.owner === "string" && manifest.coOwner === manifest.owner) {
      errors.push({ path: "coOwner", message: "must be a different person from owner" });
    }
    if (Array.isArray(manifest.uses)) {
      manifest.uses.forEach((target: unknown, i: number) => {
        if (target === manifest.name) {
          errors.push({ path: `uses[${i}]`, message: "an app cannot list itself in uses" });
        }
      });
    }
    errors.push(...processErrors(manifest), ...envErrors(manifest), ...identityErrors(manifest, settings, errors));
    // An installation whose secrets provider is `none` holds no tier 1 app.
    if (manifest.tier === 1 && settings.tier1 === false && !errors.some((error) => error.path === "tier"))
      errors.push({ path: "tier", message: "1 needs a secrets provider, and this installation's providers.secrets is none: tier 0 only" });
  }
  return errors.map((error) => ({ file, ...error }));
}

/**
 * The identity provider's rules on access (settings.ts ManifestRules). A value the
 * schema already refused at the same place gets no second line, so today's output is unchanged.
 */
function identityErrors(manifest: YamlMapping, rules: ManifestRules, earlier: ManifestProblem[]): ManifestProblem[] {
  const access = manifest.access;
  if (jsonType(access) !== "object") return [];
  const { groups, serviceAccounts } = access as YamlMapping;
  const out: ManifestProblem[] = [];
  const add = (path: string, message: string) => {
    if (!earlier.some((error) => error.path === path || error.path.startsWith(`${path}.`) || error.path.startsWith(`${path}[`))) out.push({ path, message });
  };
  if (Array.isArray(groups) && rules.reservedGroups) {
    groups.forEach((group, i) => {
      if (typeof group === "string" && rules.reservedGroups!.includes(group)) add(`access.groups[${i}]`, `${group} is a group the identity provider reserves`);
    });
  }
  // Groups and service accounts can share a token claim: an ID listed as a group would skip the serviceAccounts review.
  if (Array.isArray(groups) && rules.serviceAccountId) {
    groups.forEach((group, i) => {
      if (typeof group === "string" && rules.serviceAccountId!.test(group))
        add(`access.groups[${i}]`, "is a service account ID of the identity provider: put it in access.serviceAccounts");
    });
  }
  if (serviceAccounts !== undefined && rules.serviceAccountId === null) add("access.serviceAccounts", "the identity provider has no service accounts");
  else if (Array.isArray(serviceAccounts) && rules.serviceAccountId) {
    serviceAccounts.forEach((id, i) => {
      if (typeof id === "string" && !rules.serviceAccountId!.test(id))
        add(`access.serviceAccounts[${i}]`, "is not a service account ID of the identity provider (its ID, not its name or the ID of a key)");
    });
  }
  return out;
}

// Container names the platform uses in an app's pod (generator/generate.ts): a process
// may not take one, so admission can tell the app's containers from the platform's by name.
export const RESERVED_PROCESS_NAMES = new Set([
  "release",
  "secrets",
  "fetch",
  "litestream",
  "backup-check",
  "restore",
  "postgres",
  "redis",
  "rabbitmq",
  "envoy",
]);

function processErrors(manifest: YamlMapping): ManifestProblem[] {
  if (jsonType(manifest.processes) !== "object") return [];
  // The app container is named after the app's kind (web or worker), so a process cannot take it.
  const main = manifest.kind === "worker" ? "worker" : "web";
  return Object.keys(manifest.processes as YamlMapping)
    .filter((name) => RESERVED_PROCESS_NAMES.has(name) || name === main)
    .map((name) => ({
      path: `processes.${name}`,
      message: `${name} is a name the platform uses in the pod${name === main ? " (the app container)" : ""}; choose another process name`,
    }));
}

// What `env` may not say. The platform sets these names itself (generator proxyEnv,
// SERVICES, sqlite), so an app cannot override its proxy or its service URLs.
export const RESERVED_ENV = new Set([
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "NODE_USE_ENV_PROXY",
  "DATABASE_URL",
  "DATABASE_PATH",
  "REDIS_URL",
  "AMQP_URL",
]);
const RESERVED_ENV_PREFIX = /^(OFFMENU_|GOOGLE_|KUBERNETES_|CLOUDSDK_)/;
// A name that says it holds a secret. Matched on the name's words, so S3_FORCE_PATH_STYLE passes and
// ENCRYPTION_KEY, AWS_SECRET_ACCESS_KEY or GITHUB_TOKEN do not.
const SECRET_NAME = /(^|_)(SECRET|SECRETS|PASSWORD|PASSWD|PASS|PWD|TOKEN|TOKENS|PRIVATE|CREDENTIAL|CREDENTIALS|APIKEY|DSN)(_|$)|ACCESS_KEY|API_KEY|_KEY$|^KEY$/;
// A value that looks like key material: a PEM block, a URL with a password, or a long unbroken run of
// token characters (32 or more letters, digits, + / = _, with both a letter and a digit, as hex keys
// and base64 secrets are; host names, which have dots and hyphens, are not).
const SECRET_VALUE: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]+-----/, "a PEM block"],
  [/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i, "a URL with a password"],
  [/(?=[A-Za-z0-9+/=_]*[0-9])(?=[A-Za-z0-9+/=_]*[A-Za-z])[A-Za-z0-9+/=_]{32,}/, "a long unbroken token"],
];

/** True for a variable name that says it holds a secret (env, and offmenu deploy --build-arg). */
export const looksLikeSecretName = (name: string): boolean => SECRET_NAME.test(name);
/** The reason a value looks like a secret, or null. */
export const secretValueReason = (value: string): string | null => SECRET_VALUE.find(([pattern]) => pattern.test(value))?.[1] ?? null;

/** Problems with a manifest's `env`, each { path, message }. */
export function envErrors(manifest: YamlMapping): ManifestProblem[] {
  if (jsonType(manifest.env) !== "object") return [];
  const errors: ManifestProblem[] = [];
  const secrets = new Set(Array.isArray(manifest.secrets) ? manifest.secrets : []);
  for (const [name, value] of Object.entries(manifest.env as YamlMapping)) {
    const path = `env.${name}`;
    if (RESERVED_ENV.has(name) || RESERVED_ENV_PREFIX.test(name)) {
      errors.push({ path, message: `${name} is set by the platform; an app cannot set it` });
    } else if (SECRET_NAME.test(name)) {
      errors.push({
        path,
        message: `${name} looks like the name of a secret; list it in secrets (tier 1) and set its value with offmenu secret set, never in the manifest`,
      });
    } else if (secrets.has(name)) {
      errors.push({ path, message: `${name} is also a secret; a name is either env or a secret` });
    }
    if (typeof value === "string") {
      for (const [pattern, what] of SECRET_VALUE) {
        if (pattern.test(value)) {
          errors.push({ path, message: `the value looks like a secret (${what}); a secret belongs in secrets, never in the manifest` });
          break;
        }
      }
    }
  }
  return errors;
}

/** Reads, parses and checks one file. Returns { manifest, errors }; manifest is null on a parse error. */
export function loadManifest(file: string, options: { settings?: ManifestRules } = {}): LoadedManifest {
  return loadManifestText(file, readFileSync(file, "utf8"), options);
}

/** loadManifest for text already in memory (the manifest repo's checks read files from git). */
export function loadManifestText(file: string, text: string, { settings = loadSettings() }: { settings?: ManifestRules } = {}): LoadedManifest {
  let manifest: YamlMapping;
  try {
    manifest = parseYaml(text);
  } catch (error) {
    if (!(error instanceof YamlError)) {
      throw error;
    }
    return { manifest: null, errors: [{ file, path: "", message: `not valid manifest YAML: ${error.message}` }] };
  }
  return { manifest, errors: validateManifest(manifest, { file, settings }) };
}

/**
 * Returns the manifest with every schema default filled in and keys in schema order, so the
 * generator gets one shape. Throws if the manifest is invalid. Optional fields without a default
 * (coOwner, port, access on a worker) stay absent; the result is itself a valid manifest.
 */
export function normalize(manifest: unknown, options: ValidateOptions = {}): NormalizedManifest {
  const errors = validateManifest(manifest, options);
  if (errors.length) {
    throw new Error(`invalid manifest:\n  ${errors.map(formatError).join("\n  ")}`);
  }
  const out: YamlMapping = {};
  for (const [key, property] of Object.entries(SCHEMA.properties)) {
    if (Object.hasOwn(manifest as YamlMapping, key)) {
      out[key] = structuredClone((manifest as YamlMapping)[key]);
    } else if ("default" in property) {
      out[key] = structuredClone(property.default);
    }
  }
  return out as unknown as NormalizedManifest;
}

/**
 * Checks every app manifest in a folder: each file on its own, then across files (unique names,
 * `uses` targets exist and are web apps). Folders and files other than *.yaml / *.yml are
 * ignored. Returns { apps: [{ file, manifest }], errors }, apps normalized and sorted by file.
 */
export function validateAll(dir: string, { settings = loadSettings() }: { settings?: ManifestRules } = {}): ValidateAllResult {
  const errors: ManifestFileError[] = [];
  const loaded: (ParsedFile & { valid: boolean })[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const file = join(dir, entry);
    if (!statSync(file).isFile()) {
      continue;
    }
    if (entry.endsWith(".yml")) {
      errors.push({ file, path: "", message: "app manifests use the .yaml extension, not .yml" });
      continue;
    }
    if (!entry.endsWith(".yaml")) {
      continue;
    }
    const result = loadManifest(file, { settings });
    errors.push(...result.errors);
    if (result.manifest) {
      loaded.push({ file, manifest: result.manifest, valid: result.errors.length === 0 });
    }
  }

  errors.push(...crossCheck(loaded, dir));
  const failed = new Set(errors.map((error) => error.file));
  const apps = loaded
    .filter((item) => item.valid && !failed.has(item.file))
    .map(({ file, manifest }) => ({ file, manifest: normalize(manifest, { settings }) }));
  return { apps, errors };
}

/**
 * The checks across files: unique names, `uses` targets exist and are web apps. `loaded` is
 * [{ file, manifest }] for every file that parsed; `where` names the folder in messages.
 */
export function crossCheck(loaded: ParsedFile[], where: string): ManifestFileError[] {
  const errors: ManifestFileError[] = [];
  const byName = new Map<string, ParsedFile>();
  for (const item of loaded) {
    const { name } = item.manifest;
    if (typeof name !== "string") {
      continue;
    }
    if (byName.has(name)) {
      errors.push({ file: item.file, path: "name", message: `${name} is already used by ${byName.get(name)!.file}` });
    } else {
      byName.set(name, item);
    }
  }
  for (const { file, manifest } of loaded) {
    if (!Array.isArray(manifest.uses)) {
      continue;
    }
    manifest.uses.forEach((target, i) => {
      if (typeof target !== "string" || target === manifest.name) {
        return;
      }
      const used = byName.get(target);
      if (!used) {
        errors.push({ file, path: `uses[${i}]`, message: `no app named ${target} in ${where}` });
      } else if (used.manifest.kind === "worker") {
        errors.push({ file, path: `uses[${i}]`, message: `${target} is a worker; it has no route to call` });
      }
    });
  }
  return errors;
}

if (process.argv[1]?.endsWith("/validate.ts")) {
  const usage = "Usage: node manifest/validate.ts [--config <platform configuration file>] <apps folder or manifest file>...";
  try {
    const { values, positionals: targets } = parseArgs({ options: { config: { type: "string" } }, allowPositionals: true, strict: true });
    if (!targets.length) throw new Error(usage);
    const settings = loadValidatorSettings({ path: values.config });
    let count = 0;
    const errors: ManifestError[] = [];
    for (const target of targets) {
      if (statSync(target).isDirectory()) {
        const result = validateAll(target, { settings });
        count += result.apps.length;
        errors.push(...result.errors);
      } else {
        const result = loadManifest(target, { settings });
        count += result.errors.length ? 0 : 1;
        errors.push(...result.errors);
      }
    }
    for (const error of errors) {
      console.error(formatError(error));
    }
    if (errors.length) {
      console.error(`${errors.length} error(s).`);
      process.exitCode = 1;
    } else {
      console.log(`${count} manifest(s) valid.`);
    }
  } catch (error) {
    console.error(error.message);
    if (!error.message.startsWith("Usage:")) console.error(usage);
    process.exitCode = 2;
  }
}
