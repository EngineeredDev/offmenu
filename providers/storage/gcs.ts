// The Cloud Storage provider, `gcs`:
// jsonApiStore, the store over the JSON API with a bearer token, used by the CI publisher, the preview
// step, the reaper's scheduled report, the portal, the access-log collector and the local profile's marker. The
// laptop's route over `gcloud storage` is gcloudStore (infra/scripts/storage-gcloud.ts), which loads lib.ts and so
// stays outside providers/.
//
// node: modules and this folder only: the CI publisher and the reaper's report are exported to the manifest
// repository, and the portal and the collector images copy this file.
import { BucketMissing, PreconditionFailed, RevisionGone, StoreError, asRevision } from "./types.ts";
import type { Listed, ListOptions, ObjectField, ObjectStore, Precondition, PutOptions, Revision, StoreGuarantees } from "./types.ts";

/** Cloud Storage's generation: a decimal number of up to 20 digits. */
export const GENERATION = /^[0-9]{1,20}$/;

/** The guarantees of both Cloud Storage stores. */
export const CLOUD_STORAGE_GUARANTEES: StoreGuarantees = { revisionPattern: GENERATION };

/** A Cloud Storage generation: throws unless `value` is a string of 1 to 20 digits. */
export const asGeneration = (value: unknown): Revision => {
  if (typeof value !== "string" || !GENERATION.test(value)) throw new TypeError(`not a Cloud Storage generation: ${String(value)}`);
  return asRevision(value);
};

/**
 * The ifGenerationMatch value of a precondition ("0" for ifAbsent), or undefined for none. Throws before any request
 * when both conditions are given, or when `ifRevision` is present but not a generation: a missing generation must never
 * turn a conditional write or delete into an unconditional one.
 */
export function generationMatch(options: Precondition): string | undefined {
  const revision = Object.hasOwn(options, "ifRevision");
  const absent: unknown = options.ifAbsent;
  if (absent !== undefined && absent !== true) throw new TypeError(`ifAbsent must be true, not ${String(absent)}`);
  if (options.ifAbsent && revision) throw new TypeError("a precondition is ifAbsent or ifRevision, not both");
  if (revision) return asGeneration(options.ifRevision);
  return options.ifAbsent ? "0" : undefined;
}

/** The ISO time of an HTTP Date header; throws a StoreError naming `what` when there is none. */
export function serverDate(what: string, header: string | null | undefined): string {
  const time = header ? Date.parse(header) : Number.NaN;
  if (!Number.isFinite(time)) throw new StoreError(`${what}: the response has no Date header`, "");
  return new Date(time).toISOString();
}

/** gs://<bucket>/<key> */
export const gsUrl = (bucket: string, key: string): string => `gs://${bucket}/${key}`;

/** Hex MD5 from Cloud Storage's base64 form. */
export const md5Hex = (base64: string | null | undefined): string | undefined => (base64 ? Buffer.from(base64, "base64").toString("hex") : undefined);

/** Cloud Storage's base64 MD5 from the hex form. */
export const md5Base64 = (hex: string): string => Buffer.from(hex, "hex").toString("base64");

/** The request options passed to fetch. */
export interface StorageRequestInit {
  method?: string;
  headers: Record<string, string>;
  body?: Buffer;
  signal?: AbortSignal;
  /** "manual": a redirect is never followed. */
  redirect?: "manual";
}

/** The part of a fetch Response the local storage route (infra/scripts/storage-local.ts) reads. */
export interface StorageResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The part of fetch() the local storage route uses; global fetch fits it. */
export type FetchLike = (url: string, init: StorageRequestInit) => Promise<StorageResponse>;

/** The part of a fetch Response jsonApiStore reads: text always, the rest when the response has it. */
export interface ApiResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

/** The part of fetch() jsonApiStore uses; global fetch fits it. */
export type ApiFetch = (url: string, init: StorageRequestInit) => Promise<ApiResponse>;

/** request(what, url) of listAll: makes the call and returns the response, or throws naming `what`. */
export type StorageRequest = (what: string, url: string) => Promise<Pick<StorageResponse, "json">>;

/** One objects.list item, with the JSON API's field names: only the fields asked for are present. */
export interface StorageObject {
  name: string;
  generation?: string;
  md5Hash?: string;
  timeCreated?: string;
  updated?: string;
  size?: string;
}

/** What a failed call says: the JSON error's message, else the body ("" when unreadable). */
export async function failureText(response: Pick<StorageResponse, "text">): Promise<unknown> {
  const text = await response.text().catch(() => "");
  try {
    return JSON.parse(text)?.error?.message ?? text;
  } catch {
    return text;
  }
}

/**
 * objects.list of gs://<bucket>/<prefix>, every page, each item passed through `each`; for the local storage route
 * (infra/scripts/storage-local.ts). `request(what, url)` makes the call and returns the response, or throws naming `what`.
 */
export function listAll(request: StorageRequest, base: string, bucket: string, prefix: string, fields: string): Promise<StorageObject[]>;
export function listAll<T>(
  request: StorageRequest,
  base: string,
  bucket: string,
  prefix: string,
  fields: string,
  each: (item: StorageObject) => T,
): Promise<T[]>;
export async function listAll(
  request: StorageRequest,
  base: string,
  bucket: string,
  prefix: string,
  fields: string,
  each = (item: StorageObject): unknown => item,
): Promise<unknown[]> {
  const out: unknown[] = [];
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({ prefix, fields: `items(${fields}),nextPageToken` });
    if (pageToken) query.set("pageToken", pageToken);
    const page = (await (await request(`list gs://${bucket}/${prefix}`, `${base}/storage/v1/b/${bucket}/o?${query}`)).json()) as {
      items?: StorageObject[];
      nextPageToken?: string;
    };
    out.push(...(page.items ?? []).map(each));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return out;
}

/** The JSON API's name of each field, in the order a request without `fields` asks for them. */
const API_FIELD: Record<ObjectField, string> = { revision: "generation", md5: "md5Hash", created: "timeCreated", updated: "updated", size: "size" };
const ALL_FIELDS = Object.keys(API_FIELD) as ObjectField[];

/** An object larger than `maxBytes`. */
export class TooLarge extends StoreError {}

export interface JsonApiStoreOptions {
  /** The JSON API's base URL: https://storage.googleapis.com, or the local profile's emulator. */
  base: string;
  /** The bearer token for each request; null sends no Authorization header (the local profile's emulator). */
  token: (() => Promise<string> | string) | null;
  fetchImpl?: ApiFetch;
  /** Milliseconds each request may take; absent: no limit. */
  timeout?: number;
  /** Refuse an object or a listing page larger than this many bytes (by content-length, then by the body). */
  maxBytes?: number;
  /** Refuse a listing with more pages than this; absent: every page. */
  maxPages?: number;
  /** How many characters of the server's error text a message keeps. */
  errorTextLength?: number;
}

/** jsonApiStore's own addition to ObjectStore: a listing with a page size and a page limit that says whether it stopped early. */
export interface JsonApiStore extends ObjectStore {
  listPages<F extends ObjectField = ObjectField>(
    bucket: string,
    prefix: string,
    options: ListOptions<F> & { pageSize?: number; maxPages?: number },
  ): Promise<{ objects: Listed<F>[]; truncated: boolean }>;
}

/** The item of a listing or a head as Listed, with the fields asked for. */
function toListed<F extends ObjectField>(item: Record<string, unknown> | null | undefined, fields: readonly F[]): Listed<F> {
  const out: Record<string, unknown> = { key: String(item?.name ?? "") };
  for (const field of fields) {
    const value = item?.[API_FIELD[field]];
    // An empty generation is left out, so the caller reports that one object ("no generation"), as before the store.
    if (value === undefined || value === null || (field === "revision" && value === "")) continue;
    if (field === "revision") out.revision = asRevision(String(value));
    else if (field === "md5") out.md5 = typeof value === "string" ? md5Hex(value) : undefined;
    else if (field === "size") out.size = Number(value);
    else if (typeof value === "string") out[field] = value;
  }
  return out as Listed<F>;
}

/**
 * The Cloud Storage JSON API: objects.list (prefix, delimiter "/" for one level, every page), objects.get (alt=media,
 * generation=), media upload (ifGenerationMatch), objects.delete (ifGenerationMatch). Every error names the call and
 * the object, never the token: `<verb> gs://<bucket>/<key>: <status> <the server's error text>`.
 */
export function jsonApiStore({
  base,
  token,
  fetchImpl = fetch as unknown as ApiFetch,
  timeout,
  maxBytes,
  maxPages,
  errorTextLength = 300,
}: JsonApiStoreOptions): JsonApiStore {
  const objectUrl = (bucket: string, key: string) => `${base}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}`;
  async function call(url: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}): Promise<ApiResponse> {
    const headers: Record<string, string> = token ? { authorization: `Bearer ${await token()}`, ...init.headers } : { ...init.headers };
    // A redirect is never followed: it would resend the token and the body to another host.
    const response = await fetchImpl(url, {
      ...(init.method ? { method: init.method } : {}),
      headers,
      redirect: "manual",
      ...(init.body ? { body: init.body } : {}),
      ...(timeout ? { signal: AbortSignal.timeout(timeout) } : {}),
    });
    if (response.status >= 300 && response.status < 400)
      throw new StoreError(`${init.method ?? "GET"} ${url.split("?")[0]}: ${response.status} a redirect, refused`, "", response.status);
    return response;
  }
  async function failure(what: string, response: ApiResponse, kind: typeof StoreError = StoreError): Promise<StoreError> {
    const detail = String(await failureText(response));
    return new kind(`${what}: ${response.status} ${detail.slice(0, errorTextLength)}`.trim(), detail, response.status);
  }
  const tooLarge = (what: string) => new TooLarge(`${what}: larger than ${maxBytes} bytes`, "");
  const longer = (response: ApiResponse) => maxBytes !== undefined && Number(response.headers?.get("content-length") ?? 0) > maxBytes;
  async function json(what: string, response: ApiResponse): Promise<Record<string, unknown>> {
    if (longer(response)) throw tooLarge(what);
    const text = await response.text();
    if (maxBytes !== undefined && Buffer.byteLength(text) > maxBytes) throw tooLarge(what);
    try {
      return JSON.parse(text) ?? {};
    } catch {
      throw new StoreError(`${what}: not JSON`, text.slice(0, errorTextLength));
    }
  }

  async function listPages<F extends ObjectField = ObjectField>(
    bucket: string,
    prefix: string,
    options: ListOptions<F> & { pageSize?: number; maxPages?: number },
  ): Promise<{ objects: Listed<F>[]; truncated: boolean }> {
    const fields = (options.fields ?? ALL_FIELDS) as readonly F[];
    const what = `list ${gsUrl(bucket, prefix)}`;
    const objects: Listed<F>[] = [];
    let pageToken: string | undefined;
    for (let page = 0; options.maxPages === undefined || page < options.maxPages; page += 1) {
      const query = new URLSearchParams({ prefix });
      if (options.pageSize !== undefined) query.set("maxResults", String(options.pageSize));
      if (!options.recursive) query.set("delimiter", "/");
      query.set("fields", `items(${["name", ...fields.map((f) => API_FIELD[f])].join(",")}),nextPageToken`);
      if (pageToken) query.set("pageToken", pageToken);
      const response = await call(`${base}/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`);
      if (response.status === 404) throw await failure(what, response, BucketMissing);
      if (!response.ok) throw await failure(what, response);
      const body = await json(what, response);
      for (const item of Array.isArray(body.items) ? body.items : []) objects.push(toListed(item, fields));
      pageToken = typeof body.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : undefined;
      if (!pageToken) return { objects, truncated: false };
    }
    return { objects, truncated: true };
  }

  return {
    guarantees: CLOUD_STORAGE_GUARANTEES,
    url: gsUrl,
    listPages,
    async serverTime(bucket, scratch) {
      const what = `server time of ${gsUrl(bucket, "")}`;
      const query = new URLSearchParams({ prefix: scratch, maxResults: "1", fields: "items(name)" });
      const response = await call(`${base}/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`);
      if (response.status === 404) throw await failure(what, response, BucketMissing);
      if (!response.ok) throw await failure(what, response);
      return serverDate(what, response.headers?.get("date"));
    },
    async list<F extends ObjectField = ObjectField>(bucket: string, prefix: string, options: ListOptions<F>): Promise<Listed<F>[]> {
      const { objects, truncated } = await listPages(bucket, prefix, { ...options, maxPages });
      if (truncated) throw new StoreError(`list ${gsUrl(bucket, prefix)}: more than ${maxPages} pages`, "");
      return objects;
    },
    async get(bucket, key, { revision }: { revision?: Revision } = {}) {
      const what = `read ${gsUrl(bucket, key)}${revision === undefined ? "" : `#${revision}`}`;
      const query = new URLSearchParams({ alt: "media" });
      if (revision !== undefined) query.set("generation", revision);
      const response = await call(`${objectUrl(bucket, key)}?${query}`);
      if (response.status === 404) {
        if (revision === undefined) return null;
        throw await failure(what, response, RevisionGone);
      }
      if (!response.ok) throw await failure(what, response);
      if (longer(response)) throw tooLarge(what);
      const body = response.arrayBuffer ? Buffer.from(await response.arrayBuffer()) : Buffer.from(await response.text());
      if (maxBytes !== undefined && body.length > maxBytes) throw tooLarge(what);
      return revision === undefined ? { body } : { body, revision };
    },
    async head<F extends ObjectField = ObjectField>(bucket: string, key: string, options: { fields?: readonly F[] } = {}): Promise<Listed<F> | null> {
      const fields = (options.fields ?? ALL_FIELDS) as readonly F[];
      const what = `head ${gsUrl(bucket, key)}`;
      const query = new URLSearchParams({ fields: ["name", ...fields.map((f) => API_FIELD[f])].join(",") });
      const response = await call(`${objectUrl(bucket, key)}?${query}`);
      if (response.status === 404) return null;
      if (!response.ok) throw await failure(what, response);
      return toListed(await json(what, response), fields);
    },
    async put(bucket, key, body, options: PutOptions & Precondition = {}) {
      const what = `write ${gsUrl(bucket, key)}`;
      const condition = generationMatch(options);
      const query = new URLSearchParams({ uploadType: "media", name: key });
      if (condition !== undefined) query.set("ifGenerationMatch", condition);
      const headers: Record<string, string> = { "content-type": options.contentType ?? "application/octet-stream" };
      if (options.cacheControl) headers["cache-control"] = options.cacheControl;
      const response = await call(`${base}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`, { method: "POST", headers, body });
      if (response.status === 412) throw await failure(what, response, PreconditionFailed);
      if (!response.ok) throw await failure(what, response);
      const written = await response.text().catch(() => "");
      try {
        const generation = (JSON.parse(written) as { generation?: unknown } | null)?.generation;
        return generation === undefined || generation === null ? null : asRevision(String(generation));
      } catch {
        return null;
      }
    },
    async delete(bucket, key, options: Precondition = {}) {
      const what = `delete ${gsUrl(bucket, key)}`;
      const condition = generationMatch(options);
      const response = await call(`${objectUrl(bucket, key)}${condition === undefined ? "" : `?${new URLSearchParams({ ifGenerationMatch: condition })}`}`, {
        method: "DELETE",
      });
      if (response.status === 412) throw await failure(what, response, PreconditionFailed);
      if (response.status === 404 && condition === undefined) return "absent";
      if (!response.ok) throw await failure(what, response);
      return "deleted";
    },
  };
}
