// CI release requests and their promotion. Nothing writes a request until the GitHub pool exists and an
// admin made the grants.
//
//   GitHub workflow (deploy-action)            trusted promoter (an administrator)
//   ─────────────────────────────              ─────────────────────────────────────────
//   push  <inbox>/<app>@sha256:…                               (its inbox, the registry provider's ciInbox; write only there:
//                                                               Artifact Registry <host>/<project>/offmenu-ci-<app>/<app>)
//   write gs://<manifests>/ci/<app>/<time>-<digest12>.json   (create-only; nothing else in the bucket)
//                                              node infra/scripts/ci-releases.ts promote [--app <app>] [--dry-run]
//                                                checks the newest request, the manifest and the digest
//                                                copies the digest to <registry>/<app> (same digest)
//                                                writes releases/<app>.json + a release-log copy
//                                              mise exec -- node cli/offmenu.ts publish --wait
//
// A GitHub repository can therefore change nothing the cluster reads: not offmenu/, not
// releases/, not the shared registry. The same module is shipped inside the deploy action (it
// builds requests with makeCiRequest and checks them with checkCiRequest), so the action and the
// promoter cannot disagree on the format.
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig, requireCloudStorage } from "../../config/load.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { checkRelease } from "../../generator/generate.ts";
import { gcpGroup } from "../../generator/records.ts";
import type { PlatformConfig, ReleaseRecord } from "../../generator/records.ts";
import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import { RegistryError, registryProvider, withRegistryDefaults } from "../../providers/registry/index.ts";
import type { RegistryTools } from "../../providers/registry/index.ts";
import { personDockerConfig } from "../../providers/registry/oci.ts";
import { gcloudFor, REPO } from "./lib.ts";
import type { Gcloud } from "./lib.ts";
/** source of a CI request: a GitHub run, by identifiers only (SOURCE_FIELDS). */
export interface CiSource {
  kind: "github";
  repositoryId: string;
  sha: string;
  ref: string;
  runId: string;
  runAttempt: string;
  actorId: string;
  eventName: string;
  workflow: string;
}
/** A CI release request, as checkCiRequest admits it (REQUEST_FIELDS). */
export interface CiRequest {
  app: string;
  image: string;
  requestedAt: string;
  tag: string;
  tool: string;
  source: CiSource;
}
/** One request object in ci/<app>/: its name and the bucket's creation time. */
export interface CiObject {
  name: string;
  timeCreated: string;
}
/** choosePromotion()'s argument; `current` (the app's release record) may be left out. */
export interface PromotionArgs {
  app: string;
  manifest?: Pick<NormalizedManifest, "source">;
  objects: CiObject[];
  readRequest: (name: string) => unknown;
  current?: Pick<ReleaseRecord, "image"> | null;
  platform: PlatformConfig;
}
/** What choosePromotion() decides for one app. */
export type Promotion =
  | { action: "none" }
  | { action: "refuse"; reason: string; object?: string }
  | { action: "current" | "promote"; object: string; request: CiRequest; release: ReleaseRecord };
/** One object of `gcloud storage objects list --format=json(name,creation_time,noncurrent_time,time_deleted)`. */
type ListedObject = { name: string; creation_time: string; noncurrent_time?: string; time_deleted?: string };

const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const NUMERIC = /^[1-9][0-9]{0,19}$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

// Action-level constants. An app repository never chooses any of these: the action reads them
// from this file at its own pinned version. They must match infra/terraform/main/github.tf
// (infra/scripts/deploy-action.test.ts checks that). The installation's own values (project,
// project number, pool, bucket) belong to a platform configuration: the functions below take the one
// they act on as `platform`, and the deploy action reads its own (inputs.ts actionSettings). The four
// fields of CI that name them are for the tests that compare them with Terraform: they read the
// configuration the loader finds when first read, never at import, so the action never depends on
// $OFFMENU_CONFIG.
let found: PlatformConfig | undefined;
const loaded = (): PlatformConfig => (found ??= loadConfig());
export const CI = Object.freeze({
  get project() {
    return gcpGroup(loaded(), "the CI inbox").project;
  },
  get projectNumber() {
    return gcpGroup(loaded(), "the CI sign-in").projectNumber;
  },
  get pool() {
    return loaded().github.workloadIdentityPool;
  },
  provider: "github",
  get providerName() {
    return `projects/${gcpGroup(loaded(), "the CI sign-in").projectNumber}/locations/global/workloadIdentityPools/${loaded().github.workloadIdentityPool}/providers/github`;
  },
  get bucket() {
    return loaded().manifests.bucket;
  },
  prefix: "ci",
  baseRepository: "offmenu-base",
  tool: "offmenu-deploy-action/1",
  // Events that may deploy. Never pull_request or pull_request_target: no fork's code may obtain
  // a token. The provider's attribute condition enforces the same list on Google's side.
  events: Object.freeze(["push", "workflow_dispatch"]),
});

const registryHost = (platform: PlatformConfig): string => platform.registry.split("/")[0];
/** Where CI pushes `app`, image name = app name (the registry provider's ciInbox). */
export const inboxImage = (app: string, platform: PlatformConfig): string => registryProvider(platform).ciInbox(app, withRegistryDefaults(platform));
/** The inbox, for messages: Artifact Registry's repository offmenu-ci-<app>, else the inbox image itself. */
export const inboxRepository = (app: string, platform: PlatformConfig): string =>
  registryProvider(platform).name === "artifact-registry" ? inboxImage(app, platform).split("/").at(-2)! : inboxImage(app, platform);

/**
 * The static base for CI builds: the same digest as generator/platform.json staticBaseImage,
 * copied into offmenu-base (readable by the pool), because CI identities cannot read offmenu.
 */
export function ciBaseImage(platform: PlatformConfig): string {
  const prefix = `${platform.registry}/static-base@sha256:`;
  if (!platform.staticBaseImage.startsWith(prefix)) throw new Error(`staticBaseImage is not ${prefix}<digest>`);
  // An OCI registry's CI reads the base where the nodes do; offmenu-base is Artifact Registry's.
  if (registryProvider(platform).name === "oci") return platform.staticBaseImage;
  return `${registryHost(platform)}/${gcpGroup(platform, "Artifact Registry").project}/${CI.baseRepository}/static-base@${platform.staticBaseImage.slice(prefix.length - "sha256:".length)}`;
}

// ---------------------------------------------------------------------------------------------
// The request a workflow writes. Identifiers only: the actor is the numeric actor_id, never the
// login (a personal identifier); the workflow is its path in the repository, without the owner.

export const SOURCE_FIELDS = ["kind", "repositoryId", "sha", "ref", "runId", "runAttempt", "actorId", "eventName", "workflow"];
const REQUEST_FIELDS = ["app", "image", "requestedAt", "tag", "tool", "source"];

/** Builds and checks a request. `github`: the fields of SOURCE_FIELDS except kind. */
export function makeCiRequest({
  app,
  platform,
  digest,
  requestedAt,
  tag,
  github,
}: {
  app: string;
  platform: PlatformConfig;
  digest: string;
  requestedAt: string;
  tag: string;
  // Each field may be unset (deploy-action/src/inputs.ts githubSource): checkCiRequest below refuses that.
  github: Record<Exclude<keyof CiSource, "kind">, string | undefined>;
}): CiRequest {
  const request = {
    app,
    image: `${inboxImage(app, platform)}@${digest}`,
    requestedAt,
    tag,
    tool: CI.tool,
    source: { kind: "github", ...Object.fromEntries(SOURCE_FIELDS.slice(1).map((key) => [key, github[key as keyof typeof github]])) },
  };
  checkCiRequest(app, request, platform);
  return request;
}

/** Throws unless `request` is a well-formed request for `app` whose image is in app's own inbox. */
export function checkCiRequest(app: string, request: unknown, platform: PlatformConfig): asserts request is CiRequest;
// The body reads each field before it checks it; callers see the unknown overload above.
export function checkCiRequest(app: string, request: any, platform: PlatformConfig): asserts request is CiRequest {
  const where = `CI request for ${app}`;
  const fail: (message: string) => never = (message) => {
    throw new Error(`${where}: ${message}`);
  };
  if (!APP.test(app)) fail("not an app name");
  if (!request || typeof request !== "object" || Array.isArray(request)) fail("must be an object");
  const keys = Object.keys(request);
  if (keys.length !== REQUEST_FIELDS.length || !REQUEST_FIELDS.every((key) => keys.includes(key))) {
    fail(`fields must be exactly ${REQUEST_FIELDS.join(", ")} (got ${keys.join(", ")})`);
  }
  if (request.app !== app) fail(`app is ${JSON.stringify(request.app)}`);
  const prefix = `${inboxImage(app, platform)}@`;
  if (typeof request.image !== "string" || !request.image.startsWith(prefix) || !DIGEST.test(request.image.slice(prefix.length))) {
    fail(`image must be ${prefix}sha256:<64 hex> (got ${JSON.stringify(request.image)})`);
  }
  if (typeof request.requestedAt !== "string" || !ISO_UTC.test(request.requestedAt) || Number.isNaN(Date.parse(request.requestedAt))) {
    fail("requestedAt must be an ISO 8601 UTC time");
  }
  if (typeof request.tag !== "string" || !TAG.test(request.tag)) fail("tag must be a Docker tag");
  if (request.tool !== CI.tool) fail(`tool must be ${CI.tool}`);
  const s = request.source;
  if (!s || typeof s !== "object" || Array.isArray(s)) fail("source must be an object");
  const sourceKeys = Object.keys(s);
  if (sourceKeys.length !== SOURCE_FIELDS.length || !SOURCE_FIELDS.every((key) => sourceKeys.includes(key))) {
    fail(`source fields must be exactly ${SOURCE_FIELDS.join(", ")}`);
  }
  if (s.kind !== "github") fail('source.kind must be "github"');
  for (const key of ["repositoryId", "runId", "runAttempt", "actorId"]) {
    if (typeof s[key] !== "string" || !NUMERIC.test(s[key])) fail(`source.${key} must be a numeric string`);
  }
  if (typeof s.sha !== "string" || !/^[0-9a-f]{40}$/.test(s.sha)) fail("source.sha must be a 40-hex commit");
  if (typeof s.ref !== "string" || !/^refs\/(heads|tags)\/[^\s]{1,200}$/.test(s.ref)) fail("source.ref must be refs/heads/… or refs/tags/…");
  if (!CI.events.includes(s.eventName)) fail(`source.eventName must be one of ${CI.events.join(", ")}`);
  if (typeof s.workflow !== "string" || !/^\.github\/workflows\/[A-Za-z0-9._/-]{1,200}\.ya?ml@refs\/[^\s]{1,200}$/.test(s.workflow)) {
    fail("source.workflow must be .github/workflows/<file>@<ref>");
  }
}

export const digestOf = (image: string): string => image.slice(image.lastIndexOf("@") + 1);

/** The request object name: sortable by time, unique per image. */
export function ciRequestName(app: string, request: Pick<CiRequest, "requestedAt" | "image">): string {
  const time = request.requestedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${CI.prefix}/${app}/${time}-${digestOf(request.image).slice("sha256:".length, "sha256:".length + 12)}.json`;
}

/** The release the promoter writes: the same digest in the shared registry, nothing else. */
export function promotedRelease(app: string, request: Pick<CiRequest, "image">, platform: PlatformConfig): ReleaseRecord {
  const release = { image: `${platform.registry}/${app}@${digestOf(request.image)}` };
  checkRelease(app, release, platform);
  return release;
}

/** The request object choosePromotion() reads: the newest `.json` under ci/<app>/ by the bucket's creation time. */
export function newestRequestObject(app: string, objects: CiObject[]): CiObject | undefined {
  const valid = objects.filter((o) => typeof o.name === "string" && o.name.startsWith(`${CI.prefix}/${app}/`) && o.name.endsWith(".json"));
  return [...valid].sort((a, b) => Date.parse(b.timeCreated) - Date.parse(a.timeCreated))[0];
}

/**
 * Pure: what to do for one app. `objects`: the listing of ci/<app>/ (name, timeCreated), newest
 * by the bucket's own creation time (not the request's claimed time). Returns { action, … }:
 * "none" (no request), "refuse" (with reason), "current" (already released), or "promote".
 */
export function choosePromotion({ app, manifest, objects, readRequest, current, platform }: PromotionArgs): Promotion {
  const repositoryId = manifest?.source?.githubRepositoryId;
  if (!repositoryId) return { action: "refuse", reason: `${app} is not GitHub-sourced in apps/ (no source.githubRepositoryId)` };
  const newest = newestRequestObject(app, objects);
  if (!newest) return { action: "none" };
  let request: unknown;
  try {
    request = readRequest(newest.name);
    checkCiRequest(app, request, platform);
  } catch (error) {
    return { action: "refuse", object: newest.name, reason: error.message };
  }
  if (request.source.repositoryId !== repositoryId) {
    return {
      action: "refuse",
      object: newest.name,
      reason: `request says repository ${request.source.repositoryId}; apps/${app}.yaml registers ${repositoryId}`,
    };
  }
  const release = promotedRelease(app, request, platform);
  if (current?.image === release.image) return { action: "current", object: newest.name, request, release };
  return { action: "promote", object: newest.name, request, release };
}

// ---------------------------------------------------------------------------------------------
// Read-only bucket and registry access.

export async function listCiRequests(app: string, { gcloud, bucket }: { gcloud: Gcloud; bucket: string }): Promise<CiObject[]> {
  const result = await gcloud(
    ["storage", "objects", "list", `gs://${bucket}/${CI.prefix}/${app}/*`, "--format=json(name,creation_time,noncurrent_time,time_deleted)"],
    { allowFailure: true },
  );
  if (result.code !== 0) {
    if (/not found: 404|No URLs matched|matched no objects/i.test(result.stderr)) return [];
    throw new Error(`listing gs://${bucket}/${CI.prefix}/${app}/ failed: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout || "[]")
    .filter((o: ListedObject) => !o.noncurrent_time && !o.time_deleted)
    .map((o: ListedObject) => ({ name: o.name, timeCreated: o.creation_time }));
}

/** The digest the registry holds for `image`, or null when it holds none or cannot be asked (the registry provider). */
export async function registryDigest(image: string, platform: PlatformConfig, tools: RegistryTools): Promise<string | null> {
  try {
    const digest = await registryProvider(platform).digestOf(image, platform, tools);
    return digest && DIGEST.test(digest) ? digest : null;
  } catch (error) {
    if (error instanceof RegistryError) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// promote (an administrator, by hand, until there is a platform CI)

async function promote({ apps: appsDir, app: only, dryRun }: { apps: string; app?: string; dryRun: boolean }): Promise<number> {
  const { validateAll, formatError } = await import("../../manifest/validate.ts");
  const { readRelease, writeRelease, releaseUrl } = await import("./releases.ts");
  const { gcloudStore } = await import("./storage-gcloud.ts");
  const platform = loadConfig();
  // The promote step is Cloud Storage only.
  requireCloudStorage(platform, "ci-releases promote");
  const bucket = platform.manifests.bucket;
  // Every call of this run uses the project of the configuration it loaded.
  const gcloud = gcloudFor(platform);
  const store = gcloudStore(gcloud);
  const { apps, errors } = validateAll(appsDir, { settings: settingsFrom(platform) });
  if (errors.length) throw new Error(`invalid manifests:\n  ${errors.map(formatError).join("\n  ")}`);
  const manifests = new Map(apps.map(({ manifest }) => [manifest.name, manifest]));
  const names = only
    ? [only]
    : [...manifests.values()]
        .filter((m) => m.source.githubRepositoryId)
        .map((m) => m.name)
        .sort();
  if (!names.length) {
    console.log("no GitHub-sourced app in apps/: nothing to promote");
    return 0;
  }
  let promoted = 0;
  const tools: RegistryTools = { gcloud, fetch, dockerConfig: personDockerConfig() };
  for (const app of names) {
    const objects = await listCiRequests(app, { gcloud, bucket });
    const current = await readRelease(bucket, app, { gcloud });
    // choosePromotion reads only the newest request; fetch exactly that one.
    const newest = newestRequestObject(app, objects)?.name;
    const read = newest ? await store.get(bucket, newest) : null;
    if (newest && !read) throw new Error(`reading gs://${bucket}/${newest} failed: not found`);
    const text = read ? read.body.toString("utf8") : null;
    const decision = choosePromotion({
      app,
      manifest: manifests.get(app),
      objects,
      readRequest: () => JSON.parse(text!),
      // As the bucket holds it, unchecked: only its image is compared.
      current: current.record as Pick<ReleaseRecord, "image"> | null,
      platform,
    });
    if (decision.action === "none") {
      console.log(`${app}: no CI request`);
      continue;
    }
    if (decision.action === "refuse") {
      console.log(`${app}: REFUSED ${decision.object ?? ""}: ${decision.reason}`);
      continue;
    }
    if (decision.action === "current") {
      console.log(`${app}: ${decision.object} is already the release (${decision.release.image})`);
      continue;
    }
    const { request, release } = decision;
    const digest = digestOf(request.image);
    const inInbox = await registryDigest(request.image, platform, tools);
    if (inInbox !== digest) {
      console.log(`${app}: REFUSED ${decision.object}: ${request.image} is not in ${inboxRepository(app, platform)}`);
      continue;
    }
    const target = `${platform.registry}/${app}:ci-${request.tag}`;
    console.log(
      `${app}: ${decision.object} (repository ${request.source.repositoryId}, commit ${request.source.sha.slice(0, 7)}, run ${request.source.runId})`,
    );
    console.log(`  digest ${digest} is in ${inboxRepository(app, platform)} (checked)`);
    if (dryRun) {
      console.log(`  dry run: would copy it to ${target} (same digest), write ${releaseUrl(bucket, app)} = ${release.image}`);
      continue;
    }
    // CHANGES STATE from here: the shared registry, then the release record.
    const { openDocker } = await import("../../cli/lib/docker.ts");
    const session = await openDocker({ registry: { provider: registryProvider(platform), config: platform, tools } });
    try {
      await session.login(registryHost(platform));
      await session.docker(["buildx", "imagetools", "create", "--prefer-index=false", "--tag", target, request.image], { inherit: true });
    } finally {
      session.close();
    }
    if ((await registryDigest(`${platform.registry}/${app}@${digest}`, platform, tools)) !== digest) {
      throw new Error(`${app}: the copy did not produce ${platform.registry}/${app}@${digest}; nothing recorded`);
    }
    const generation = await writeRelease(bucket, app, release, current.generation, { gcloud });
    const logKey = `release-log/${app}/${ciRequestName(app, request)
      .split("/")
      .pop()!
      .replace(/\.json$/, "-ci.json")}`;
    const log = `gs://${bucket}/${logKey}`;
    await store.put(bucket, logKey, Buffer.from(`${JSON.stringify({ release, request, requestObject: decision.object }, null, 2)}\n`), {
      ifAbsent: true,
      contentType: "application/json",
    });
    console.log(`  promoted: ${release.image}; ${releaseUrl(bucket, app)} generation ${generation}; log ${log}`);
    promoted += 1;
  }
  if (promoted) console.log("next: mise exec -- node cli/offmenu.ts publish --wait");
  return 0;
}

if (process.argv[1]?.endsWith("/infra/scripts/ci-releases.ts")) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        apps: { type: "string", default: join(REPO, "apps") },
        app: { type: "string" },
        "dry-run": { type: "boolean", default: false },
      },
      strict: true,
    });
    if (positionals.join(" ") !== "promote") throw new Error("usage: node infra/scripts/ci-releases.ts promote [--app <app>] [--dry-run] [--apps apps]");
    if (values.app !== undefined && !APP.test(values.app)) throw new Error(`not an app name: ${values.app}`);
    process.exitCode = await promote({ apps: resolve(values.apps), app: values.app, dryRun: values["dry-run"] });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
