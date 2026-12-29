// `offmenu validate` and `offmenu schema`: the manifest validator and the manifest schema as commands.
// Neither needs a cluster, a cloud account or Docker. Both read the platform configuration only for the two values the
// schema holds as tokens (`{domain}` and `{ownerEmailDomain}`).
//
// The field table is made from manifest/schema.json, not copied: the validator reads that
// file, so a table made from it cannot say anything the validator does not. The README keeps the prose around it.
import { statSync } from "node:fs";

import type { PlatformConfig } from "../../config/load.ts";
import { validatorSettings } from "../../manifest/settings.ts";
import { formatError, loadManifest, SCHEMA, validateAll } from "../../manifest/validate.ts";
import type { ManifestError, RootSchema, SchemaObject } from "../../manifest/validate.ts";
import { UsageError } from "./deploy.ts";
import type { Report, SchemaField, SchemaResult, ValidateResult } from "./json.ts";
import { setResult } from "./json.ts";

type Log = (line: string) => void;

// ---------------------------------------------------------------------------------------------
// validate

/** Checks one manifest file, or every manifest in a folder and across them (what validateAll does). Exit 0 when valid, 1 when not. */
export function validateCommand(target: string | undefined, platform: PlatformConfig, log: Log, report: Report): number {
  if (!target) throw new UsageError("validate: give a manifest file or a folder of manifests");
  const stat = statSync(target, { throwIfNoEntry: false });
  if (!stat) throw new UsageError(`validate ${target}: no such file or folder`, { code: "not_found" });
  // The validator applies the installation's tier rule (secrets provider none refuses tier 1).
  const settings = validatorSettings(platform);
  const folder = stat.isDirectory();
  const manifests: ValidateResult["manifests"] = [];
  let errors: ManifestError[];
  if (folder) {
    const result = validateAll(target, { settings });
    errors = result.errors;
    for (const { file, manifest } of result.apps) {
      manifests.push({ name: manifest.name, file, type: manifest.type, kind: manifest.kind, tier: manifest.tier });
    }
  } else {
    const result = loadManifest(target, { settings });
    errors = result.errors;
    if (!errors.length && result.manifest) {
      const m = result.manifest;
      manifests.push({ name: String(m.name), file: target, type: String(m.type), kind: String(m.kind ?? "web"), tier: Number(m.tier) });
    }
  }
  const entries = errors.map((error) => ({ file: error.file ?? target, path: error.path, message: error.message, line: formatError(error) }));
  setResult<ValidateResult>(report, {
    target,
    kind: folder ? "folder" : "file",
    crossChecked: folder,
    valid: errors.length === 0,
    manifests,
    errorCount: errors.length,
  });
  for (const entry of entries) log(entry.line);
  if (errors.length) {
    const line = `${errors.length} error(s).`;
    log(line);
    report.failure = { code: "validation_failed", message: line, details: { errors: entries } };
    return 1;
  }
  log(`${manifests.length} manifest(s) valid.`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// schema

type Json = Record<string, unknown>;

/** The schema with `{domain}` and `{ownerEmailDomain}` filled in, in every string, as the validator's messages are. */
export function schemaFor(platform: Pick<PlatformConfig, "domain" | "manifests">): RootSchema {
  const fill = (value: unknown): unknown => {
    if (typeof value === "string") return value.replaceAll("{domain}", platform.domain).replaceAll("{ownerEmailDomain}", platform.manifests.ownerEmailDomain);
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
    return value;
  };
  return fill(SCHEMA) as RootSchema;
}

const resolveRef = (schema: RootSchema, node: SchemaObject): SchemaObject => {
  const ref = (node as Json).$ref;
  if (typeof ref !== "string") return node;
  const target = schema.$defs[ref.replace("#/$defs/", "")];
  return { ...target, ...node, description: (node.description ?? target?.description) as string };
};

/** What the schema allows for one field, in a few words. */
function allowedOf(schema: RootSchema, field: SchemaObject): string {
  const node = resolveRef(schema, field) as Json;
  const parts: string[] = [];
  if ("not" in node && Object.keys(node.not as object).length === 0) return "reserved: any value is rejected";
  if (Array.isArray(node.enum)) parts.push(`one of ${node.enum.map((v) => JSON.stringify(v)).join(", ")}`);
  else if ("const" in node) parts.push(`exactly ${JSON.stringify(node.const)}`);
  else if (typeof node.type === "string") parts.push(node.type);
  if (typeof node.minimum === "number" || typeof node.maximum === "number") parts.push(`${node.minimum ?? ""} to ${node.maximum ?? ""}`.trim());
  const range = (min: unknown, max: unknown, unit: string) =>
    typeof min === "number" && min > 0
      ? typeof max === "number"
        ? `${min} to ${max} ${unit}`
        : `at least ${min} ${unit}`
      : typeof max === "number"
        ? `up to ${max} ${unit}`
        : null;
  const length = range(node.minLength, node.maxLength, "characters");
  if (length) parts.push(length);
  const items = node.type === "array" ? range(node.minItems, node.maxItems, "items") : null;
  if (items) parts.push(items);
  if (node.type === "object" && node.properties) parts.push(`keys: ${Object.keys(node.properties).join(", ")}`);
  if (node.type === "object" && node.patternProperties && !node.properties) parts.push("keys you choose");
  return parts.join("; ") || "any value";
}

/** One row per top-level field of the manifest, from the schema. */
export function fieldsOf(schema: RootSchema): SchemaField[] {
  const required = new Set((schema as unknown as Json).required as string[]);
  return Object.entries(schema.properties).map(([name, field]) => {
    const node = resolveRef(schema, field);
    return {
      name,
      required: required.has(name),
      default: "default" in node ? (node as Json).default : null,
      allowed: allowedOf(schema, field),
      description: String(node.description ?? ""),
    };
  });
}

const conditionOf = (node: Json): string => {
  const parts: string[] = [];
  for (const [key, value] of Object.entries((node.properties as Record<string, Json> | undefined) ?? {})) {
    if ("const" in value) parts.push(`${key} is ${JSON.stringify(value.const)}`);
  }
  for (const key of (node.required as string[] | undefined) ?? []) if (!parts.some((p) => p.startsWith(`${key} is`))) parts.push(`${key} is set`);
  return parts.join(" and ");
};

/** The descriptions inside a `then` or `else` branch, as "<field>: <text>". */
const branchTexts = (node: Json | undefined, path = ""): string[] => {
  if (!node) return [];
  const out: string[] = [];
  if (typeof node.description === "string") out.push(path ? `${path}: ${node.description}` : node.description);
  for (const [key, value] of Object.entries((node.properties as Record<string, Json> | undefined) ?? {})) out.push(...branchTexts(value, key));
  return out;
};

/** The conditional rules (`allOf` of the schema), one line each: "when <condition>: <what then holds>". */
export function rulesOf(schema: RootSchema): string[] {
  const rules: string[] = [];
  for (const entry of ((schema as unknown as Json).allOf as Json[] | undefined) ?? []) {
    const condition = conditionOf(entry.if as Json);
    const then = branchTexts(entry.then as Json | undefined);
    const otherwise = branchTexts(entry.else as Json | undefined);
    if (then.length) rules.push(`when ${condition}: ${then.join(" ")}`);
    if (otherwise.length) rules.push(`unless ${condition}: ${otherwise.join(" ")}`);
  }
  return rules;
}

const wrap = (text: string, width: number, indent: string): string[] => {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(indent + line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(indent + line);
  return lines;
};

/** The lines of the field table: one block per field, then the conditional rules. */
export function fieldTable(fields: SchemaField[], rules: string[]): string[] {
  const width = Math.max(...fields.map((f) => f.name.length));
  const lines = ["fields of an app manifest (apps/<name>.yaml):", ""];
  for (const f of fields) {
    const fallback = f.default === null ? "" : `, default ${JSON.stringify(f.default)}`;
    lines.push(`${f.name.padEnd(width)}  ${f.required ? "required" : "optional"}${fallback}`);
    lines.push(`${" ".repeat(width)}  allowed: ${f.allowed}`);
    lines.push(...wrap(f.description, 100, `${" ".repeat(width)}  `));
  }
  lines.push("", "rules that join fields:");
  for (const rule of rules) {
    const [first, ...rest] = wrap(rule, 108, "");
    lines.push(`- ${first}`, ...rest.map((l) => `  ${l}`));
  }
  return lines;
}

/** `offmenu schema`: the field table and the JSON Schema (the table or the schema alone with `only`). */
export function schemaCommand(platform: PlatformConfig, configPath: string, only: "table" | "schema" | null, log: Log, report: Report): number {
  const schema = schemaFor(platform);
  const fields = fieldsOf(schema);
  const rules = rulesOf(schema);
  setResult<SchemaResult>(report, {
    config: { path: configPath, domain: platform.domain, ownerEmailDomain: platform.manifests.ownerEmailDomain },
    schema: schema as unknown as Record<string, unknown>,
    fields,
    rules,
  });
  if (only !== "schema") for (const line of fieldTable(fields, rules)) log(line);
  if (only === null) log("");
  if (only !== "table") log(JSON.stringify(schema, null, 2));
  return 0;
}
