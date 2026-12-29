// Builds the publishable tree of the deploy action from this repository. Nothing is
// published: the output is a folder, to be pushed to the action's own repository by a person
// once the user decides where it lives.
//
//   node infra/scripts/deploy-action-build.ts --out <empty folder>   write the tree
//   node infra/scripts/deploy-action-build.ts --list                 print the files only
//
// The tree is a subset of this repository at the same relative paths: deploy-action/src/*.ts and
// every module they import, transitively (cli/lib, generator, manifest, infra/scripts), plus the
// files those modules read through `new URL(..., import.meta.url)` (generator/platform.json,
// manifest/schema.json). action.yml and README.md go to the root. So the action runs the very
// code `offmenu deploy` runs on a laptop, from one platform commit: the contract checks, the smoke
// test, the static Dockerfile, the static base digest and the request format cannot drift apart,
// because they are not copies kept in step by hand but the same files, taken at build time.
// BUILD.json records the platform commit and a sha256 per file.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig, requireCloudProfile } from "../../config/load.ts";
import { REPO, run } from "./lib.ts";

/** BUILD.json of the action tree. */
export interface ActionBuild {
  platformCommit: string | null;
  platformFilesDirty: boolean;
  files: Record<string, string>;
}

export const ENTRIES = ["deploy-action/src/ci-deploy.ts", "deploy-action/src/inputs.ts"];
export const ROOT_FILES = { "action.yml": "deploy-action/action.yml", "README.md": "deploy-action/README.md", LICENSE: "LICENSE", NOTICE: "NOTICE" };
export const EXTRA = ["deploy-action/examples/container.yml", "deploy-action/examples/static.yml"];

const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
const URL_READ = /new URL\(\s*["'](\.{1,2}\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
// `import type ... from` and `export type ... from` are erased by Node's type stripping: never loaded, never exported.
const TYPE_ONLY = /^\s*(?:import|export)\s+type\s+(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+)\s*from\s*["'][^"']+["'];?/gm;

/** Relative module and data references of one file, as repo-relative paths. */
export function references(file: string, text: string): string[] {
  const out: string[] = [];
  const code = text.replace(TYPE_ONLY, "");
  for (const pattern of [IMPORT, URL_READ]) {
    for (const match of code.matchAll(pattern)) out.push(normalize(join(dirname(file), match[1])));
  }
  return out;
}

/** Every repo-relative file the entries need, sorted. Throws on a reference outside the repo. */
export function closure(entries: string[] = ENTRIES, root: string = REPO): string[] {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    if (file.startsWith("..") || !existsSync(join(root, file))) throw new Error(`${file}: referenced, but not a file in the repository`);
    seen.add(file);
    if (/\.(mjs|ts)$/.test(file)) queue.push(...references(file, readFileSync(join(root, file), "utf8")));
  }
  return [...seen].sort();
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Writes the tree into `out`. `root`: the repository it is built from; the action carries its generator/platform.json, which must be a cloud configuration. */
export async function buildTree(out: string, root: string = REPO): Promise<{ target: string; files: string[]; build: ActionBuild }> {
  requireCloudProfile(loadConfig({ path: join(root, "generator/platform.json") }), "deploy-action-build");
  const target = resolve(out);
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} is not empty`);
  const files: Record<string, string> = { ...ROOT_FILES };
  for (const file of [...closure(ENTRIES, root), ...EXTRA]) files[file] = file;
  const record: Record<string, string> = {};
  for (const [to, from] of Object.entries(files)) {
    mkdirSync(dirname(join(target, to)), { recursive: true });
    copyFileSync(join(root, from), join(target, to));
    record[to] = sha256(join(target, to));
  }
  const head = await run("git", ["-C", root, "rev-parse", "HEAD"], { allowFailure: true });
  const dirty = (
    await run("git", ["--no-optional-locks", "-C", root, "status", "--porcelain", "--", ...new Set(Object.values(files))], { allowFailure: true })
  ).stdout.trim();
  const build: ActionBuild = { platformCommit: head.stdout.trim() || null, platformFilesDirty: dirty !== "", files: record };
  writeFileSync(join(target, "BUILD.json"), `${JSON.stringify(build, null, 2)}\n`);
  return { target, files: Object.keys(files).sort(), build };
}

if (process.argv[1]?.endsWith("/infra/scripts/deploy-action-build.ts")) {
  try {
    const { values } = parseArgs({ options: { out: { type: "string" }, list: { type: "boolean", default: false } }, strict: true });
    if (values.list) {
      for (const file of closure()) console.log(file);
    } else if (values.out) {
      const { target, files, build } = await buildTree(values.out);
      console.log(
        `wrote ${files.length} files + BUILD.json to ${target} (platform ${build.platformCommit?.slice(0, 7)}${build.platformFilesDirty ? ", uncommitted changes" : ""})`,
      );
      for (const file of files) console.log(`  ${relative(target, join(target, file))}`);
    } else {
      throw new Error("usage: node infra/scripts/deploy-action-build.ts --out <empty folder> | --list");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
