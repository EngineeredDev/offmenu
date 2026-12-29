// A pod's S3 credential from its web-identity token.
// The pod's projected ServiceAccount token is exchanged at the configured STS endpoint with
// AssumeRoleWithWebIdentity for the role in AWS_ROLE_ARN; the answer's key pair and session token sign the pod's S3
// requests (sigv4.ts) until five minutes before they expire. The same exchange Litestream's SDK and the static fetcher
// make (providers/storage/pod/s3.ts sets the four variables).
//
//   POST <AWS_ENDPOINT_URL_STS>/   Action=AssumeRoleWithWebIdentity&Version=2011-06-15&RoleArn=…&RoleSessionName=…&WebIdentityToken=…
//
// The token goes only in the request body, to the configured endpoint over https, and never to a redirect (any 3xx is an
// error). An error carries the status and the server's <Code> only, never the body (it could echo the token). The
// answer is read up to 64 KiB; every credential must be in its own alphabet before it reaches a header.
//
// node: modules and this folder only.
import { readFileSync } from "node:fs";

import type { Credentials } from "./sigv4.ts";
import type { ApiFetch } from "./gcs.ts";

export interface WebIdentityOptions {
  /** https://<host>[:<port>], from AWS_ENDPOINT_URL_STS. */
  stsEndpoint: string;
  roleArn: string;
  tokenFile: string;
  sessionName: string;
  fetchImpl?: ApiFetch;
  now?: () => number;
  /** Only tests: an http:// endpoint (a fake STS on loopback). */
  testOnlyAllowHttp?: boolean;
}

const ACCESS_KEY = /^[A-Z0-9]{16,128}$/;
const SECRET = /^[A-Za-z0-9/+=]{16,256}$/;
const SESSION_TOKEN = /^[A-Za-z0-9/+=]{16,8192}$/;
const ROLE_ARN = /^arn:[a-z-]+:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,128}$/;
const SESSION_NAME = /^[A-Za-z0-9+=,.@_-]{2,64}$/;
const MAX_ANSWER = 64 * 1024;

const element = (xml: string, tag: string): string | undefined => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];

/**
 * The answer's text, read up to MAX_ANSWER bytes and no further: a body sent without a
 * content-length is read through its stream and cancelled at the cap (as s3.ts bodyOf does).
 */
async function answerText(response: Awaited<ReturnType<ApiFetch>>): Promise<string> {
  const tooLarge = () => new Error(`AssumeRoleWithWebIdentity: an answer of more than ${MAX_ANSWER} bytes`);
  const reader = (response as { body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null }).body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_ANSWER) throw tooLarge();
    return text;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The credential source of one role: exchanges the token when there is no credential, or five minutes before it expires. */
export function webIdentityCredentials({
  stsEndpoint,
  roleArn,
  tokenFile,
  sessionName,
  fetchImpl = fetch as unknown as ApiFetch,
  now = Date.now,
  testOnlyAllowHttp = false,
}: WebIdentityOptions): () => Promise<Credentials> {
  const base = new URL(stsEndpoint);
  if (
    !(base.protocol === "https:" || (testOnlyAllowHttp && base.protocol === "http:")) ||
    (base.pathname !== "/" && base.pathname !== "") ||
    base.search ||
    base.username
  )
    throw new TypeError("the STS endpoint is https://<host>[:<port>] with no path, query or user");
  if (!ROLE_ARN.test(roleArn)) throw new TypeError("AWS_ROLE_ARN is not a role ARN");
  if (!SESSION_NAME.test(sessionName)) throw new TypeError("the role session name is 2 to 64 of A-Z a-z 0-9 + = , . @ _ -");
  let cached: { credentials: Credentials; until: number } | null = null;
  return async () => {
    if (cached && cached.until > now()) return cached.credentials;
    let token: string;
    try {
      token = readFileSync(tokenFile, "utf8").trim();
    } catch (error) {
      throw new Error(`no web-identity token at ${tokenFile} (${error.code ?? error.message})`, { cause: error });
    }
    if (!/^[A-Za-z0-9._-]{16,8192}$/.test(token)) throw new Error(`the web-identity token at ${tokenFile} is not a JWT`);
    const body = new URLSearchParams({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: roleArn,
      RoleSessionName: sessionName,
      DurationSeconds: "3600",
      WebIdentityToken: token,
    }).toString();
    const response = await fetchImpl(`${base.origin}/`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8", accept: "application/xml" },
      body: Buffer.from(body),
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    } as Parameters<ApiFetch>[1]);
    if (response.status >= 300 && response.status < 400) throw new Error(`AssumeRoleWithWebIdentity: ${response.status} a redirect, refused`);
    const length = Number(response.headers?.get("content-length") ?? "0");
    if (length > MAX_ANSWER) throw new Error(`AssumeRoleWithWebIdentity: an answer of ${length} bytes, more than ${MAX_ANSWER}`);
    const text = await answerText(response);
    if (!response.ok) {
      const code = element(text, "Code");
      throw new Error(`AssumeRoleWithWebIdentity: ${response.status}${code && /^[A-Za-z.]{1,64}$/.test(code) ? ` ${code}` : ""}`);
    }
    const accessKeyId = element(text, "AccessKeyId");
    const secretAccessKey = element(text, "SecretAccessKey");
    const sessionToken = element(text, "SessionToken");
    const expiration = Date.parse(element(text, "Expiration") ?? "");
    if (
      !accessKeyId ||
      !ACCESS_KEY.test(accessKeyId) ||
      !secretAccessKey ||
      !SECRET.test(secretAccessKey) ||
      !sessionToken ||
      !SESSION_TOKEN.test(sessionToken)
    )
      throw new Error("AssumeRoleWithWebIdentity: the answer holds no usable credential");
    if (Number.isNaN(expiration)) throw new Error("AssumeRoleWithWebIdentity: the answer holds no expiration");
    const credentials = { accessKeyId, secretAccessKey, sessionToken };
    cached = { credentials, until: Math.min(expiration, now() + 3600_000) - 300_000 };
    return credentials;
  };
}

/** The credential source of a pod from its environment (providers/storage/pod/s3.ts): the four AWS_* variables. */
export function podCredentials(env: Record<string, string | undefined>, sessionName: string, fetchImpl?: ApiFetch): () => Promise<Credentials> {
  for (const name of ["AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ENDPOINT_URL_STS"]) {
    if (!env[name]) throw new Error(`the pod's S3 credential needs ${name}`);
  }
  return webIdentityCredentials({
    stsEndpoint: env.AWS_ENDPOINT_URL_STS!,
    roleArn: env.AWS_ROLE_ARN!,
    tokenFile: env.AWS_WEB_IDENTITY_TOKEN_FILE!,
    sessionName,
    fetchImpl,
  });
}
