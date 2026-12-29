// Publish on merge: the manifest repository's workflow .github/workflows/manifest-publish.yml runs
// this file, exported there as platform/infra/scripts/publish-ci.ts, from a checkout of main. It
// does what `offmenu publish` does on a laptop (infra/scripts/publish.ts), with an identity that
// can write only gs://<bucket>/offmenu/ and portal/ and read only gs://<bucket>/releases/, sleep/ and archive/
// (infra/terraform/main/manifest-publish.tf, platform-readers.tf):
//
// 1. Validates every manifest in apps/ (the same validator as the checks).
// 2. Reads the release records from releases/, the sleep records from sleep/
//  and the archive records from archive/ (an
//    archived app loses its Deployment, the one removal published without a person) (JSON API
//    list and media download).
// 3. Lists offmenu/ and decides, per app:
//    - held: a new app whose cloud resources Terraform has not created yet (sqlite backup grant,
//      static folder grant; platform/granted.json, built from the platform's committed Terraform
//      inputs). It is left out and reported; every other app is published.
//    - kept: an app that is live in the bucket but whose manifest is gone from apps/. Removal
//      deletes the app's objects, so it is never done here: the app is generated from its last
//      manifest in git history, so it stays exactly as it is, and the exact manual command that
//      removes it is printed. If that manifest cannot be found, nothing is published.
//    - refused: an app that is already live but now lacks its resources (for example it changed
//      to database: sqlite), invalid manifests or release records, a Deployment that would
//      disappear: nothing is published, the job fails.
// 4. Generates, compares with the bucket (MD5) and uploads only what differs: creates with
//    ifGenerationMatch=0, overwrites and deletes with the generation it listed, so a laptop publish
//    racing this one makes it fail instead of silently mixing the two. Re-running is harmless.
// 5. Writes the portal's app index, portal/apps.json, from
//    the apps it published, when it differs; after the generated objects, so a failure here
//    leaves the apps published.
// 6. Prints what changed, as text and in the job summary.
//
// A folder <app>-pv<k> of offmenu/ is a
// slot folder, by its name alone (no app can have such a name): never live, held, broken or kept, and never a reason
// to refuse. When a manifest sets previews: true or a slot folder is in the bucket, the publisher also reads
// previews/<app>/<n>.json (two levels, tolerant: an odd or unreadable record is reported and left out; only a failed
// listing stops the publish) and the namespace file of each slot folder; it generates the live records whose parent
// may have them, prunes a slot folder no live record generates only by publish-plan.ts slotDecision, writes each slot
// folder's namespace file first and deletes it last (publishOrder), and after the upload sets prunedAt on each
// tombstone whose folder is gone (never fails the publish). With no preview and no slot folder it reads nothing more
// and does exactly what it did before.
//
// Why not `gcloud storage rsync`: it needs storage.buckets.get on the bucket, which a
// managed-folder grant cannot give, and `gcloud storage cp` reads the destination before writing
// (seen with the deploy log). Here every call and the permission it needs is explicit:
// objects.list (all five prefixes), objects.get (releases/, sleep/, archive/), objects.create and objects.delete
// (offmenu/ and portal/; an overwrite needs both).
//
//   node platform/infra/scripts/publish-ci.ts [--apps apps] [--repo .] [--dry-run]
//
// Only node: modules and files the builder exports beside it. The access token comes from
// `gcloud auth print-access-token` after google-github-actions/auth (direct Workload Identity
// Federation, no service account).
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadConfig, requireCloudProfile, requireCloudStorage } from "../../config/load.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import type { ManifestRules } from "../../manifest/settings.ts";
import { formatError, validateAll } from "../../manifest/validate.ts";
import { formatSummary, MARKER, MARKER_TEXT } from "../../generator/cli.ts";
import { checkArchiveRecord, checkSleepRecord, generate, isArchived, outputFiles } from "../../generator/generate.ts";
import {
  effectiveLocal,
  choosePreviews,
  formatPlan,
  GRANTS,
  md5,
  namespaceFileOf,
  NO_PREVIEWS,
  planPublish,
  PORTAL_INDEX,
  PORTAL_PREFIX,
  portalIndex,
  previewObjectName,
  previewOfNamespace,
  prunedTombstones,
  generatedPreviews,
  publishOrder,
  realAppsIn,
  slotFoldersIn,
} from "./publish-plan.ts";
import { checkPreviewRecord, gcpGroup, previewKey, previewObject, PREVIEWS_PREFIX } from "../../generator/records.ts";
import { jsonApiStore, md5Base64 } from "../../providers/storage/gcs.ts";
import { asRevision } from "../../providers/storage/types.ts";
import type { ObjectStore } from "../../providers/storage/types.ts";
import { previewsOn } from "../../generator/slots.ts";
import { readClaims } from "./slot-claims.ts";
import type { ValidateAllResult } from "../../manifest/validate.ts";
import type { ArchiveRecord, PlatformConfig, PreviewRecord, SleepRecord } from "../../generator/records.ts";
import type { GenerateResult } from "../../generator/generate.ts";
import type { Grants, Plan, PortalIndex, PreviewsRead } from "./publish-plan.ts";
import type { ApiFetch } from "../../providers/storage/gcs.ts";

/** storageClient()'s arguments. */
export interface StorageClientOptions {
  token: string;
  bucket?: string;
  fetchImpl?: ApiFetch;
  base?: string;
}

/** One live object from StorageClient.list. */
export interface ListedObject {
  name: string;
  md5_hash: string | null;
  generation: string;
}

/** One live object from StorageClient.listDetailed: with the server's creation time and size. */
export interface DetailedObject {
  name: string;
  generation: string;
  timeCreated: string;
  size: number;
}

/** What storageClient() returns; tests pass their own. */
export interface StorageClient {
  bucket: string;
  list(prefix: string): Promise<ListedObject[]>;
  /**
   * Live objects under prefix with their creation time and size, at most `pages` listing pages of
   * 1,000 objects; `truncated` when more were left. Only the preview step calls it.
   */
  listDetailed?(prefix: string, pages: number): Promise<{ objects: DetailedObject[]; truncated: boolean }>;
  download(name: string, generation: string): Promise<Buffer>;
  upload(name: string, bytes: Buffer, ifGenerationMatch: string, contentType?: string): Promise<void>;
  remove(name: string, ifGenerationMatch: string): Promise<void>;
  /** The store under this view, for the slot claims (infra/scripts/slot-claims.ts). */
  store?: ObjectStore;
}

/** readRecords(): the records that passed `check`, by app, and every problem. */
export interface RecordsRead<T> {
  records: Record<string, T>;
  errors: string[];
}

/** Runs git with an argument list; never throws. */
export type GitRunner = (args: string[]) => { code: number | null; stdout: string; stderr: string };

/** A new app left out of the publish until its cloud resources exist. */
export interface HeldApp {
  name: string;
  what: string;
}

/** publishFromMain()'s arguments. */
export interface PublishFromMainOptions {
  apps?: string;
  repo?: string;
  config?: PlatformConfig;
  granted?: Grants;
  client: StorageClient;
  dryRun?: boolean;
  log?: (line: string) => void;
  git?: GitRunner;
}

/** publishFromMain()'s result. */
export interface PublishReport {
  plan: Plan;
  held: HeldApp[];
  kept: string[];
  summary: string;
  uploaded: boolean;
  index: "unchanged" | "written" | "dry run";
  /** Preview records left out (one line each), and the tombstones that got prunedAt. */
  previewsLeftOut: string[];
  prunedAt: string[];
  /** Set when previews/ could not be listed for lack of a grant and the publish went on without previews. */
  previewsWarning: string | null;
}

/** The warning of a publish that went on without previews/ (no grant before the previews Terraform). */
export const NO_PREVIEW_GRANT =
  "previews/ could not be listed (403: this identity has no grant on it until the previews Terraform, infra/terraform/main/previews.tf, is applied) " +
  "and no preview folder is published: published without previews. Apply the previews Terraform before turning previews on";

// What the platform configuration names, as the loader finds it: the defaults of
// storageClient() and of the removal command; the entry point below passes its own.
const INSTALLATION = loadConfig();
export const BUCKET = INSTALLATION.manifests.bucket;
export const PREFIX = "offmenu";
export const RELEASES_PREFIX = "releases";
export const SLEEP_PREFIX = "sleep";
export const ARCHIVE_PREFIX = "archive";
// platform/ in the manifest repository: the builder writes granted.json there.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const GRANTED = join(ROOT, "granted.json");
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const GENERATION = /^[0-9]{1,20}$/;

/** How the command below names the manifest repository's checkout: its name without the owner. */
export const checkoutPlaceholder = (config: Pick<PlatformConfig, "manifests">): string => `<checkout of ${config.manifests.repository.split("/")[1]}>`;

/** The command a person runs, from the platform repository, to remove apps on purpose. */
export const removalCommand = (checkout: string = checkoutPlaceholder(INSTALLATION)): string =>
  `mise exec -- node infra/scripts/publish.ts --apps ${checkout}/apps --bucket-releases --allow-prune`;

export class PublishRefused extends Error {}

// ---------------------------------------------------------------------------------------------
// Cloud Storage JSON API.

/**
 * The publisher's view of one bucket, over jsonApiStore (providers/storage/gcs.ts). Every error names the call and the
 * object, never the token, and carries the HTTP status.
 */
export function storageClient({ token, bucket = BUCKET, fetchImpl = fetch, base = "https://storage.googleapis.com" }: StorageClientOptions): StorageClient {
  const store = jsonApiStore({ base, token: () => token, fetchImpl });
  return {
    bucket,
    store,
    /** Live objects under prefix: [{ name, md5_hash, generation }]. */
    list: async (prefix) =>
      (await store.list(bucket, prefix, { recursive: true, fields: ["md5", "revision"] })).map((o) => ({
        name: o.key,
        md5_hash: o.md5 === undefined ? null : md5Base64(o.md5),
        generation: String(o.revision),
      })),
    async listDetailed(prefix, pages) {
      const { objects, truncated } = await store.listPages(bucket, prefix, {
        recursive: true,
        fields: ["revision", "created", "size"],
        pageSize: 1000,
        maxPages: pages,
      });
      return {
        objects: objects.map((o) => ({ name: o.key, generation: String(o.revision ?? ""), timeCreated: String(o.created ?? ""), size: Number(o.size ?? NaN) })),
        truncated,
      };
    },
    async download(name, generation) {
      return (await store.get(bucket, name, { revision: asRevision(generation) }))!.body;
    },
    /** ifGenerationMatch "0": only if absent; otherwise only if still that generation. */
    async upload(name, bytes, ifGenerationMatch, contentType = "text/plain; charset=utf-8") {
      const precondition = ifGenerationMatch === "0" ? { ifAbsent: true as const } : { ifRevision: asRevision(ifGenerationMatch) };
      await store.put(bucket, name, bytes, { ...precondition, contentType, cacheControl: "no-store" });
    },
    async remove(name, ifGenerationMatch) {
      await store.delete(bucket, name, { ifRevision: asRevision(ifGenerationMatch) });
    },
  };
}

/**
 * <prefix>/<app>.json records, each read at the listed generation and passed to `check`. Odd names
 * are errors, as in releases.ts. Any problem is an error: publishing without a sleep record
 * would wake that app, without an archive record bring it back without its
 * data, so the publish is refused instead.
 */
export function readRecords(client: StorageClient, prefix: string, what: string): Promise<RecordsRead<unknown>>;
export function readRecords<T>(
  client: StorageClient,
  prefix: string,
  what: string,
  check: (name: string, record: unknown) => asserts record is T,
): Promise<RecordsRead<T>>;
export async function readRecords(
  client: StorageClient,
  prefix: string,
  what: string,
  check: (name: string, record: unknown) => void = () => {},
): Promise<RecordsRead<unknown>> {
  const records: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const { name, generation } of await client.list(`${prefix}/`)) {
    const match = name.slice(prefix.length + 1).match(/^(.+)\.json$/);
    if (!match || !APP.test(match[1]) || !GENERATION.test(generation)) {
      errors.push(`gs://…/${name}: ${what} are named ${prefix}/<app name>.json`);
      continue;
    }
    try {
      const record = JSON.parse((await client.download(name, generation)).toString("utf8"));
      check(match[1], record);
      records[match[1]] = record;
    } catch (error) {
      errors.push(`gs://…/${name}: ${error.message}`);
    }
  }
  return { records, errors };
}

/**
 * Every object under previews/. A valid record lands in `records` at the generation
 * listed; an object named previews/<app>/<n>.json that cannot be read or is not a valid record is in `objects` (with
 * slot null) and `problems`; any other name is a problem only. Throws only when previews/ cannot be listed.
 * With previews on (the configuration's previews group), first the slot claims under preview-slots/,
 * then the records with their creation times (a listing with creation times); with previews off the requests are
 * exactly those of before and preview-slots/ is never read.
 */
export async function readPreviewObjects(
  client: StorageClient,
  config: Pick<PlatformConfig, "registry"> & Partial<Pick<PlatformConfig, "profile" | "previews">>,
): Promise<PreviewsRead> {
  const on = previewsOn(config);
  const out: PreviewsRead = on
    ? { records: {}, generations: {}, objects: [], problems: [], created: {} }
    : { records: {}, generations: {}, objects: [], problems: [] };
  let listed: { name: string; generation: string; created?: string }[];
  if (on) {
    if (!client.store || !client.listDetailed) throw new Error("this storage client cannot read the slot claims");
    out.claims = await readClaims(client.store, client.bucket);
    listed = (await client.listDetailed(`${PREVIEWS_PREFIX}/`, Number.MAX_SAFE_INTEGER)).objects.map((o) => ({
      name: o.name,
      generation: o.generation,
      created: o.timeCreated,
    }));
  } else listed = await client.list(`${PREVIEWS_PREFIX}/`);
  for (const { name, generation, created } of listed) {
    const parsed = previewObjectName(name);
    if (!parsed) {
      out.problems.push(`gs://…/${PREVIEWS_PREFIX}/…: an object not named ${PREVIEWS_PREFIX}/<app>/<number>.json, left out`);
      continue;
    }
    const key = previewKey(parsed.app, parsed.number);
    try {
      if (!GENERATION.test(generation)) throw new Error("no generation in the listing");
      const record: unknown = JSON.parse((await client.download(name, generation)).toString("utf8"));
      checkPreviewRecord(parsed.app, parsed.number, record, config);
      out.records[key] = record;
      out.generations[key] = generation;
      if (on && created) out.created![key] = created;
      out.objects.push({ ...parsed, slot: record.slot });
    } catch (error) {
      out.objects.push({ ...parsed, slot: null });
      out.problems.push(`preview record ${key} left out: ${String(error.message).slice(0, 300)}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// git: the last manifest of an app that was deleted from apps/.

function defaultGit(args: string[]): ReturnType<GitRunner> {
  const result = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** The text of apps/<name>.yaml just before the commit that deleted it, or null. */
export function lastManifest({ repo, name, git = defaultGit }: { repo: string; name: string; git?: GitRunner }): string | null {
  if (!APP.test(name)) return null;
  const path = `apps/${name}.yaml`;
  const log = git(["-C", repo, "log", "-1", "--format=%H", "--diff-filter=D", "HEAD", "--", path]);
  const commit = log.code === 0 ? log.stdout.trim() : "";
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return null;
  const show = git(["-C", repo, "show", `${commit}^:${path}`]);
  return show.code === 0 ? show.stdout : null;
}

// ---------------------------------------------------------------------------------------------
// The publish.

/**
 * Reads granted.json: { sqliteApps: [..], staticApps: [..], platformReaders: [..], tier1Secrets: { <app>: [<NAME>..] } }.
 * tier1Secrets may be absent in a tree built before it: then no tier 1 secret is granted.
 */
export function readGranted(path: string = GRANTED): Grants {
  const granted = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  for (const key of ["sqliteApps", "staticApps", "platformReaders"]) {
    if (!Array.isArray(granted[key]) || !granted[key].every((n) => typeof n === "string" && APP.test(n))) {
      throw new Error(`${path}: ${key} is not a list of app names`);
    }
  }
  // previewSlots is optional; absent, no static preview slot is granted.
  if (Object.hasOwn(granted, "previewSlots")) {
    const slots = granted.previewSlots;
    if (!Array.isArray(slots) || !slots.every((n) => typeof n === "string" && /^[a-z][a-z0-9]*(-[a-z0-9]+)*-pv[1-5]$/.test(n)))
      throw new Error(`${path}: previewSlots is not a list of slot folders <app>-pv<1-5>`);
  }
  granted.tier1Secrets ??= {};
  const t1 = granted.tier1Secrets;
  const ok =
    t1 &&
    typeof t1 === "object" &&
    !Array.isArray(t1) &&
    Object.entries(t1).every(
      ([app, names]) => APP.test(app) && Array.isArray(names) && names.every((n) => typeof n === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(n)),
    );
  if (!ok) throw new Error(`${path}: tier1Secrets is not a map of app names to secret names`);
  return granted as unknown as Grants;
}

function validateFolder(files: Map<string, string>, settings: ManifestRules): ValidateAllResult {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-publish-ci-"));
  try {
    for (const [name, text] of files) writeFileSync(join(dir, `${name}.yaml`), text);
    return validateAll(dir, { settings });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One publish from a checkout of main. Throws PublishRefused (nothing uploaded) or an upload
 * error (part of the changes may be uploaded; running again completes them).
 * Returns { plan, held, kept, uploaded, summary, report }.
 */
export async function publishFromMain({
  apps = "apps",
  repo = ".",
  config = loadConfig(),
  granted = readGranted(),
  client,
  dryRun = false,
  log = console.log,
  git = defaultGit,
}: PublishFromMainOptions): Promise<PublishReport> {
  requireCloudProfile(config, "publish-ci");
  // The CI publisher speaks Cloud Storage's JSON API with a Google token only.
  requireCloudStorage(config, "publish-ci");
  const target = `gs://${client.bucket}/${PREFIX}/`;
  // 1. Every manifest on main, as the checks see it.
  const checked = validateAll(resolve(apps), { settings: settingsFrom(config) });
  if (checked.errors.length) {
    throw new PublishRefused(`invalid manifests on main; nothing published:\n  ${checked.errors.map(formatError).join("\n  ")}`);
  }
  const texts = new Map(checked.apps.map((a) => [a.manifest.name, readFileSync(a.file, "utf8")]));
  const manifests = new Map(checked.apps.map((a) => [a.manifest.name, a.manifest]));

  // 2. Release records, 3. what is live.
  const released = await readRecords(client, RELEASES_PREFIX, "release objects");
  if (released.errors.length) throw new PublishRefused(`release records unreadable; nothing published:\n  ${released.errors.join("\n  ")}`);
  let slept: RecordsRead<SleepRecord>;
  try {
    slept = await readRecords(client, SLEEP_PREFIX, "sleep records", checkSleepRecord);
  } catch (error) {
    throw new PublishRefused(`sleep records unreadable; nothing published (publishing without them would wake sleeping apps): ${error.message}`);
  }
  if (slept.errors.length) throw new PublishRefused(`sleep records unreadable; nothing published:\n  ${slept.errors.join("\n  ")}`);
  let archivedRead: RecordsRead<ArchiveRecord>;
  try {
    archivedRead = await readRecords(client, ARCHIVE_PREFIX, "archive records", checkArchiveRecord);
  } catch (error) {
    throw new PublishRefused(
      `archive records unreadable; nothing published (publishing without them would bring archived apps back without their data): ${error.message}`,
    );
  }
  if (archivedRead.errors.length) throw new PublishRefused(`archive records unreadable; nothing published:\n  ${archivedRead.errors.join("\n  ")}`);
  const archivedNow = Object.keys(archivedRead.records).filter((n) => isArchived(archivedRead.records[n]));
  const remote = await client.list(`${PREFIX}/`);
  const remotePaths = remote.filter((o) => o.name.startsWith(`${PREFIX}/`)).map((o) => o.name.slice(PREFIX.length + 1));
  // Slot folders are not apps (isSlotFolder), and previews/ is read only when previews can matter.
  const live = realAppsIn(remotePaths);
  const slotFolders = slotFoldersIn(remotePaths);
  let previews: PreviewsRead = NO_PREVIEWS;
  let previewsWarning: string | null = null;
  if (slotFolders.size || [...manifests.values()].some((m) => m.previews === true)) {
    try {
      previews = await readPreviewObjects(client, config);
    } catch (error) {
      // Before the previews Terraform this identity has no grant on previews/. With no preview folder published there is
      // nothing a missing record could remove or keep: publish the apps without previews, and say so. Any other
      // failure, or any preview folder, still refuses: publishing without the records would remove every preview.
      if ((error as { status?: number }).status === 403 && slotFolders.size === 0) {
        previewsWarning = NO_PREVIEW_GRANT;
        log(`warning: ${previewsWarning}`);
      } else {
        throw new PublishRefused(
          `preview records could not be listed; nothing published (publishing without them would remove every preview): ${error.message}`,
        );
      }
    }
  }

  // Apps whose cloud resources are missing: held when new, refused when already live.
  const all = [...manifests.values()];
  const missing = new Map<string, string>();
  for (const { without, granted: key, what, script, tf } of GRANTS) {
    for (const name of without(all, granted[key])) missing.set(name, `${what} (${script}.ts, ${tf})`);
  }
  const held = [...missing]
    .filter(([name]) => !live.has(name))
    .map(([name, what]) => ({ name, what }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const broken = [...missing].filter(([name]) => live.has(name));
  if (broken.length) {
    throw new PublishRefused(
      `live app(s) changed to need cloud resources that do not exist yet: ${broken.map(([n, w]) => `${n} needs ${w}`).join("; ")}. ` +
        "Nothing published. A platform admin applies the Terraform plan for it and rebuilds platform/granted.json, or the change is reverted",
    );
  }

  // Apps live in the bucket with no manifest on main: kept as they are, from their last manifest.
  const kept: string[] = [];
  for (const name of [...live].filter((n) => !manifests.has(n)).sort()) {
    const text = lastManifest({ repo, name, git });
    if (text === null) {
      throw new PublishRefused(
        `${name} is live but has no manifest on main and none in this repository's history; nothing published. ` +
          `If removing it is intended, a person runs: ${removalCommand(checkoutPlaceholder(config))}`,
      );
    }
    kept.push(name);
    texts.set(name, text);
  }
  for (const { name } of held) texts.delete(name);

  // The set to generate, validated together (a held app named in another app's `uses` fails here).
  const set = validateFolder(texts, settingsFrom(config));
  if (set.errors.length) {
    throw new PublishRefused(`the apps to publish do not validate together; nothing published:\n  ${set.errors.map(formatError).join("\n  ")}`);
  }
  // The parents are exactly the apps generated from apps/: not a held app (generate() has none of its objects), not
  // one kept from git history.
  const parents = set.apps.map((a) => a.manifest).filter((m) => manifests.has(m.name) && !kept.includes(m.name));
  const chosen = choosePreviews(previews.records, parents, archivedRead.records, config, granted, previews.created, previews.claims?.claims);
  let result: GenerateResult;
  try {
    result = generate(
      set.apps.map((a) => a.manifest),
      config,
      released.records,
      slept.records,
      archivedRead.records,
      chosen.previews,
      chosen.created,
    );
  } catch (error) {
    throw new PublishRefused(`generation failed; nothing published: ${error.message}`);
  }
  const summary = formatSummary(result);
  log(summary);
  const previewsLeftOut = [...previews.problems, ...chosen.leftOut];
  for (const line of previewsLeftOut) log(line);
  const namespaces: Record<string, string | null> = {};
  for (const folder of [...slotFolders].sort()) {
    const file = remote.find((o) => o.name === `${PREFIX}/${namespaceFileOf(folder)}`);
    if (!file) continue;
    try {
      namespaces[folder] = previewOfNamespace((await client.download(file.name, file.generation)).toString("utf8"), config);
    } catch (error) {
      log(`slot folder ${folder}: its namespace file could not be read (${String(error.message).slice(0, 200)}); it is left as it is`);
    }
  }
  const local = new Map([[MARKER, MARKER_TEXT], ...outputFiles(result)]);
  const plan = planPublish({
    local,
    remote,
    prefix: PREFIX,
    allowPrune: false,
    maxPrune: 0,
    archived: archivedNow,
    previews: { records: previews.objects, namespaces },
  });
  log(formatPlan(plan, target));
  for (const { name, what } of held) log(`held: ${name} is new and needs ${what}; it is not published until a platform admin applies it`);
  for (const name of kept)
    log(`kept: ${name} is live but its manifest was removed; it stays as it is. To remove it, a person runs: ${removalCommand(checkoutPlaceholder(config))}`);
  if (plan.refusals.length) throw new PublishRefused(`refusing to publish:\n  ${plan.refusals.join("\n  ")}`);

  const index = portalIndex(
    set.apps.map((a) => a.manifest),
    config,
    slept.records,
  );
  const report: PublishReport = { plan, held, kept, summary, uploaded: false, index: "unchanged", previewsLeftOut, prunedAt: [], previewsWarning };
  if (dryRun) {
    log("dry run: nothing uploaded");
    report.index = "dry run";
    return report;
  }
  if (plan.unchanged) {
    log("nothing to upload: the bucket already matches main");
  } else {
    // 4. Writes first, deletes last; the marker is never deleted (it is always in `local`). A slot folder's
    // namespace file is written first and deleted last (publishOrder).
    const generations = new Map(remote.map((o) => [o.name.slice(PREFIX.length + 1), o.generation]));
    const { writes, deletes } = publishOrder(plan);
    // With the planner's flux/ writes (the list naming kept slot folders).
    const upload = effectiveLocal(local, plan);
    for (const path of writes) {
      const content = upload.get(path);
      await client.upload(`${PREFIX}/${path}`, Buffer.from(content!), plan.added.includes(path) ? "0" : generations.get(path)!);
    }
    for (const path of deletes) await client.remove(`${PREFIX}/${path}`, generations.get(path)!);
    report.uploaded = true;
    log(`published ${new Date().toISOString()} to ${target}`);
  }
  // prunedAt on each tombstone whose folder is gone; never fails the publish.
  report.prunedAt = await markPruned(client, previews, plan, slotFoldersIn(result.files.keys()), log, generatedPreviews(result.summary));
  // 5. The portal's index, after the objects: create-only or at the generation listed.
  report.index = await writeIndex(client, index, log);
  return report;
}

/** Sets prunedAt on each pruned tombstone, generation-matched; a failed write is logged, never thrown. Returns the keys written. */
async function markPruned(
  client: StorageClient,
  previews: PreviewsRead,
  plan: Plan,
  published: Set<string>,
  log: (line: string) => void,
  generatedFor: Map<string, string> = new Map(),
): Promise<string[]> {
  const written: string[] = [];
  const now = new Date().toISOString();
  for (const key of prunedTombstones(previews.records, plan, published, generatedFor)) {
    const record: PreviewRecord = { ...previews.records[key], prunedAt: now };
    try {
      await client.upload(
        previewObject(record.app, record.number),
        Buffer.from(`${JSON.stringify(record, null, 2)}\n`),
        previews.generations[key],
        "application/json",
      );
      written.push(key);
      log(`preview ${key}: pruned; prunedAt ${now}`);
    } catch (error) {
      log(`preview ${key}: prunedAt not written (the next run sets it): ${String(error.message).slice(0, 200)}`);
    }
  }
  return written;
}

/** Writes portal/apps.json when its content differs. Returns "unchanged" or "written". */
export async function writeIndex(client: StorageClient, content: string, log: (line: string) => void = console.log): Promise<"unchanged" | "written"> {
  const listed = (await client.list(`${PORTAL_PREFIX}/`)).find((o) => o.name === PORTAL_INDEX);
  if (listed?.md5_hash === md5(content)) return "unchanged";
  await client.upload(PORTAL_INDEX, Buffer.from(content), listed ? listed.generation : "0", "application/json");
  log(`portal index: wrote gs://${client.bucket}/${PORTAL_INDEX} (${(JSON.parse(content) as PortalIndex).apps.length} apps)`);
  return "written";
}

/** Markdown for $GITHUB_STEP_SUMMARY. App names and paths are validated; nothing else is user text. */
export function stepSummary({
  plan,
  held,
  kept,
  index = null,
  checkout,
  previewsWarning = null,
}: Pick<PublishReport, "plan" | "held" | "kept"> & { index?: string | null; checkout?: string; previewsWarning?: string | null }): string {
  const lines = ["### Manifest publish", ""];
  if (previewsWarning) lines.push(`**Warning:** ${previewsWarning}.`, "");
  if (plan.unchanged) lines.push("The bucket already matched `main`: nothing uploaded.", "");
  const list = (label: string, items: string[]) => lines.push(`- ${label}: ${items.length ? items.join(", ") : "none"}`);
  list("apps added", plan.appsAdded);
  list("apps changed", plan.appsChanged);
  lines.push(`- files: ${plan.added.length} added, ${plan.changed.length} changed, ${plan.removed.length} removed`);
  if (index) lines.push(`- portal index: ${index}`);
  if (held.length) {
    lines.push("", "**Held (new, cloud resources missing; a platform admin applies Terraform, then rebuilds and pushes this repository):**");
    for (const { name, what } of held) lines.push(`- ${name}: needs ${what}`);
  }
  if (kept.length) {
    lines.push("", "**Kept live although the manifest was removed (removal is done by a person):**");
    for (const name of kept) lines.push(`- ${name}`);
    lines.push("", "```sh", removalCommand(checkout), "```");
  }
  // Only when there is a slot folder, so a summary without previews reads as before.
  const previewLines = [
    ...(plan.previewsAdded ?? []).map((f) => `- added: ${f}`),
    ...(plan.previewsChanged ?? []).map((f) => `- changed: ${f}`),
    ...(plan.previewsRemoved ?? []).map((f) => `- removed: ${f}`),
    ...(plan.previewsKept ?? []).map(({ folder }) => `- left as it is: ${folder} (no record of its own; a person removes it after checking)`),
  ];
  if (previewLines.length) lines.push("", "**Previews:**", ...previewLines);
  return `${lines.join("\n")}\n`;
}

/** The access token google-github-actions/auth left for gcloud (the publish and the preview step). */
export function accessToken(config: PlatformConfig): string {
  requireCloudProfile(config, "publish-ci");
  requireCloudStorage(config, "publish-ci");
  const result = spawnSync("gcloud", ["auth", "print-access-token", `--project=${gcpGroup(config, "publish-ci's Google token").project}`, "--quiet"], {
    encoding: "utf8",
  });
  const token = (result.stdout ?? "").trim();
  if (result.status !== 0 || !token) throw new Error("no access token: run after google-github-actions/auth (gcloud auth print-access-token failed)");
  return token;
}

const isMain = () => process.argv[1]?.endsWith("/infra/scripts/publish-ci.ts");

if (isMain()) {
  try {
    const { values } = parseArgs({
      options: {
        apps: { type: "string", default: "apps" },
        repo: { type: "string", default: "." },
        "dry-run": { type: "boolean", default: false },
      },
      strict: true,
    });
    const config = loadConfig();
    requireCloudProfile(config, "publish-ci");
    requireCloudStorage(config, "publish-ci");
    const report = await publishFromMain({
      apps: values.apps,
      repo: values.repo,
      config,
      dryRun: values["dry-run"],
      client: storageClient({ token: accessToken(config), bucket: config.manifests.bucket }),
    });
    for (const { name, what } of report.held)
      console.log(`::warning title=held ${name}::${name} is not published: it needs ${what}, which a platform admin applies`);
    for (const name of report.kept) console.log(`::warning title=kept ${name}::${name} stays live although its manifest was removed; a person removes it`);
    if (report.previewsWarning) console.log(`::warning title=previews::${report.previewsWarning}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, stepSummary({ ...report, checkout: checkoutPlaceholder(config) }));
  } catch (error) {
    console.error(error.message);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### Manifest publish\n\n**Not published.**\n\n\`\`\`text\n${error.message.replaceAll("`", "'")}\n\`\`\`\n`,
      );
    }
    process.exitCode = 1;
  }
}
