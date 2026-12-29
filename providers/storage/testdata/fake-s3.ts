// An in-memory S3 server behind a fetch function, for the store, probe and slot claim tests (no
// socket, like memory-json-api.ts). It speaks the part of the S3 protocol s3.ts uses: ListObjectsV2 (pages of 3,
// continuation tokens), GetObject (If-Match), HeadObject, PutObject (If-None-Match: *, If-Match), DeleteObject
// (If-Match), the bucket's versioning and Object Lock, Date and Server headers. With `credentials` it checks every
// request's Signature Version 4 header (sigv4.ts) and answers 403 SignatureDoesNotMatch as AWS does, with the
// signature and the string to sign in the body, so the tests can prove the store never repeats them.
//
// Each guarantee can be turned off (`off`), for the probe's tests: a server that ignores a condition, an ETag that is
// not the MD5, a listing that lags, no Date header, a public bucket. `conflicts409` answers a failed condition with
// AWS's 409 ConditionalRequestConflict instead of 412.
import { createHash } from "node:crypto";

import { canonicalRequest, credentialScope, queryPairs, signature, stringToSign } from "../sigv4.ts";
import type { Credentials } from "../sigv4.ts";

export type FakeS3Guarantee = "createOnly" | "conditionalReplace" | "conditionalDelete" | "etagMd5" | "strongListing" | "dateHeader" | "privateRead";

export interface FakeS3Options {
  buckets: string[];
  /** The endpoint's host as the store addresses it (path style). */
  host?: string;
  /** Checked on every request; absent: unsigned requests are served (the local profile's server). */
  credentials?: Credentials;
  region?: string;
  pageSize?: number;
  off?: FakeS3Guarantee[];
  conflicts409?: boolean;
  /** The server's clock: object times and the Date header. */
  now?: () => Date;
  /** Per bucket: versioning and the default Object Lock retention in days. */
  lock?: Record<string, { versioning: boolean; days: number | null }>;
}

interface S3Object {
  bytes: Buffer;
  etag: string;
  modified: Date;
  contentType: string;
}

const xmlEscape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function fakeS3({
  buckets,
  host = "s3.test:9000",
  credentials,
  region = "us-east-1",
  pageSize = 3,
  off = [],
  conflicts409 = false,
  now = () => new Date(),
  lock = {},
}: FakeS3Options) {
  const store = new Map<string, Map<string, S3Object>>(buckets.map((b) => [b, new Map()]));
  const requests: { method: string; url: URL; headers: Record<string, string> }[] = [];
  const isOff = (g: FakeS3Guarantee) => off.includes(g);
  // Keys written since the last listing, hidden from the next one when strong listing is off.
  const lagging = new Set<string>();
  let writes = 0;

  const headersOf = (extra: Record<string, string> = {}) => {
    const h: Record<string, string> = { server: "FakeS3/1", ...extra };
    if (!isOff("dateHeader")) h.date = now().toUTCString();
    return h;
  };
  const xml = (status: number, body: string, extra: Record<string, string> = {}) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, { status, headers: headersOf({ "content-type": "application/xml", ...extra }) });
  const error = (status: number, code: string, message: string, more = "") => xml(status, `<Error><Code>${code}</Code><Message>${message}</Message>${more}</Error>`);
  const refused = () => (conflicts409 ? error(409, "ConditionalRequestConflict", "A conflicting conditional operation is in progress") : error(412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold"));
  const etagOf = (bytes: Buffer) => {
    const md5 = createHash("md5").update(bytes).digest("hex");
    return isOff("etagMd5") ? `"${createHash("md5").update(md5).digest("hex")}"` : `"${md5}"`;
  };

  /** null when the request is signed right (or no credentials are set), else the 403 to answer. */
  function checkSignature(method: string, url: URL, headers: Record<string, string>, body: Buffer): Response | null {
    if (!credentials) return null;
    const auth = headers.authorization;
    if (!auth) return isOff("privateRead") && method === "GET" ? null : error(403, "AccessDenied", "Access Denied");
    const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
    if (!match || match[1] !== credentials.accessKeyId) return error(403, "InvalidAccessKeyId", "The access key Id you provided does not exist in our records.");
    const date = headers["x-amz-date"] ?? "";
    const signed = match[3].split(";");
    const pairs: [string, string][] = signed.map((name) => [name, name === "host" ? url.host : (headers[name] ?? "")]);
    const hash = createHash("sha256").update(body).digest("hex");
    if (headers["x-amz-content-sha256"] !== hash) return error(400, "XAmzContentSHA256Mismatch", "The provided 'x-amz-content-sha256' header does not match what was computed.");
    const { text } = canonicalRequest({ method, path: url.pathname, query: queryPairs(url.search), headers: pairs, payloadHash: hash });
    const toSign = stringToSign(text, date, credentialScope(date, region, "s3"));
    const expected = signature(credentials.secretAccessKey, date, region, "s3", toSign);
    if (match[2] !== credentialScope(date, region, "s3") || expected !== match[4] || !signed.includes("x-amz-date") || !signed.includes("host"))
      return error(
        403,
        "SignatureDoesNotMatch",
        "The request signature we calculated does not match the signature you provided.",
        `<AWSAccessKeyId>${match[1]}</AWSAccessKeyId><StringToSign>${xmlEscape(toSign)}</StringToSign><SignatureProvided>${match[4]}</SignatureProvided><CanonicalRequest>${xmlEscape(text)}</CanonicalRequest>`,
      );
    if (credentials.sessionToken && headers["x-amz-security-token"] !== credentials.sessionToken) return error(403, "InvalidToken", "The provided token is malformed or otherwise invalid.");
    return null;
  }

  async function fetchImpl(target: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}): Promise<Response> {
    const url = new URL(target);
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    requests.push({ method, url, headers });
    const body = Buffer.from(init.body ?? "");
    if (url.host !== host) return error(400, "InvalidRequest", `unexpected host ${url.host}`);
    const denied = checkSignature(method, url, headers, body);
    if (denied) return denied;
    const [, bucketName, ...rest] = url.pathname.split("/");
    const key = rest.length ? decodeURIComponent(rest.join("/")) : null;
    const query = new URLSearchParams(url.search);
    // CreateBucket (with Object Lock on request) and PutObjectLockConfiguration, for offmenu up.
    if (key === null && method === "PUT" && !query.toString()) {
      if (store.has(bucketName)) return error(409, "BucketAlreadyOwnedByYou", "Your previous request to create the named bucket succeeded and you already own it.");
      store.set(bucketName, new Map());
      if (headers["x-amz-bucket-object-lock-enabled"] === "true") lock[bucketName] = { versioning: true, days: null };
      return new Response("", { status: 200, headers: headersOf() });
    }
    if (key === null && method === "PUT" && query.has("object-lock")) {
      if (!store.has(bucketName)) return error(404, "NoSuchBucket", "The specified bucket does not exist");
      if (!lock[bucketName]?.versioning) return error(409, "InvalidBucketState", "Object Lock configuration cannot be enabled on existing buckets");
      const md5 = createHash("md5").update(body).digest("base64");
      if (headers["content-md5"] !== md5) return error(400, "InvalidDigest", "The Content-MD5 you specified was invalid");
      const days = /<Days>([0-9]+)<\/Days>/.exec(body.toString("utf8"))?.[1];
      lock[bucketName] = { versioning: true, days: days ? Number(days) : null };
      return new Response("", { status: 200, headers: headersOf() });
    }
    const objects = store.get(bucketName);
    if (!objects) return error(404, "NoSuchBucket", "The specified bucket does not exist");

    if (key === null && method === "GET") {
      if (query.has("versioning")) return xml(200, `<VersioningConfiguration><Status>${lock[bucketName]?.versioning ? "Enabled" : "Suspended"}</Status></VersioningConfiguration>`);
      if (query.has("object-lock")) {
        const days = lock[bucketName]?.days;
        if (days === undefined || days === null) return error(404, "ObjectLockConfigurationNotFoundError", "Object Lock configuration does not exist for this bucket");
        return xml(200, `<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>${days}</Days></DefaultRetention></Rule></ObjectLockConfiguration>`);
      }
      if (query.get("list-type") !== "2") return error(400, "InvalidRequest", "only ListObjectsV2");
      const prefix = query.get("prefix") ?? "";
      const flat = query.get("delimiter") === "/";
      const maxKeys = Math.min(Number(query.get("max-keys") ?? pageSize), pageSize);
      const names = [...objects.keys()]
        .filter((n) => n.startsWith(prefix) && (!flat || !n.slice(prefix.length).includes("/")))
        .filter((n) => !(isOff("strongListing") && lagging.has(`${bucketName}/${n}`)))
        .sort();
      lagging.clear();
      const start = Number(query.get("continuation-token") ?? 0);
      const page = names.slice(start, start + maxKeys);
      const truncated = start + maxKeys < names.length && maxKeys > 0;
      const contents = page
        .map((n) => {
          const o = objects.get(n)!;
          const modified = new Date(Math.floor(o.modified.getTime() / 1000) * 1000).toISOString();
          return `<Contents><Key>${xmlEscape(n)}</Key><LastModified>${modified}</LastModified><ETag>${xmlEscape(o.etag)}</ETag><Size>${o.bytes.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
        })
        .join("");
      return xml(
        200,
        `<ListBucketResult><Name>${bucketName}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${contents}${truncated ? `<NextContinuationToken>${start + maxKeys}</NextContinuationToken>` : ""}</ListBucketResult>`,
      );
    }
    if (key === null) return error(400, "InvalidRequest", `unexpected ${method} on a bucket`);
    const object = objects.get(key);
    const locked = Boolean(lock[bucketName]?.days);
    if (method === "PUT") {
      if (headers["if-none-match"] === "*" && object && !isOff("createOnly")) return refused();
      if (headers["if-match"] !== undefined && !isOff("conditionalReplace") && (!object || object.etag !== headers["if-match"]))
        return object ? refused() : error(404, "NoSuchKey", "The specified key does not exist.");
      if (object && locked) return error(403, "AccessDenied", "Object Lock keeps this object");
      const etag = etagOf(body);
      objects.set(key, { bytes: body, etag, modified: now(), contentType: headers["content-type"] ?? "application/octet-stream" });
      lagging.add(`${bucketName}/${key}`);
      writes += 1;
      return new Response(null, { status: 200, headers: headersOf({ etag }) });
    }
    if (!object) return method === "HEAD" ? new Response(null, { status: 404, headers: headersOf() }) : error(404, "NoSuchKey", "The specified key does not exist.");
    if (method === "DELETE") {
      if (headers["if-match"] !== undefined && !isOff("conditionalDelete") && object.etag !== headers["if-match"]) return refused();
      if (locked) return error(403, "AccessDenied", "Object Lock keeps this object");
      objects.delete(key);
      writes += 1;
      return new Response(null, { status: 204, headers: headersOf() });
    }
    if (method === "GET" || method === "HEAD") {
      if (headers["if-match"] !== undefined && object.etag !== headers["if-match"]) return method === "HEAD" ? new Response(null, { status: 412, headers: headersOf() }) : refused();
      const meta = { etag: object.etag, "last-modified": object.modified.toUTCString(), "content-length": String(object.bytes.length), "content-type": object.contentType };
      return new Response(method === "HEAD" ? null : object.bytes, { status: 200, headers: headersOf(meta) });
    }
    return error(405, "MethodNotAllowed", `unexpected ${method}`);
  }

  /** Puts an object as another writer would (no request recorded). */
  const put = (bucket: string, key: string, text: string) => {
    const bytes = Buffer.from(text);
    store.get(bucket)!.set(key, { bytes, etag: etagOf(bytes), modified: now(), contentType: "application/json" });
  };
  return { fetchImpl, requests, store, put, writes: () => writes, endpoint: `http://${host}` };
}
