// The generator's I/O: read and validate manifests, the platform configuration and release
// files, generate, write.
//
// Usage: node generator/cli.ts --apps <dir> [--config <file>] --releases <dir> --out <dir> [--clean]
// Without --config: $OFFMENU_CONFIG, else generator/platform.json (config/load.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig } from "../config/load.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { formatError, validateAll } from "../manifest/validate.ts";
import { generate, outputFiles } from "./generate.ts";
import type { GenerateResult } from "./generate.ts";
import { MARKER, MARKER_TEXT } from "./objects.ts";
import type { PlatformConfig } from "./records.ts";

export { MARKER, MARKER_TEXT };

/** Reads releases/<name>.json files. Other files are errors, so a typo cannot hide a release. */
export function readReleases(dir: string | undefined): { releases: Record<string, unknown>; errors: string[] } {
  const releases: Record<string, unknown> = {};
  const errors: string[] = [];
  if (!dir) {
    return { releases, errors };
  }
  for (const entry of readdirSync(dir).sort()) {
    const file = join(dir, entry);
    if (!statSync(file).isFile()) {
      errors.push(`${file}: not a file`);
      continue;
    }
    const match = entry.match(/^([a-z][a-z0-9]*(-[a-z0-9]+)*)\.json$/);
    if (!match) {
      errors.push(`${file}: release files are named <app name>.json`);
      continue;
    }
    try {
      releases[match[1]] = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      errors.push(`${file}: not valid JSON: ${error.message}`);
    }
  }
  return { releases, errors };
}

function prepareOut(out: string, clean: boolean): void {
  if (!existsSync(out)) {
    mkdirSync(out, { recursive: true });
    return;
  }
  const entries = readdirSync(out);
  if (!entries.length) {
    return;
  }
  if (!clean) {
    throw new Error(`${out} is not empty; pass --clean to replace its contents`);
  }
  if (!entries.includes(MARKER)) {
    throw new Error(`${out} is not empty and was not written by this generator (no ${MARKER}); refusing to clean it`);
  }
  for (const entry of entries) {
    rmSync(join(out, entry), { recursive: true });
  }
}

export function writeFiles(out: string, files: Map<string, string>): void {
  writeFileSync(join(out, MARKER), MARKER_TEXT);
  for (const [path, content] of files) {
    const target = resolve(out, path);
    if (!target.startsWith(`${resolve(out)}/`)) {
      throw new Error(`refusing to write outside ${out}: ${path}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

export function formatSummary({ files, summary }: GenerateResult): string {
  const perDir = new Map<string, number>();
  for (const path of files.keys()) {
    const dir = path.split("/")[0];
    perDir.set(dir, (perDir.get(dir) ?? 0) + 1);
  }
  const lines = [`operator mode: ${summary.operatorMode ? "on" : "off"}`];
  for (const app of summary.apps) {
    lines.push(`${app.name}: ${perDir.get(app.name)} object(s)${app.deployment ? "" : ", NO Deployment"}`);
    for (const note of app.notes) {
      lines.push(`  - ${note}`);
    }
  }
  lines.push(
    `platform: ${perDir.get("platform") ?? 0} object(s)` +
      (summary.local ? "" : `; groups granted on the wildcard resource: ${summary.wildcardGroups.join(", ") || "none"}`),
  );
  for (const name of summary.releasesWithoutManifest) {
    lines.push(`ignored: release for ${name}, which has no manifest`);
  }
  for (const name of summary.sleepWithoutManifest ?? []) {
    lines.push(`ignored: sleep record for ${name}, which has no manifest`);
  }
  for (const name of summary.archiveWithoutManifest ?? []) {
    lines.push(`ignored: archive record for ${name}, which has no manifest`);
  }
  for (const line of summary.previewsIgnored ?? []) lines.push(`ignored: preview record ${line}`);
  lines.push(`${files.size} file(s).`);
  return lines.join("\n");
}

function main(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      apps: { type: "string" },
      config: { type: "string" },
      releases: { type: "string" },
      out: { type: "string" },
      clean: { type: "boolean", default: false },
    },
    strict: true,
  });
  for (const required of ["apps", "releases", "out"] as const) {
    if (!values[required]) {
      console.error("Usage: node generator/cli.ts --apps <dir> [--config <file>] --releases <dir> --out <dir> [--clean]");
      return 2;
    }
  }

  // The loop above returned unless each required option is a non-empty string.
  let config: PlatformConfig;
  try {
    config = loadConfig({ path: values.config });
  } catch (error) {
    console.error(error.message);
    console.error("nothing written.");
    return 1;
  }
  const { apps, errors } = validateAll(values.apps as string, { settings: settingsFrom(config) });
  const released = readReleases(values.releases);
  for (const error of errors) {
    console.error(formatError(error));
  }
  for (const error of released.errors) {
    console.error(error);
  }
  if (errors.length || released.errors.length) {
    console.error(`${errors.length + released.errors.length} error(s); nothing written.`);
    return 1;
  }

  let result: GenerateResult;
  try {
    result = generate(
      apps.map((app) => app.manifest),
      config,
      released.releases,
    );
    prepareOut(values.out!, values.clean);
  } catch (error) {
    console.error(error.message);
    console.error("nothing written.");
    return 1;
  }
  writeFiles(values.out!, outputFiles(result));
  console.log(formatSummary(result));
  return 0;
}

if (process.argv[1]?.endsWith("/generator/cli.ts")) {
  process.exitCode = main(process.argv.slice(2));
}
