// The stand-in identity gateway of the local profile.
// It plays the Twingate Gateway's part on a laptop: it signs a short-lived token for the identity the
// visitor chose, puts it in the token header and forwards the request to Envoy, which checks it with
// the same policy objects as in the cloud. It also serves its public key set to Envoy.
//
// One dependency-free program, mounted from a ConfigMap into the pinned Node image. Two listeners:
//   browser  (STANDIN_BROWSER_PORT)  the laptop's requests, through the NodePort Service standin-browser
//   keys     (STANDIN_KEYS_PORT)     GET /jwks.json for Envoy, GET /healthz for the kubelet
//
// It refuses to start unless its settings say profile "local" and the reserved local issuer
//. The signing key is read from a mounted Secret; it is never logged,
// served or written anywhere.
import { createHash, createHmac, createPrivateKey, hkdfSync, randomUUID, sign, timingSafeEqual } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

export const LOCAL_PROFILE = "local";
export const LOCAL_ISSUER = "offmenu-local";
export const LOCAL_AUDIENCE = "offmenu-local";
export const COOKIE = "offmenu-identity";
export const IDENTITY_PATH = "/.offmenu/identity";
export const TOKEN_SECONDS = 300;
export const DEFAULT_UPSTREAM = "envoy-offmenu.envoy-gateway-system.svc.cluster.local:80";

const COOKIE_SECONDS = 30 * 86_400;
const MAX_FORM_BYTES = 4096;
const MAX_GROUPS = 20;
const MAX_PRESETS = 20;
const UPSTREAM_IDLE_MS = 300_000;
const UPGRADED_IDLE_MS = 3_600_000;

const EMAIL = /^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?@([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const GROUP = /^[A-Za-z0-9]([A-Za-z0-9 ._-]{0,62}[A-Za-z0-9])?$/;
const HEADER_NAME = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST = /^([A-Za-z0-9.-]{1,253})(?::([0-9]{1,5}))?$/;

/** What the program is told about the installation: one JSON file, rendered from the local configuration. */
export interface Settings {
  profile: "local";
  domain: string;
  issuer: string;
  audience: string;
  tokenHeader: string;
  userHeader: string;
  presets: Identity[];
}

/** The identity a visitor chose: a username (an email address) and group names. */
export interface Identity {
  user: string;
  groups: string[];
}

/** The public half of the signing key, as served to Envoy. */
export type PublicJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid: string;
  alg: "ES256";
  use: "sig";
};

export interface SigningKey {
  privateKey: KeyObject;
  jwk: PublicJwk;
  kid: string;
  cookieKey: Buffer;
}

export interface Upstream {
  host: string;
  port: number;
}

export type Log = (line: Record<string, unknown>) => void;

export interface BrowserOptions {
  settings: Settings;
  key: SigningKey;
  upstream: Upstream;
  log: Log;
  upstreamIdleMs?: number;
  now?: () => number;
}

const clip = (value: unknown, length = 100) => (typeof value === "string" ? value.slice(0, length) : JSON.stringify(value)?.slice(0, length));

/** The settings, checked. Throws one line per problem, `settings: <key>: <problem>`. */
export function parseSettings(value: unknown): Settings {
  const problems: string[] = [];
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  const v = (isObject ? value : {}) as Record<string, unknown>;
  if (!isObject) problems.push("settings: must be a JSON object");
  const fields = ["profile", "domain", "issuer", "audience", "tokenHeader", "userHeader", "presets"];
  for (const key of Object.keys(v)) if (!fields.includes(key)) problems.push(`settings: ${key}: is not an allowed field`);
  if (v.profile !== LOCAL_PROFILE) problems.push(`settings: profile: must be "local": the stand-in runs only in the local profile (got ${clip(v.profile)})`);
  if (v.issuer !== LOCAL_ISSUER) problems.push(`settings: issuer: must be the reserved local issuer "${LOCAL_ISSUER}" (got ${clip(v.issuer)})`);
  if (v.audience !== LOCAL_AUDIENCE) problems.push(`settings: audience: must be "${LOCAL_AUDIENCE}" (got ${clip(v.audience)})`);
  const domain = v.domain;
  if (typeof domain !== "string" || !domain.endsWith(".localhost") || !domain.split(".").every((label) => LABEL.test(label)))
    problems.push(`settings: domain: must be a lowercase name under .localhost, such as offmenu.localhost (got ${clip(domain)})`);
  for (const key of ["tokenHeader", "userHeader"]) {
    if (typeof v[key] !== "string" || !HEADER_NAME.test(v[key]))
      problems.push(`settings: ${key}: must be a header name of letters, digits and hyphens (got ${clip(v[key])})`);
  }
  if (typeof v.tokenHeader === "string" && typeof v.userHeader === "string" && v.tokenHeader.toLowerCase() === v.userHeader.toLowerCase())
    problems.push("settings: tokenHeader: must differ from userHeader");
  const presets: Identity[] = [];
  if (v.presets !== undefined) {
    if (!Array.isArray(v.presets) || v.presets.length > MAX_PRESETS) problems.push(`settings: presets: must be a list of at most ${MAX_PRESETS} identities`);
    else
      v.presets.forEach((preset: unknown, index: number) => {
        const p = (preset ?? {}) as { user?: unknown; groups?: unknown };
        const found = identityProblems(p.user, p.groups);
        if (found.length) problems.push(...found.map((problem) => `settings: presets.${index}: ${problem}`));
        else presets.push({ user: p.user as string, groups: [...(p.groups as string[])] });
      });
  }
  if (problems.length) throw new Error(problems.join("\n"));
  return {
    profile: LOCAL_PROFILE,
    domain: domain as string,
    issuer: LOCAL_ISSUER,
    audience: LOCAL_AUDIENCE,
    tokenHeader: v.tokenHeader as string,
    userHeader: v.userHeader as string,
    presets,
  };
}

/** What is wrong with an identity: a lowercase email address and at most 20 distinct group names (the manifest's rules). */
export function identityProblems(user: unknown, groups: unknown): string[] {
  const problems: string[] = [];
  if (typeof user !== "string" || user.length > 100 || !EMAIL.test(user)) problems.push(`user: must be a lowercase email address (got ${clip(user)})`);
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS) problems.push(`groups: must be a list of at most ${MAX_GROUPS} group names`);
  else {
    for (const group of groups)
      if (typeof group !== "string" || !GROUP.test(group))
        problems.push(`groups: ${clip(group)}: must be 1 to 64 letters, digits, spaces, dots, underscores or hyphens`);
    if (new Set(groups).size !== groups.length) problems.push("groups: must not repeat a name");
  }
  return problems;
}

/** The identity a form names: `user`, and `groups` separated by commas. Throws the problems, one per line. */
export function identityFromForm(form: URLSearchParams): Identity {
  const user = (form.get("user") ?? "").trim().toLowerCase();
  const groups = [
    ...new Set(
      (form.get("groups") ?? "")
        .split(",")
        .map((group) => group.trim())
        .filter(Boolean),
    ),
  ];
  const problems = identityProblems(user, groups);
  if (problems.length) throw new Error(problems.join("\n"));
  return { user, groups };
}

/** RFC 7638 thumbprint of an EC public key: SHA-256 of its required members in lexicographic order, base64url. */
export function thumbprint(jwk: { crv: string; kty: string; x: string; y: string }): string {
  return createHash("sha256")
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest("base64url");
}

/** The signing key from its PEM text (PKCS #8 or SEC 1). Throws without repeating the text. */
export function loadKey(pem: string): SigningKey {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new Error("signing key: not a PEM private key");
  }
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1")
    throw new Error("signing key: must be an EC P-256 key");
  const { x, y, d } = privateKey.export({ format: "jwk" }) as { x: string; y: string; d: string };
  const kid = thumbprint({ crv: "P-256", kty: "EC", x, y });
  const cookieKey = Buffer.from(hkdfSync("sha256", Buffer.from(d, "base64url"), Buffer.alloc(0), "offmenu-identity cookie v1", 32));
  return { privateKey, kid, cookieKey, jwk: { kty: "EC", crv: "P-256", x, y, kid, alg: "ES256", use: "sig" } };
}

/** The token's user.id and sub: stable for a username, shaped like an opaque id. */
export const userId = (user: string): string => `local-${createHash("sha256").update(user).digest("hex").slice(0, 16)}`;

const b64json = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** An ES256 token for `identity`, shaped like the Twingate Gateway's token, valid for TOKEN_SECONDS from `now` (milliseconds). */
export function signToken(key: SigningKey, settings: Settings, identity: Identity, now: number = Date.now(), jti: string = randomUUID()): string {
  const iat = Math.floor(now / 1000);
  const id = userId(identity.user);
  const header = { alg: "ES256", typ: "JWT", kid: key.kid };
  const payload = {
    iss: settings.issuer,
    aud: settings.audience,
    sub: id,
    iat,
    exp: iat + TOKEN_SECONDS,
    jti,
    typ: "GAT",
    ver: "1",
    user: { id, username: identity.user, groups: [...identity.groups] },
    resource: { type: "WEB_APP", address: `*.${settings.domain}` },
  };
  const input = `${b64json(header)}.${b64json(payload)}`;
  const signature = sign("sha256", Buffer.from(input), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${signature.toString("base64url")}`;
}

const cookieMac = (key: SigningKey, body: string) => createHmac("sha256", key.cookieKey).update(`v1.${body}`).digest("base64url");

/** The cookie value for `identity`: the identity and a MAC only this stand-in can make, so a page cannot write its own. */
export function encodeCookie(key: SigningKey, identity: Identity): string {
  const body = Buffer.from(JSON.stringify({ u: identity.user, g: identity.groups })).toString("base64url");
  return `v1.${body}.${cookieMac(key, body)}`;
}

/** The identity in one cookie value, or null when it is malformed, its MAC is wrong, or the identity is not valid. */
export function decodeCookie(key: SigningKey, value: string): Identity | null {
  const parts = /^v1\.([A-Za-z0-9_-]{1,3000})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!parts) return null;
  if (!timingSafeEqual(Buffer.from(cookieMac(key, parts[1])), Buffer.from(parts[2]))) return null;
  try {
    const { u, g } = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { u?: unknown; g?: unknown };
    return identityProblems(u, g).length ? null : { user: u as string, groups: [...(g as string[])] };
  } catch {
    return null;
  }
}

const cookiePairs = (header: string) =>
  header
    .split(";")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => ({ pair, name: pair.split("=", 1)[0].trim(), value: pair.slice(pair.indexOf("=") + 1).trim() }));

/** The chosen identity from a Cookie header: exactly one distinct valid value of COOKIE, else null. */
export function identityFromCookies(key: SigningKey, header: string | undefined): Identity | null {
  if (!header) return null;
  const valid = new Map<string, Identity>();
  for (const { name, value } of cookiePairs(header)) {
    if (name !== COOKIE) continue;
    const identity = decodeCookie(key, value);
    if (identity) valid.set(value, identity);
  }
  return valid.size === 1 ? [...valid.values()][0] : null;
}

/** The Set-Cookie value that stores `value` (empty and expired when clearing). */
export function setCookie(domain: string, value: string | null): string {
  return `${COOKIE}=${value ?? ""}; Domain=${domain}; Path=/; Max-Age=${value === null ? 0 : COOKIE_SECONDS}; HttpOnly; SameSite=Lax`;
}

/** The request's host checked against the domain: the domain itself (`apex`) or a name under it, with an optional port. */
export function matchHost(host: string | undefined, domain: string): { name: string; port: string | undefined; apex: boolean } | null {
  const parts = host === undefined ? null : HOST.exec(host);
  if (!parts) return null;
  const port = parts[2];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65_535)) return null;
  const name = parts[1].toLowerCase();
  if (name === domain) return { name, port, apex: true };
  if (!name.endsWith(`.${domain}`)) return null;
  return name
    .slice(0, -domain.length - 1)
    .split(".")
    .every((label) => LABEL.test(label))
    ? { name, port, apex: false }
    : null;
}

/**
 * Where a request target falls: "page" (the identity page), "reserved" (anything else under /.offmenu),
 * "path" (everything else), or null when it cannot be decoded. The path is decoded once, `\` read as
 * `/`, empty and `.` segments dropped, `..` applied and `;` parameters cut, so no spelling of the
 * reserved path reaches an app.
 */
export function classifyPath(target: string): "page" | "reserved" | "path" | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(target.split("?", 1)[0]);
  } catch {
    return null;
  }
  const segments: string[] = [];
  for (const raw of decoded.replace(/\\/g, "/").split("/")) {
    const segment = raw.split(";", 1)[0].toLowerCase();
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  if (segments[0] !== ".offmenu") return "path";
  return segments.length === 2 && segments[1] === "identity" ? "page" : "reserved";
}

const REQUEST_DROP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "proxy-authorization",
  "expect",
  "host",
  "content-length",
  "forwarded",
  "x-real-ip",
  "x-original-url",
  "x-rewrite-url",
  "x-user",
  "x-user-id",
  "x-user-groups",
]);
const REQUEST_DROP_PREFIXES = ["x-forwarded-", "x-envoy-", "x-offmenu-"];
// Clear-Site-Data: one app could otherwise clear the identity cookie, which every app shares.
const RESPONSE_DROP = new Set(["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "clear-site-data"]);

const connectionTokens = (raw: string[]) => {
  const tokens = new Set<string>();
  for (let i = 0; i < raw.length; i += 2)
    if (raw[i].toLowerCase() === "connection") for (const token of raw[i + 1].split(",")) if (token.trim()) tokens.add(token.trim().toLowerCase());
  return tokens;
};

/**
 * The client's headers that may reach Envoy, as a flat [name, value, ...] list: no identity header, no
 * token header, no header with an underscore, no forwarding header, no hop-by-hop header, and the
 * Cookie header without this stand-in's cookie. Host and the body's framing are added by the caller.
 */
export function requestHeaders(raw: string[], settings: Pick<Settings, "tokenHeader" | "userHeader">): string[] {
  const named = connectionTokens(raw);
  const own = new Set([settings.tokenHeader.toLowerCase(), settings.userHeader.toLowerCase()]);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (REQUEST_DROP.has(name) || own.has(name) || named.has(name) || name.includes("_") || REQUEST_DROP_PREFIXES.some((prefix) => name.startsWith(prefix)))
      continue;
    if (name === "cookie") {
      const kept = cookiePairs(raw[i + 1])
        .filter(({ name: cookie }) => cookie !== COOKIE)
        .map(({ pair }) => pair)
        .join("; ");
      if (kept) out.push(raw[i], kept);
      continue;
    }
    out.push(raw[i], raw[i + 1]);
  }
  return out;
}

const setsOwnCookie = (name: string, value: string) => name.toLowerCase() === "set-cookie" && value.split("=", 1)[0].trim() === COOKIE;

/** Envoy's response headers that may reach the browser: no hop-by-hop header, no Clear-Site-Data, and no Set-Cookie for this stand-in's cookie. */
export function responseHeaders(raw: string[], keepUpgrade = false): string[] {
  const named = connectionTokens(raw);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (setsOwnCookie(raw[i], raw[i + 1])) continue;
    if (!(keepUpgrade && (name === "connection" || name === "upgrade")) && (RESPONSE_DROP.has(name) || named.has(name))) continue;
    out.push(raw[i], raw[i + 1]);
  }
  return out;
}

/** The upstream address from `host:port`. */
export function parseUpstream(value: string): Upstream {
  const parts = /^([a-z0-9.-]+):([0-9]{1,5})$/.exec(value);
  if (!parts) throw new Error(`STANDIN_UPSTREAM: must be host:port (got ${clip(value)})`);
  return { host: parts[1], port: Number(parts[2]) };
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  // Not no-referrer: with it a browser sends `Origin: null` on the page's own POST (Fetch, "serializing a request origin").
  "Referrer-Policy": "same-origin",
};

/** The identity page: who the visitor is now, and forms to change it. */
export function identityPage(settings: Settings, current: Identity | null, problem?: string): string {
  const form = (identity: Identity, label: string) =>
    `<form method="post" action="${IDENTITY_PATH}"><input type="hidden" name="user" value="${escapeHtml(identity.user)}"><input type="hidden" name="groups" value="${escapeHtml(identity.groups.join(", "))}"><button>${escapeHtml(label)}</button></form>`;
  const now = current
    ? `<p>You are <b>${escapeHtml(current.user)}</b>, in ${current.groups.length ? current.groups.map((g) => `<b>${escapeHtml(g)}</b>`).join(", ") : "no group"}.</p>`
    : "<p>No identity chosen: every app answers 401.</p>";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>offmenu identity</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}label{display:block;margin:.5rem 0}input[type=text]{width:100%}form{margin:.5rem 0}.note{color:#555}.problem{color:#a00;white-space:pre-line}</style></head>
<body><h1>Identity for ${escapeHtml(settings.domain)}</h1>
${now}
${problem ? `<p class="problem">${escapeHtml(problem)}</p>` : ""}
<form method="post" action="${IDENTITY_PATH}">
<label>User (an email address) <input type="text" name="user" value="${escapeHtml(current?.user ?? "")}" required></label>
<label>Groups (separated by commas) <input type="text" name="groups" value="${escapeHtml(current?.groups.join(", ") ?? "")}"></label>
<button>Use this identity</button></form>
${settings.presets.map((preset) => form(preset, `${preset.user} (${preset.groups.join(", ") || "no group"})`)).join("\n")}
<form method="post" action="${IDENTITY_PATH}"><input type="hidden" name="clear" value="1"><button>Clear</button></form>
<p class="note">This is the stand-in identity gateway of a local offmenu installation. It shows the access model; it is not authentication: anything on this computer can choose any identity.</p>
</body></html>
`;
}

function plain(res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
  const body = `${text}\n`;
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store", ...headers });
  res.end(body);
}

function rawReply(socket: Duplex, status: number, text: string): void {
  const body = `${text}\n`;
  if (socket.writable)
    socket.end(
      `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  else socket.destroy();
}

/** A response head with the standard reason phrase: the upstream's own phrase is never passed on. */
function rawHead(status: number, headers: string[]): string {
  let head = `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? "Unknown"}\r\n`;
  for (let i = 0; i < headers.length; i += 2) head += `${headers[i]}: ${headers[i + 1]}\r\n`;
  return `${head}\r\n`;
}

/** The upstream's final status, or a throw when it is not one (below 200 or above 599). */
function finalStatus(status: number | undefined): number {
  if (status === undefined || !Number.isInteger(status) || status < 200 || status > 599) throw new Error(`upstream status ${status} is not a final status`);
  return status;
}

type Verdict =
  | { refuse: number; text: string }
  | { route: "page" | "reserved" | "apex" | "forward"; host: { name: string; port: string | undefined; apex: boolean } };

function classify(req: IncomingMessage, domain: string): Verdict {
  let hosts = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === "host") hosts++;
  if (hosts !== 1) return { refuse: 400, text: "exactly one Host header is required" };
  const host = matchHost(req.headers.host, domain);
  if (!host) return { refuse: 421, text: `this gateway serves ${domain} and the names under it only` };
  const target = req.url ?? "";
  if (!target.startsWith("/")) return { refuse: 400, text: "the request target must be a path" };
  const path = classifyPath(target);
  if (path === null) return { refuse: 400, text: "the path cannot be decoded" };
  if (path !== "path") return { route: path, host };
  return { route: host.apex ? "apex" : "forward", host };
}

function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_FORM_BYTES) chunks.push(chunk);
      else resolve(null);
    });
    req.on("end", () => resolve(size > MAX_FORM_BYTES ? null : new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", () => resolve(null));
  });
}

const SERVER_OPTIONS: http.ServerOptions = {
  headersTimeout: 15_000,
  requestTimeout: 300_000,
  keepAliveTimeout: 5_000,
  maxHeaderSize: 16_384,
  requireHostHeader: true,
  joinDuplicateHeaders: false,
  insecureHTTPParser: false,
};

function hardenServer(server: http.Server, log: Log, listener: string): http.Server {
  server.timeout = UPSTREAM_IDLE_MS;
  server.maxConnections = 1024;
  server.on("clientError", (error: NodeJS.ErrnoException, socket: Duplex) => {
    log({ event: "client-error", listener, code: error.code ?? "unknown" });
    if (error.code === "ECONNRESET" || !socket.writable) socket.destroy();
    else if (error.code === "HPE_HEADER_OVERFLOW") rawReply(socket, 431, "request headers too large");
    else if (error.code === "ERR_HTTP_REQUEST_TIMEOUT") rawReply(socket, 408, "request timeout");
    else rawReply(socket, 400, "bad request");
  });
  server.on("connect", (_req: IncomingMessage, socket: Duplex) => {
    socket.on("error", () => socket.destroy());
    rawReply(socket, 405, "CONNECT is not supported");
  });
  return server;
}

/** The browser listener: identity page, header hygiene, a fresh token on every forwarded request. */
export function browserServer({ settings, key, upstream, log, upstreamIdleMs = UPSTREAM_IDLE_MS, now = Date.now }: BrowserOptions): http.Server {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const { domain } = settings;

  const upstreamHeaders = (req: IncomingMessage, identity: Identity | null) => {
    const headers = ["Host", req.headers.host as string, ...requestHeaders(req.rawHeaders, settings)];
    if (identity) headers.push(settings.tokenHeader, signToken(key, settings, identity, now()));
    return headers;
  };

  const page = async (
    req: IncomingMessage,
    res: ServerResponse,
    host: { name: string; port: string | undefined; apex: boolean },
    identity: Identity | null,
  ) => {
    const pageUrl = `http://${domain}${host.port ? `:${host.port}` : ""}${IDENTITY_PATH}`;
    if (req.method === "GET" || req.method === "HEAD") {
      if (!host.apex) return plain(res, 303, `the identity page is ${pageUrl}`, { Location: pageUrl });
      const body = identityPage(settings, identity);
      res.writeHead(200, { ...PAGE_HEADERS, "Content-Length": Buffer.byteLength(body) });
      return void res.end(body);
    }
    if (req.method !== "POST") return plain(res, 405, "GET or POST only", { Allow: "GET, HEAD, POST" });
    if (!host.apex) return plain(res, 403, `choose the identity at ${pageUrl}`);
    if (req.headers.origin !== `http://${(req.headers.host as string).toLowerCase()}`) return plain(res, 403, "a POST here needs the Origin of this page");
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return plain(res, 415, "send a form");
    const form = await readForm(req);
    if (!form) return plain(res, 413, "form too large", { Connection: "close" });
    if (form.has("clear")) return plain(res, 303, "cleared", { Location: IDENTITY_PATH, "Set-Cookie": setCookie(domain, null) });
    let chosen: Identity;
    try {
      chosen = identityFromForm(form);
    } catch (error) {
      const body = identityPage(settings, identity, error.message);
      res.writeHead(400, { ...PAGE_HEADERS, "Content-Length": Buffer.byteLength(body) });
      return void res.end(body);
    }
    plain(res, 303, `you are ${chosen.user}`, { Location: IDENTITY_PATH, "Set-Cookie": setCookie(domain, encodeCookie(key, chosen)) });
  };

  const forward = (req: IncomingMessage, res: ServerResponse, identity: Identity | null) => {
    const headers = upstreamHeaders(req, identity);
    const length = req.headers["content-length"];
    if (length !== undefined) headers.push("Content-Length", length);
    else if (req.headers["transfer-encoding"] !== undefined) headers.push("Transfer-Encoding", "chunked");
    let timedOut = false;
    const up = http.request({
      host: upstream.host,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers,
      setHost: false,
      agent,
      timeout: upstreamIdleMs,
    });
    up.on("timeout", () => {
      timedOut = true;
      up.destroy(new Error("upstream timeout"));
    });
    let settled = false;
    up.on("response", (upRes) => {
      try {
        res.writeHead(finalStatus(upRes.statusCode), responseHeaders(upRes.rawHeaders));
      } catch (error) {
        settled = true;
        upRes.destroy();
        log({ event: "upstream-error", error: String(error?.message).slice(0, 200) });
        if (!res.headersSent) plain(res, 502, "bad gateway", { Connection: "close" });
        else res.destroy();
        return;
      }
      upRes.pipe(res);
      upRes.on("error", () => res.destroy());
    });
    up.on("error", (error) => {
      if (settled) return;
      log({ event: "upstream-error", error: error.message.slice(0, 200) });
      if (!res.headersSent) plain(res, timedOut ? 504 : 502, timedOut ? "gateway timeout" : "bad gateway", { Connection: "close" });
      else res.destroy();
    });
    res.on("close", () => {
      if (!res.writableFinished) up.destroy();
    });
    req.on("error", () => up.destroy());
    req.pipe(up);
  };

  const server = http.createServer(SERVER_OPTIONS, (req, res) => {
    const started = now();
    const verdict = classify(req, domain);
    const identity = identityFromCookies(key, req.headers.cookie);
    res.on("close", () =>
      log({
        event: "request",
        method: req.method,
        host: clip(req.headers.host),
        path: clip((req.url ?? "").split("?", 1)[0], 200),
        status: res.statusCode,
        user: identity?.user ?? null,
        from: req.socket.remoteAddress ?? null,
        ms: now() - started,
      }),
    );
    try {
      if ("refuse" in verdict) return plain(res, verdict.refuse, verdict.text, verdict.refuse === 421 ? {} : { Connection: "close" });
      if (verdict.route === "page") return void page(req, res, verdict.host, identity).catch(() => res.destroy());
      if (verdict.route === "reserved") return plain(res, 404, "not found");
      if (verdict.route === "apex") {
        if ((req.url ?? "").split("?", 1)[0] === "/" && (req.method === "GET" || req.method === "HEAD"))
          return plain(res, 303, "see the identity page", { Location: IDENTITY_PATH });
        return plain(res, 404, "not found");
      }
      forward(req, res, identity);
    } catch (error) {
      log({ event: "handler-error", error: String(error?.message).slice(0, 200) });
      if (!res.headersSent) plain(res, 500, "internal error", { Connection: "close" });
      else res.destroy();
    }
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    try {
      upgrade(req, socket, head);
    } catch (error) {
      log({ event: "handler-error", error: String(error?.message).slice(0, 200) });
      rawReply(socket, 502, "bad gateway");
    }
  });

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const verdict = classify(req, domain);
    if ("refuse" in verdict) return rawReply(socket, verdict.refuse, verdict.text);
    if (verdict.route !== "forward") return rawReply(socket, 404, "not found");
    if ((req.headers.upgrade ?? "").toLowerCase() !== "websocket") return rawReply(socket, 400, "only WebSocket upgrades are forwarded");
    const identity = identityFromCookies(key, req.headers.cookie);
    log({ event: "upgrade", host: clip(req.headers.host), path: clip((req.url ?? "").split("?", 1)[0], 200), user: identity?.user ?? null });
    const headers = [...upstreamHeaders(req, identity), "Connection", "Upgrade", "Upgrade", "websocket"];
    const up = http.request({
      host: upstream.host,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers,
      setHost: false,
      agent: false,
      timeout: upstreamIdleMs,
    });
    up.on("timeout", () => up.destroy(new Error("upstream timeout")));
    up.on("upgrade", (upRes, upSocket: Duplex, upHead: Buffer) => {
      upSocket.on("error", () => socket.destroy());
      socket.write(rawHead(101, responseHeaders(upRes.rawHeaders, true)));
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      for (const end of [socket, upSocket]) {
        (end as Duplex & { setTimeout(ms: number): void }).setTimeout(UPGRADED_IDLE_MS);
        end.on("timeout", () => (socket.destroy(), upSocket.destroy()));
      }
      upSocket.on("close", () => socket.destroy());
      socket.on("close", () => upSocket.destroy());
      upSocket.pipe(socket);
      socket.pipe(upSocket);
    });
    up.on("response", (upRes) => {
      let status: number;
      try {
        status = finalStatus(upRes.statusCode);
      } catch (error) {
        upRes.destroy();
        log({ event: "upstream-error", error: String(error?.message).slice(0, 200) });
        return rawReply(socket, 502, "bad gateway");
      }
      socket.write(rawHead(status, [...responseHeaders(upRes.rawHeaders), "Connection", "close"]));
      upRes.pipe(socket);
      upRes.on("error", () => socket.destroy());
    });
    up.on("error", (error) => {
      log({ event: "upstream-error", error: error.message.slice(0, 200) });
      rawReply(socket, 502, "bad gateway");
    });
    socket.on("close", () => up.destroy());
    up.end();
  };

  return hardenServer(server, log, "browser");
}

/** The key-set listener: GET /jwks.json (the public key only) and GET /healthz. */
export function keysServer(key: SigningKey, log: Log): http.Server {
  const body = `${JSON.stringify({ keys: [key.jwk] })}\n`;
  const server = http.createServer(SERVER_OPTIONS, (req, res) => {
    const path = (req.url ?? "").split("?", 1)[0];
    if (req.method !== "GET" && req.method !== "HEAD") return plain(res, 405, "GET only", { Allow: "GET, HEAD" });
    if (path === "/healthz") return plain(res, 200, "ok");
    if (path !== "/jwks.json") return plain(res, 404, "not found");
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "Cache-Control": "public, max-age=300" });
    res.end(body);
  });
  server.on("upgrade", (_req: IncomingMessage, socket: Duplex) => rawReply(socket, 400, "no upgrades here"));
  return hardenServer(server, log, "keys");
}

const port = (name: string, value: string | undefined, fallback: number) => {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) throw new Error(`${name}: must be a port number (got ${clip(value)})`);
  return n;
};

/** Reads the settings, then the key; listens on both ports. Returns a function that closes both. */
export async function start(env: NodeJS.ProcessEnv, log: Log): Promise<() => Promise<void>> {
  const settingsFile = env.STANDIN_SETTINGS ?? "/etc/standin/settings/settings.json";
  const keyFile = env.STANDIN_KEY ?? "/var/run/standin/key/signing-key.pem";
  let text: string;
  try {
    text = readFileSync(settingsFile, "utf8");
  } catch {
    throw new Error(`settings: cannot read ${settingsFile}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`settings: ${settingsFile} is not JSON`);
  }
  const settings = parseSettings(parsed);
  const upstream = parseUpstream(env.STANDIN_UPSTREAM ?? DEFAULT_UPSTREAM);
  const browserPort = port("STANDIN_BROWSER_PORT", env.STANDIN_BROWSER_PORT, 8080);
  const keysPort = port("STANDIN_KEYS_PORT", env.STANDIN_KEYS_PORT, 8081);
  let pem: string;
  try {
    pem = readFileSync(keyFile, "utf8");
  } catch {
    throw new Error(`signing key: cannot read ${keyFile}`);
  }
  const key = loadKey(pem);
  const servers = [browserServer({ settings, key, upstream, log }), keysServer(key, log)];
  await Promise.all(servers.map((server, i) => new Promise<void>((resolve) => server.listen([browserPort, keysPort][i], resolve))));
  log({
    event: "started",
    domain: settings.domain,
    issuer: settings.issuer,
    audience: settings.audience,
    tokenHeader: settings.tokenHeader,
    kid: key.kid,
    upstream: `${upstream.host}:${upstream.port}`,
    browserPort,
    keysPort,
  });
  return () => Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))).then(() => undefined);
}

if (process.argv[1]?.endsWith("/standin.ts")) {
  const log: Log = (line) => console.log(JSON.stringify({ time: new Date().toISOString(), ...line }));
  start(process.env, log).then(
    (stop) => {
      for (const signal of ["SIGTERM", "SIGINT"] as const)
        process.once(signal, () => {
          log({ event: "stopping", signal });
          void stop().then(() => process.exit(0));
          setTimeout(() => process.exit(0), 5_000).unref();
        });
    },
    (error) => {
      for (const line of String(error.message).split("\n")) console.error(`refusing to start: ${line}`);
      process.exit(1);
    },
  );
}
