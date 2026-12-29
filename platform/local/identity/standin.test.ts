// Run: mise exec -- npx vitest run platform/local/identity/
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, test } from "vitest";

import { newSigningKeyPem } from "./setup.ts";
import {
  COOKIE,
  TOKEN_SECONDS,
  browserServer,
  classifyPath,
  decodeCookie,
  encodeCookie,
  identityFromCookies,
  keysServer,
  loadKey,
  matchHost,
  parseSettings,
  requestHeaders,
  signToken,
  userId,
} from "./standin.ts";
import type { Identity, Settings } from "./standin.ts";

const PROGRAM = fileURLToPath(new URL("./standin.ts", import.meta.url));
const DOMAIN = "offmenu.localhost";
const TOKEN_HEADER = "X-Gat-Token";
const SETTINGS_INPUT = {
  profile: "local",
  domain: DOMAIN,
  issuer: "offmenu-local",
  audience: "offmenu-local",
  tokenHeader: TOKEN_HEADER,
  userHeader: "X-User",
};
const SETTINGS: Settings = parseSettings(SETTINGS_INPUT);
const PEM = newSigningKeyPem();
const KEY = loadKey(PEM);
const OTHER_KEY = loadKey(newSigningKeyPem());
const D = (KEY.privateKey.export({ format: "jwk" }) as { d: string }).d;
const ALICE: Identity = { user: "alice@example.com", groups: ["team-a"] };
const BOB: Identity = { user: "bob@example.com", groups: ["team-b"] };
const aliceCookie = `${COOKIE}=${encodeCookie(KEY, ALICE)}`;

/** Everything any listener logged and any client received, checked for the key at the end. */
const logs: string[] = [];
const seen: string[] = [];
const log = (line: Record<string, unknown>) => logs.push(JSON.stringify(line));

interface Seen {
  method?: string;
  url?: string;
  raw: string[];
  body: number;
}
/** Envoy's stand-in for the tests: records each request and answers with what it saw. */
const upstreamSeen: Seen[] = [];
let upstreamBehaviour: (req: http.IncomingMessage, res: http.ServerResponse) => boolean = () => false;
const upstream = http.createServer((req, res) => {
  const entry: Seen = { method: req.method, url: req.url, raw: req.rawHeaders, body: 0 };
  upstreamSeen.push(entry);
  if (upstreamBehaviour(req, res)) return;
  req.on("data", (chunk: Buffer) => (entry.body += chunk.length));
  req.on("end", () => {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": [`${COOKIE}=from-app; Path=/`, "app=1; Path=/"],
      "X-Hop": "1",
      Connection: "X-Hop",
      "Clear-Site-Data": '"cookies"',
    });
    res.end(JSON.stringify({ url: req.url, raw: req.rawHeaders, body: entry.body }));
  });
});
upstream.on("upgrade", (req, socket) => {
  upstreamSeen.push({ method: req.method, url: req.url, raw: req.rawHeaders, body: 0 });
  if (!req.headers[TOKEN_HEADER.toLowerCase()]) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 14\r\nConnection: close\r\n\r\nJwt is missing");
    return;
  }
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\n\r\n");
  socket.pipe(socket);
});

let browser: http.Server;
let keys: http.Server;
let browserPort = 0;
let keysPort = 0;
const listen = (server: http.Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
const close = (server: http.Server) => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())));

beforeAll(async () => {
  const upstreamPort = await listen(upstream);
  browser = browserServer({ settings: SETTINGS, key: KEY, upstream: { host: "127.0.0.1", port: upstreamPort }, log });
  keys = keysServer(KEY, log);
  browserPort = await listen(browser);
  keysPort = await listen(keys);
});
afterAll(async () => {
  await Promise.all([close(browser), close(keys), close(upstream)]);
});

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  raw: string[];
  body: string;
}
/** One request with exactly these headers (a flat [name, value, ...] list), Host included. */
function send(port: number, method: string, path: string, headers: string[], body?: string | Buffer): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, setHost: false, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        seen.push(JSON.stringify(res.rawHeaders), text);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw: res.rawHeaders, body: text });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
const get = (host: string, path = "/", headers: string[] = []) => send(browserPort, "GET", path, ["Host", host, ...headers]);
/** Raw bytes on a fresh connection; resolves with everything the server sent before closing. */
function rawSend(port: number, bytes: string | Buffer, waitMs = 400): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let out = "";
    socket.on("data", (d) => (out += d.toString("latin1")));
    socket.on("close", () => (seen.push(out), resolve(out)));
    socket.on("error", () => undefined);
    socket.write(bytes);
    setTimeout(() => socket.destroy(), waitMs);
  });
}
const lastSeen = () => upstreamSeen[upstreamSeen.length - 1];
const allValues = (raw: string[], name: string) => {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === name.toLowerCase()) out.push(raw[i + 1]);
  return out;
};
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

test("the token: ES256, verified by the served key, kid the RFC 7638 thumbprint, claims shaped like the Gateway's token, 300 s", async () => {
  const jwks = await send(keysPort, "GET", "/jwks.json", ["Host", "standin"]);
  assert.equal(jwks.status, 200);
  const { keys: served } = JSON.parse(jwks.body) as { keys: Record<string, string>[] };
  assert.equal(served.length, 1);
  const jwk = served[0];
  assert.deepEqual(Object.keys(jwk).sort(), ["alg", "crv", "kid", "kty", "use", "x", "y"]);
  assert.equal(jwk.d, undefined);
  const canonical = `{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}","y":"${jwk.y}"}`;
  assert.equal(jwk.kid, createHash("sha256").update(canonical).digest("base64url"));
  assert.match(jwk.kid, /^[A-Za-z0-9_-]{43}$/);

  const before = Math.floor(Date.now() / 1000);
  await get("hello.offmenu.localhost", "/", ["Cookie", aliceCookie]);
  const tokens = allValues(lastSeen().raw, TOKEN_HEADER);
  assert.equal(tokens.length, 1);
  const [h, p, s] = tokens[0].split(".");
  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  assert.ok(
    verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")),
    "signature verifies with the served key",
  );
  assert.deepEqual(decode(h), { alg: "ES256", typ: "JWT", kid: jwk.kid });
  const claims = decode(p);
  assert.deepEqual(Object.keys(claims).sort(), ["aud", "exp", "iat", "iss", "jti", "resource", "sub", "typ", "user", "ver"]);
  assert.equal(claims.iss, "offmenu-local");
  assert.equal(claims.aud, "offmenu-local");
  assert.equal(claims.typ, "GAT");
  assert.equal(claims.ver, "1");
  assert.match(claims.user.id, /^local-[0-9a-f]{16}$/);
  assert.equal(claims.user.id, userId(ALICE.user));
  assert.equal(claims.sub, claims.user.id);
  assert.deepEqual(claims.user, { id: claims.user.id, username: "alice@example.com", groups: ["team-a"] });
  assert.deepEqual(claims.resource, { type: "WEB_APP", address: "*.offmenu.localhost" });
  assert.equal(claims.exp - claims.iat, TOKEN_SECONDS);
  assert.ok(claims.iat >= before && claims.iat <= before + 2);
  assert.match(claims.jti, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  await get("hello.offmenu.localhost", "/", ["Cookie", aliceCookie]);
  assert.notEqual(decode(allValues(lastSeen().raw, TOKEN_HEADER)[0].split(".")[1]).jti, claims.jti, "a fresh token for every request");
});

test("signToken: another key's token does not verify with the served key; an expired one says so in exp", () => {
  const foreign = signToken(OTHER_KEY, SETTINGS, ALICE);
  const [h, p, s] = foreign.split(".");
  assert.equal(
    verify(
      "sha256",
      Buffer.from(`${h}.${p}`),
      { key: createPublicKey({ key: KEY.jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
      Buffer.from(s, "base64url"),
    ),
    false,
  );
  const expired = decode(signToken(KEY, SETTINGS, ALICE, Date.now() - 3_600_000).split(".")[1]);
  assert.ok(expired.exp < Date.now() / 1000);
});

const FORGED = [
  "X-User",
  "X-User-Id",
  "X-User-Groups",
  TOKEN_HEADER,
  "X_User",
  "X_User_Id",
  "X-User_Groups",
  "x_gat_token",
  "Forwarded",
  "X-Forwarded-For",
  "X-Forwarded-Host",
  "X-Forwarded-Proto",
  "X-Forwarded-Port",
  "X-Real-IP",
  "X-Envoy-Original-Path",
  "X-Original-URL",
  "X-Offmenu-As",
  "Proxy-Authorization",
  "Keep-Alive",
  "TE",
];
const variants = (name: string) => [name, name.toLowerCase(), name.toUpperCase()];

test("each identity, token, forwarding, underscore and hop-by-hop header a client sends is removed, in any case", async () => {
  for (const name of FORGED)
    for (const variant of variants(name)) {
      await get("hello.offmenu.localhost", "/", ["Cookie", aliceCookie, variant, "forged"]);
      const raw = lastSeen().raw;
      const reached = allValues(raw, name);
      if (name.toLowerCase() === TOKEN_HEADER.toLowerCase()) assert.deepEqual(reached.length, 1, `${variant}: only the stand-in's token`);
      else assert.deepEqual(reached, [], `${variant} reached the upstream`);
      assert.ok(!raw.includes("forged"), `${variant}: its value reached the upstream`);
      assert.ok(!raw.some((n, i) => i % 2 === 0 && n.includes("_")), `${variant}: a header with an underscore reached the upstream`);
    }
});

test("headers named in Connection go, the stand-in's cookie goes, other cookies and ordinary headers stay, Host is unchanged", async () => {
  const forgedCookie = `${COOKIE}=${encodeCookie(OTHER_KEY, BOB)}`;
  await get("Hello.Offmenu.localhost:8080", "/x?y=1", [
    "Connection",
    "X-Secret-Hop, keep-alive",
    "X-Secret-Hop",
    "forged",
    "Cookie",
    `a=1; ${aliceCookie}; b=2`,
    "Cookie",
    forgedCookie,
    "Authorization",
    "Basic YXBwOnVzZXI=",
    "Accept",
    "text/html",
  ]);
  const { raw, url } = lastSeen();
  assert.equal(url, "/x?y=1");
  assert.deepEqual(allValues(raw, "Host"), ["Hello.Offmenu.localhost:8080"]);
  assert.deepEqual(allValues(raw, "X-Secret-Hop"), []);
  assert.deepEqual(
    allValues(raw, "Connection").filter((v) => /secret/i.test(v)),
    [],
  );
  assert.deepEqual(allValues(raw, "Cookie"), ["a=1; b=2"]);
  assert.deepEqual(allValues(raw, "Authorization"), ["Basic YXBwOnVzZXI="]);
  assert.deepEqual(allValues(raw, "Accept"), ["text/html"]);
  assert.equal(allValues(raw, TOKEN_HEADER).length, 1, "the valid choice still counts next to a forged cookie of another key");
  assert.deepEqual(requestHeaders(["Cookie", `${COOKIE}=x`], SETTINGS), [], "a Cookie header left empty is dropped");
});

test("the 421 rule: only the domain and names under it, with or without a port; look-alikes are refused and never forwarded", async () => {
  const allowed = ["offmenu.localhost", "hello.offmenu.localhost", "HELLO.Offmenu.LocalHost:8080", "a.b.offmenu.localhost", "hello.offmenu.localhost:80"];
  for (const host of allowed) assert.ok(matchHost(host, DOMAIN), host);
  const refused = [
    "evil-offmenu.localhost",
    "xoffmenu.localhost",
    "offmenu.localhost.evil.test",
    "hello.offmenu.localhost.evil.test",
    "hello.offmenu.localhost.",
    "hello..offmenu.localhost",
    ".offmenu.localhost",
    "-a.offmenu.localhost",
    "a_b.offmenu.localhost",
    "localhost",
    "127.0.0.1",
    "127.0.0.1:80",
    "[::1]",
    "[::1]:80",
    "hello.offmenu.localhost:0",
    "hello.offmenu.localhost:99999",
    "hello.offmenu.localhost:80:80",
    "hello.offmenu.localhost@evil.test",
    "evil.test",
  ];
  for (const host of refused) {
    assert.equal(matchHost(host, DOMAIN), null, host);
    const before = upstreamSeen.length;
    const reply = await get(host, "/", ["Cookie", aliceCookie]);
    assert.equal(reply.status, 421, host);
    assert.equal(upstreamSeen.length, before, `${host} reached the upstream`);
  }
  assert.equal(matchHost(undefined, DOMAIN), null);
  assert.equal(matchHost("", DOMAIN), null);
});

test("two Host headers, an absolute-form or asterisk target: 400, never forwarded", async () => {
  const before = upstreamSeen.length;
  assert.match(await rawSend(browserPort, `GET / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nHost: evil.test\r\nCookie: ${aliceCookie}\r\n\r\n`), /^HTTP\/1\.1 400 /);
  assert.match(await rawSend(browserPort, `GET http://evil.test/ HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nCookie: ${aliceCookie}\r\n\r\n`), /^HTTP\/1\.1 400 /);
  assert.match(await rawSend(browserPort, `OPTIONS * HTTP/1.1\r\nHost: hello.${DOMAIN}\r\n\r\n`), /^HTTP\/1\.1 400 /);
  assert.equal(upstreamSeen.length, before);
});

test("the reserved path is never forwarded, however it is spelled", async () => {
  const reserved = [
    "/.offmenu/identity",
    "/.offmenu/identity/",
    "/.offmenu",
    "/.offmenu/",
    "/.offmenu/other",
    "/.OFFMENU/identity",
    "/%2eoffmenu/identity",
    "/%2Eoffmenu/x",
    "/%2e%6fffmenu/identity",
    "//.offmenu/identity",
    "/a/../.offmenu/identity",
    "/./.offmenu/x",
    "/.offmenu;x/identity",
    "/.offmenu%2fidentity",
    "/.offmenu%5cidentity",
    "/.offmenu?x=1",
  ];
  for (const path of reserved) {
    assert.notEqual(classifyPath(path), "path", path);
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      const before = upstreamSeen.length;
      const reply = await send(browserPort, method, path, ["Host", `hello.${DOMAIN}`, "Cookie", aliceCookie, "Origin", `http://hello.${DOMAIN}`]);
      assert.equal(upstreamSeen.length, before, `${method} ${path} reached the upstream (${reply.status})`);
      assert.ok([303, 403, 404, 405].includes(reply.status), `${method} ${path}: ${reply.status}`);
    }
  }
  assert.equal(classifyPath("/%zz"), null);
  assert.equal((await get(`hello.${DOMAIN}`, "/%zz")).status, 400);
  for (const path of ["/.offmenux", "/x/.offmenu/identity", "/offmenu/identity"]) {
    const before = upstreamSeen.length;
    await get(`hello.${DOMAIN}`, path, ["Cookie", aliceCookie]);
    assert.equal(upstreamSeen.length, before + 1, `${path} is an ordinary path`);
  }
});

test("on an app's host the identity page redirects to the domain's page, keeping the port", async () => {
  const reply = await get(`hello.${DOMAIN}:8080`, "/.offmenu/identity");
  assert.equal(reply.status, 303);
  assert.equal(reply.headers.location, `http://${DOMAIN}:8080/.offmenu/identity`);
  const root = await get(DOMAIN, "/");
  assert.equal(root.status, 303);
  assert.equal(root.headers.location, "/.offmenu/identity");
  const before = upstreamSeen.length;
  assert.equal((await get(DOMAIN, "/anything")).status, 404, "nothing on the domain itself is forwarded");
  assert.equal(upstreamSeen.length, before);
});

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const post = (host: string, origin: string | null, body: string, type = "application/x-www-form-urlencoded", extra: string[] = []) =>
  send(browserPort, "POST", "/.offmenu/identity", ["Host", host, ...(origin === null ? [] : ["Origin", origin]), "Content-Type", type, ...extra], body);

test("choosing an identity: a POST from the page's own origin sets the cookie (HttpOnly, SameSite=Lax, Domain, Path); clear removes it", async () => {
  const host = `${DOMAIN}:8080`;
  const reply = await post(host, `http://${host}`, form({ user: " Alice@Example.com ", groups: "team-a, team-b, team-a" }));
  assert.equal(reply.status, 303);
  assert.equal(reply.headers.location, "/.offmenu/identity");
  const cookie = reply.headers["set-cookie"]?.[0] ?? "";
  const [pair, ...attributes] = cookie.split("; ");
  assert.ok(pair.startsWith(`${COOKIE}=v1.`));
  assert.deepEqual(attributes, ["Domain=offmenu.localhost", "Path=/", "Max-Age=2592000", "HttpOnly", "SameSite=Lax"]);
  assert.deepEqual(identityFromCookies(KEY, pair), { user: "alice@example.com", groups: ["team-a", "team-b"] });

  await get(`hello.${DOMAIN}:8080`, "/", ["Cookie", pair]);
  assert.equal(decode(allValues(lastSeen().raw, TOKEN_HEADER)[0].split(".")[1]).user.username, "alice@example.com");

  const page = await get(DOMAIN, "/.offmenu/identity", ["Cookie", pair]);
  assert.equal(page.status, 200);
  assert.match(page.body, /You are <b>alice@example\.com<\/b>, in <b>team-a<\/b>, <b>team-b<\/b>/);
  assert.match(String(page.headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.equal(page.headers["referrer-policy"], "same-origin", "no-referrer would make the browser send Origin: null on the form's POST");

  const cleared = await post(DOMAIN, `http://${DOMAIN}`, form({ clear: "1" }));
  assert.equal(cleared.status, 303);
  assert.equal(cleared.headers["set-cookie"]?.[0], `${COOKIE}=; Domain=offmenu.localhost; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
});

test("a POST with a foreign, missing or look-alike Origin, or on an app's host, is refused and sets nothing", async () => {
  const body = form({ user: "mallory@example.com", groups: "admins" });
  const cases: [string, string | null][] = [
    [DOMAIN, null],
    [DOMAIN, "null"],
    [DOMAIN, "http://evil.test"],
    [DOMAIN, `http://hello.${DOMAIN}`],
    [DOMAIN, `https://${DOMAIN}`],
    [DOMAIN, `http://${DOMAIN}:8080`],
    [DOMAIN, `http://${DOMAIN}.evil.test`],
    [`hello.${DOMAIN}`, `http://hello.${DOMAIN}`],
  ];
  for (const [host, origin] of cases) {
    const reply = await post(host, origin, body);
    assert.equal(reply.status, 403, `${host} with Origin ${origin}`);
    assert.equal(reply.headers["set-cookie"], undefined, `${host} with Origin ${origin}`);
  }
  assert.equal((await post(DOMAIN, `http://${DOMAIN}`, JSON.stringify({ user: "a@example.com" }), "application/json")).status, 415);
  assert.equal((await post(DOMAIN, `http://${DOMAIN}`, form({ user: "x".repeat(5000) }))).status, 413);
  const invalid = await post(DOMAIN, `http://${DOMAIN}`, form({ user: "not an address", groups: "<script>" }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers["set-cookie"], undefined);
  assert.ok(!invalid.body.includes("<script>"), "the page escapes what it repeats");
});

test("no identity, no token: a client's token is removed and none added, also for a forged, foreign or ambiguous cookie", async () => {
  const valid = signToken(KEY, SETTINGS, ALICE);
  const value = encodeCookie(KEY, ALICE);
  const [, body, mac] = value.split(".");
  const tampered = `v1.${Buffer.from(JSON.stringify({ u: "mallory@example.com", g: ["admins"] })).toString("base64url")}.${mac}`;
  const cases = [
    [],
    ["Cookie", `${COOKIE}=${tampered}`],
    ["Cookie", `${COOKIE}=${encodeCookie(OTHER_KEY, ALICE)}`],
    ["Cookie", `${COOKIE}=v1.${body}.${"A".repeat(43)}`],
    ["Cookie", `${COOKIE}=garbage`],
    ["Cookie", `${COOKIE}=${encodeCookie(KEY, ALICE)}; ${COOKIE}=${encodeCookie(KEY, BOB)}`],
  ];
  for (const extra of cases) {
    const reply = await get(`hello.${DOMAIN}`, "/", [TOKEN_HEADER, valid, "X-User", "mallory@example.com", ...extra]);
    assert.equal(reply.status, 200);
    assert.deepEqual(allValues(lastSeen().raw, TOKEN_HEADER), [], `token header reached the upstream with ${JSON.stringify(extra).slice(0, 80)}`);
    assert.deepEqual(allValues(lastSeen().raw, "X-User"), []);
  }
  assert.equal(decodeCookie(KEY, tampered), null);
  assert.deepEqual(decodeCookie(KEY, value), ALICE);
});

test("responses: hop-by-hop headers, Clear-Site-Data and an app's Set-Cookie for the stand-in's cookie are removed", async () => {
  const reply = await get(`hello.${DOMAIN}`, "/", ["Cookie", aliceCookie]);
  assert.equal(reply.headers["x-hop"], undefined);
  assert.equal(reply.headers["clear-site-data"], undefined, "one app must not clear the identity cookie every app shares");
  assert.deepEqual(reply.headers["set-cookie"], ["app=1; Path=/"]);
});

test("an upstream answer that is not a final status, or a reason phrase with a control character, gives 502 or a clean answer, and the next request works", async () => {
  let answer = "";
  const sockets = new Set<net.Socket>();
  const raw = net.createServer((socket) => {
    sockets.add(socket);
    let buffered = "";
    socket.on("data", (d) => {
      buffered += d.toString("latin1");
      if (buffered.includes("\r\n\r\n")) socket.end(answer);
    });
    socket.on("error", () => undefined);
  });
  const rawPort = await new Promise<number>((resolve) => raw.listen(0, "127.0.0.1", () => resolve((raw.address() as AddressInfo).port)));
  const server = browserServer({ settings: SETTINGS, key: KEY, upstream: { host: "127.0.0.1", port: rawPort }, log, upstreamIdleMs: 2000 });
  const port = await listen(server);
  const upgrade = `GET /ws HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nCookie: ${aliceCookie}\r\n\r\n`;
  try {
    const cases = [
      "HTTP/1.1 099 X\r\nContent-Length: 0\r\n\r\n",
      "HTTP/1.1 600 X\r\nContent-Length: 0\r\n\r\n",
      "HTTP/1.1 1000 X\r\nContent-Length: 0\r\n\r\n",
      "HTTP/1.1 200 O\x7fK\r\nContent-Length: 2\r\n\r\nok",
      "HTTP/1.1 403 Forbidden\x01\r\nContent-Length: 2\r\n\r\nno",
      "garbage\r\n\r\n",
    ];
    for (const bytes of cases) {
      answer = bytes;
      const reply = await send(port, "GET", "/", ["Host", `hello.${DOMAIN}`, "Cookie", aliceCookie]);
      const head = await rawSend(port, `GET / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nCookie: ${aliceCookie}\r\nConnection: close\r\n\r\n`);
      assert.ok(!/[\x00-\x08\x7f]/.test(head.split("\r\n")[0]), `${JSON.stringify(bytes)}: the upstream's reason phrase is not passed on`);
      if (bytes.includes(" 200 ")) assert.ok([200, 502].includes(reply.status), JSON.stringify(bytes));
      else if (bytes.includes(" 403 ")) assert.ok([403, 502].includes(reply.status), JSON.stringify(bytes));
      else assert.equal(reply.status, 502, JSON.stringify(bytes));
      const upgraded = await rawSend(port, upgrade);
      assert.match(upgraded, /^HTTP\/1\.1 (200|403|502) [A-Za-z ]+\r\n/, `upgrade with ${JSON.stringify(bytes)}`);
    }
    answer = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
    const after = await send(port, "GET", "/", ["Host", `hello.${DOMAIN}`, "Cookie", aliceCookie]);
    assert.deepEqual([after.status, after.body], [200, "ok"], "the stand-in still serves");
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all([close(server), new Promise<void>((resolve) => raw.close(() => resolve()))]);
  }
});

test("bodies stream both ways: the upstream answers before the client has finished sending", async () => {
  upstreamBehaviour = (req, res) => {
    if (req.url !== "/stream") return false;
    let received = 0;
    req.once("data", () => res.writeHead(200, { "Content-Type": "text/plain" }) && res.write("first\n"));
    req.on("data", (chunk: Buffer) => (received += chunk.length));
    req.on("end", () => res.end(`received ${received}\n`));
    return true;
  };
  try {
    const result = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: browserPort,
          method: "POST",
          path: "/stream",
          headers: ["Host", `hello.${DOMAIN}`, "Cookie", aliceCookie],
          setHost: false,
          agent: false,
        },
        (res) => {
          let text = "";
          res.on("data", (chunk: Buffer) => {
            text += chunk;
            if (text === "first\n") req.end(Buffer.alloc(4 << 20, 1));
          });
          res.on("end", () => resolve(text));
        },
      );
      req.on("error", reject);
      req.write(Buffer.alloc(64 << 10, 1));
    });
    assert.equal(result, `first\nreceived ${(64 << 10) + (4 << 20)}\n`);
  } finally {
    upstreamBehaviour = () => false;
  }
});

test("Envoy unreachable: a plain 502; Envoy silent: a 504", async () => {
  const closed = http.createServer();
  const port = await listen(closed);
  await close(closed);
  const down = browserServer({ settings: SETTINGS, key: KEY, upstream: { host: "127.0.0.1", port }, log });
  const silent = net.createServer((socket) => socket.resume());
  const silentPort = await new Promise<number>((resolve) => silent.listen(0, "127.0.0.1", () => resolve((silent.address() as AddressInfo).port)));
  const slow = browserServer({ settings: SETTINGS, key: KEY, upstream: { host: "127.0.0.1", port: silentPort }, log, upstreamIdleMs: 200 });
  try {
    const downReply = await send(await listen(down), "GET", "/", ["Host", `hello.${DOMAIN}`, "Cookie", aliceCookie]);
    assert.equal(downReply.status, 502);
    assert.equal(downReply.headers["content-type"], "text/plain; charset=utf-8");
    assert.equal(downReply.body, "bad gateway\n");
    const slowReply = await send(await listen(slow), "GET", "/", ["Host", `hello.${DOMAIN}`, "Cookie", aliceCookie]);
    assert.equal(slowReply.status, 504);
  } finally {
    await Promise.all([close(down), close(slow), new Promise<void>((resolve) => (silent.close(() => resolve()), undefined))]);
  }
});

test("a WebSocket upgrade is forwarded with a fresh token and without forged headers; other upgrades are refused", async () => {
  const upgrade = (extra: string, protocol = "websocket") =>
    `GET /ws HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nX-User: mallory@example.com\r\n${extra}\r\n`;
  const echoed = await new Promise<string>((resolve) => {
    const socket = net.connect(browserPort, "127.0.0.1");
    let out = "";
    socket.on("data", (d) => {
      out += d.toString("latin1");
      if (out.includes("\r\n\r\n") && !out.includes("ping")) socket.write("ping");
      if (out.endsWith("ping")) socket.destroy();
    });
    socket.on("close", () => resolve(out));
    socket.write(upgrade(`Cookie: ${aliceCookie}\r\n`));
    setTimeout(() => socket.destroy(), 2000);
  });
  assert.match(echoed, /^HTTP\/1\.1 101 /);
  assert.match(echoed, /\r\nUpgrade: websocket\r\n/i);
  assert.ok(echoed.endsWith("ping"), "bytes flow both ways after the upgrade");
  const raw = lastSeen().raw;
  assert.equal(allValues(raw, TOKEN_HEADER).length, 1);
  assert.deepEqual(allValues(raw, "X-User"), []);
  assert.deepEqual(allValues(raw, "Upgrade"), ["websocket"]);

  const before = upstreamSeen.length;
  assert.match(await rawSend(browserPort, upgrade(`Cookie: ${aliceCookie}\r\n`, "h2c")), /^HTTP\/1\.1 400 /);
  assert.match(await rawSend(browserPort, upgrade("").replace(`hello.${DOMAIN}`, "evil.test")), /^HTTP\/1\.1 421 /);
  assert.match(await rawSend(browserPort, upgrade("").replace("/ws", "/.offmenu/identity")), /^HTTP\/1\.1 404 /);
  assert.equal(upstreamSeen.length, before);
  const refused = await rawSend(browserPort, upgrade(""));
  assert.match(refused, /^HTTP\/1\.1 401 /, "with no identity the upstream's refusal is passed on");
  assert.match(refused, /Jwt is missing$/);
});

test("malformed input is refused and the stand-in keeps serving", async () => {
  const cases: [string, string | Buffer, RegExp][] = [
    ["garbage", Buffer.from([0, 1, 2, 255, 13, 10, 13, 10]), /^(HTTP\/1\.1 400 |$)/],
    [
      "Content-Length with Transfer-Encoding",
      `POST / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
      /^HTTP\/1\.1 400 /,
    ],
    ["two Content-Length", `POST / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nContent-Length: 3\r\nContent-Length: 4\r\n\r\nabcd`, /^HTTP\/1\.1 400 /],
    ["Transfer-Encoding not chunked", `POST / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nTransfer-Encoding: xchunked\r\n\r\n`, /^HTTP\/1\.1 400 /],
    ["space before the colon", `GET / HTTP/1.1\r\nHost : hello.${DOMAIN}\r\n\r\n`, /^HTTP\/1\.1 400 /],
    ["folded header", `GET / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nX-A: b\r\n c\r\n\r\n`, /^HTTP\/1\.1 400 /],
    ["NUL in a value", `GET / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nX-A: b\0c\r\n\r\n`, /^HTTP\/1\.1 400 /],
    ["bare LF", `GET / HTTP/1.1\nHost: hello.${DOMAIN}\n\n`, /^HTTP\/1\.1 400 /],
    ["no Host", "GET / HTTP/1.1\r\n\r\n", /^HTTP\/1\.1 400 /],
    ["headers too large", `GET / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\nX-A: ${"a".repeat(20_000)}\r\n\r\n`, /^HTTP\/1\.1 431 /],
    ["unknown method", `BREW / HTTP/1.1\r\nHost: hello.${DOMAIN}\r\n\r\n`, /^HTTP\/1\.1 400 /],
    ["CONNECT", `CONNECT evil.test:443 HTTP/1.1\r\nHost: evil.test:443\r\n\r\n`, /^HTTP\/1\.1 405 /],
    ["HTTP/2 preface", "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", /^(HTTP\/1\.1 400 |$)/],
  ];
  const before = upstreamSeen.length;
  for (const [name, bytes, expected] of cases) assert.match(await rawSend(browserPort, bytes), expected, name);
  assert.equal(upstreamSeen.length, before, "none of them reached the upstream");
  assert.equal((await get(`hello.${DOMAIN}`, "/", ["Cookie", aliceCookie])).status, 200);
  assert.match(await rawSend(keysPort, "GARBAGE\r\n\r\n"), /^(HTTP\/1\.1 400 |$)/);
  assert.equal((await send(keysPort, "GET", "/healthz", ["Host", "x"])).status, 200);
});

test("the key-set listener: GET only, two paths, no upgrade", async () => {
  assert.equal((await send(keysPort, "POST", "/jwks.json", ["Host", "x"], "")).status, 405);
  assert.equal((await send(keysPort, "GET", "/", ["Host", "x"])).status, 404);
  assert.equal((await send(keysPort, "GET", "/jwks.json?x", ["Host", "x"])).headers["cache-control"], "public, max-age=300");
  assert.match(await rawSend(keysPort, "GET /jwks.json HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"), /^HTTP\/1\.1 400 /);
});

test("settings: the stand-in refuses anything but the local profile, the reserved issuer and audience, and a .localhost domain", () => {
  const refusals: [Record<string, unknown>, RegExp][] = [
    [{ ...SETTINGS_INPUT, profile: "cloud" }, /^settings: profile: must be "local"/m],
    [{ ...SETTINGS_INPUT, profile: undefined }, /^settings: profile: must be "local"/m],
    [{ ...SETTINGS_INPUT, profile: "LOCAL" }, /^settings: profile: must be "local"/m],
    [{ ...SETTINGS_INPUT, issuer: "some-tenant-issuer" }, /^settings: issuer: must be the reserved local issuer "offmenu-local"/m],
    [{ ...SETTINGS_INPUT, audience: "acme" }, /^settings: audience: must be "offmenu-local"/m],
    [{ ...SETTINGS_INPUT, domain: "apps.example.com" }, /^settings: domain: must be a lowercase name under \.localhost/m],
    [{ ...SETTINGS_INPUT, domain: "localhost" }, /^settings: domain:/m],
    [{ ...SETTINGS_INPUT, tokenHeader: "X_Token" }, /^settings: tokenHeader:/m],
    [{ ...SETTINGS_INPUT, tokenHeader: "x-user" }, /^settings: tokenHeader: must differ from userHeader/m],
    [{ ...SETTINGS_INPUT, extra: 1 }, /^settings: extra: is not an allowed field/m],
    [{ ...SETTINGS_INPUT, presets: [{ user: "Alice", groups: [] }] }, /^settings: presets\.0: user:/m],
  ];
  for (const [input, problem] of refusals) assert.throws(() => parseSettings(input), { message: problem }, JSON.stringify(input));
  assert.throws(() => parseSettings([]), { message: /must be a JSON object/ });
  assert.deepEqual(parseSettings({ ...SETTINGS_INPUT, presets: [ALICE] }).presets, [ALICE]);
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function runProgram(
  env: Record<string, string>,
  until: RegExp | null,
): Promise<{ code: number | null; out: string; err: string; kill: () => Promise<number | null> }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [PROGRAM], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
    const kill = () => (child.kill("SIGTERM"), exited);
    child.stdout.on("data", (d) => {
      out += d;
      if (until?.test(out)) resolve({ code: null, out, err, kill });
    });
    child.stderr.on("data", (d) => (err += d));
    void exited.then((code) => resolve({ code, out, err, kill }));
  });
}

test("the program refuses to start with a cloud-profile or foreign-issuer configuration, before it reads the key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "standin-test-"));
  try {
    for (const [settings, line] of [
      [{ ...SETTINGS_INPUT, profile: "cloud" }, 'refusing to start: settings: profile: must be "local"'],
      [{ ...SETTINGS_INPUT, issuer: "some-tenant-issuer" }, 'refusing to start: settings: issuer: must be the reserved local issuer "offmenu-local"'],
    ] as const) {
      writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
      const result = await runProgram({ STANDIN_SETTINGS: join(dir, "settings.json"), STANDIN_KEY: join(dir, "absent.pem") }, null);
      assert.equal(result.code, 1);
      assert.ok(result.err.includes(line), result.err);
      assert.ok(!result.err.includes("signing key"), "the key is not looked at");
      assert.equal(result.out, "");
    }
    writeFileSync(join(dir, "settings.json"), "{not json");
    const broken = await runProgram({ STANDIN_SETTINGS: join(dir, "settings.json") }, null);
    assert.equal(broken.code, 1);
    assert.match(broken.err, /refusing to start: settings: .* is not JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the program starts with a local configuration, logs its key's id but never the key, serves the key set, and stops on SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "standin-test-"));
  try {
    writeFileSync(join(dir, "settings.json"), JSON.stringify(SETTINGS_INPUT));
    writeFileSync(join(dir, "key.pem"), PEM, { mode: 0o600 });
    const [b, k] = [await freePort(), await freePort()];
    const run = await runProgram(
      {
        STANDIN_SETTINGS: join(dir, "settings.json"),
        STANDIN_KEY: join(dir, "key.pem"),
        STANDIN_BROWSER_PORT: String(b),
        STANDIN_KEYS_PORT: String(k),
        STANDIN_UPSTREAM: "127.0.0.1:9",
      },
      /"event":"started"/,
    );
    try {
      const started = JSON.parse(run.out.trim().split("\n")[0]);
      assert.equal(started.kid, KEY.kid);
      assert.equal(started.issuer, "offmenu-local");
      const jwks = await send(k, "GET", "/jwks.json", ["Host", "x"]);
      assert.equal(JSON.parse(jwks.body).keys[0].kid, KEY.kid);
      assert.equal((await send(b, "GET", "/", ["Host", "evil.test"])).status, 421);
      assert.equal((await send(b, "GET", "/", ["Host", `hello.${DOMAIN}`, "Cookie", aliceCookie])).status, 502);
    } finally {
      assert.equal(await run.kill(), 0);
    }
    logs.push(run.out, run.err);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the signing key never appears in a log line, a response or a forwarded request", () => {
  const body = PEM.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
  const everything = [...logs, ...seen, ...upstreamSeen.map((s) => JSON.stringify(s.raw))].join("\n");
  assert.ok(logs.length > 20 && seen.length > 20, "the earlier tests ran first");
  for (const secret of [D, body.slice(0, 40), body.slice(-40), "PRIVATE KEY", KEY.cookieKey.toString("base64url"), KEY.cookieKey.toString("hex")])
    assert.ok(!everything.includes(secret), `found ${secret.slice(0, 12)}…`);
});
