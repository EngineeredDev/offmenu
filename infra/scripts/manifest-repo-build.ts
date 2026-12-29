// Builds the complete content of the manifest repository (manifests.repository of the platform
// configuration), from this repository. Nothing is pushed: the output is a folder a person reviews and
// pushes. This repository has no remote, so the manifest repository must be self-contained: its
// CI runs the files written here and nothing else (no npm install, no checkout of this repo).
//
//   node infra/scripts/manifest-repo-build.ts [--apps <folder>] --out <empty or new folder>   write the tree
//   node infra/scripts/manifest-repo-build.ts [--apps <folder>] --check <folder>              exit 1 unless <folder> equals a fresh build
//   node infra/scripts/manifest-repo-build.ts [--apps <folder>] --list                        print the files only
//
// The tree:
//   apps/*.yaml                     copied from --apps (default: this repository's apps/). Once
//                                   publish on merge is live the manifest repository's apps/ is
//                                   the source of truth: deliver with --apps <checkout of it>/apps
//                                   so the copy is a no-op. Not listed in BUILD.json.
//   platform/<platform path>        the three entry points of the workflows and every module and
//                                   file they import or read, transitively, each once, at its path
//                                   in this repository, so the relative imports hold: the checks
//                                   and merge gate (manifest/run-checks.ts, manifest/gate.ts),
//                                   the publisher (infra/scripts/publish-ci.ts: the generator,
//                                   its platform.json, the validator and its schema), the
//                                   preview step (infra/scripts/previews-ci.ts)
//                                   and the reaper's daily report (reaper/report.ts). Not
//                                   reaper/act.ts: putting an app to sleep is a person's step.
//                                   One folder, so CODEOWNERS protects all platform code at once.
//   platform/granted.json           the apps whose cloud resources Terraform creates
//                                   (sqlite_apps, static_apps, the keys of platform_readers,
//                                   tier1_secrets and, once the
//                                   configuration has the previews group, the slot folders
//                                   preview_static_slots as previewSlots, of the committed
//                                   infra/terraform/main/*.auto.tfvars.json).
//                                   Rebuild after each apply that adds an app.
//   .github/workflows/*.yml, .github/CODEOWNERS, README.md, known-groups.json, github-users.json
//                                   from manifest/repo/, with each {{key}} filled in from the platform
//                                   configuration (manifest/repo-render.ts)
//   BUILD.json                      a sha256 per built file (everything except apps/)
// Deterministic: the same input files give the same bytes (no time, no commit id, sorted keys).
// No build is committed in this repository; a test builds twice and compares the hashes.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { configPath, loadConfig, requireCloudProfile } from "../../config/load.ts";
import { renderRepoFile } from "../../manifest/repo-render.ts";
import { closure } from "./deploy-action-build.ts";
import { entry, REPO } from "./lib.ts";
import { PLATFORM_TFVARS, PREVIEW_TFVARS, readTfvars, SQLITE_TFVARS, STATIC_TFVARS, TIER1_TFVARS } from "./tfvars.ts";
import type { PlatformTfvarsFile, PreviewTfvarsFile, SqliteTfvarsFile, StaticTfvarsFile, Tier1TfvarsFile } from "./tfvars.ts";

/** grantedContent()'s inputs: the parsed Terraform variables files. */
export interface GrantedInputs {
  sqlite?: Pick<SqliteTfvarsFile, "sqlite_apps"> | null;
  statics?: Pick<StaticTfvarsFile, "static_apps"> | null;
  platform?: Pick<PlatformTfvarsFile, "platform_readers"> | null;
  tier1?: Pick<Tier1TfvarsFile, "tier1_secrets"> | null;
  /** Absent (null) in a tree built before preview-apps.ts: then no slot folder is granted. */
  previews?: Pick<PreviewTfvarsFile, "preview_static_slots"> | null;
}

// The checks and gate, the publisher, the preview step, the reaper's daily report.
export const ENTRIES = ["manifest/run-checks.ts", "manifest/gate.ts", "infra/scripts/publish-ci.ts", "infra/scripts/previews-ci.ts", "reaper/report.ts"];
export const PLATFORM_DIR = "platform";
export const PLATFORM_CONFIG_PATH = `${PLATFORM_DIR}/generator/platform.json`;
// publish-ci.ts reads granted.json two folders above itself: platform/ (GRANTED there).
export const GRANTED_PATH = `${PLATFORM_DIR}/granted.json`;
export const REPO_FILES = {
  LICENSE: "LICENSE",
  NOTICE: "NOTICE",
  "README.md": "manifest/repo/README.md",
  "known-groups.json": "manifest/repo/known-groups.json",
  "github-users.json": "manifest/repo/github-users.json",
  ".github/CODEOWNERS": "manifest/repo/CODEOWNERS",
  ".github/workflows/manifest-checks.yml": "manifest/repo/workflows/manifest-checks.yml",
  ".github/workflows/review-relay.yml": "manifest/repo/workflows/review-relay.yml",
  ".github/workflows/manifest-publish.yml": "manifest/repo/workflows/manifest-publish.yml",
  ".github/workflows/reaper-report.yml": "manifest/repo/workflows/reaper-report.yml",
};
const BARE_IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*)["']([^"'.][^"']*)["']/g;

const onlyNodeImports = (source: string, root: string) => {
  for (const match of readFileSync(join(root, source), "utf8").matchAll(BARE_IMPORT)) {
    if (!match[1].startsWith("node:"))
      throw new Error(`${source}: imports ${match[1]}; the manifest repository has no install step, so only node: modules are allowed`);
  }
};

/**
 * Map of tree path -> source path, sorted by tree path. Sources are repo-relative, except apps/
 * files, which are absolute paths in `apps`.
 */
export function treeFiles(root: string = REPO, apps: string = join(root, "apps")): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(apps).sort()) {
    if (entry.endsWith(".yaml") && statSync(join(apps, entry)).isFile()) files[`apps/${entry}`] = resolve(apps, entry);
  }
  for (const source of closure(ENTRIES, root)) {
    if (/\.(mjs|ts)$/.test(source)) onlyNodeImports(source, root);
    files[`${PLATFORM_DIR}/${source}`] = source;
  }
  Object.assign(files, REPO_FILES);
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * platform/granted.json: the apps that have their cloud resources, from Terraform's committed
 * inputs. The publish workflow holds back a new app that is not listed (publish-ci.ts).
 */
export function grantedContent({
  // Each file as tfvars.ts wrote it (null when absent), not checked here.
  sqlite = readTfvars(SQLITE_TFVARS) as SqliteTfvarsFile | null,
  statics = readTfvars(STATIC_TFVARS) as StaticTfvarsFile | null,
  platform = readTfvars(PLATFORM_TFVARS) as PlatformTfvarsFile | null,
  tier1 = readTfvars(TIER1_TFVARS) as Tier1TfvarsFile | null,
  previews = readTfvars(PREVIEW_TFVARS) as PreviewTfvarsFile | null,
}: GrantedInputs = {}): Buffer {
  if (!sqlite || !statics || !platform || !tier1) throw new Error(`${SQLITE_TFVARS}, ${STATIC_TFVARS}, ${PLATFORM_TFVARS} and ${TIER1_TFVARS} must exist`);
  const record = {
    about:
      "Apps whose cloud resources Terraform creates (infra/terraform/main/sqlite-apps.auto.tfvars.json sqlite_apps, static-apps.auto.tfvars.json static_apps, platform-readers.auto.tfvars.json platform_readers, tier1-apps.auto.tfvars.json tier1_secrets). Rebuilt by the platform after each apply.",
    sqliteApps: [...sqlite.sqlite_apps].sort(),
    staticApps: [...statics.static_apps].sort(),
    platformReaders: Object.keys(platform.platform_readers).sort(),
    tier1Secrets: Object.fromEntries(
      Object.entries(tier1.tier1_secrets)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([app, names]) => [app, [...names].sort()]),
    ),
    ...(previews ? { previewSlots: [...previews.preview_static_slots].sort() } : {}),
  };
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
}

const sha256 = (content: Buffer) => createHash("sha256").update(content).digest("hex");

/**
 * Map of tree path -> Buffer, BUILD.json included. `configFile`: the installation's platform
 * configuration. The repository's own files are filled in from it, and its own bytes are the tree's
 * platform/generator/platform.json, so the exported code reads the configuration the tree was built for.
 */
export function buildContent(
  root: string = REPO,
  apps: string = join(root, "apps"),
  grantedIn: Buffer | undefined = undefined,
  configFile: string = configPath(),
): Map<string, Buffer> {
  const config = loadConfig({ path: configFile });
  // The granted slot folders only once the preview grants are applied (the previews group).
  const granted = grantedIn ?? (config.previews ? grantedContent() : grantedContent({ previews: null }));
  requireCloudProfile(config, "manifest-repo-build");
  const content = new Map<string, Buffer>();
  const repoSources = new Set(Object.values(REPO_FILES));
  for (const [to, from] of Object.entries(treeFiles(root, apps))) {
    const bytes = readFileSync(resolve(root, from));
    content.set(to, repoSources.has(from) ? Buffer.from(renderRepoFile(from, bytes.toString("utf8"), config)) : bytes);
  }
  content.set(PLATFORM_CONFIG_PATH, readFileSync(configFile));
  content.set(GRANTED_PATH, granted);
  const record = {
    about:
      "Built by infra/scripts/manifest-repo-build.ts in the offmenu platform repository. Do not edit platform/ or .github/ here. apps/ is this repository's own content and is not listed.",
    files: Object.fromEntries(
      [...content]
        .filter(([path]) => !path.startsWith("apps/"))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([path, bytes]) => [path, sha256(bytes)]),
    ),
  };
  content.set("BUILD.json", Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
  return new Map([...content].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function writeTree(out: string, root: string = REPO, apps: string | undefined = undefined): { target: string; content: Map<string, Buffer> } {
  const target = resolve(out);
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} is not empty`);
  const content = buildContent(root, apps);
  for (const [path, bytes] of content) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), bytes, { mode: 0o644 });
  }
  return { target, content };
}

function listFolder(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFolder(dir, path));
    else out.push(path);
  }
  return out.sort();
}

/** Differences between a folder and a fresh build: [] when they are equal byte for byte. */
export function compareTree(folder: string, root: string = REPO, apps: string | undefined = undefined): string[] {
  const content = buildContent(root, apps);
  const present = new Set(listFolder(resolve(folder)));
  const problems: string[] = [];
  for (const [path, bytes] of content) {
    if (!present.has(path)) problems.push(`missing ${path}`);
    else if (!readFileSync(join(folder, path)).equals(bytes)) problems.push(`differs ${path}`);
    present.delete(path);
  }
  for (const path of present) problems.push(`extra ${path}`);
  return problems;
}

if (process.argv[1]?.endsWith("/infra/scripts/manifest-repo-build.ts")) {
  await entry(() => {
    const { values } = parseArgs({
      options: { out: { type: "string" }, check: { type: "string" }, list: { type: "boolean", default: false }, apps: { type: "string" } },
      strict: true,
    });
    const apps = values.apps ? resolve(values.apps) : undefined;
    if (values.list) {
      for (const [path, bytes] of buildContent(REPO, apps)) console.log(`${String(bytes.length).padStart(7)}  ${path}`);
    } else if (values.check) {
      const problems = compareTree(values.check, REPO, apps);
      for (const problem of problems) console.error(problem);
      if (problems.length) {
        console.error(`${values.check} differs from a fresh build; rebuild it with --out`);
        process.exitCode = 1;
      } else {
        console.log(`${values.check} equals a fresh build`);
      }
    } else if (values.out) {
      const { target, content } = writeTree(values.out, REPO, apps);
      console.log(`wrote ${content.size} files to ${target}`);
    } else {
      throw new Error("usage: node infra/scripts/manifest-repo-build.ts [--apps <folder>] --out <empty folder> | --check <folder> | --list");
    }
  });
}
