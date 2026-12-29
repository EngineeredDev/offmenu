// The preview step. The manifest repository's workflow
// manifest-publish.yml runs it as its job `previews`, on a schedule (previews.stepMinutes of the platform configuration)
// and by hand, before its job `publish`, exported there as platform/infra/scripts/previews-ci.ts. It never publishes:
// the job `publish` of the same run does, after it, whether this step succeeded or not.
//
// One run:
// 1. Reads apps/, the archive records, every preview record (previews/), every closed marker (preview-closed/) and,
//    for each parent with previews: true built on GitHub, its request folder preview-requests/<app>/ (at most
//    PREVIEW.listPages listing pages), and the bodies of the requests (at most PREVIEW.requestBytes each, sizes from
//    the listing).
//    Also the slot claims (preview-slots/), first; removes stale claims by the server's clock and
//    adopts each live record whose slot has no claim (infra/scripts/slot-claims.ts).
// 2. Decides the requests (reaper/previews.ts decideRequests) and, per preview number: checks the site's size and
//    sha256; a new preview claims its slot (create-only), writes its record and confirms the claim, or backs out
//    (slot-claims.ts claimNew); an update goes on only while its record holds the slot (holdForUpdate) and writes its
//    record generation-matched; copies the site into the slot folder <app>-pv<k>/ of the static bucket and writes its
//    pointer, adds a deploy record (source preview) to the parent's folder of the deploy log, writes or deletes the
//    closed marker, and deletes the requests it decided, each at the generation it listed.
// 3. Applies the clean-up rules (reaper/previews.ts decide) to every record: expiry 14 days after the last update,
//    parent removed, archived, previews off, tier or type changed, repository changed or shared, over a limit; prunedAt
//    once a slot folder is gone from offmenu/; deletes a removed preview's static objects, then its slot's claim (only
//    when the claim names it) and its record. A container
//    preview's image is a person's to delete (no registry rights here), so its tombstone stays until then.
// The run summary names only checked fields: app, number, slot, reason, server times.
//
//   node platform/infra/scripts/previews-ci.ts [--apps apps] [--dry-run]
//
// Identity: the publisher's (provider `manifests`, infra/terraform/main/manifest-publish.tf and previews.tf): objects
// on previews/, preview-slots/ (a grant the Terraform must add before previews are turned on),
// preview-closed/, preview-requests/<app>/, the slot folders of the static bucket, create on each preview
// parent's deploy log folder, and read on offmenu/ and archive/. Only node: modules and files the builder exports.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig, requireCloudProfile, requireCloudStorage } from "../../config/load.ts";
import { checkArchiveRecord } from "../../generator/generate.ts";
import { PREVIEW, previewName, previewObject } from "../../generator/records.ts";
import { slotHolders } from "../../generator/slots.ts";
import type { ArchiveRecord, PlatformConfig, PreviewRecord } from "../../generator/records.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { formatError, validateAll } from "../../manifest/validate.ts";
import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import {
  actionLine,
  checkClosedMarker,
  CLOSED_PREFIX,
  decide,
  decideRequests,
  markerObject,
  markerObjectName,
  MAX_SITE_BYTES,
  requestFolder,
  requestObjectName,
  tombstoneOf,
} from "../../reaper/previews.ts";
import type { NumberPlan, RequestListing } from "../../reaper/previews.ts";
import { ARCHIVE_PREFIX, accessToken, PREFIX, readPreviewObjects, readRecords, storageClient } from "./publish-ci.ts";
import type { DetailedObject, StorageClient } from "./publish-ci.ts";
import { slotFoldersIn } from "./publish-plan.ts";
import type { PreviewsRead } from "./publish-plan.ts";
import { adopt, claimNew, cleanStale, holdForUpdate, releaseClaim, serverNow, slotContentClear } from "./slot-claims.ts";

/** runPreviewStep()'s arguments: the three buckets' clients (tests pass fake ones). */
export interface PreviewStepOptions {
  apps?: string;
  config: PlatformConfig;
  /** The manifests bucket. */
  client: StorageClient;
  /** The static bucket (slot folders). */
  statics: StorageClient;
  /** The deploy log bucket. */
  deployLog: StorageClient;
  dryRun?: boolean;
  now?: () => number;
  log?: (line: string) => void;
}

/** What one run did. */
export interface PreviewStepReport {
  /** The summary lines: decisions, writes, clean-up. */
  lines: string[];
  /** Writes or deletes that failed (each also a line); the next run continues from the records. */
  failures: string[];
}

const GENERATION = /^[0-9]{1,20}$/;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const short = (error: unknown) => String((error as Error).message ?? error).slice(0, 200);
const status = (error: unknown) => (error as { status?: number }).status;

async function detailed(client: StorageClient, prefix: string, pages: number): Promise<{ objects: DetailedObject[]; truncated: boolean }> {
  if (!client.listDetailed) throw new Error("this storage client cannot list with creation times");
  return client.listDetailed(prefix, pages);
}

/** Every closed marker, by "<app>/<n>": closedAt (the marker's, or its object's creation time when it cannot be read) and generation. */
async function readMarkers(client: StorageClient, log: (line: string) => void): Promise<Record<string, { closedAt: string; generation: string }>> {
  const markers: Record<string, { closedAt: string; generation: string }> = {};
  const { objects } = await detailed(client, `${CLOSED_PREFIX}/`, Number.MAX_SAFE_INTEGER);
  for (const object of objects) {
    const parsed = markerObjectName(object.name);
    if (!parsed || !GENERATION.test(object.generation)) {
      log(`${CLOSED_PREFIX}/: an object not named ${CLOSED_PREFIX}/<app>/<number>.json, left as it is`);
      continue;
    }
    const key = `${parsed.app}/${parsed.number}`;
    try {
      const marker: unknown = JSON.parse((await client.download(object.name, object.generation)).toString("utf8"));
      checkClosedMarker(marker);
      markers[key] = { closedAt: new Date(Date.parse(marker.closedAt)).toISOString(), generation: object.generation };
    } catch {
      // Closed either way: an unreadable marker counts from when it was written.
      markers[key] = { closedAt: new Date(Date.parse(object.timeCreated)).toISOString(), generation: object.generation };
      log(`closed marker ${key} could not be read; it counts from its creation time`);
    }
  }
  return markers;
}

/** The deployer a preview from GitHub is recorded under: numeric IDs only, no login. */
const githubDeployer = (record: PreviewRecord) => {
  const source = record.meta.source as Extract<PreviewRecord["meta"]["source"], { kind: "github" }>;
  return `github:repository/${source.repositoryId}/pull/${record.number}/run/${source.runId}`;
};

/** Creates `name`, or leaves it when an object of that name exists (a site is named by its digest). */
async function createOnce(client: StorageClient, name: string, bytes: Buffer, contentType: string): Promise<"created" | "exists"> {
  try {
    await client.upload(name, bytes, "0", contentType);
    return "created";
  } catch (error) {
    if (status(error) === 412) return "exists";
    throw error;
  }
}

/** Copies the site into the slot folder and points the slot's pointer at it. */
async function fillSlot(statics: StorageClient, record: PreviewRecord, site: Buffer): Promise<void> {
  const folder = previewName(record.app, record.slot);
  const digest = record.site!.slice("sha256:".length);
  await createOnce(statics, `${folder}/releases/${digest}.tar.gz`, site, "application/gzip");
  const pointer = `${folder}/current.json`;
  const listed = (await statics.list(`${folder}/`)).find((o) => o.name === pointer);
  const source = record.meta.source as Extract<PreviewRecord["meta"]["source"], { kind: "github" }>;
  const content = { digest, deployedAt: record.updatedAt, deployer: githubDeployer(record), revision: source.sha };
  await statics.upload(pointer, Buffer.from(`${JSON.stringify(content, null, 2)}\n`), listed ? listed.generation : "0", "application/json");
}

/** The deploy record of a preview from GitHub (infra/scripts/deploy-log.ts, source preview), create-only. */
async function logDeploy(deployLog: StorageClient, record: PreviewRecord, now: number): Promise<void> {
  const time = new Date(now).toISOString().replace(/\.\d+Z$/, "Z");
  const source = record.meta.source as Extract<PreviewRecord["meta"]["source"], { kind: "github" }>;
  const entry = {
    v: 1,
    app: record.app,
    kind: "static",
    digest: record.site,
    revision: source.sha,
    time,
    deployer: githubDeployer(record),
    source: "preview",
    preview: record.number,
  };
  const name = `${record.app}/${time.replace(/[-:]/g, "")}-${record.site!.slice(7, 19)}.json`;
  await createOnce(deployLog, name, Buffer.from(`${JSON.stringify(entry)}\n`), "application/json");
}

/** Deletes each listed object at its generation; one that is already gone counts as deleted. */
async function removeAll(client: StorageClient, objects: { name: string; generation: string }[]): Promise<void> {
  for (const { name, generation } of objects) {
    try {
      await client.remove(name, generation);
    } catch (error) {
      if (status(error) !== 404) throw error;
    }
  }
}

/** Applies one number's plan, in the order of the header. Returns a line; throws on a failed write. */
async function applyPlan(
  p: NumberPlan & { holder?: string },
  opts: Required<Pick<PreviewStepOptions, "client" | "statics" | "deployLog" | "config">>,
  now: number,
): Promise<string> {
  const { client, statics, deployLog } = opts;
  const what = `${p.app} ${p.number}`;
  let site: Buffer | null = null;
  if (p.copy && p.record) {
    if (p.copy.size > MAX_SITE_BYTES) throw new Error(`${what}: its site is too large`);
    site = await client.download(p.copy.name, p.copy.generation);
    if (site.length !== p.copy.size || `sha256:${sha256(site)}` !== p.copy.site) {
      await removeAll(client, p.decided);
      return `refused: ${what}: its site's sha256 or size is not what the request says (requests deleted)`;
    }
  }
  const record = p.record;
  const store = client.store!;
  if (record && p.created) {
    // The site goes into the slot only once the claim holds.
    const outcome = await claimNew({
      store,
      bucket: client.bucket,
      app: record.app,
      slot: record.slot,
      number: record.number,
      writeRecord: async () => {
        // The generation from the write's own answer: a back-out turns exactly this
        // write into a tombstone, never a later one of another run.
        const written = await store.put(client.bucket, previewObject(record.app, record.number), json(record), {
          ifAbsent: true,
          contentType: "application/json",
          cacheControl: "no-store",
        });
        if (!written) throw new Error(`${previewObject(record.app, record.number)}: the store did not answer the generation it wrote`);
        return written;
      },
    });
    if (!outcome.held)
      return `left for a later run: ${what}: ${outcome.why} (${outcome.code === "deadline" ? "preview_deadline_passed" : "preview_slot_taken"})`;
    if (site) await fillSlot(statics, record, site);
  } else if (record) {
    if (record.deletedAt === null) {
      const hold = await holdForUpdate({ store, bucket: client.bucket, app: record.app, slot: record.slot, number: record.number, holder: p.holder });
      if (typeof hold === "object")
        return `left for a later run: ${what}: slot ${previewName(record.app, record.slot)} is held by ${hold.taken} (preview_slot_taken)`;
    }
    if (site) await fillSlot(statics, record, site);
    await client.upload(previewObject(record.app, record.number), json(record), p.generation, "application/json");
  }
  if (record && site) await logDeploy(deployLog, record, now);
  if (p.marker && "write" in p.marker)
    await client.upload(markerObject(p.app, p.number), json({ v: 1, closedAt: p.marker.write }), p.marker.generation, "application/json");
  if (p.marker && "delete" in p.marker) await removeAll(client, [{ name: markerObject(p.app, p.number), generation: p.marker.delete }]);
  await removeAll(client, p.decided);
  const done = record
    ? record.deletedAt
      ? "removed"
      : `${p.created ? "made" : "updated"} in slot ${previewName(record.app, record.slot)}`
    : "no preview changed";
  return `done: ${what}: ${done}; ${p.decided.length} request(s) deleted`;
}

/** One run of the preview step (see the header). Throws only when it cannot read what it decides from. */
export async function runPreviewStep({
  apps = "apps",
  config,
  client,
  statics,
  deployLog,
  dryRun = false,
  now = Date.now,
  log = console.log,
}: PreviewStepOptions): Promise<PreviewStepReport> {
  requireCloudProfile(config, "previews-ci");
  // The preview step speaks Cloud Storage's JSON API with a Google token only.
  requireCloudStorage(config, "previews-ci");
  // The previews group says the installation's preview grants are applied: without it nothing runs.
  if (config.previews === undefined)
    throw new Error("this installation's configuration has no previews group: its preview grants are not applied; the preview step does nothing");
  const lines: string[] = [];
  const failures: string[] = [];
  const say = (line: string) => {
    lines.push(line);
    log(line);
  };
  const fail = (line: string) => {
    failures.push(line);
    say(`ERROR: ${line}`);
  };
  const checked = validateAll(resolve(apps), { settings: settingsFrom(config) });
  if (checked.errors.length) throw new Error(`invalid manifests; the preview step decides nothing:\n  ${checked.errors.map(formatError).join("\n  ")}`);
  const manifests: NormalizedManifest[] = checked.apps.map((a) => a.manifest);
  const archived = await readRecords<ArchiveRecord>(client, ARCHIVE_PREFIX, "archive records", checkArchiveRecord);
  if (archived.errors.length) throw new Error(`archive records unreadable; the preview step decides nothing:\n  ${archived.errors.join("\n  ")}`);

  // Requests. First the slot claims: stale ones removed by the server's clock, live records
  // without a claim adopted; read again when either wrote.
  if (!client.store) throw new Error("this storage client cannot write slot claims");
  let read = await readPreviewObjects(client, config);
  for (const problem of [...read.problems, ...(read.claims?.problems ?? [])]) say(`reported, not acted on: ${problem}`);
  read = await settleClaims(client, config, read, dryRun, say);
  const markers = await readMarkers(client, say);
  const listings: Record<string, RequestListing[]> = {};
  const truncated: string[] = [];
  const bodies: Record<string, { text: string } | { error: string }> = {};
  for (const m of manifests.filter((p) => p.previews === true && p.source.githubRepositoryId).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const listed = await detailed(client, requestFolder(m.name), PREVIEW.listPages);
    listings[m.name] = listed.objects;
    if (listed.truncated) truncated.push(m.name);
    for (const object of listed.objects) {
      const parsed = requestObjectName(object.name);
      if (parsed?.kind !== "request" || !(object.size <= PREVIEW.requestBytes) || !GENERATION.test(object.generation)) continue;
      try {
        bodies[object.name] = { text: (await client.download(object.name, object.generation)).toString("utf8") };
      } catch (error) {
        bodies[object.name] = { error: short(error) };
      }
    }
  }
  const claims = read.claims?.claims ?? [];
  const requests = decideRequests(
    {
      manifests,
      archived: archived.records,
      records: read.records,
      generations: read.generations,
      claims,
      created: read.created,
      markers,
      listings,
      truncated,
      bodies,
    },
    now(),
  );
  for (const line of requests.lines) say(line);
  if (dryRun) {
    say("dry run: no request applied");
  } else {
    for (const p of requests.numbers) {
      if (!p.decided.length) continue;
      try {
        const holder = slotHolders(p.app, read.records, claims, read.created).get(read.records[p.key]?.slot ?? 0);
        say(await applyPlan({ ...p, holder }, { client, statics, deployLog, config }, now()));
      } catch (error) {
        fail(`${p.app} ${p.number}: ${short(error)} (the requests stay; the next run tries again)`);
      }
    }
    try {
      await removeAll(client, requests.deletes);
      for (const d of requests.deletes) say(`deleted: ${d.why}`);
    } catch (error) {
      fail(`deleting objects of the request folders: ${short(error)}`);
    }
  }

  // Clean-up, from the records as they are now.
  const after = dryRun ? read : await readPreviewObjects(client, config);
  const published = slotFoldersIn((await client.list(`${PREFIX}/`)).map((o) => o.name.slice(PREFIX.length + 1)));
  const content = new Set<string>();
  const slotObjects = new Map<string, { name: string; generation: string }[]>();
  for (const r of Object.values(after.records)) {
    if (r.deletedAt === null || !r.prunedAt || r.kind !== "static") continue;
    const folder = previewName(r.app, r.slot);
    const objects = (await statics.list(`${folder}/`)).filter((o) => o.name.startsWith(`${folder}/`));
    slotObjects.set(folder, objects);
    if (objects.length) content.add(folder);
  }
  const decision = decide(
    {
      records: after.records,
      claims: after.claims?.claims ?? [],
      created: after.created,
      manifests,
      archived: archived.records,
      published,
      content,
      images: null,
      problems: [],
    },
    now(),
  );
  for (const a of decision.actions) {
    const line = actionLine(a, after.records);
    if (dryRun) {
      say(`would do: ${line}`);
      continue;
    }
    const record = after.records[a.key];
    const generation = after.generations[a.key];
    try {
      if (a.action === "tombstone")
        await client.upload(previewObject(record.app, record.number), json(tombstoneOf(record, a.reason, now())), generation, "application/json");
      else if (a.action === "pruned")
        await client.upload(
          previewObject(record.app, record.number),
          json({ ...record, prunedAt: new Date(now()).toISOString() }),
          generation,
          "application/json",
        );
      else if (a.action === "delete-content") {
        // Checked again just before the delete.
        const busy = await slotContentClear(client.store!, client.bucket, record.app, record.slot, record.number, { claims: true });
        if (busy) {
          say(`kept: ${line}: ${busy}`);
          continue;
        }
        await removeAll(statics, slotObjects.get(a.folder) ?? []);
      } else if (a.action === "delete-record") {
        // The slot's claim goes first, and only when it names this record (release by the body).
        await releaseClaim(client.store!, client.bucket, record.app, record.slot, a.key);
        await client.remove(previewObject(record.app, record.number), generation);
      } else continue;
      say(`done: ${line}`);
    } catch (error) {
      fail(`${line}: ${short(error)}`);
    }
  }
  if (!requests.lines.length && !decision.actions.length) say("previews: nothing to do");
  return { lines, failures };
}

/**
 * Stale clean-up and adoption before any decision; in a dry run, what they would do.
 * Returns the records and claims as they are afterwards.
 */
async function settleClaims(
  client: StorageClient,
  config: PlatformConfig,
  read: PreviewsRead,
  dryRun: boolean,
  say: (line: string) => void,
): Promise<PreviewsRead> {
  const store = client.store!;
  let current = read;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const stale = await cleanStale(
      store,
      client.bucket,
      current.claims ?? { claims: [], clocks: [], problems: [] },
      current.objects.map((o) => `${o.app}/${o.number}`),
      await serverNow(store, client.bucket),
      {
        dryRun,
      },
    );
    const adopted = await adopt(store, client.bucket, current.records, current.created ?? {}, stale.read, { dryRun });
    for (const line of [...stale.lines, ...adopted.lines]) say(line);
    const wrote = !dryRun && (stale.lines.some((l) => l.startsWith("removed ")) || adopted.adopted.length > 0);
    if (!wrote && !adopted.refused) return { ...current, claims: stale.read };
    current = await readPreviewObjects(client, config);
  }
  return current;
}

/** Markdown for $GITHUB_STEP_SUMMARY: the lines, which hold only checked fields. */
export function previewSummary(report: PreviewStepReport): string {
  return `### Previews\n\n${report.lines.map((l) => `- ${l.replaceAll("`", "'")}`).join("\n")}\n`;
}

if (process.argv[1]?.endsWith("/infra/scripts/previews-ci.ts")) {
  try {
    const { values } = parseArgs({ options: { apps: { type: "string", default: "apps" }, "dry-run": { type: "boolean", default: false } }, strict: true });
    const config = loadConfig();
    requireCloudProfile(config, "previews-ci");
    requireCloudStorage(config, "previews-ci");
    // Scheduled runs happen only on the default branch, and the provider admits only manifests.branch.
    if (process.env.GITHUB_REF !== `refs/heads/${config.manifests.branch}`)
      throw new Error(
        `the preview step runs on refs/heads/${config.manifests.branch} only (GITHUB_REF is ${JSON.stringify(process.env.GITHUB_REF ?? "")}); make it the repository's default branch`,
      );
    const token = accessToken(config);
    const report = await runPreviewStep({
      apps: values.apps,
      config,
      dryRun: values["dry-run"],
      client: storageClient({ token, bucket: config.manifests.bucket }),
      statics: storageClient({ token, bucket: config.static.bucket }),
      deployLog: storageClient({ token, bucket: config.deployLog.bucket }),
    });
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, previewSummary(report));
    if (report.failures.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Previews\n\n**Not run.**\n\n\`\`\`text\n${error.message.replaceAll("`", "'")}\n\`\`\`\n`);
    process.exitCode = 1;
  }
}
