// Test-only helper: what a Terraform string expression renders to with the installation's values.
// Values come from infra/terraform/main/installation.auto.tfvars.json, else the default in variables.tf.
import { readFileSync } from "node:fs";

const MAIN = new URL("../terraform/main/", import.meta.url);
const read = (file: string): string => readFileSync(new URL(file, MAIN), "utf8");

export function tfVar(name: string): string {
  const installed = (JSON.parse(read("installation.auto.tfvars.json")) as Record<string, unknown>)[name];
  if (typeof installed === "string") return installed;
  const block = new RegExp(`variable "${name}" \\{[^]*?\\n\\}`).exec(read("variables.tf"));
  const fallback = block && /\n\s+default\s+= "([^"]*)"/.exec(block[0]);
  if (!fallback) throw new Error(`no value for Terraform variable ${name}`);
  return fallback[1]!;
}

/** Substitutes every `${var.<name>}` in `expression`; other interpolations are left as written. */
export function renderTf(expression: string): string {
  return expression.replace(/\$\{var\.(\w+)\}/g, (_, name: string) => tfVar(name));
}

/** The first capture group of `pattern` in a Terraform file of the main root, rendered. */
export function renderedFrom(file: string, pattern: RegExp): string {
  const found = pattern.exec(read(file));
  if (!found?.[1]) throw new Error(`${file}: ${pattern} not found`);
  return renderTf(found[1]);
}
