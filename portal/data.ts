// The portal's data: three read-only sources in Cloud
// Storage, reached with the pod's own keyless Google identity, and a short cache.
//
//   index    gs://<manifests>/portal/apps.json                    object get   (read: apps)
//   deploys  gs://<deploy log>/ listed with prefix <app>/          object list  (read: deploys)
//   visits   gs://<access log>/state/summary.json                 object get   (read: visits)
//
// The endpoint is the configuration's `storage.endpoint`. With S3 the reads go through a read-only S3
// store, signed with the portal's role from its web-identity token in the cloud. With `storage.credentials: "none"` (the
// local profile's S3 server) there is no token exchange and no Authorization header, and a missing visit summary (the local profile runs no access-log collector) reads as
// null: "no visit data", where the cloud profile reports it unavailable.
//
// Credentials: the generator mounts the projected volume `gcp` read-only at /var/run/offmenu/gcp:
// `token` (the pod's ServiceAccount platform-reader, audience the workload pool) and
// `credentials.json` (the external_account file: STS audience, token path, STS URL). The token is
// exchanged at sts.googleapis.com for a federated access token, used directly on the buckets, as
// the access-log collector and Litestream do. No Google service account, no metadata server.
//
// Nothing here writes. The grants allow nothing else (infra/terraform/main/platform-readers.tf).
import { readFileSync } from "node:fs";

import { loadConfig, requireCloudProfile } from "../config/load.ts";
import type { PlatformConfig } from "../config/load.ts";
import { TooLarge, jsonApiStore } from "../providers/storage/gcs.ts";
import type { ApiFetch } from "../providers/storage/gcs.ts";
import { s3Store } from "../providers/storage/s3.ts";
import { podCredentials } from "../providers/storage/sts.ts";
import { StoreError } from "../providers/storage/types.ts";
import type { ObjectStore } from "../providers/storage/types.ts";

/** Where the portal reads, and for how many seconds it caches each source. */
export interface Settings {
  /** The token exchange runs only in the cloud profile. */
  profile: PlatformConfig["profile"];
  /** The token exchange refuses the example configuration. */
  example?: boolean;
  /** `storage.credentials`; "none" sends no token and no Authorization header. */
  storageCredentials: PlatformConfig["storage"]["credentials"];
  /** The storage provider, and with s3 the region and the addressing. */
  storageProvider: PlatformConfig["providers"]["storage"];
  s3?: { region: string; pathStyle: boolean };
  manifestsBucket: string;
  deployLogBucket: string;
  accessLogBucket: string;
  credentials: string;
  storageUrl: string;
  stsUrl: string;
  indexTtl: number;
  summaryTtl: number;
  deploysTtl: number;
}

/** The part of fetch this file calls. */
export type FetchLike = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "manual" },
) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<unknown>; text(): Promise<string> }>;

/** One object of a deploy log listing: its name, and the creation time as the service sent it. */
export interface ListItem {
  name: string;
  timeCreated: unknown;
}

/** Read-only Cloud Storage calls: one object's JSON, or a listing of a prefix. */
export interface Storage {
  getJson(bucket: string, name: string): Promise<unknown>;
  list(bucket: string, prefix: string): Promise<ListItem[]>;
}

/** What storage() can be given instead of its defaults. */
export interface StorageOptions {
  fetchImpl?: FetchLike;
  token?: () => Promise<string>;
  /** The pod's environment (the s3 credential's AWS_* variables). */
  env?: Record<string, string | undefined>;
}

/** The three sources, raw: portal.ts checks the shapes. */
export interface Sources {
  index(): Promise<unknown>;
  /** The visit summary; null when there is none (the local profile only). */
  summary(): Promise<unknown>;
  deploys(app: string): Promise<ListItem[]>;
}

/** The fields read from the credential file; each is checked before it is used. */
interface CredentialFile {
  type?: unknown;
  token_url?: unknown;
  audience?: unknown;
  subject_token_type?: unknown;
  credential_source?: { file?: unknown } | null;
}

const DEFAULTS = {
  profile: "cloud" as PlatformConfig["profile"],
  storageCredentials: "google" as PlatformConfig["storage"]["credentials"],
  storageProvider: "gcs" as PlatformConfig["providers"]["storage"],
  credentials: "/var/run/offmenu/gcp/credentials.json",
  storageUrl: "https://storage.googleapis.com",
  stsUrl: "https://sts.googleapis.com/v1/token",
  // Seconds. Short, so a manifest change shows within a minute; long enough that a page view
  // costs no Cloud Storage call.
  indexTtl: 30,
  summaryTtl: 60,
  deploysTtl: 60,
};
const INDEX_OBJECT = "portal/apps.json";
const SUMMARY_OBJECT = "state/summary.json";
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 20;

/** The production settings: the buckets of `config` (the platform configuration the loader finds, unless given); tests override fields. */
export function settings(config: PlatformConfig = loadConfig()): Settings {
  return {
    ...DEFAULTS,
    profile: config.profile,
    example: config.example,
    storageCredentials: config.storage.credentials,
    storageProvider: config.providers.storage,
    ...(config.s3 ? { s3: { region: config.s3.region, pathStyle: config.s3.pathStyle } } : {}),
    storageUrl: config.storage.endpoint,
    manifestsBucket: config.manifests.bucket,
    deployLogBucket: config.deployLog.bucket,
    accessLogBucket: config.accessLog.bucket,
  };
}

/**
 * A federated access token from the projected token, cached until 5 minutes before it expires.
 * The STS URL must be the one the credential file names, and that must be Google's (or the
 * configured test URL), so a changed file cannot send the token elsewhere.
 */
export function tokenSource(cfg: Settings, { fetchImpl = fetch, now = Date.now }: { fetchImpl?: FetchLike; now?: () => number } = {}): () => Promise<string> {
  let cached: { token: string; until: number } | null = null;
  return async () => {
    if (cached && cached.until > now()) return cached.token;
    requireCloudProfile(cfg, "the portal's Google token exchange");
    let file: CredentialFile | null;
    try {
      file = JSON.parse(readFileSync(cfg.credentials, "utf8"));
    } catch (error) {
      throw new Error(`no Google credentials at ${cfg.credentials} (${error.code ?? error.message})`);
    }
    if (
      file?.type !== "external_account" ||
      file.token_url !== cfg.stsUrl ||
      typeof file.audience !== "string" ||
      typeof file.credential_source?.file !== "string"
    ) {
      throw new Error("the Google credential file is not the platform's");
    }
    const subject = readFileSync(file.credential_source.file, "utf8").trim();
    const res = await fetchImpl(cfg.stsUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        audience: file.audience,
        grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
        requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
        // The scope the collector and Litestream use (verified live); the grants make it read-only.
        scope: "https://www.googleapis.com/auth/cloud-platform",
        subjectTokenType: file.subject_token_type ?? "urn:ietf:params:oauth:token-type:jwt",
        subjectToken: subject,
      }),
      signal: AbortSignal.timeout(15_000),
      // Never follow a redirect: it would send the projected token to another host.
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) throw new Error(`token exchange: HTTP ${res.status}, a redirect, refused`);
    if (!res.ok) throw new Error(`token exchange: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string") throw new Error("token exchange returned no access token");
    const ttl = Number.isFinite(body.expires_in) ? (body.expires_in as number) : 3600;
    cached = { token: body.access_token, until: now() + Math.max(60, ttl - 300) * 1000 };
    return cached.token;
  };
}

/**
 * Read-only Cloud Storage calls over jsonApiStore (providers/storage/gcs.ts). Errors name the object and the HTTP
 * status, never the token and never the server's text.
 */
export function storage(cfg: Settings, { fetchImpl = fetch, token = tokenSource(cfg, { fetchImpl }), env = process.env }: StorageOptions = {}): Storage {
  // On S3 a read-only store, unsigned in the local profile (its in-cluster server), else signed with
  // the portal's role from its web-identity token (providers/storage/sts.ts).
  const store: ObjectStore =
    cfg.storageProvider === "s3"
      ? s3Store({
          endpoint: cfg.storageUrl,
          region: cfg.s3!.region,
          pathStyle: cfg.s3!.pathStyle,
          credentials: cfg.storageCredentials === "none" ? null : podCredentials(env, "portal-platform-reader", fetchImpl as unknown as ApiFetch),
          writes: "read-only",
          fetchImpl: fetchImpl as unknown as ApiFetch,
          timeout: 15_000,
          maxBytes: MAX_BYTES,
          maxPages: MAX_PAGES,
        })
      : jsonApiStore({
          base: cfg.storageUrl,
          token: cfg.storageCredentials === "none" ? null : token,
          fetchImpl: fetchImpl as unknown as ApiFetch,
          timeout: 15_000,
          maxBytes: MAX_BYTES,
          maxPages: MAX_PAGES,
        });
  const failed = (what: string, error: unknown) => {
    if (error instanceof TooLarge) return new Error(`${what}: larger than ${MAX_BYTES} bytes`, { cause: error });
    if (error instanceof StoreError && error.status !== undefined)
      return Object.assign(new Error(`${what}: HTTP ${error.status}`, { cause: error }), { status: error.status });
    return error;
  };
  return {
    async getJson(bucket, name) {
      const what = store.url(bucket, name);
      let read;
      try {
        read = await store.get(bucket, name);
      } catch (error) {
        throw failed(what, error);
      }
      if (!read) throw Object.assign(new Error(`${what}: HTTP 404`), { status: 404 });
      try {
        return JSON.parse(read.body.toString("utf8"));
      } catch {
        throw new Error(`${what}: not JSON`);
      }
    },
    async list(bucket, prefix) {
      try {
        return (await store.list(bucket, prefix, { recursive: true, fields: ["created"] })).map((o) => ({ name: o.key, timeCreated: o.created }));
      } catch (error) {
        throw failed(`list ${store.url(bucket, prefix)}`, error);
      }
    },
  };
}

/** Caches a loader for `ttl` seconds. A failure is not cached, and is never replaced by old data. */
export function cached<T>(ttl: number, load: (key: string) => Promise<T>, now = Date.now): (key?: string) => Promise<T> {
  const entries = new Map<string, { value: T; until: number }>();
  return async (key = "") => {
    const hit = entries.get(key);
    if (hit && hit.until > now()) return hit.value;
    const value = await load(key);
    entries.set(key, { value, until: now() + ttl * 1000 });
    return value;
  };
}

/** The three sources, cached. Each returns raw JSON; portal.ts checks the shapes. */
export function sources(cfg: Settings = settings(), deps: StorageOptions & { storage?: Storage; now?: () => number } = {}): Sources {
  const gcs = deps.storage ?? storage(cfg, deps);
  const now = deps.now ?? Date.now;
  return {
    index: cached(cfg.indexTtl, () => gcs.getJson(cfg.manifestsBucket, INDEX_OBJECT), now),
    summary: cached(
      cfg.summaryTtl,
      async () => {
        try {
          return await gcs.getJson(cfg.accessLogBucket, SUMMARY_OBJECT);
        } catch (error) {
          // The local profile has no access-log collector, so no summary: "no visit data" (null). The cloud profile
          // still reports a missing summary as unavailable, as it always did.
          if (cfg.profile === "local" && error?.status === 404) return null;
          throw error;
        }
      },
      now,
    ),
    deploys: cached(cfg.deploysTtl, (app) => gcs.list(cfg.deployLogBucket, `${app}/`), now),
  };
}
