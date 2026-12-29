// The app sets for Terraform: one infra/terraform/main/<file>.auto.tfvars.json per kind, derived
// from the manifests and committed, so each change is a reviewed Terraform plan. Each kind runs
// through its own command, which calls main(kind) and documents its file and flags:
// sqlite-apps.ts, static-apps.ts, tier1-apps.ts, platform-readers.ts, preview-apps.ts. github-apps.ts (parked)
// follows the same pattern on its own.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ParseArgsOptionsConfig } from "node:util";

import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import { loadConfig, requireCloudProfile } from "../../config/load.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { formatError, validateAll } from "../../manifest/validate.ts";
import { REPOSITORY_ID } from "./github-apps.ts";
import { APP_NAME as APP, entry, REPO } from "./lib.ts";

/** The kinds, one command each. */
export type Kind = "sqlite" | "static" | "tier1" | "platform-readers" | "previews";
/** A platform read a manifest may declare (`platform.read`). */
export type PlatformRead = NonNullable<NonNullable<NormalizedManifest["platform"]>["read"]>[number];
/** An existing tfvars file, parsed: only its lists are read, each checked before use. */
export type PreviousTfvars = Record<string, unknown> | null;
/** The file sqliteTfvars writes (SQLITE_TFVARS). */
export interface SqliteTfvarsFile {
  sqlite_apps: string[];
  sqlite_backup_folders: string[];
}
/** The file staticTfvars writes (STATIC_TFVARS). */
export interface StaticTfvarsFile {
  static_apps: string[];
  static_folders: string[];
  static_github_apps: Record<string, string>;
}
/** The file tier1Tfvars writes (TIER1_TFVARS). */
export interface Tier1TfvarsFile {
  tier1_bucket_ids: string[];
  tier1_buckets: string[];
  tier1_secret_ids: string[];
  tier1_secrets: Record<string, string[]>;
}
/** The file platformTfvars writes (PLATFORM_TFVARS). */
export interface PlatformTfvarsFile {
  platform_readers: Record<string, PlatformRead[]>;
}
/** The file previewTfvars writes (PREVIEW_TFVARS). */
export interface PreviewTfvarsFile {
  preview_repositories: Record<string, string>;
  preview_static_slots: string[];
}
/** What the plan functions return for one file. */
export interface TfvarsPlan {
  content: string;
  current: string | null;
  upToDate: boolean;
}
/** parseArgs values for a kind's options; strict parsing gives each option the type its descriptor names. */
type Values = { [option: string]: string | boolean | (string | boolean)[] | undefined };
/** One kind: its command, file, content function, flags and how they become the folders read. */
interface KindSpec {
  script: string;
  path: string;
  content: (manifests: NormalizedManifest[], previous: PreviousTfvars, ...extra: string[][]) => string;
  options: ParseArgsOptionsConfig;
  extra?(values: Values): string[][];
  // Each kind's callbacks take the values its own options give, and its folders() and load() agree:
  // one folder (the default load) or, for platform-readers, a list. Method syntax admits both.
  folders?(values: Values): string | string[];
  load?(input: string | string[]): NormalizedManifest[];
  keepsNothing?: boolean;
}

const tfvarsFile = (name: string): string => join(REPO, `infra/terraform/main/${name}.auto.tfvars.json`);
export const SQLITE_TFVARS = tfvarsFile("sqlite-apps");
export const STATIC_TFVARS = tfvarsFile("static-apps");
export const TIER1_TFVARS = tfvarsFile("tier1-apps");
export const PLATFORM_TFVARS = tfvarsFile("platform-readers");
/** Written by preview-apps.ts (previewTfvars). */
export const PREVIEW_TFVARS = tfvarsFile("preview-apps");
export const DEFAULT_APPS = [join(REPO, "apps")];
export const READS: PlatformRead[] = ["apps", "deploys", "visits"];
const PAIR = /^[a-z][a-z0-9]*(-[a-z0-9]+)*\/[A-Z][A-Z0-9_]{0,63}$/;
const TIER1_APP = /^(?=.{2,20}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const SLOT = /^(?=.{5,20}$)[a-z][a-z0-9]*(-[a-z0-9]+)*-pv[1-5]$/;

const byName = <M extends { name: string }>(manifests: M[]): M[] => [...manifests].sort((a, b) => (a.name < b.name ? -1 : 1));
const sorted = (list: string[]): string[] => [...new Set(list)].sort();
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** The list `key` of the existing file, checked: every entry must pass `valid`. */
function kept(previous: PreviousTfvars, key: string, valid: RegExp, what: string): string[] {
  const list = previous?.[key] ?? [];
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string" && valid.test(item))) {
    throw new Error(`${key} in the existing file is not a list of ${what}`);
  }
  return list;
}

/** Pure: sqlite_apps (each gets its backup grant) and sqlite_backup_folders (those plus every folder already listed). */
export function sqliteTfvars(manifests: Pick<NormalizedManifest, "name" | "database">[], previous: PreviousTfvars = null): string {
  const apps = manifests.filter((m) => m.database === "sqlite").map((m) => m.name);
  const folders = kept(previous, "sqlite_backup_folders", APP, "app names");
  return json({ sqlite_apps: sorted(apps), sqlite_backup_folders: sorted([...folders, ...apps]) });
}

/** Pure: static_apps, static_folders (those plus every folder already listed) and static_github_apps. */
export function staticTfvars(manifests: Pick<NormalizedManifest, "name" | "type" | "source">[], previous: PreviousTfvars = null): string {
  const statics = byName(manifests.filter((m) => m.type === "static"));
  const github: Record<string, string> = {};
  for (const m of statics) {
    const id = m.source?.githubRepositoryId;
    if (id === undefined) continue;
    if (typeof id !== "string" || !REPOSITORY_ID.test(id)) throw new Error(`${m.name}: githubRepositoryId ${JSON.stringify(id)} is not a numeric ID`);
    github[m.name] = id;
  }
  const folders = kept(previous, "static_folders", APP, "app names");
  const apps = statics.map((m) => m.name);
  return json({ static_apps: apps, static_folders: sorted([...folders, ...apps]), static_github_apps: github });
}

/** Pure: tier1_secrets, tier1_secret_ids, tier1_buckets, tier1_bucket_ids; ids already listed are kept unless forgotten. */
export function tier1Tfvars(
  manifests: Pick<NormalizedManifest, "name" | "tier" | "secrets" | "bucket">[],
  previous: PreviousTfvars = null,
  forget: string[] = [],
  forgetBuckets: string[] = [],
): string {
  const secrets: Record<string, string[]> = {};
  for (const m of byName(manifests)) {
    if (m.tier === 1 && Array.isArray(m.secrets) && m.secrets.length) secrets[m.name] = [...m.secrets].sort();
  }
  const declared = Object.entries(secrets).flatMap(([app, names]) => names.map((n) => `${app}/${n}`));
  const keptIds = kept(previous, "tier1_secret_ids", PAIR, "<app>/<NAME> pairs");
  for (const id of forget) {
    if (!PAIR.test(id)) throw new Error(`--forget ${id}: not an <app>/<NAME> pair`);
    if (declared.includes(id)) throw new Error(`--forget ${id}: still declared in its manifest; remove it there first`);
    if (!keptIds.includes(id)) throw new Error(`--forget ${id}: not in tier1_secret_ids`);
  }
  const ids = sorted([...keptIds.filter((id) => !forget.includes(id)), ...declared]);
  const buckets = manifests
    .filter((m) => m.tier === 1 && m.bucket === true)
    .map((m) => m.name)
    .sort();
  const keptBuckets = kept(previous, "tier1_bucket_ids", TIER1_APP, "app names");
  for (const app of forgetBuckets) {
    if (!TIER1_APP.test(app)) throw new Error(`--forget-bucket ${app}: not an app name`);
    if (buckets.includes(app)) throw new Error(`--forget-bucket ${app}: still declared in its manifest; remove bucket there first`);
    if (!keptBuckets.includes(app)) throw new Error(`--forget-bucket ${app}: not in tier1_bucket_ids`);
  }
  const bucketIds = sorted([...keptBuckets.filter((app) => !forgetBuckets.includes(app)), ...buckets]);
  return json({ tier1_bucket_ids: bucketIds, tier1_buckets: buckets, tier1_secret_ids: ids, tier1_secrets: secrets });
}

/** Pure: platform_readers, { <app>: reads in a fixed order }. Nothing is kept for removed apps. */
export function platformTfvars(manifests: Pick<NormalizedManifest, "name" | "platform">[]): string {
  const readers: Record<string, PlatformRead[]> = {};
  for (const m of byName(manifests)) {
    if (!m.platform?.read) continue;
    readers[m.name] = READS.filter((r) => m.platform!.read!.includes(r));
  }
  return json({ platform_readers: readers });
}

/**
 * Pure:
 * - preview_static_slots: <app>-pv1 to <app>-pv5 of every static app with previews: true, plus every slot the file
 *   already lists (a slot's folder outlives its parent's previews, like static_folders; its grants stay with it);
 * - preview_repositories: { <app>: "<githubRepositoryId>" } of every such app built on GitHub whose repository is
 *   registered for no other app ("Shared repositories"): the repositories the provider `previews' admits,
 *   each with create on its own app's request folder.
 */
export function previewTfvars(manifests: Pick<NormalizedManifest, "name" | "type" | "source" | "previews">[], previous: PreviousTfvars = null): string {
  const parents = byName(manifests.filter((m) => m.type === "static" && m.previews === true));
  const repositories: Record<string, string> = {};
  for (const m of parents) {
    const id = m.source?.githubRepositoryId;
    if (id === undefined) continue;
    if (typeof id !== "string" || !REPOSITORY_ID.test(id)) throw new Error(`${m.name}: githubRepositoryId ${JSON.stringify(id)} is not a numeric ID`);
    if (manifests.some((other) => other.name !== m.name && other.source?.githubRepositoryId === id)) continue;
    repositories[m.name] = id;
  }
  const slots = kept(previous, "preview_static_slots", SLOT, "slot folders <app>-pv<1-5>");
  const fresh = parents.flatMap((m) => [1, 2, 3, 4, 5].map((k) => `${m.name}-pv${k}`));
  return json({ preview_repositories: repositories, preview_static_slots: sorted([...slots, ...fresh]) });
}

export function readTfvars(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Every manifest in one folder. Throws if any is invalid. */
function loadFolder(folder: string): NormalizedManifest[] {
  const config = loadConfig();
  // The files are the live installation's Terraform input (never from a local configuration).
  requireCloudProfile(config, "tfvars");
  const { apps, errors } = validateAll(folder, { settings: settingsFrom(config) });
  if (errors.length) throw new Error(`invalid manifests; nothing written:\n  ${errors.map(formatError).join("\n  ")}`);
  return apps.map((a) => a.manifest);
}

/** Every valid manifest in the folders (missing folders are skipped). Throws on any error or a repeated name. */
export function loadManifests(folders: string[]): NormalizedManifest[] {
  const manifests: NormalizedManifest[] = [];
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    for (const manifest of loadFolder(folder)) {
      if (manifests.some((m) => m.name === manifest.name)) throw new Error(`${manifest.name} is in more than one --apps folder; nothing written`);
      manifests.push(manifest);
    }
  }
  return manifests;
}

const oneFolder: ParseArgsOptionsConfig = { apps: { type: "string", default: join(REPO, "apps") } };
const KINDS: Record<Kind, KindSpec> = {
  sqlite: { script: "sqlite-apps.ts", path: SQLITE_TFVARS, content: sqliteTfvars, options: oneFolder },
  static: { script: "static-apps.ts", path: STATIC_TFVARS, content: staticTfvars, options: oneFolder },
  tier1: {
    script: "tier1-apps.ts",
    path: TIER1_TFVARS,
    content: tier1Tfvars,
    options: {
      ...oneFolder,
      forget: { type: "string", multiple: true, default: [] },
      "forget-bucket": { type: "string", multiple: true, default: [] },
    },
    extra: (values: { forget: string[]; "forget-bucket": string[] }) => [values.forget, values["forget-bucket"]],
  },
  "platform-readers": {
    script: "platform-readers.ts",
    path: PLATFORM_TFVARS,
    content: platformTfvars,
    options: { apps: { type: "string", multiple: true } },
    folders: (values: { apps?: string[] }) => (values.apps?.length ? values.apps.map((f) => resolve(f)) : DEFAULT_APPS),
    load: loadManifests,
    keepsNothing: true,
  },
  previews: { script: "preview-apps.ts", path: PREVIEW_TFVARS, content: previewTfvars, options: oneFolder },
};

/** Returns { content, current, upToDate } for one kind. Throws if any manifest is invalid. */
function plan(kind: Kind, input: string | string[], path: string = KINDS[kind].path, extra: string[][] = []): TfvarsPlan {
  const { content: make, load = loadFolder, keepsNothing = false } = KINDS[kind];
  const manifests = load(input);
  let current = null;
  try {
    current = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const content = make(manifests, current === null || keepsNothing ? null : JSON.parse(current), ...extra);
  return { content, current, upToDate: content === current };
}

export const planSqlite = (appsDir: string, path?: string): TfvarsPlan => plan("sqlite", appsDir, path);
export const planStatic = (appsDir: string, path?: string): TfvarsPlan => plan("static", appsDir, path);
export const planTier1 = (appsDir: string, path?: string, forget: string[] = [], forgetBuckets: string[] = []): TfvarsPlan =>
  plan("tier1", appsDir, path, [forget, forgetBuckets]);
export const planPlatform = (folders: string[] = DEFAULT_APPS, path?: string): TfvarsPlan => plan("platform-readers", folders, path);
export const planPreviews = (appsDir: string, path?: string): TfvarsPlan => plan("previews", appsDir, path);

/** The command of one kind: checks or writes its file. */
export async function main(kind: Kind): Promise<void> {
  const { script, path, options, extra = () => [], folders = (values: Values) => resolve(values.apps as string) } = KINDS[kind];
  await entry(() => {
    const { values } = parseArgs({ options: { ...options, check: { type: "boolean", default: false } }, strict: true });
    const { content, upToDate } = plan(kind, folders(values), path, extra(values));
    if (values.check) {
      console.log(upToDate ? `${path}: up to date` : `${path}: NOT up to date; run node infra/scripts/${script}`);
      process.exitCode = upToDate ? 0 : 1;
    } else if (upToDate) {
      console.log(`${path}: already up to date`);
    } else {
      writeFileSync(path, content);
      console.log(`wrote ${path}:\n${content.trimEnd()}\nnext: commit it, then node infra/scripts/terraform.ts main plan`);
    }
  });
}
