// Publish: generate every app's objects and sync them to the bucket Flux reads. It
// stands in for "merge to the manifest repo" until there is a remote and CI.
//
//   node infra/scripts/publish.ts --apps <dir> (--releases <dir> | --bucket-releases) [--dry-run]
//        [--allow-prune] [--max-prune <n>] [--allow-empty] [--allow-layout-change]
//        [--config <platform configuration>] [--bucket <manifests bucket>] [--prefix offmenu]
//
// --config defaults to the platform configuration the loader finds;
// --bucket defaults to its manifests.bucket.
//
// --bucket-releases reads the release records from gs://<bucket>/releases/;
// --releases <dir> reads <app>.json files from a folder (tests). The
// module also exports publish(), which cli/offmenu.ts calls; this file's CLI is a thin wrapper.
//
// 1. Validates the manifests and release records and runs the generator into a fresh temporary
//    folder (the same code as generator/cli.ts).
// 2. Lists what is in gs://<bucket>/<prefix>/ now and compares it file by file (MD5).
// 3. Refuses, and uploads nothing, when generation fails, when the output holds no app (unless
//    --allow-empty), when an app would disappear or lose its Deployment (unless --allow-prune),
//    or when more than --max-prune apps (default 1) would disappear. Flux prunes whatever leaves
//    the bucket, so a removal here is a deletion in the cluster.
// 4. Mirrors the folder to the bucket with `gcloud storage rsync --recursive
//    --delete-unmatched-destination-objects --checksums-only`, project passed explicitly, gcloud
//    configuration untouched. --dry-run does everything except this step.
// 5. Prints what changed and the time of the upload, to measure how long Flux takes.
// 6. Writes the portal's app index gs://<bucket>/portal/apps.json
//  when it differs, after the generated objects (not in a dry run).
//
// The preview records (`previews`, read by
// the caller with reaper-records.ts readPreviewRecords) that may run are generated beside the apps; a slot folder
// <app>-pv<k> in the bucket that no live record generates is pruned or left as it is (publish-plan.ts slotDecision).
// When the plan adds or removes a slot folder, or leaves one as it is, step 4 is three steps, so a preview folder's
// namespace file is written first and deleted last: each added slot folder's namespace file is copied first; rsync
// runs with --exclude for the namespace files of pruned slot folders and for every slot folder left as it is (gcloud
// lists neither side with an excluded path, so --delete-unmatched-destination-objects cannot delete one); the pruned
// namespace files are removed last. Then each tombstone whose folder is gone gets prunedAt (never fails the publish).
// Without slot folders step 4 is the one rsync, exactly as before.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig, requireCloudProfile } from "../../config/load.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { formatError, validateAll } from "../../manifest/validate.ts";
import { formatSummary, MARKER, readReleases, writeFiles } from "../../generator/cli.ts";
import { FLUX_INDEX_FILE } from "../../generator/flux.ts";
import { generate, isArchived, outputFiles } from "../../generator/generate.ts";
import { entry } from "./lib.ts";
import { storageGcloudFor } from "./storage-local.ts";
import { gcloudStore, storeOf } from "./storage-gcloud.ts";
import { md5Base64 } from "../../providers/storage/gcs.ts";
import { planSync, runSync } from "../../providers/storage/sync.ts";
import { BucketMissing, StoreError } from "../../providers/storage/types.ts";
import type { ObjectStore } from "../../providers/storage/types.ts";
import {
  effectiveLocal,
  choosePreviews,
  formatPlan,
  GRANTS,
  isSlotFolder,
  md5,
  namespaceFileOf,
  NO_PREVIEWS,
  planPublish,
  PORTAL_INDEX,
  portalIndex,
  previewOfNamespace,
  prunedTombstones,
  generatedPreviews,
  slotFoldersIn,
} from "./publish-plan.ts";
import { readReleases as readBucketReleases } from "./releases.ts";
import { ARCHIVE_PREFIX, readPreviewRecords, readRecords, readSleepRecords, writePreviewRecord } from "./reaper-records.ts";
import { PLATFORM_TFVARS, PREVIEW_TFVARS, readTfvars, SQLITE_TFVARS, STATIC_TFVARS, TIER1_TFVARS } from "./tfvars.ts";
import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import type { ArchiveRecord, PlatformConfig, PreviewRecord, SleepRecord } from "../../generator/records.ts";
import type { GenerateResult } from "../../generator/generate.ts";
import type { Gcloud } from "./lib.ts";
import type { Grants, KeptFolder, Plan, PortalIndex, PreviewsRead, PreviewState, Tier1Grants } from "./publish-plan.ts";
import type { GcloudObject } from "./releases.ts";
import type { PlatformTfvarsFile, SqliteTfvarsFile, StaticTfvarsFile, Tier1TfvarsFile } from "./tfvars.ts";

/** Where a publish stopped: "generate" and "refused" upload nothing. */
export type PublishStage = "generate" | "refused" | "upload";

/** publish()'s arguments. */
export interface PublishOptions {
  apps: string;
  releases: Record<string, unknown>;
  sleeping?: Record<string, SleepRecord>;
  archived?: Record<string, ArchiveRecord>;
  /** The platform configuration, or the file that holds it; leaving it out is the one the loader finds. */
  config?: string | PlatformConfig;
  /** Leaving it out is the configuration's manifests.bucket. */
  bucket?: string;
  prefix?: string;
  dryRun?: boolean;
  allowPrune?: boolean;
  maxPrune?: number;
  allowEmpty?: boolean;
  /** publish-plan.ts PlanOptions.allowLayoutChange. */
  allowLayoutChange?: boolean;
  log?: (line: string) => void;
  gcloud?: Gcloud;
  /**
   * The local profile's only way to storage: the base URL of a `kubectl port-forward` to its
   * S3 server, `http://127.0.0.1:<port>` (storage-local.ts withStorageForward). Required for a local configuration,
   * refused for a cloud one; with a local configuration `gcloud` is refused, so no caller can hand a real one in.
   */
  storageBase?: string;
  sqliteGrants?: string[];
  staticGrants?: string[];
  platformGrants?: string[];
  tier1Grants?: Tier1Grants;
  /** What the caller read under previews/ (reaper-records.ts readPreviewRecords); leaving it out is no preview. */
  previews?: PreviewsRead;
  /** The slot folders granted for static previews (cloud profile); tests pass their own. */
  previewGrants?: string[];
}

/** What a publish did with previews. */
export interface PublishPreviews {
  /** The slot folders generated. */
  generated: string[];
  /** One line per live record left out (publish-plan.ts choosePreviews) or unreadable. */
  leftOut: string[];
  /** Slot folders left as they are. */
  kept: KeptFolder[];
  /** Slot folders pruned. */
  pruned: string[];
  /** The tombstones that got prunedAt ("<app>/<n>"). */
  prunedAt: string[];
}

/** publish()'s result; `index` is absent in a dry run. */
export interface PublishResult {
  plan: Plan;
  uploaded: boolean;
  publishedAt: string | null;
  summary: string;
  files: Map<string, string>;
  index?: "unchanged" | "written";
  previews: PublishPreviews;
}

export const DEFAULT_PREFIX = "offmenu";
const BUCKET = /^offmenu-[a-z0-9-]{1,55}$/;
const PREFIX = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LOOPBACK_BASE = /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/;
// The pure planning half lives in publish-plan.ts (shared with publish-ci.ts); re-exported here
// for existing callers.
export { formatPlan, md5, planPublish, platformWithoutGrant, sqliteWithoutGrant, staticWithoutGrant, tier1WithoutGrant } from "./publish-plan.ts";

const USAGE =
  "Usage: publish.ts --apps <dir> (--releases <dir> | --bucket-releases) [--dry-run] [--allow-prune] " +
  "[--max-prune <n>] [--allow-empty] [--allow-layout-change] [--config <file>] [--bucket <name>] [--prefix <name>]";

async function listRemote(bucket: string, prefix: string, gcloud: Gcloud): Promise<{ exists: boolean; objects: GcloudObject[] }> {
  try {
    const listed = await gcloudStore(gcloud).list(bucket, `${prefix}/`, { recursive: true, fields: ["md5"] });
    return { exists: true, objects: listed.map((o) => ({ name: o.key, md5_hash: o.md5 === undefined ? undefined : md5Base64(o.md5) })) };
  } catch (error) {
    if (error instanceof BucketMissing) return { exists: false, objects: [] };
    if (error instanceof StoreError) throw new Error(`listing gs://${bucket}/${prefix}/ failed: ${error.detail.trim()}`, { cause: error });
    throw error;
  }
}

/** A publish that did not complete. `uploaded`: false (nothing was sent) or "partial". */
export class PublishError extends Error {
  declare stage: PublishStage | undefined;
  declare uploaded: boolean | "partial";
  declare plan: Plan | null;
  constructor(message: string, { stage, uploaded = false, plan = null }: { stage?: PublishStage; uploaded?: boolean | "partial"; plan?: Plan | null } = {}) {
    super(message);
    this.stage = stage;
    this.uploaded = uploaded;
    this.plan = plan;
  }
}

function generateInto(
  out: string,
  {
    apps,
    releases,
    config,
    sleeping = {},
    archived = {},
    previews = NO_PREVIEWS,
    previewGrants = [],
  }: {
    apps: string;
    releases: Record<string, unknown>;
    config: PlatformConfig;
    sleeping?: Record<string, SleepRecord>;
    archived?: Record<string, ArchiveRecord>;
    previews?: PreviewsRead;
    previewGrants?: string[];
  },
): { local: Map<string, string>; summary: string; result: GenerateResult; manifests: NormalizedManifest[]; leftOut: string[] } {
  const { apps: loaded, errors } = validateAll(apps, { settings: settingsFrom(config) });
  const problems = errors.map(formatError);
  if (problems.length) {
    throw new Error(`${problems.join("\n")}\n${problems.length} error(s); nothing generated`);
  }
  const chosen = choosePreviews(
    previews.records,
    loaded.map((app) => app.manifest),
    archived,
    config,
    { previewSlots: previewGrants },
    previews.created,
    previews.claims?.claims,
  );
  const result = generate(
    loaded.map((app) => app.manifest),
    config,
    releases,
    sleeping,
    archived,
    chosen.previews,
    chosen.created,
  );
  mkdirSync(out);
  writeFiles(out, outputFiles(result));
  const local = new Map([[MARKER, readFileSync(join(out, MARKER), "utf8")]]);
  for (const [path, content] of outputFiles(result)) local.set(path, content);
  return { local, summary: formatSummary(result), result, manifests: loaded.map((app) => app.manifest), leftOut: [...previews.problems, ...chosen.leftOut] };
}

/**
 * What each slot folder's namespace file in the bucket says (publish-plan.ts PreviewState). A file
 * that cannot be read is left out of the map, so its folder is left as it is and reported, never pruned on a guess.
 */
async function readSlotNamespaces(
  bucket: string,
  prefix: string,
  paths: string[],
  config: PlatformConfig,
  gcloud: Gcloud,
  log: (line: string) => void,
): Promise<Record<string, string | null>> {
  const namespaces: Record<string, string | null> = {};
  const store = gcloudStore(gcloud);
  for (const folder of [...slotFoldersIn(paths)].sort()) {
    const file = namespaceFileOf(folder);
    if (!paths.includes(file)) continue;
    let read;
    try {
      read = await store.get(bucket, `${prefix}/${file}`);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      log(`warning: slot folder ${folder}: its namespace file could not be read: ${error.detail.trim().split("\n").pop()}`);
      continue;
    }
    if (read) namespaces[folder] = previewOfNamespace(read.body.toString("utf8"), config);
    else log(`warning: slot folder ${folder}: its namespace file could not be read: not found`);
  }
  return namespaces;
}

/**
 * Writes portal/apps.json when its content differs from the bucket's. Returns
 * "unchanged" or "written". Project editors (the laptop) may write the whole bucket.
 */
async function writeIndex({
  bucket,
  content,
  gcloud,
  log,
}: {
  bucket: string;
  content: string;
  gcloud: Gcloud;
  log: (line: string) => void;
}): Promise<"unchanged" | "written"> {
  // With S3 the runner carries the store, and the index is compared by the store's MD5.
  const store = storeOf(gcloud);
  if (store) {
    const head = await store.head(bucket, PORTAL_INDEX, { fields: ["md5"] });
    if (head?.md5 !== undefined && md5Base64(head.md5) === md5(content)) return "unchanged";
    await store.put(bucket, PORTAL_INDEX, Buffer.from(content), { contentType: "application/json", cacheControl: "no-store" });
    log(`portal index: wrote ${store.url(bucket, PORTAL_INDEX)} (${(JSON.parse(content) as PortalIndex).apps.length} apps)`);
    return "written";
  }
  const url = `gs://${bucket}/${PORTAL_INDEX}`;
  const listed = await gcloud(["storage", "objects", "list", url, "--format=json(name,md5_hash)"], { allowFailure: true });
  if (listed.code !== 0 && !/matched no objects|No URLs matched|not found: 404/i.test(listed.stderr)) {
    throw new Error(`listing ${url} failed: ${listed.stderr.trim()}`);
  }
  const current = listed.code === 0 ? (JSON.parse(listed.stdout || "[]") as GcloudObject[]).find((o) => o.name === PORTAL_INDEX) : undefined;
  if (current?.md5_hash === md5(content)) return "unchanged";
  // A failure throws the runner's own message, as the gcloud call did.
  await gcloudStore(gcloud, { timeout: 120_000 }).put(bucket, PORTAL_INDEX, Buffer.from(content), {
    contentType: "application/json",
    cacheControl: "no-store",
  });
  log(`portal index: wrote ${url} (${(JSON.parse(content) as PortalIndex).apps.length} apps)`);
  return "written";
}

/**
 * Generates every app from `apps` (a manifest folder) and `releases` ({ <app>: record }) and
 * mirrors the output to gs://<bucket>/<prefix>/. With dryRun, everything except the upload.
 * Throws PublishError (stage "generate", "refused" or "upload") and uploads nothing unless the
 * stage is "upload". Returns { plan, uploaded, publishedAt, summary, files }.
 */
export async function publish({
  apps,
  releases,
  // { <app>: sleep record } from gs://<bucket>/sleep/ (reaper-records.ts). Leaving it out
  // generates every app awake, so a sleeping app wakes: callers that publish to the live bucket
  // read and pass the records.
  sleeping = {},
  // { <app>: archive record } from gs://<bucket>/archive/ (reaper-records.ts). Leaving it
  // out brings an archived app back without its data: callers that publish to the live bucket read
  // and pass the records.
  archived = {},
  config: configOrFile,
  bucket: bucketOrDefault,
  prefix = DEFAULT_PREFIX,
  dryRun = false,
  allowPrune = false,
  maxPrune = 1,
  allowEmpty = false,
  allowLayoutChange = false,
  log = console.log,
  gcloud: gcloudOrDefault,
  storageBase,
  // Each file is read as tfvars.ts wrote it (or null when absent), not checked here.
  // The apps with a backup grant in Terraform's input; tests pass their own.
  sqliteGrants = (readTfvars(SQLITE_TFVARS) as SqliteTfvarsFile | null)?.sqlite_apps ?? [],
  // The static apps with a folder grant in Terraform's input; tests pass their own.
  staticGrants = (readTfvars(STATIC_TFVARS) as StaticTfvarsFile | null)?.static_apps ?? [],
  // The apps with platform read grants in Terraform's input; tests pass their own.
  platformGrants = Object.keys((readTfvars(PLATFORM_TFVARS) as PlatformTfvarsFile | null)?.platform_readers ?? {}),
  // The tier 1 secrets with their secret and grant in Terraform's input; tests pass their own.
  tier1Grants = (readTfvars(TIER1_TFVARS) as Tier1TfvarsFile | null)?.tier1_secrets ?? {},
  previews = NO_PREVIEWS,
  // The slot folders granted for static previews, from the previews Terraform input (absent: none).
  previewGrants = ((readTfvars(PREVIEW_TFVARS) as { preview_static_slots?: unknown } | null)?.preview_static_slots as string[] | undefined) ?? [],
}: PublishOptions): Promise<PublishResult> {
  const config = typeof configOrFile === "string" ? loadConfig({ path: configOrFile }) : (configOrFile ?? loadConfig());
  const local = config.profile === "local";
  let gcloud: Gcloud;
  try {
    if (!local) {
      requireCloudProfile(config, "publish");
      if (storageBase !== undefined) throw new Error("publish: storageBase is for the local profile; the cloud profile publishes with gcloud");
      // The runner's project is the configuration's, like the bucket: one run, one configuration.
      gcloud = gcloudOrDefault ?? storageGcloudFor(config);
    } else {
      // The local profile reaches only its S3 server, through a loopback port-forward, with no gcloud.
      if (gcloudOrDefault) throw new Error("publish: a local configuration publishes only through the local storage route, not through a gcloud runner");
      if (storageBase === undefined || !LOOPBACK_BASE.test(storageBase))
        throw new Error("publish: a local configuration publishes only through a port-forward to its S3 server (storageBase http://127.0.0.1:<port>)");
      gcloud = storageGcloudFor(config, { base: storageBase });
    }
  } catch (error) {
    throw new PublishError(error.message, { stage: "generate" });
  }
  const bucket = bucketOrDefault ?? config.manifests.bucket;
  if (!BUCKET.test(bucket)) throw new PublishError(`bucket must be a offmenu bucket (${BUCKET})`, { stage: "generate" });
  if (!PREFIX.test(prefix)) throw new PublishError(`prefix must match ${PREFIX}`, { stage: "generate" });
  const target = `gs://${bucket}/${prefix}/`;
  const work = mkdtempSync(join(tmpdir(), "offmenu-publish-"));
  try {
    const out = join(work, "out");
    let generated: ReturnType<typeof generateInto>;
    try {
      generated = generateInto(out, { apps: resolve(apps), releases, config, sleeping, archived, previews, previewGrants });
    } catch (error) {
      throw new PublishError(error.message, { stage: "generate" });
    }
    log(generated.summary);
    for (const line of generated.leftOut) log(line);
    const grants: Grants = { sqliteApps: sqliteGrants, staticApps: staticGrants, platformReaders: platformGrants, tier1Secrets: tier1Grants };
    // The local profile has no Terraform and no grants: every check below is a check on Terraform's input, so none applies.
    for (const { without, granted, script, refusal, readme, until } of local ? [] : GRANTS) {
      const ungranted = without(generated.manifests, grants[granted]);
      if (ungranted.length) {
        throw new PublishError(
          `${refusal}: ${ungranted.join(", ")}. Run node infra/scripts/${script}.ts, ` +
            `commit infra/terraform/main/${script}.auto.tfvars.json, and have the Terraform plan applied first ` +
            `(${readme}); until then ${until}`,
          { stage: "refused" },
        );
      }
    }

    const remote = await listRemote(bucket, prefix, gcloud);
    if (!remote.exists) {
      if (!dryRun) throw new PublishError(`bucket ${bucket} does not exist; apply infra/terraform/main first`, { stage: "refused" });
      log(`note: bucket ${bucket} does not exist yet; comparing against an empty bucket`);
    }
    const archivedNow = Object.keys(archived).filter((n) => isArchived(archived[n]));
    const remotePaths = remote.objects.filter((o) => o.name.startsWith(`${prefix}/`)).map((o) => o.name.slice(prefix.length + 1));
    const state: PreviewState = {
      records: previews.objects,
      namespaces: await readSlotNamespaces(bucket, prefix, remotePaths, config, gcloud, log),
    };
    const plan = planPublish({
      local: generated.local,
      remote: remote.objects,
      prefix,
      allowPrune,
      maxPrune,
      allowEmpty,
      allowLayoutChange,
      archived: archivedNow,
      previews: state,
    });
    log(formatPlan(plan, target));
    if (plan.refusals.length) {
      throw new PublishError(`refusing to publish:\n  ${plan.refusals.join("\n  ")}`, { stage: "refused", plan });
    }
    const files = generated.result.files;
    const previewReport: PublishPreviews = {
      generated: [...slotFoldersIn(files.keys())].sort(),
      leftOut: generated.leftOut,
      kept: plan.previewsKept,
      pruned: plan.previewsRemoved,
      prunedAt: [],
    };
    if (dryRun) {
      log("dry run: nothing uploaded");
      return { plan, uploaded: false, publishedAt: null, summary: generated.summary, files, previews: previewReport };
    }
    const markPruned = async () => {
      previewReport.prunedAt = await markTombstonesPruned(
        bucket,
        previews,
        plan,
        new Set(previewReport.generated),
        config,
        gcloud,
        log,
        generatedPreviews(generated.result.summary),
      );
    };
    const index = portalIndex(generated.manifests, config, sleeping);
    const indexStep = async () => {
      try {
        return await writeIndex({ bucket, content: index, gcloud, log });
      } catch (error) {
        throw new PublishError(`the generated objects are published, but the portal index was not written; run the publish again: ${error.message}`, {
          stage: "upload",
          uploaded: true,
          plan,
        });
      }
    };
    if (plan.unchanged) {
      log("nothing to upload");
      await markPruned();
      return { plan, uploaded: false, publishedAt: null, summary: generated.summary, files, index: await indexStep(), previews: previewReport };
    }
    const destination = target.replace(/\/$/, "");
    const { first, exclude, last } = slotSteps(plan);
    const store = storeOf(gcloud);
    // The planner's flux/ writes (the list naming kept slot folders), in the folder rsync reads too.
    const upload = effectiveLocal(generated.local, plan);
    for (const [path, text] of Object.entries(plan.fluxWrites ?? {})) {
      mkdirSync(dirname(join(out, path)), { recursive: true });
      writeFileSync(join(out, path), text);
    }
    try {
      if (store) await mirrorToStore(store, bucket, prefix, upload, { first, exclude, last }, log);
      else {
        for (const file of first) await gcloud(["storage", "cp", join(out, file), `${destination}/${file}`], { timeout: 120_000 });
        const synced = await gcloud(
          [
            "storage",
            "rsync",
            out,
            destination,
            "--recursive",
            "--delete-unmatched-destination-objects",
            "--checksums-only",
            ...(exclude ? [`--exclude=${exclude}`] : []),
          ],
          {
            inherit: true,
            timeout: 600_000,
          },
        );
        // gcloud prints its own progress (inherit); a test's runner returns the same summary instead.
        if (local && synced.stderr.trim()) log(synced.stderr.trim());
        for (const file of last) await gcloud(["storage", "rm", `${destination}/${file}`], { timeout: 120_000 });
      }
    } catch (error) {
      throw new PublishError(`upload to ${target} failed part-way or entirely; run the publish again: ${error.message}`, {
        stage: "upload",
        uploaded: "partial",
        plan,
      });
    }
    const publishedAt = new Date().toISOString();
    log(`published ${publishedAt} to ${target}`);
    await markPruned();
    return { plan, uploaded: true, publishedAt, summary: generated.summary, files, index: await indexStep(), previews: previewReport };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Python regular expression special characters, escaped for gcloud's --exclude. */
const pythonRegex = (text: string) => text.replace(/[.^$*+?()[\]{}|\\]/g, "\\$&");

/**
 * The laptop's steps for slot folders. `first`: the namespace files of added slot folders, copied
 * before the rsync; `last`: those of pruned slot folders, removed after it; `exclude`: one --exclude pattern for
 * both (and for every slot folder left as it is), or null when the plan touches no slot folder (the rsync of
 * before). gcloud matches each pattern with Python's re.match against the path relative to the folder synced, on
 * the source and the destination listing alike, and splits a list on commas, so the pattern is one alternation with
 * no comma (app names hold none).
 */
/**
 * The same mirror on an ObjectStore, in the same order: slotSteps' first files, then the folder
 * mirrored by MD5 (providers/storage/sync.ts: a new object create-only, a changed one at the revision listed, removals
 * last, the `exclude` patterns on neither side), then slotSteps' last files deleted.
 */
async function mirrorToStore(
  store: ObjectStore,
  bucket: string,
  prefix: string,
  files: Map<string, string>,
  { first, exclude, last }: { first: string[]; exclude: string | null; last: string[] },
  log: (line: string) => void,
): Promise<void> {
  const contentType = "text/plain; charset=utf-8";
  for (const file of first) await store.put(bucket, `${prefix}/${file}`, Buffer.from(files.get(file)!), { contentType, cacheControl: "no-store" });
  const listed = await store.list(bucket, `${prefix}/`, { recursive: true, fields: ["md5", "revision"] });
  const plan = planSync(files, listed, { prefix, exclude: exclude ? exclude.split(",") : [] });
  const revisions = new Map(listed.map((o) => [o.key.slice(prefix.length + 1), o.revision]));
  await runSync(store, bucket, prefix, files, plan, { revisions, contentType });
  for (const file of last) await store.delete(bucket, `${prefix}/${file}`);
  log(
    `mirrored to ${store.url(bucket, `${prefix}/`)}: ${plan.added.length} added, ${plan.changed.length} changed, ${plan.removed.length} removed, ${plan.unchanged} unchanged`,
  );
}

export function slotSteps(plan: Pick<Plan, "added" | "removed" | "previewsRemoved" | "previewsKept" | "fluxKept"> & { changed?: string[] }): {
  first: string[];
  exclude: string | null;
  last: string[];
} {
  // A folder half written or half deleted may have no namespace file: only the ones the plan writes or removes.
  // Every slot namespace file the plan adds goes first: a new folder's, and one regenerated after a stopped upload.
  const first = plan.added.filter((file) => {
    const dir = file.split("/")[0];
    return isSlotFolder(dir) && file === namespaceFileOf(dir);
  });
  const last = plan.previewsRemoved.map(namespaceFileOf).filter((file) => plan.removed.includes(file));
  // flux/kustomization.yaml is written before and deleted after every other file
  // (publish-plan.ts publishOrder), so a listing in the middle makes the index's build fail instead of pruning.
  if (plan.added.includes(FLUX_INDEX_FILE) || plan.changed?.includes(FLUX_INDEX_FILE)) first.push(FLUX_INDEX_FILE);
  if (plan.removed.includes(FLUX_INDEX_FILE)) last.push(FLUX_INDEX_FILE);
  // A kept slot folder's Kustomization file is left as it is, like the folder.
  const patterns = [
    ...last.map((file) => `${pythonRegex(file)}$`),
    ...plan.previewsKept.map(({ folder }) => `${pythonRegex(folder)}/.*`),
    ...(plan.fluxKept ?? []).map((file) => `${pythonRegex(file)}$`),
  ];
  return { first, exclude: patterns.length ? patterns.join("|") : null, last };
}

/**
 * Sets prunedAt on each tombstone whose folder is gone after a publish that
 * succeeded, generation-matched. A failed write is logged and never fails the publish: the next run of the reaper or
 * the preview step sets it. Returns the keys written.
 */
async function markTombstonesPruned(
  bucket: string,
  previews: PreviewsRead,
  plan: Plan,
  published: Set<string>,
  config: PlatformConfig,
  gcloud: Gcloud,
  log: (line: string) => void,
  generatedFor: Map<string, string> = new Map(),
): Promise<string[]> {
  const written: string[] = [];
  const now = new Date().toISOString();
  for (const key of prunedTombstones(previews.records, plan, published, generatedFor)) {
    const record: PreviewRecord = { ...previews.records[key], prunedAt: now };
    try {
      await writePreviewRecord(bucket, record, previews.generations[key], { gcloud, config });
      written.push(key);
      log(`preview ${key}: pruned; prunedAt ${now}`);
    } catch (error) {
      log(`warning: preview ${key}: prunedAt not written (the next run of the reaper sets it): ${error.message}`);
    }
  }
  return written;
}

async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      apps: { type: "string" },
      releases: { type: "string" },
      "bucket-releases": { type: "boolean", default: false },
      config: { type: "string" },
      bucket: { type: "string" },
      prefix: { type: "string", default: DEFAULT_PREFIX },
      "dry-run": { type: "boolean", default: false },
      "allow-prune": { type: "boolean", default: false },
      "max-prune": { type: "string", default: "1" },
      "allow-empty": { type: "boolean", default: false },
      "allow-layout-change": { type: "boolean", default: false },
    },
    strict: true,
  });
  if (!values.apps || Boolean(values.releases) === values["bucket-releases"]) throw new Error(USAGE);
  const config = loadConfig({ path: values.config && resolve(values.config) });
  requireCloudProfile(config, "publish");
  const bucket = values.bucket ?? config.manifests.bucket;
  const gcloud = storageGcloudFor(config);
  if (!BUCKET.test(bucket)) throw new Error(`--bucket must be a offmenu bucket (${BUCKET})`);
  if (!/^\d+$/.test(values["max-prune"])) throw new Error("--max-prune must be a whole number");

  let releases: Record<string, unknown>;
  if (values["bucket-releases"]) {
    const read = await readBucketReleases(bucket, { gcloud });
    if (read.errors.length) throw new Error(`${read.errors.join("\n")}\nnothing generated`);
    releases = read.releases;
    console.log(`releases: ${Object.keys(releases).length} record(s) from gs://${bucket}/releases/`);
  } else {
    const read = readReleases(resolve(values.releases!));
    if (read.errors.length) throw new Error(`${read.errors.join("\n")}\n${read.errors.length} error(s); nothing generated`);
    releases = read.releases;
  }
  // Sleep records exist only in the bucket, whichever way the releases were read.
  const slept = await readSleepRecords(bucket, { gcloud });
  if (slept.errors.length) throw new Error(`${slept.errors.join("\n")}\nnothing generated`);
  console.log(`sleep records: ${Object.keys(slept.records).length} from gs://${bucket}/sleep/`);
  const archivedRead = await readRecords(bucket, ARCHIVE_PREFIX, { gcloud });
  if (archivedRead.errors.length) throw new Error(`${archivedRead.errors.join("\n")}\nnothing generated`);
  console.log(`archive records: ${Object.keys(archivedRead.records).length} from gs://${bucket}/${ARCHIVE_PREFIX}/`);
  // Tolerant; only a failed listing stops the publish.
  const previews = await readPreviewRecords(bucket, { gcloud, config });
  console.log(`preview records: ${Object.keys(previews.records).length} from gs://${bucket}/previews/`);
  await publish({
    apps: values.apps,
    releases,
    sleeping: slept.records,
    archived: archivedRead.records,
    previews,
    config,
    gcloud,
    bucket,
    prefix: values.prefix,
    dryRun: values["dry-run"],
    allowPrune: values["allow-prune"],
    maxPrune: Number(values["max-prune"]),
    allowEmpty: values["allow-empty"],
    allowLayoutChange: values["allow-layout-change"],
  });
}

if (process.argv[1]?.endsWith("/infra/scripts/publish.ts")) await entry(() => main(process.argv.slice(2)));
