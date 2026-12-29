#!/usr/bin/env node
// Throwaway-key tooling for the check. No dependencies (node:crypto only).
//
//   jwt-tool.ts mint <out-dir>   new ES256 key pair in memory; writes <out-dir>/jwks.json (public
//                                 key only) and <out-dir>/<case>.jwt for every case below. The
//                                 private key is never written anywhere and is gone on exit.
//   jwt-tool.ts echo-summary     reads `curl -i` output on stdin, prints what the echo server saw
//                                 (X-User values, whether X-Twingate-GAT or any X_User variant
//                                 arrived) as one JSON line.
//   jwt-tool.ts selftest         offline: mints into a temp dir, verifies every token the way the
//                                 SecurityPolicy does, checks each case gets its expected outcome.
//
// Claims follow the real Gateway access token (gateway internal/token/gat_claims.go GATClaims;
// test/fake/controller.go): header {alg: ES256, typ: JWT, kid}; iss, aud (array with the network
// slug), iat, exp; typ "GAT", ver "1", rnw, cpk, user {id, username, groups}, device, resource.
// Override with env: GAT_ISSUER, GAT_AUDIENCE, GAT_GROUP, GAT_MEMBER, GAT_NONMEMBER.

import crypto from "node:crypto";
import type { JsonWebKey, KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Jwk = JsonWebKey & { kid: string; use: string; alg: string };
type Jwks = { keys: Jwk[] };
type JwtHeader = { alg: string; typ: string; kid: string };
type Claims = ReturnType<typeof claims>;
/** A token's payload as decoded: nothing in it is trusted, so each field is checked before use. */
type DecodedPayload = { exp?: unknown; iss?: unknown; aud?: unknown; user?: { username?: unknown; groups?: unknown[] } };
/** echoSummary(): `echo` false and `body` when the response was not the echo server's JSON. */
type EchoSummary = {
  status: string;
  echo: boolean;
  body?: string;
  namespace?: unknown;
  host?: unknown;
  xUser?: string[];
  userLike?: string[];
  gatPresent?: boolean;
  authorizationPresent?: boolean;
};

const cfg = {
  issuer: process.env.GAT_ISSUER || "twingate-example",
  audience: process.env.GAT_AUDIENCE || "offmenu",
  group: process.env.GAT_GROUP || "offmenu-test",
  member: process.env.GAT_MEMBER || "member@offmenu.test",
  nonMember: process.env.GAT_NONMEMBER || "outsider@offmenu.test",
};

const b64u = (buf: string | Uint8Array) => Buffer.from(buf).toString("base64url");
const b64uJSON = (obj: unknown) => b64u(JSON.stringify(obj));
const fromB64uJSON = (s: string): unknown => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

function newKey(): { privateKey: KeyObject; kid: string; jwks: Jwks } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const kid = `offmenu-test-${crypto.randomBytes(6).toString("hex")}`;
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "ES256" };
  return { privateKey, kid, jwks: { keys: [jwk] } };
}

function sign(privateKey: KeyObject, header: JwtHeader, payload: Claims) {
  const input = `${b64uJSON(header)}.${b64uJSON(payload)}`;
  // JWS ES256 wants the raw 64-byte r||s signature, not DER.
  const sig = crypto.sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64u(sig)}`;
}

// The client public key claim (cpk): base64 of a PEM SubjectPublicKeyInfo, like the real token.
function fakeCpk() {
  const { publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return Buffer.from(publicKey.export({ format: "pem", type: "spki" })).toString("base64");
}

function claims({
  username,
  groups,
  iss = cfg.issuer,
  aud = cfg.audience,
  expOffset = 3600,
}: {
  username: string;
  groups: string[];
  iss?: string;
  aud?: string;
  expOffset?: number;
}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss,
    aud: [aud],
    iat: now - 5,
    exp: now + expOffset,
    typ: "GAT",
    ver: "1",
    rnw: now + 300,
    cpk: fakeCpk(),
    user: { id: `test-${crypto.randomBytes(4).toString("hex")}`, username, groups },
    device: { id: "test-device" },
    resource: {
      id: "test-resource",
      type: "WEB_APP",
      address: "*.offmenu.int",
      gateway_metadata: {
        downstream: { port: 443, tls_mode: "TLS13" },
        upstream: { port: 80, tls_mode: "NONE" },
      },
    },
  };
}

// Change one character in the middle of the signature. Not the last character: its low bits
// are padding, so changing it can leave the decoded signature unchanged.
function tamperSignature(token: string) {
  const [h, p, s] = token.split(".");
  const i = Math.floor(s.length / 2);
  const c = s[i] === "A" ? "B" : "A";
  return `${h}.${p}.${s.slice(0, i)}${c}${s.slice(i + 1)}`;
}

// Keep the non-member's header and signature, rewrite the payload to claim the allowed group.
function tamperPayload(token: string) {
  const [h, p, s] = token.split(".");
  // A token minted above.
  const payload = fromB64uJSON(p) as Claims;
  payload.user.groups = [cfg.group, ...payload.user.groups];
  return `${h}.${b64uJSON(payload)}.${s}`;
}

function mintAll() {
  const key = newKey();
  const header = { alg: "ES256", typ: "JWT", kid: key.kid };
  const t = (c: Parameters<typeof claims>[0]) => sign(key.privateKey, header, claims(c));
  const member = t({ username: cfg.member, groups: [cfg.group, "Everyone"] });
  const nonmember = t({ username: cfg.nonMember, groups: ["Everyone"] });
  const tokens: Record<string, string> = {
    member,
    nonmember,
    "tampered-signature": tamperSignature(member),
    "tampered-payload": tamperPayload(nonmember),
    expired: t({ username: cfg.member, groups: [cfg.group], expOffset: -3600 }),
    "wrong-issuer": t({ username: cfg.member, groups: [cfg.group], iss: "not-twingate" }),
    "wrong-audience": t({ username: cfg.member, groups: [cfg.group], aud: "another-network" }),
  };
  // Signed by a different key with the same kid: a token from anyone but the key holder.
  const other = newKey();
  tokens["foreign-key"] = sign(other.privateKey, header, claims({ username: cfg.member, groups: [cfg.group] }));
  return { jwks: key.jwks, tokens };
}

// What the SecurityPolicy should do with a token: 401 for any verification failure, 403 when
// verified but not in the group, 200 otherwise. Mirrors the Envoy checks this test relies on.
function expectedOutcome(token: string, jwks: Jwks): { code: number; why: string; username?: unknown } {
  const parts = token.split(".");
  if (parts.length !== 3) return { code: 401, why: "malformed" };
  let header: Partial<JwtHeader>, payload: DecodedPayload;
  try {
    header = fromB64uJSON(parts[0]) as Partial<JwtHeader>;
    payload = fromB64uJSON(parts[1]) as DecodedPayload;
  } catch {
    return { code: 401, why: "undecodable" };
  }
  if (header.alg !== "ES256") return { code: 401, why: "alg" };
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) return { code: 401, why: "unknown kid" };
  const pub = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const ok = crypto.verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2], "base64url"));
  if (!ok) return { code: 401, why: "signature" };
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= now) return { code: 401, why: "expired" };
  if (payload.iss !== cfg.issuer) return { code: 401, why: "issuer" };
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(cfg.audience)) return { code: 401, why: "audience" };
  const groups = payload.user?.groups ?? [];
  if (!groups.includes(cfg.group)) return { code: 403, why: "not in group" };
  // groups came from payload.user, so it is there.
  return { code: 200, why: "ok", username: payload.user!.username };
}

const EXPECTED = {
  member: 200,
  nonmember: 403,
  "tampered-signature": 401,
  "tampered-payload": 401,
  expired: 401,
  "wrong-issuer": 401,
  "wrong-audience": 401,
  "foreign-key": 401,
};

function writeAll(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { jwks, tokens } = mintAll();
  fs.writeFileSync(path.join(dir, "jwks.json"), JSON.stringify(jwks));
  for (const [name, tok] of Object.entries(tokens)) fs.writeFileSync(path.join(dir, `${name}.jwt`), tok);
  return { jwks, tokens };
}

// Parses `curl -i` output (headers, blank line, body) as printed by run.sh's probe.
function echoSummary(raw: string) {
  const text = raw.replace(/\r\n/g, "\n");
  const sep = text.indexOf("\n\n");
  const statusLine = text.split("\n", 1)[0];
  let body = sep >= 0 ? text.slice(sep + 2) : "";
  body = body.replace(/\nHTTP_CODE=.*$/s, "").trim();
  const out: EchoSummary = { status: statusLine, echo: false };
  // The echo server's JSON: each request header with its values.
  let parsed: { headers?: Record<string, string[]>; namespace?: unknown; host?: unknown };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    out.body = body.slice(0, 200);
    return out;
  }
  const headers = parsed.headers ?? {};
  const pick = (re: RegExp) => Object.entries(headers).filter(([k]) => re.test(k));
  out.echo = true;
  out.namespace = parsed.namespace;
  out.host = parsed.host;
  out.xUser = pick(/^x-user$/i).flatMap(([, v]) => v);
  out.userLike = pick(/^x[-_]user$/i).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  out.gatPresent = pick(/^x[-_]twingate[-_]gat$/i).length > 0;
  out.authorizationPresent = pick(/^authorization$/i).length > 0;
  return out;
}

function selftest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offmenu-jwt-selftest-"));
  let failures = 0;
  try {
    const { jwks, tokens } = writeAll(dir);
    const files = fs.readdirSync(dir).sort();
    console.log(`minted into ${dir}: ${files.join(" ")}`);
    if (JSON.stringify(jwks).includes('"d"')) {
      console.log("FAIL  jwks.json contains a private component");
      failures++;
    }
    for (const [name, want] of Object.entries(EXPECTED)) {
      const got = expectedOutcome(tokens[name], jwks);
      const ok = got.code === want;
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"}  ${name}: want ${want}, got ${got.code} (${got.why})`);
    }
    const m = fromB64uJSON(tokens.member.split(".")[1]) as Partial<Claims>;
    const shapeOk =
      m.typ === "GAT" && m.ver === "1" && m.user?.username && Array.isArray(m.user?.groups) && Array.isArray(m.aud) && m.resource?.type === "WEB_APP";
    if (!shapeOk) failures++;
    console.log(
      `${shapeOk ? "PASS" : "FAIL"}  member claims shaped like a GAT: ${JSON.stringify({ iss: m.iss, aud: m.aud, typ: m.typ, ver: m.ver, user: m.user })}`,
    );
    const h = fromB64uJSON(tokens.member.split(".")[0]) as Partial<JwtHeader>;
    const hOk = h.alg === "ES256" && h.kid === jwks.keys[0].kid;
    if (!hOk) failures++;
    console.log(`${hOk ? "PASS" : "FAIL"}  header ${JSON.stringify(h)}`);
    const sample =
      'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{"host":"echo.offmenu.int","namespace":"echo","headers":{"X-User":["a@b"],"X_user":["x"]}}\nHTTP_CODE=200 CURL_EXIT=0\n';
    const s = echoSummary(sample);
    // echo true: echoSummary set xUser and userLike.
    const sOk = s.echo && s.xUser!.length === 1 && s.xUser![0] === "a@b" && s.userLike!.length === 2 && !s.gatPresent;
    if (!sOk) failures++;
    console.log(`${sOk ? "PASS" : "FAIL"}  echo-summary parses a sample: ${JSON.stringify(s)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `SELFTEST: FAIL (${failures})` : "SELFTEST: PASS");
  process.exit(failures ? 1 : 0);
}

const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case "mint":
    if (!arg) {
      console.error("usage: jwt-tool.ts mint <out-dir>");
      process.exit(2);
    }
    writeAll(arg);
    break;
  case "echo-summary":
    console.log(JSON.stringify(echoSummary(fs.readFileSync(0, "utf8"))));
    break;
  case "selftest":
    selftest();
    break;
  default:
    console.error("usage: jwt-tool.ts mint <out-dir> | echo-summary | selftest");
    process.exit(2);
}
