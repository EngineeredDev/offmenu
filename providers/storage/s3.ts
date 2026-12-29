// The S3 store, `s3`:
// ObjectStore over the S3 protocol, signed with Signature Version 4 (sigv4.ts). The local
// profile uses it, and a cloud configuration with providers.storage s3.
//
//   list    GET  /?list-type=2&prefix=<p>[&delimiter=/][&continuation-token=<t>]   every page; never complete unless
//                                                                                    the server says IsTruncated false
//   get     GET  /<key>            [If-Match: <ETag>]      a 412 at a revision is RevisionGone
//   head    HEAD /<key>
//   put     PUT  /<key>            [If-None-Match: * | If-Match: <ETag>]   412 or 409: PreconditionFailed
//   delete  DELETE /<key>          [If-Match: <ETag>]                      412 or 409: PreconditionFailed
//   serverTime  the Date header of GET /?list-type=2&max-keys=0
//
// A Revision is the ETag as the server sends it, quoted. Nothing compares two revisions: an ETag names content, not a
// version. Every write and delete refuses, before any request, unless the bucket has a passing capability probe record
// (probe.ts): a server that does not keep the guarantees is never written to, and reads need no record. Errors name
// the call and the object, the status, and the server's error code and message; never a credential, a signature or an
// Authorization header (an S3 error body can echo the signature and the string to sign, so only <Code> and <Message>
// are read from it).
//
// node: modules and this folder only.
import { createHash } from "node:crypto";

import { probeRecordKey, probeRecordProblem, PROBE } from "./probe.ts";
import type { BucketPurpose } from "./probe.ts";
import { signS3Request, uriEncode } from "./sigv4.ts";
import type { Credentials } from "./sigv4.ts";
import { BucketMissing, PreconditionFailed, RevisionGone, StoreError, asRevision } from "./types.ts";
import type { Listed, ListOptions, ObjectField, ObjectStore, Precondition, PutOptions, Revision, StoreGuarantees } from "./types.ts";
import type { ApiFetch, ApiResponse } from "./gcs.ts";

/** An S3 ETag of a single PUT without KMS encryption: the quoted hex MD5 of the bytes. */
export const ETAG = /^"[0-9a-f]{32}"$/;

/** What the S3 store promises: no order between revisions (an ETag is a content hash). */
export const S3_GUARANTEES: StoreGuarantees = { revisionPattern: ETAG };

/** An ETag for a precondition: throws unless `value` is a quoted 32-digit hex MD5. */
export const asEtag = (value: unknown): Revision => {
  if (typeof value !== "string" || !ETAG.test(value)) throw new TypeError(`not an S3 ETag: ${String(value)}`);
  return asRevision(value);
};

/**
 * The conditional header of a precondition, or none. Throws before any request when both conditions are given or when
 * `ifRevision` is present but not an ETag: a missing ETag must never turn a conditional write or delete into a plain one.
 */
export function etagCondition(options: Precondition): Record<string, string> {
  const revision = Object.hasOwn(options, "ifRevision");
  const absent: unknown = options.ifAbsent;
  if (absent !== undefined && absent !== true) throw new TypeError(`ifAbsent must be true, not ${String(absent)}`);
  if (options.ifAbsent && revision) throw new TypeError("a precondition is ifAbsent or ifRevision, not both");
  if (revision) return { "if-match": asEtag(options.ifRevision) };
  return options.ifAbsent ? { "if-none-match": "*" } : {};
}

/** s3://<bucket>/<key> */
export const s3Url = (bucket: string, key: string): string => `s3://${bucket}/${key}`;

/** The credentials of the laptop or CI, from AWS's environment variables; throws naming the variables only. */
export function credentialsFromEnv(env: Record<string, string | undefined> = process.env): Credentials {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new Error("the S3 store needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the environment");
  return env.AWS_SESSION_TOKEN ? { accessKeyId, secretAccessKey, sessionToken: env.AWS_SESSION_TOKEN } : { accessKeyId, secretAccessKey };
}

/** A write or delete refused because the bucket has no passing capability probe record. */
export class ProbeRequired extends StoreError {}

export interface S3StoreOptions {
  /** http(s)://host[:port], no path. */
  endpoint: string;
  /**
   * The endpoint a capability probe record names and a writer's check compares (storage.endpoint);
   * this store's `endpoint` when absent. They differ only behind a port-forward (the local profile), where the store
   * reaches the in-cluster server at a loopback address that changes with every command.
   */
  recordEndpoint?: string;
  region: string;
  /** true: https://<host>/<bucket>/<key>; false: https://<bucket>.<host>/<key>. */
  pathStyle: boolean;
  /** null sends unsigned requests (the local profile's in-cluster server). */
  credentials: Credentials | null | (() => Promise<Credentials | null>);
  /**
   * Writes need a passing probe record for the bucket, read from storage-probe/<bucket>.json in `probeRecords` (the
   * manifests bucket), written for this profile and for the bucket's purpose (`buckets`: the installation's buckets by
   * purpose; a bucket not named there is never written). "probe" is the capability probe's own store: it writes only
   * under storage-probe/. "pod" is a pod's store (the access-log collector), which holds no read
   * grant on the probe records and relies on the installation having passed the probe before it ran (design, section
   * 4.6): it writes only to `pod.bucket`, never under storage-probe/. "read-only" (the portal) refuses every write.
   */
  writes:
    | { probeRecords: string; profile: "cloud" | "local"; buckets: Partial<Record<BucketPurpose, string>> }
    | "probe"
    | "read-only"
    | { pod: { bucket: string } };
  fetchImpl?: ApiFetch;
  /** Milliseconds each request may take; 120 seconds unless given. */
  timeout?: number;
  /** Refuse an answer larger than this many bytes (by content-length, then by the body); 256 MiB unless given. */
  maxBytes?: number;
  /** Refuse a listing with more pages than this; absent: every page. */
  maxPages?: number;
  /** The signing clock (tests). Ages are never measured with it: they use the server's Date header. */
  now?: () => Date;
  errorTextLength?: number;
}

/** The S3 store's additions for the capability probe. */
export interface S3Store extends ObjectStore {
  readonly endpoint: string;
  /** The status of an unsigned GET of the object: a bucket that is not public answers 401 or 403. */
  unsignedStatus(bucket: string, key: string): Promise<number>;
  /** Versioning and the default Object Lock retention of the bucket, in days (null: none). */
  objectLock(bucket: string): Promise<{ versioning: boolean; days: number | null }>;
  /** The Server header of the last answer, or null. */
  serverName(): string | null;
  /**
   * Creates a bucket, create only ("exists" when it is there and owned by this credential). With
   * `objectLockDays` it is created with Object Lock (and so versioning) and a default COMPLIANCE retention of that many
   * days (the deploy log bucket). Only the capability probe's store (writes: "probe", an installation's admin
   * credential) creates buckets: `offmenu up` in the local profile.
   */
  createBucket(bucket: string, options?: { objectLockDays?: number }): Promise<"created" | "exists">;
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const FIELDS: readonly ObjectField[] = ["revision", "md5", "created", "updated", "size"];

function checkKey(key: string): void {
  if (key === "" || Buffer.byteLength(key) > 1024) throw new TypeError(`not an object key: ${JSON.stringify(key)}`);
  // fetch resolves . and .. path segments (also as %2E), which would address another key: refused.
  if (key.split("/").some((segment) => segment === "." || segment === "..")) throw new TypeError(`not an object key (a . or .. segment): ${key}`);
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** The text of an XML element's content, entities decoded. */
const xmlText = (text: string): string =>
  text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name: string) =>
    name.startsWith("#x")
      ? String.fromCodePoint(parseInt(name.slice(2), 16))
      : name.startsWith("#")
        ? String.fromCodePoint(Number(name.slice(1)))
        : (XML_ENTITIES[name] ?? whole),
  );
/** The first <tag>…</tag> of `xml`, decoded, or undefined. */
const element = (xml: string, tag: string): string | undefined => {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match ? xmlText(match[1]) : undefined;
};
const md5Of = (etag: string | undefined): string | undefined => (etag && ETAG.test(etag) ? etag.slice(1, -1) : undefined);

function toListed<F extends ObjectField>(key: string, values: Partial<Record<ObjectField, string | number>>, fields: readonly F[]): Listed<F> {
  const out: Record<string, unknown> = { key };
  for (const field of fields) {
    const value = values[field];
    if (value === undefined || value === "") continue;
    out[field] = field === "revision" ? asRevision(String(value)) : value;
  }
  return out as Listed<F>;
}

/** ObjectStore over S3 (see the header). */
export function s3Store({
  endpoint,
  recordEndpoint,
  region,
  pathStyle,
  credentials,
  writes,
  fetchImpl = fetch as unknown as ApiFetch,
  timeout = 120_000,
  maxBytes = 256 * 1024 * 1024,
  maxPages,
  now = () => new Date(),
  errorTextLength = 300,
}: S3StoreOptions): S3Store {
  const base = new URL(endpoint);
  if (!/^https?:$/.test(base.protocol) || (base.pathname !== "/" && base.pathname !== "") || base.search || base.username || base.password)
    throw new TypeError("the S3 endpoint is http(s)://host[:port] with no path, query or user");
  if (!pathStyle && (/^[0-9.]+$/.test(base.hostname) || base.hostname.startsWith("[")))
    throw new TypeError("virtual-hosted addressing needs a DNS name: an IP address endpoint takes pathStyle: true");
  const recordOrigin = recordEndpoint === undefined ? base.origin : new URL(recordEndpoint).origin;
  let server: string | null = null;
  const passed = new Set<string>();

  function address(bucket: string, key: string | null, query: [string, string][]): { url: string; host: string; path: string; search: string } {
    if (!BUCKET.test(bucket)) throw new TypeError(`not a bucket name: ${bucket}`);
    if (key !== null) checkKey(key);
    const encodedKey = key === null ? "" : uriEncode(key, true);
    const host = pathStyle ? base.host : `${bucket}.${base.host}`;
    const path = pathStyle ? `/${bucket}${key === null ? "" : `/${encodedKey}`}` : `/${encodedKey}`;
    const search = query.length ? `?${query.map(([n, v]) => `${uriEncode(n)}=${uriEncode(v)}`).join("&")}` : "";
    return { url: `${base.protocol}//${host}${path}${search}`, host, path, search };
  }

  async function request(
    method: string,
    bucket: string,
    key: string | null,
    {
      query = [],
      headers = {},
      body = null,
      unsigned = false,
    }: { query?: [string, string][]; headers?: Record<string, string>; body?: Buffer | null; unsigned?: boolean } = {},
  ): Promise<ApiResponse> {
    const target = address(bucket, key, query);
    const signer = unsigned ? null : typeof credentials === "function" ? await credentials() : credentials;
    const sent = signer
      ? signS3Request({ method, host: target.host, path: target.path, search: target.search, headers, body, region, credentials: signer, now: now() })
      : { ...headers };
    // A redirect is never followed: it would resend the body and the session token to another host, and that host's
    // answer would read as this store's. The status is named; the Location is not (it can hold a signed query).
    const response = await fetchImpl(target.url, {
      method,
      headers: sent,
      redirect: "manual",
      ...(body ? { body } : {}),
      ...(timeout ? { signal: AbortSignal.timeout(timeout) } : {}),
    });
    server = response.headers?.get("server") ?? server;
    if (response.status >= 300 && response.status < 400)
      throw new StoreError(`${method} ${s3Url(bucket, key ?? "")}: ${response.status} a redirect, refused`, "", response.status);
    return response;
  }

  /** The body of an answer, refused when larger than maxBytes. */
  async function bodyOf(what: string, response: ApiResponse): Promise<Buffer> {
    const tooLarge = () => new StoreError(`${what}: larger than ${maxBytes} bytes`, "");
    if (Number(response.headers?.get("content-length") ?? 0) > maxBytes) throw tooLarge();
    // A body sent without a content-length is read only up to the cap.
    const reader = (response as { body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null }).body?.getReader?.();
    if (reader) {
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw tooLarge();
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks);
    }
    const body = response.arrayBuffer ? Buffer.from(await response.arrayBuffer()) : Buffer.from(await response.text());
    if (body.length > maxBytes) throw tooLarge();
    return body;
  }

  async function failure(what: string, response: ApiResponse, kind: typeof StoreError = StoreError): Promise<StoreError> {
    const text = (await bodyOf(what, response).catch(() => Buffer.from(""))).toString("utf8");
    const code = element(text, "Code") ?? "";
    const message = element(text, "Message") ?? "";
    const detail = [code, message].filter(Boolean).join(": ").slice(0, errorTextLength);
    return new kind(`${what}: ${response.status}${detail ? ` ${detail}` : ""}`, detail, response.status);
  }

  /** Throws ProbeRequired unless a write to `bucket`/`key` is allowed (see S3StoreOptions.writes). */
  async function gate(bucket: string, key: string): Promise<void> {
    const url = s3Url(bucket, key);
    const refuse = (why: string): never => {
      throw new ProbeRequired(`${url}: refused: ${why}; run offmenu doctor --probe-storage`, why);
    };
    if (writes === "read-only") return refuse("this store only reads");
    if (writes === "probe") {
      if (!key.startsWith(PROBE.prefix)) refuse(`the capability probe writes only under ${PROBE.prefix}`);
      return;
    }
    if (key.startsWith(PROBE.prefix)) refuse(`only the capability probe writes under ${PROBE.prefix}`);
    if ("pod" in writes) {
      if (bucket !== writes.pod.bucket) refuse(`a pod's store writes only to ${writes.pod.bucket}`);
      return;
    }
    if (passed.has(bucket)) return;
    const purpose = (Object.keys(writes.buckets) as BucketPurpose[]).find((p) => writes.buckets[p] === bucket);
    if (!purpose) refuse(`${bucket} is not one of the installation's buckets`);
    const recordKey = probeRecordKey(bucket);
    const where = s3Url(writes.probeRecords, recordKey);
    const head = await request("HEAD", writes.probeRecords, recordKey);
    if (head.status === 404) refuse(`no capability probe record for ${bucket} (${where} is missing)`);
    if (!head.ok) throw await failure(`read ${where}`, head);
    const etag = head.headers?.get("etag") ?? "";
    const created = Date.parse(head.headers?.get("last-modified") ?? "");
    const serverNow = Date.parse(head.headers?.get("date") ?? "");
    if (!ETAG.test(etag)) refuse(`${where} has no ETag`);
    const read = await request("GET", writes.probeRecords, recordKey, { headers: { "if-match": etag } });
    if (!read.ok) refuse(`${where} changed or could not be read (${read.status})`);
    let record: unknown;
    try {
      record = JSON.parse(await read.text());
    } catch {
      refuse(`${where} is not JSON`);
    }
    const problem = probeRecordProblem(record, { bucket, purpose: purpose!, profile: writes.profile, endpoint: recordOrigin, created, serverNow });
    if (problem) refuse(`${where}: ${problem}`);
    passed.add(bucket);
  }

  async function listPage(bucket: string, prefix: string, recursive: boolean, token: string | undefined, maxKeys?: number) {
    const query: [string, string][] = [
      ["list-type", "2"],
      ["prefix", prefix],
    ];
    if (!recursive) query.push(["delimiter", "/"]);
    if (maxKeys !== undefined) query.push(["max-keys", String(maxKeys)]);
    if (token !== undefined) query.push(["continuation-token", token]);
    return request("GET", bucket, null, { query });
  }

  return {
    guarantees: S3_GUARANTEES,
    endpoint: recordOrigin,
    url: s3Url,
    serverName: () => server,
    async serverTime(bucket, scratch) {
      const what = `server time of ${s3Url(bucket, "")}`;
      const response = await listPage(bucket, scratch, true, undefined, 0);
      if (response.status === 404) throw await failure(what, response, BucketMissing);
      if (!response.ok) throw await failure(what, response);
      const time = Date.parse(response.headers?.get("date") ?? "");
      if (!Number.isFinite(time)) throw new StoreError(`${what}: the response has no Date header`, "");
      return new Date(time).toISOString();
    },
    async list<F extends ObjectField = ObjectField>(bucket: string, prefix: string, options: ListOptions<F>): Promise<Listed<F>[]> {
      const fields = (options.fields ?? FIELDS) as readonly F[];
      const what = `list ${s3Url(bucket, prefix)}`;
      const out: Listed<F>[] = [];
      const seen = new Set<string>();
      let token: string | undefined;
      for (let page = 0; ; page += 1) {
        if (maxPages !== undefined && page >= maxPages) throw new StoreError(`${what}: more than ${maxPages} pages`, "");
        const response = await listPage(bucket, prefix, options.recursive, token);
        if (response.status === 404) throw await failure(what, response, BucketMissing);
        if (!response.ok) throw await failure(what, response);
        const xml = (await bodyOf(what, response)).toString("utf8");
        if (!/<ListBucketResult[\s>]/.test(xml)) throw new StoreError(`${what}: not a ListObjectsV2 answer`, "");
        for (const [, block] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = element(block, "Key");
          if (key === undefined) throw new StoreError(`${what}: an entry without a key`, "");
          const etag = element(block, "ETag");
          const modified = element(block, "LastModified");
          const size = element(block, "Size");
          out.push(
            toListed(
              key,
              { revision: etag, md5: md5Of(etag), created: modified, updated: modified, size: size === undefined ? undefined : Number(size) },
              fields,
            ),
          );
        }
        // A listing is complete only when the server says so: a missing or odd IsTruncated, a truncated page without a
        // token, or a token seen before is an error, never the end.
        const truncated = element(xml, "IsTruncated");
        if (truncated === "false") return out;
        if (truncated !== "true") throw new StoreError(`${what}: the answer does not say whether the listing is complete`, "");
        const next = element(xml, "NextContinuationToken");
        if (!next) throw new StoreError(`${what}: a truncated listing without a continuation token`, "");
        if (seen.has(next)) throw new StoreError(`${what}: the server repeated a continuation token`, "");
        seen.add(next);
        token = next;
      }
    },
    async get(bucket, key, { revision }: { revision?: Revision } = {}) {
      const what = `read ${s3Url(bucket, key)}`;
      const response = await request("GET", bucket, key, { headers: revision === undefined ? {} : { "if-match": asEtag(revision) } });
      if (response.status === 404 || (revision !== undefined && response.status === 412)) {
        if (revision === undefined) return null;
        throw await failure(what, response, RevisionGone);
      }
      if (!response.ok) throw await failure(what, response);
      const body = await bodyOf(what, response);
      const etag = response.headers?.get("etag");
      return etag ? { body, revision: asRevision(etag) } : { body };
    },
    async head<F extends ObjectField = ObjectField>(bucket: string, key: string, options: { fields?: readonly F[] } = {}): Promise<Listed<F> | null> {
      const fields = (options.fields ?? FIELDS) as readonly F[];
      const response = await request("HEAD", bucket, key);
      if (response.status === 404) return null;
      if (!response.ok) throw await failure(`head ${s3Url(bucket, key)}`, response);
      const etag = response.headers?.get("etag") ?? undefined;
      const modified = Date.parse(response.headers?.get("last-modified") ?? "");
      const time = Number.isFinite(modified) ? new Date(modified).toISOString() : undefined;
      const length = response.headers?.get("content-length");
      return toListed(key, { revision: etag, md5: md5Of(etag), created: time, updated: time, size: length ? Number(length) : undefined }, fields);
    },
    async put(bucket, key, body, options: PutOptions & Precondition = {}) {
      const what = `write ${s3Url(bucket, key)}`;
      const condition = etagCondition(options);
      await gate(bucket, key);
      const headers: Record<string, string> = { "content-type": options.contentType ?? "application/octet-stream", ...condition };
      if (options.cacheControl) headers["cache-control"] = options.cacheControl;
      const response = await request("PUT", bucket, key, { headers, body });
      // A write at a revision of a key that is gone: S3 answers 404, Cloud Storage 412; both mean "changed since read".
      const gone = response.status === 404 && condition["if-match"] !== undefined;
      if (response.status === 412 || response.status === 409 || gone) throw await failure(what, response, PreconditionFailed);
      if (!response.ok) throw await failure(what, response);
      const etag = response.headers?.get("etag");
      return etag ? asRevision(etag) : null;
    },
    async delete(bucket, key, options: Precondition = {}) {
      const what = `delete ${s3Url(bucket, key)}`;
      const condition = etagCondition(options);
      await gate(bucket, key);
      if (!condition["if-match"]) {
        // S3 answers 204 whether or not the key existed: a head first tells "absent".
        const head = await request("HEAD", bucket, key);
        if (head.status === 404) return "absent";
        if (!head.ok) throw await failure(what, head);
      }
      const response = await request("DELETE", bucket, key, { headers: condition });
      if (response.status === 412 || response.status === 409) throw await failure(what, response, PreconditionFailed);
      if (!response.ok) throw await failure(what, response);
      return "deleted";
    },
    async createBucket(bucket, { objectLockDays } = {}) {
      if (writes !== "probe") throw new ProbeRequired(`${s3Url(bucket, "")}: refused: only the capability probe's store creates buckets`, "");
      if (objectLockDays !== undefined && !(Number.isInteger(objectLockDays) && objectLockDays > 0 && objectLockDays <= 36500))
        throw new TypeError("objectLockDays is a whole number of days from 1 to 36500");
      const made = await request("PUT", bucket, null, { headers: objectLockDays ? { "x-amz-bucket-object-lock-enabled": "true" } : {} });
      let result: "created" | "exists" = "created";
      if (made.status === 409) {
        const code = element((await bodyOf("create bucket", made)).toString("utf8"), "Code");
        if (code !== "BucketAlreadyOwnedByYou") throw new StoreError(`create ${s3Url(bucket, "")}: 409 ${code ?? ""}`.trim(), code ?? "", 409);
        result = "exists";
      } else if (!made.ok) throw await failure(`create ${s3Url(bucket, "")}`, made);
      if (objectLockDays) {
        const rule = Buffer.from(
          `<ObjectLockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>${objectLockDays}</Days></DefaultRetention></Rule></ObjectLockConfiguration>`,
        );
        const lock = await request("PUT", bucket, null, {
          query: [["object-lock", ""]],
          headers: { "content-type": "application/xml", "content-md5": createHash("md5").update(rule).digest("base64") },
          body: rule,
        });
        if (!lock.ok) throw await failure(`object lock of ${s3Url(bucket, "")}`, lock);
      }
      return result;
    },
    async unsignedStatus(bucket, key) {
      return (await request("GET", bucket, key, { unsigned: true })).status;
    },
    async objectLock(bucket) {
      const versioning = await request("GET", bucket, null, { query: [["versioning", ""]] });
      if (!versioning.ok) throw await failure(`versioning of ${s3Url(bucket, "")}`, versioning);
      const lock = await request("GET", bucket, null, { query: [["object-lock", ""]] });
      if (!lock.ok && lock.status !== 404) throw await failure(`object lock of ${s3Url(bucket, "")}`, lock);
      const rule = lock.ok ? (await bodyOf("object lock", lock)).toString("utf8") : "";
      const years = Number(element(rule, "Years") ?? Number.NaN);
      const days = Number.isFinite(years) ? years * 365 : Number(element(rule, "Days") ?? Number.NaN);
      return {
        versioning: element((await bodyOf("versioning", versioning)).toString("utf8"), "Status") === "Enabled",
        days: Number.isFinite(days) ? days : null,
      };
    },
  };
}
