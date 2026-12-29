// AWS Signature Version 4, for the S3 store in s3.ts:
// header-based signing of one request with node:crypto, no dependency. The canonical request follows AWS's
// "Create a signed AWS API request" page: the method, the path as sent (S3 encodes it once and never normalizes it),
// the query sorted by encoded name then value, the headers in lowercase with their values trimmed and inner spaces
// collapsed, the signed header names, and the payload's SHA-256.
//
// node: modules only: s3.ts may be loaded by exported code.
import { createHash, createHmac } from "node:crypto";

/** A signing credential. The secret never leaves sign(): no message, log line or thrown object holds it. */
export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** SHA-256 of the empty body, hex. */
export const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

export const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986 percent-encoding of UTF-8 bytes: every byte but A-Z a-z 0-9 - . _ ~ (and "/" when kept) becomes %XX. */
export function uriEncode(text: string, keepSlash = false): string {
  let out = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const c = String.fromCharCode(byte);
    if (
      (c >= "A" && c <= "Z") ||
      (c >= "a" && c <= "z") ||
      (c >= "0" && c <= "9") ||
      c === "-" ||
      c === "." ||
      c === "_" ||
      c === "~" ||
      (keepSlash && c === "/")
    )
      out += c;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** What canonicalRequest() signs: the encoded path as sent, the query as decoded pairs, the headers as pairs (a name may repeat). */
export interface CanonicalInput {
  method: string;
  /** The path exactly as it is sent, already encoded; "" is "/". */
  path: string;
  query: [string, string][];
  headers: [string, string][];
  /** Hex SHA-256 of the body, or UNSIGNED-PAYLOAD. */
  payloadHash: string;
}

const COMPARE = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The canonical request and its signed header names. */
export function canonicalRequest({ method, path, query, headers, payloadHash }: CanonicalInput): { text: string; signedHeaders: string } {
  const encodedQuery = query
    .map(([name, value]) => [uriEncode(name), uriEncode(value)] as const)
    .sort((a, b) => COMPARE(a[0], b[0]) || COMPARE(a[1], b[1]))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const byName = new Map<string, string[]>();
  for (const [name, value] of headers) {
    const key = name.trim().toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), value.trim().replace(/\s+/g, " ")]);
  }
  const names = [...byName.keys()].sort(COMPARE);
  const canonicalHeaders = names.map((name) => `${name}:${byName.get(name)!.join(",")}\n`).join("");
  const signedHeaders = names.join(";");
  return { text: [method.toUpperCase(), path || "/", encodedQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n"), signedHeaders };
}

/** The credential scope: <yyyymmdd>/<region>/<service>/aws4_request. */
export const credentialScope = (amzDate: string, region: string, service: string): string => `${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`;

export const stringToSign = (canonical: string, amzDate: string, scope: string): string =>
  ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");

/** The hex signature of `toSign` with the key derived from the secret, the date, the region and the service. */
export function signature(secretAccessKey: string, amzDate: string, region: string, service: string, toSign: string): string {
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, amzDate.slice(0, 8)), region), service), "aws4_request");
  return createHmac("sha256", key).update(toSign, "utf8").digest("hex");
}

/** 20150830T123600Z */
export const amzDate = (time: Date): string =>
  time
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

/** The Authorization header's value for a canonical input that already holds host and x-amz-date (and the token, when there is one). */
export function authorization(input: CanonicalInput, credentials: Credentials, date: string, region: string, service: string): string {
  const { text, signedHeaders } = canonicalRequest(input);
  const scope = credentialScope(date, region, service);
  const sig = signature(credentials.secretAccessKey, date, region, service, stringToSign(text, date, scope));
  return `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
}

/** The decoded name and value pairs of a query string built with uriEncode ("a=1&b=" or ""). */
export function queryPairs(search: string): [string, string][] {
  const text = search.startsWith("?") ? search.slice(1) : search;
  if (!text) return [];
  return text.split("&").map((part) => {
    const at = part.indexOf("=");
    const [name, value] = at < 0 ? [part, ""] : [part.slice(0, at), part.slice(at + 1)];
    return [decodeURIComponent(name), decodeURIComponent(value)];
  });
}

/**
 * The headers an S3 request sends, signed: host (signed, not sent: fetch sets it from the URL), x-amz-date,
 * x-amz-content-sha256, x-amz-security-token with a session token, the caller's headers, and Authorization.
 */
export function signS3Request({
  method,
  host,
  path,
  search,
  headers,
  body,
  region,
  credentials,
  now,
}: {
  method: string;
  host: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: Buffer | null;
  region: string;
  credentials: Credentials;
  now: Date;
}): Record<string, string> {
  const date = amzDate(now);
  const sent: Record<string, string> = {
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    "x-amz-date": date,
    "x-amz-content-sha256": body && body.length ? sha256Hex(body) : EMPTY_SHA256,
  };
  if (credentials.sessionToken) sent["x-amz-security-token"] = credentials.sessionToken;
  const input: CanonicalInput = {
    method,
    path,
    query: queryPairs(search),
    headers: [["host", host], ...Object.entries(sent)],
    payloadHash: sent["x-amz-content-sha256"],
  };
  return { ...sent, authorization: authorization(input, credentials, date, region, "s3") };
}
