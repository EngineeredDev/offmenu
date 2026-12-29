// Run: mise exec -- npx vitest run platform/static-base/test/fetch-http.test.ts
// The fetcher never follows a redirect and never sends a credential to a host
// other than the one it was given, on every path: the signed S3 read, the S3 web-identity exchange, Google's token
// exchange, Google's read with its bearer token, and the unsigned reads. TLS verifies the certificate and the host
// name. Each case runs the image built as offmenu-static-base:test
// against servers on this machine: server A answers, and when it redirects it points at server B, which records
// whatever reaches it. Skipped without docker or without the image. Also the Google path end to end, which the older
// test/e2e.test.ts covers under the live registry's image name (that test is not run against Docker any more).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";

import { tarGz } from "../../../cli/lib/static.ts";
import { fakeS3 } from "../../../providers/storage/testdata/fake-s3.ts";
import { certificates } from "./tls.ts";

const IMAGE = process.env.OFFMENU_STATIC_BASE_IMAGE ?? "offmenu-static-base:test";
const haveImage =
  spawnSync("docker", ["version"], { encoding: "utf8" }).status === 0 && spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;
const haveOpenssl = spawnSync("openssl", ["version"], { encoding: "utf8" }).status === 0;
const SKIP = { skip: (!haveImage ? `${IMAGE} not built` : !haveOpenssl && "no openssl on this machine") as boolean, timeout: 120_000 };
const work = mkdtempSync(join(tmpdir(), "offmenu-fetch-http-"));
// spawnSync's timeout kills only sh; its children may still write here for a moment, so retry.
afterAll(() => rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));

const BUCKET = "offmenu-static-test";
const SESSION = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "offmenu-test-session-token",
};
const ROLE = "arn:aws:iam::111122223333:role/offmenu-demo-fetcher";
const WEB_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2ln";
const GOOGLE_TOKEN = "eyJ.google.projected";
const ACCESS_TOKEN = "ya29.offmenu-test-access-token";
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const STS_ANSWER = `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>\n<AccessKeyId>${SESSION.accessKeyId}</AccessKeyId>\n<SecretAccessKey>${SESSION.secretAccessKey}</SecretAccessKey>\n<SessionToken>${SESSION.sessionToken}</SessionToken>\n</Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`;

type Handler = (req: IncomingMessage, body: Buffer, res: ServerResponse) => void | Promise<void>;
interface Tls {
  key: string;
  cert: string;
}

async function listen(handler: Handler, tls?: Tls) {
  const seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: body.toString() });
      await handler(req, body, res);
    });
  };
  const server = tls ? createTlsServer(tls, onRequest) : createServer(onRequest);
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
  return { server, port: (server.address() as AddressInfo).port, seen };
}

/** Server B: records everything, answers 200. */
const recorder = () => listen((_req, _body, res) => void res.end("ok"));

const redirect = (to: string) => (res: ServerResponse) => {
  res.writeHead(302, { location: to });
  res.end();
};

/** The fake S3 of step b behind server A (signatures checked), with a fake STS at /sts/ and an optional override. */
async function s3Server(options: { signed: boolean; tls?: Tls; override?: (req: IncomingMessage, res: ServerResponse) => boolean }) {
  const holder: { fake?: ReturnType<typeof fakeS3> } = {};
  const a = await listen(async (req, body, res) => {
    if (options.override?.(req, res)) return;
    if (req.url === "/sts/" && req.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(body.toString()));
      const ok = form.RoleArn === ROLE && form.WebIdentityToken === WEB_TOKEN;
      res.writeHead(ok ? 200 : 403, { "content-type": "text/xml" });
      res.end(ok ? STS_ANSWER : "<Error/>");
      return;
    }
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    const answer = await holder.fake!.fetchImpl(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body });
    const bytes = Buffer.from(await answer.arrayBuffer());
    res.writeHead(answer.status, { ...Object.fromEntries(answer.headers), "content-length": String(bytes.length) });
    res.end(bytes);
  }, options.tls);
  holder.fake = fakeS3({ buckets: [BUCKET], host: `host.docker.internal:${a.port}`, ...(options.signed ? { credentials: SESSION } : {}) });
  const tarball = tarGz([{ name: "index.html", data: Buffer.from("<h1>served</h1>") }]);
  const put = (key: string, bytes: Buffer) =>
    holder
      .fake!.store.get(BUCKET)!
      .set(key, { bytes, etag: `"${createHash("md5").update(bytes).digest("hex")}"`, modified: new Date(), contentType: "application/octet-stream" });
  put(`demo/releases/${sha256(tarball)}.tar.gz`, tarball);
  put("demo/current.json", Buffer.from(JSON.stringify({ digest: sha256(tarball) })));
  return { ...a, digest: sha256(tarball) };
}

/** A fake Cloud Storage JSON API and STS behind server A, with an optional override. */
async function gcsServer(override?: (req: IncomingMessage, res: ServerResponse) => boolean) {
  const tarball = tarGz([{ name: "index.html", data: Buffer.from("<h1>google</h1>") }]);
  const digest = sha256(tarball);
  const a = await listen((req, body, res) => {
    if (override?.(req, res)) return;
    if (req.method === "POST" && req.url === "/v1/token") {
      const request = JSON.parse(body.toString());
      const ok = request.subjectToken === GOOGLE_TOKEN && request.audience === "identitynamespace:test";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(ok ? JSON.stringify({ access_token: ACCESS_TOKEN, token_type: "Bearer" }) : "{}");
      return;
    }
    if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
      res.writeHead(401);
      res.end();
      return;
    }
    const send = (bytes: Buffer) => {
      res.writeHead(200, { "content-length": String(bytes.length) });
      res.end(bytes);
    };
    if (req.url === `/storage/v1/b/${BUCKET}/o/demo%2Fcurrent.json?alt=media`) send(Buffer.from(JSON.stringify({ digest })));
    else if (req.url === `/storage/v1/b/${BUCKET}/o/demo%2Freleases%2F${digest}.tar.gz?alt=media`) send(tarball);
    else {
      res.writeHead(404);
      res.end();
    }
  });
  return { ...a, digest };
}

function run(t: { onTestFinished: (f: () => void) => void }, args: string[], env: Record<string, string>, mounts: [string, string][] = []) {
  const dir = mkdtempSync(join(work, "pod-"));
  mkdirSync(join(dir, "site"));
  chmodSync(join(dir, "site"), 0o777);
  mkdirSync(join(dir, "aws"));
  writeFileSync(join(dir, "aws/token"), WEB_TOKEN);
  mkdirSync(join(dir, "gcp"));
  writeFileSync(join(dir, "gcp/token"), GOOGLE_TOKEN);
  writeFileSync(join(dir, "gcp/credentials.json"), '{"audience":"identitynamespace:test","type":"external_account"}');
  const docker = ["run", "-d", "--pull=never", "--read-only", "--tmpfs", "/tmp:rw,size=32m", "--user", "10001:10001", "--cap-drop", "ALL"];
  docker.push("--add-host", "host.docker.internal:host-gateway", "-e", "OFFMENU_INTERVAL=1");
  docker.push("-v", `${dir}/site:/site`, "-v", `${dir}/aws:/var/run/offmenu/aws:ro`, "-v", `${dir}/gcp:/var/run/offmenu/gcp:ro`);
  for (const [from, to] of mounts) docker.push("-v", `${from}:${to}:ro`);
  for (const [k, v] of Object.entries(env)) docker.push("-e", `${k}=${v}`);
  docker.push("--entrypoint", "/usr/local/bin/offmenu-fetch", IMAGE, ...args);
  const result = spawnSync("docker", docker, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const id = result.stdout.trim();
  t.onTestFinished(() => void spawnSync("docker", ["rm", "-f", id]));
  return dir;
}

async function statusOf(dir: string, until: (s: Record<string, string>) => boolean): Promise<Record<string, string>> {
  let last: Record<string, string> = {};
  for (let i = 0; i < 60; i++) {
    try {
      last = JSON.parse(readFileSync(join(dir, "site/status.json"), "utf8"));
      if (until(last)) return last;
    } catch {
      // not written yet
    }
    await sleep(500);
  }
  return last;
}

// The fetcher signs and exchanges only over https, so the signed cases run over https with a test
// authority mounted at /test-ca.pem.
const CERTS = haveImage && haveOpenssl ? certificates(work) : null;
const CA: [string, string][] = CERTS ? [[CERTS.ca, "/test-ca.pem"]] : [];
const signedEnv = (port: number) => ({
  AWS_REGION: "us-east-1",
  AWS_ROLE_ARN: ROLE,
  AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/offmenu/aws/token",
  AWS_ENDPOINT_URL_STS: "https://sts.us-east-1.amazonaws.com",
  OFFMENU_S3_STS_URL: `https://host.docker.internal:${port}/sts`,
  OFFMENU_CA_FILE: "/test-ca.pem",
});

test("a redirect on the signed S3 read is an error, and the other host receives nothing", SKIP, async (t) => {
  const b = await recorder();
  const a = await s3Server({
    signed: true,
    tls: CERTS!.good,
    override: (req, res) =>
      req.method === "GET" && req.url!.endsWith("/current.json") ? (redirect(`http://host.docker.internal:${b.port}/elsewhere`)(res), true) : false,
  });
  t.onTestFinished(() => void [a.server.close(), b.server.close()]);
  const dir = run(t, [BUCKET, "demo", `https://host.docker.internal:${a.port}`, "s3"], signedEnv(a.port), CA);
  const status = await statusOf(dir, (s) => Boolean(s.error));
  assert.match(status.error, /answered 302, a redirect, which is never followed/);
  await sleep(1500);
  assert.equal(b.seen.length, 0, JSON.stringify(b.seen));
  assert.ok(
    a.seen.some((r) => r.headers["x-amz-security-token"] === SESSION.sessionToken),
    "the signed read did go to its own host",
  );
});

test("a redirect on the S3 web-identity exchange is an error, and the other host receives neither the token nor the body", SKIP, async (t) => {
  const b = await recorder();
  const a = await s3Server({
    signed: true,
    tls: CERTS!.good,
    override: (req, res) => (req.url === "/sts/" ? (redirect(`http://host.docker.internal:${b.port}/sts/`)(res), true) : false),
  });
  t.onTestFinished(() => void [a.server.close(), b.server.close()]);
  const dir = run(t, [BUCKET, "demo", `https://host.docker.internal:${a.port}`, "s3"], signedEnv(a.port), CA);
  const status = await statusOf(dir, (s) => Boolean(s.error));
  assert.match(status.error, /web-identity exchange at .* failed: .*answered 302, a redirect, which is never followed/);
  await sleep(1500);
  assert.equal(b.seen.length, 0, JSON.stringify(b.seen));
  assert.ok(!JSON.stringify(status).includes(WEB_TOKEN));
});

test("a redirect on Google's token exchange is an error, and the other host receives nothing", SKIP, async (t) => {
  const b = await recorder();
  const a = await gcsServer((req, res) => (req.url === "/v1/token" ? (redirect(`http://host.docker.internal:${b.port}/v1/token`)(res), true) : false));
  t.onTestFinished(() => void [a.server.close(), b.server.close()]);
  const dir = run(t, [BUCKET, "demo"], {
    OFFMENU_STORAGE_API: `http://host.docker.internal:${a.port}`,
    OFFMENU_STS_URL: `http://host.docker.internal:${a.port}/v1/token`,
  });
  const status = await statusOf(dir, (s) => Boolean(s.error));
  assert.match(status.error, /token exchange failed: .*answered 302, a redirect, which is never followed/);
  await sleep(1500);
  assert.equal(b.seen.length, 0, JSON.stringify(b.seen));
});

test("a redirect on Google's read with the bearer token is an error, and the other host receives nothing", SKIP, async (t) => {
  const b = await recorder();
  const a = await gcsServer((req, res) =>
    req.url!.includes("current.json") ? (redirect(`http://host.docker.internal:${b.port}/storage/v1/b/${BUCKET}/o/x`)(res), true) : false,
  );
  t.onTestFinished(() => void [a.server.close(), b.server.close()]);
  const dir = run(t, [BUCKET, "demo"], {
    OFFMENU_STORAGE_API: `http://host.docker.internal:${a.port}`,
    OFFMENU_STS_URL: `http://host.docker.internal:${a.port}/v1/token`,
  });
  const status = await statusOf(dir, (s) => Boolean(s.error));
  assert.match(status.error, /reading gs:\/\/offmenu-static-test\/demo\/current\.json failed: .*answered 302, a redirect/);
  await sleep(1500);
  assert.equal(b.seen.length, 0, JSON.stringify(b.seen));
  assert.ok(
    a.seen.some((r) => r.headers.authorization === `Bearer ${ACCESS_TOKEN}`),
    "the read did go to its own host with the token",
  );
});

test("a redirect on an unsigned read (the local profile, S3 and the emulator) is an error, and the other host receives nothing", SKIP, async (t) => {
  const b = await recorder();
  const a = await s3Server({
    signed: false,
    override: (req, res) => (req.method === "GET" ? (redirect(`http://host.docker.internal:${b.port}/x`)(res), true) : false),
  });
  t.onTestFinished(() => void [a.server.close(), b.server.close()]);
  const s3 = run(t, [BUCKET, "demo", `http://host.docker.internal:${a.port}`, "s3"], {});
  const gcs = run(t, [BUCKET, "demo", `http://host.docker.internal:${a.port}`], {});
  for (const dir of [s3, gcs]) assert.match((await statusOf(dir, (s) => Boolean(s.error))).error, /answered 302, a redirect, which is never followed/);
  await sleep(1500);
  assert.equal(b.seen.length, 0, JSON.stringify(b.seen));
});

test("over https with the certificate verified: a signed read is served; a redirect there is refused too", SKIP, async (t) => {
  const certs = CERTS!;
  const served = await s3Server({ signed: true, tls: certs.good });
  const b = await recorder();
  const redirecting = await s3Server({
    signed: true,
    tls: certs.good,
    override: (req, res) => (req.method === "GET" ? (redirect(`http://host.docker.internal:${b.port}/x`)(res), true) : false),
  });
  t.onTestFinished(() => void [served.server.close(), redirecting.server.close(), b.server.close()]);
  const ca: [string, string][] = [[certs.ca, "/test-ca.pem"]];
  const env = (port: number) => ({ ...signedEnv(port), OFFMENU_S3_STS_URL: `https://host.docker.internal:${port}/sts`, OFFMENU_CA_FILE: "/test-ca.pem" });
  const ok = run(t, [BUCKET, "demo", `https://host.docker.internal:${served.port}`, "s3"], env(served.port), ca);
  assert.equal((await statusOf(ok, (s) => s.served === served.digest)).served, served.digest);
  assert.equal(readFileSync(join(ok, "site/current/index.html"), "utf8"), "<h1>served</h1>");
  const refused = run(t, [BUCKET, "demo", `https://host.docker.internal:${redirecting.port}`, "s3"], env(redirecting.port), ca);
  assert.match((await statusOf(refused, (s) => Boolean(s.error))).error, /answered 302, a redirect, which is never followed/);
  await sleep(1500);
  assert.equal(b.seen.length, 0);
});

test("a self-signed certificate, and a certificate for another name, are refused before anything is sent", SKIP, async (t) => {
  const certs = CERTS!;
  const self = await s3Server({ signed: true, tls: certs.selfSigned });
  const other = await s3Server({ signed: true, tls: certs.otherName });
  t.onTestFinished(() => void [self.server.close(), other.server.close()]);
  const env = (port: number) => ({ ...signedEnv(port), OFFMENU_S3_STS_URL: `https://host.docker.internal:${port}/sts` });
  // The self-signed server is checked against the system's authorities; the other name against the test authority.
  const a = run(t, [BUCKET, "demo", `https://host.docker.internal:${self.port}`, "s3"], {
    ...env(self.port),
    OFFMENU_CA_FILE: "/etc/ssl/certs/ca-certificates.crt",
  });
  const b = run(t, [BUCKET, "demo", `https://host.docker.internal:${other.port}`, "s3"], { ...env(other.port), OFFMENU_CA_FILE: "/test-ca.pem" }, [
    [certs.ca, "/test-ca.pem"],
  ]);
  for (const dir of [a, b])
    assert.match((await statusOf(dir, (s) => Boolean(s.error))).error, /web-identity exchange at .* failed: no answer from host\.docker\.internal:\d+/);
  assert.equal(self.seen.length, 0, "no request reached the self-signed server");
  assert.equal(other.seen.length, 0, "no request reached the server with another name");
});

test("Google's path end to end: the token exchange, then the pointer and the release with the bearer token; the site is served", SKIP, async (t) => {
  const a = await gcsServer();
  t.onTestFinished(() => void a.server.close());
  const dir = run(t, [BUCKET, "demo"], {
    OFFMENU_STORAGE_API: `http://host.docker.internal:${a.port}`,
    OFFMENU_STS_URL: `http://host.docker.internal:${a.port}/v1/token`,
  });
  assert.equal((await statusOf(dir, (s) => s.served === a.digest)).served, a.digest);
  assert.equal(readFileSync(join(dir, "site/current/index.html"), "utf8"), "<h1>google</h1>");
  const exchange = a.seen.filter((r) => r.method === "POST");
  assert.equal(exchange.length, 1, "one exchange, kept for the reads");
  assert.equal(exchange[0].headers["content-type"], "application/json");
  assert.equal(JSON.parse(exchange[0].body).scope, "https://www.googleapis.com/auth/cloud-platform");
  for (const r of a.seen.filter((x) => x.method === "GET")) assert.equal(r.headers.authorization, `Bearer ${ACCESS_TOKEN}`);
});
