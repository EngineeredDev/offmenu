// reaper/act.ts --previews, the laptop's clean-up of
// previews. Every rule of reaper/previews.ts decide; a dry run unless --apply; a person's login (cloud) or the local
// installation (local profile, through the storage port-forward).
//
//   node reaper/act.ts --apps <manifests folder> --previews [--apply] [--now <ISO time>, dry run only]
//
// It writes tombstones, sets prunedAt, deletes a removed preview's static objects and image, and deletes a tombstone
// once its slot can be taken again (its slot's claim first, only when the claim names it). Before
// judging, it removes stale slot claims by the server's clock and adopts each live record whose slot has no claim
// (infra/scripts/slot-claims.ts); a dry run prints what adoption would do and judges no claim's age (the server's time
// on the gcloud route takes a write). It never publishes: after a tombstone it prints the publish command, as for a
// sleep record, and the next run continues from the records. Exit 0: done (dry run or written). 1: a write failed.
// 2: bad arguments or manifests.
import { parseArgs } from "node:util";

import { siteUrl } from "../generator/records.ts";
import type { PlatformConfig, PreviewRecord } from "../generator/records.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { gcloudFor } from "../infra/scripts/lib.ts";
import type { Gcloud } from "../infra/scripts/lib.ts";
import {
  deleteSlotContent,
  deleteSlotImage,
  localRegistryContainer,
  publishedSlots,
  slotContent,
  slotDigests,
  slotImageExists,
} from "../infra/scripts/preview-cleanup.ts";
import type { ImageRoute } from "../infra/scripts/preview-cleanup.ts";
import { ARCHIVE_PREFIX, deletePreviewRecord, readPreviewRecords, readRecords, writePreviewRecord } from "../infra/scripts/reaper-records.ts";
import { storageGcloudFor, withStorageForward } from "../infra/scripts/storage-local.ts";
import { gcloudStore } from "../infra/scripts/storage-gcloud.ts";
import { adopt, cleanStale, releaseClaim, serverNow, slotContentClear } from "../infra/scripts/slot-claims.ts";
import { publishCommand } from "./lifecycle.ts";
import { actionLine, decide, tombstoneOf } from "./previews.ts";
import { checkNow, loadApps } from "./sources.ts";
import { requireCloudStorage } from "../config/load.ts";

/** The injected parts (the tests pass fakes); in the local profile `gcloud` is the storage route. */
export interface PreviewsActDeps {
  config: PlatformConfig;
  gcloud?: Gcloud;
  image?: ImageRoute;
  now?: number;
  print?: (line: string) => void;
}

/** The publish command for the configuration's profile. */
const publishLine = (config: PlatformConfig) => (config.profile === "local" ? "mise exec -- node cli/offmenu.ts publish" : publishCommand(config));

export async function previewsMain(argv: string[], deps: PreviewsActDeps): Promise<number> {
  const { config, print = console.log } = deps;
  let values: { apps?: string; apply: boolean; now?: string; previews: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { apps: { type: "string" }, previews: { type: "boolean", default: false }, apply: { type: "boolean", default: false }, now: { type: "string" } },
      strict: true,
      allowPositionals: false,
    }) as { values: typeof values });
    if (!values.apps) throw new Error("--apps is required");
    checkNow(values.now);
    if (values.apply && values.now) throw new Error("--apply judges at the real time: drop --now");
  } catch (error) {
    print(`ERROR: ${error.message}\nusage: node reaper/act.ts --apps <manifests folder> --previews [--apply]`);
    return 2;
  }
  let apps;
  try {
    apps = loadApps(values.apps!, { settings: settingsFrom(config) });
  } catch (error) {
    print(`ERROR: ${error.message}`);
    return 2;
  }
  const run = async (gcloud: Gcloud): Promise<number> => {
    const now = values.now ? Date.parse(values.now) : (deps.now ?? Date.now());
    const bucket = config.manifests.bucket;
    let read = await readPreviewRecords(bucket, { gcloud, config });
    const store = gcloudStore(gcloud);
    if (read.claims && values.apply) {
      const existing = read.objects.map((o) => `${o.app}/${o.number}`);
      const stale = await cleanStale(store, bucket, read.claims, existing, await serverNow(store, bucket));
      const adopted = await adopt(store, bucket, read.records, read.created ?? {}, stale.read);
      for (const line of [...stale.lines, ...adopted.lines]) print(line);
      read = await readPreviewRecords(bucket, { gcloud, config });
    } else if (read.claims) {
      // A dry run writes nothing, not even the gcloud route's clock object, so it judges no claim's age.
      for (const line of (await adopt(store, bucket, read.records, read.created ?? {}, read.claims, { dryRun: true })).lines) print(line);
    }
    const archived = await readRecords(bucket, ARCHIVE_PREFIX, { gcloud });
    if (archived.errors.length) {
      print(`ERROR: the archive records could not be read; no preview is judged: ${archived.errors.join("; ")}`);
      return 1;
    }
    const published = await publishedSlots(config, gcloud);
    const image: ImageRoute = deps.image ?? (config.profile === "local" ? { registryContainer: localRegistryContainer(config) } : { gcloud });
    const content = new Set<string>();
    const images = new Set<string>();
    for (const record of Object.values(read.records)) {
      if (record.deletedAt === null || !record.prunedAt) continue;
      const folder = `${record.app}-pv${record.slot}`;
      if (record.kind === "static" && (await slotContent(config, folder, gcloud)).length) content.add(folder);
      if (record.kind === "container" && (await slotImageExists(config, folder, image, slotDigests(Object.values(read.records), folder, config))) !== false)
        images.add(folder);
    }
    const decision = decide(
      {
        records: read.records,
        claims: read.claims?.claims ?? [],
        created: read.created,
        manifests: apps.map((a) => a.manifest),
        archived: archived.records,
        published,
        content,
        images,
        problems: [...read.problems, ...(read.claims?.problems ?? [])],
      },
      now,
    );
    for (const p of decision.problems) print(`reported, not acted on: ${p}`);
    for (const s of decision.previews)
      print(
        `${s.key}: ${s.state}, slot ${s.folder}, ${siteUrl(config, `${s.app}-pr-${s.number}.${config.domain}`)}, updated ${s.updatedAt}` +
          (s.state === "live"
            ? `, expires ${s.expiresAt}`
            : `, ${s.reason}${s.freeFrom ? `, slot free from ${s.freeFrom}` : ", slot free 60 minutes after the publish that removes it"}`),
      );
    if (!decision.actions.length) {
      print("previews: nothing to do");
      return 0;
    }
    for (const a of decision.actions) print(`${values.apply ? "doing" : "would do"}: ${actionLine(a, read.records)}`);
    if (!values.apply) {
      print("dry run: nothing written or deleted (add --apply)");
      return 0;
    }
    let failed = false;
    let tombstones = 0;
    const at = new Date(now).toISOString();
    for (const a of decision.actions) {
      const record = read.records[a.key];
      const generation = read.generations[a.key];
      try {
        if (a.action === "tombstone") {
          await writePreviewRecord(bucket, tombstoneOf(record, a.reason, now), generation, { gcloud, config });
          tombstones += 1;
        } else if (a.action === "pruned") {
          await writePreviewRecord(bucket, { ...record, prunedAt: at } as PreviewRecord, generation, { gcloud, config });
        } else if (a.action === "delete-content" || a.action === "delete-image") {
          // Checked again just before the delete: no claim naming another record,
          // no other record object on the slot.
          const busy = await slotContentClear(store, bucket, record.app, record.slot, record.number, { claims: Boolean(read.claims) });
          if (busy) {
            print(`  ${a.folder}: kept: ${busy}`);
            continue;
          }
          if (a.action === "delete-content") print(`  ${a.folder}: ${await deleteSlotContent(config, a.folder, gcloud)} object(s) deleted`);
          else print(`  ${a.folder}: image ${await deleteSlotImage(config, a.folder, image, slotDigests(Object.values(read.records), a.folder, config))}`);
        } else {
          if (read.claims) await releaseClaim(store, bucket, record.app, record.slot, a.key);
          await deletePreviewRecord(bucket, record.app, record.number, generation, { gcloud });
        }
        print(`done: ${actionLine(a, read.records)}`);
      } catch (error) {
        failed = true;
        print(`ERROR: ${a.key}: ${error.message}`);
      }
    }
    if (tombstones)
      print(
        `next: publish, so Flux removes the preview(s):\n  ${publishLine(config)}\n  then run this again: it deletes the content and, 60 minutes later, the record`,
      );
    return failed ? 1 : 0;
  };
  if (deps.gcloud) return run(deps.gcloud);
  if (config.profile === "local") return withStorageForward(config, (base) => run(storageGcloudFor(config, { base })));
  // The cloud route is Cloud Storage only; on S3, one line before anything runs.
  requireCloudStorage(config, "reaper act --previews");
  return run(gcloudFor(config));
}
