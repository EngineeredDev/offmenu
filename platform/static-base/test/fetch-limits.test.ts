// Run: mise exec -- npx vitest run platform/static-base/test/fetch-limits.test.ts
// Where the fetcher keeps answers, and its limits. In the pod /tmp is the emptyDir
// fetch-tmp of 16 MiB (generator/generate.ts STATIC.fetchTmpSize), and going over it evicts the whole pod; so a release
// goes straight onto the site volume and only small answers stay under /tmp, each capped while it is read. Also a
// cut-off transfer is a read error, retried, not a rejected release; credentials from an exchange reach a header only
// in their own alphabet; and the HMAC is RFC 2104's for keys of any length. The image cases run the local test image
// (offmenu-static-base:test) with a 16 MiB tmpfs on /tmp, so a run that writes more fails.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";

import { tarGz } from "../../../cli/lib/static.ts";
import { boxExec, NEEDS_IMAGE, runFetch, startBox, stopBox } from "./recorder.ts";
import { certificates, haveOpenssl } from "./tls.ts";

const IMAGE = process.env.OFFMENU_STATIC_BASE_IMAGE ?? "offmenu-static-base:test";
const haveImage =
  spawnSync("docker", ["version"], { encoding: "utf8" }).status === 0 && spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;
const SKIP = { skip: (!haveImage ? `${IMAGE} not built` : !haveOpenssl && "no openssl on this machine") as boolean, timeout: 240_000 };
const work = mkdtempSync(join(tmpdir(), "offmenu-fetch-limits-"));
afterAll(() => rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
const CERTS = haveImage && haveOpenssl ? certificates(work) : null;
const BUCKET = "offmenu-static-test";
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Route = (req: IncomingMessage, res: ServerResponse) => void;
async function listen(route: Route, tls = false) {
  const seen: string[] = [];
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => route(req, res));
  };
  const server = tls ? createTlsServer(CERTS!.good, handler) : createServer(handler);
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
  return { server, port: (server.address() as AddressInfo).port, seen };
}
const send = (res: ServerResponse, bytes: Buffer, headers: Record<string, string> = {}) => {
  res.writeHead(200, { "content-length": String(bytes.length), ...headers });
  res.end(bytes);
};

/** Starts the fetcher in the image, /tmp a 16 MiB tmpfs; returns the pod folder, the container and a /tmp sampler. */
function start(t: { onTestFinished: (f: () => void) => void }, args: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(work, "pod-"));
  mkdirSync(join(dir, "site"));
  chmodSync(join(dir, "site"), 0o777);
  mkdirSync(join(dir, "aws"));
  writeFileSync(join(dir, "aws/token"), "eyJ.web.identity");
  mkdirSync(join(dir, "gcp"));
  writeFileSync(join(dir, "gcp/token"), "eyJ.google");
  writeFileSync(join(dir, "gcp/credentials.json"), '{"audience":"identitynamespace:test","type":"external_account"}');
  const docker = ["run", "-d", "--pull=never", "--read-only", "--tmpfs", "/tmp:rw,size=16m", "--user", "10001:10001", "--cap-drop", "ALL"];
  docker.push("--add-host", "host.docker.internal:host-gateway", "-e", "OFFMENU_INTERVAL=1", "-v", `${dir}/site:/site`);
  docker.push("-v", `${dir}/aws:/var/run/offmenu/aws:ro`, "-v", `${dir}/gcp:/var/run/offmenu/gcp:ro`);
  if (CERTS) docker.push("-v", `${CERTS.ca}:/test-ca.pem:ro`, "-e", "OFFMENU_CA_FILE=/test-ca.pem");
  for (const [k, v] of Object.entries(env)) docker.push("-e", `${k}=${v}`);
  docker.push("--entrypoint", "/usr/local/bin/offmenu-fetch", IMAGE, ...args);
  const result = spawnSync("docker", docker, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const id = result.stdout.trim();
  t.onTestFinished(() => void spawnSync("docker", ["rm", "-f", id]));
  let peak = 0;
  const sample = () => {
    const du = spawnSync("docker", ["exec", id, "du", "-sk", "/tmp"], { encoding: "utf8" });
    const kib = Number.parseInt(du.stdout, 10);
    if (Number.isFinite(kib)) peak = Math.max(peak, kib);
  };
  return { dir, sample, peak: () => peak };
}

// By the clock, not by rounds: under heavy load each round's `docker exec` takes long (one run had the time run out
// before the first status was written).
async function statusOf(pod: { dir: string; sample: () => void }, until: (s: Record<string, string>) => boolean, seconds = 150) {
  let last: Record<string, string> = {};
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline;) {
    pod.sample();
    try {
      last = JSON.parse(readFileSync(join(pod.dir, "site/status.json"), "utf8"));
      if (until(last)) return last;
    } catch {
      // not written yet
    }
    await sleep(250);
  }
  return last;
}

test("M2: a 24 MiB release goes straight onto the site volume: /tmp (16 MiB) stays under 256 KiB, and the site is served", SKIP, async (t) => {
  const tarball = tarGz([
    { name: "index.html", data: Buffer.from("<h1>big</h1>") },
    { name: "assets/blob.bin", data: randomBytes(24 * 1024 * 1024) },
  ]);
  assert.ok(tarball.length > 24 * 1024 * 1024);
  const digest = sha256(tarball);
  const a = await listen((req, res) =>
    req.url!.endsWith("/current.json")
      ? send(res, Buffer.from(JSON.stringify({ digest })))
      : req.url!.includes(digest)
        ? send(res, tarball)
        : res.writeHead(404).end(),
  );
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `http://host.docker.internal:${a.port}`, "s3"]);
  const status = await statusOf(pod, (s) => s.served === digest || Boolean(s.error && !s.error.includes("current.json")));
  assert.equal(status.served, digest, JSON.stringify(status));
  assert.equal(readFileSync(join(pod.dir, "site/current/index.html"), "utf8"), "<h1>big</h1>");
  assert.ok(pod.peak() < 256, `/tmp peaked at ${pod.peak()} KiB`);
});

test("M2: an oversized current.json (2 MiB, the cap is 1 MiB) is an error read no further than the cap, and /tmp stays small", SKIP, async (t) => {
  // The server holds the connection open for 4 s after the 2 MiB, so a fetcher that kept reading past the cap would
  // hold the whole answer in /tmp long enough for the sampler to see it.
  const a = await listen((_req, res) => {
    res.writeHead(200, { "content-length": String(2 * 1024 * 1024) });
    res.write(Buffer.alloc(2 * 1024 * 1024 - 1, 0x61));
    setTimeout(() => res.end("a"), 4000);
  });
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `http://host.docker.internal:${a.port}`, "s3"]);
  const status = await statusOf(pod, (s) => Boolean(s.error));
  assert.match(status.error, /current\.json is larger than 1048576 bytes/);
  assert.ok(pod.peak() < 1100, `/tmp peaked at ${pod.peak()} KiB`);
});

test("M2: an oversized answer from the web-identity exchange (100 KiB, the cap is 64 KiB) is an error", SKIP, async (t) => {
  const a = await listen((_req, res) => send(res, Buffer.alloc(100 * 1024, 0x61), { "content-type": "text/xml" }), true);
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `https://host.docker.internal:${a.port}`, "s3"], {
    AWS_REGION: "us-east-1",
    AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/offmenu-demo-fetcher",
    AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/offmenu/aws/token",
    AWS_ENDPOINT_URL_STS: "https://sts.us-east-1.amazonaws.com",
    OFFMENU_S3_STS_URL: `https://host.docker.internal:${a.port}`,
  });
  const status = await statusOf(pod, (s) => Boolean(s.error));
  assert.match(status.error, /web-identity exchange at .* failed: larger than 65536 bytes/);
});

test("T7: a cut-off release (fewer bytes than its Content-Length) is a read error, not a rejected release: the next poll serves it", SKIP, async (t) => {
  const tarball = tarGz([
    { name: "index.html", data: Buffer.from("<h1>whole</h1>") },
    { name: "pad.bin", data: randomBytes(256 * 1024) },
  ]);
  const digest = sha256(tarball);
  let cut = 2;
  const a = await listen((req, res) => {
    if (req.url!.endsWith("/current.json")) return send(res, Buffer.from(JSON.stringify({ digest })));
    if (cut-- > 0) {
      res.writeHead(200, { "content-length": String(tarball.length) });
      res.write(tarball.subarray(0, 1000));
      setTimeout(() => res.socket?.destroy(), 200);
      return;
    }
    send(res, tarball);
  });
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `http://host.docker.internal:${a.port}`, "s3"]);
  const first = await statusOf(pod, (s) => Boolean(s.error));
  assert.match(first.error, /cut off/);
  assert.equal(first.rejected, "");
  const status = await statusOf(pod, (s) => s.served === digest);
  assert.equal(status.served, digest, JSON.stringify(status));
});

test("T7: a release whose answer names no Content-Length is a read error, never judged by its digest", SKIP, async (t) => {
  const tarball = tarGz([{ name: "index.html", data: Buffer.from("<h1>x</h1>") }]);
  const digest = sha256(tarball);
  const a = await listen((req, res) => {
    if (req.url!.endsWith("/current.json")) return send(res, Buffer.from(JSON.stringify({ digest })));
    res.writeHead(200);
    res.end(tarball);
  });
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `http://host.docker.internal:${a.port}`, "s3"]);
  const status = await statusOf(pod, (s) => Boolean(s.error && s.error.includes("releases")));
  assert.match(status.error, /named no Content-Length for a release/);
  assert.equal(status.rejected, "");
});

test("T3: a CR in a credential from the web-identity exchange is refused before it reaches a header", SKIP, async (t) => {
  const reads: string[] = [];
  const a = await listen((req, res) => {
    if (req.method === "POST")
      return send(
        res,
        Buffer.from(
          "<AssumeRoleWithWebIdentityResponse><Credentials>\n<AccessKeyId>AKIAIOSFODNN7EXAMPLE</AccessKeyId>\n<SecretAccessKey>wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY</SecretAccessKey>\n<SessionToken>abc\rX-Injected: 1</SessionToken>\n</Credentials></AssumeRoleWithWebIdentityResponse>",
        ),
      );
    reads.push(req.url!);
    send(res, Buffer.from("{}"));
  }, true);
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `https://host.docker.internal:${a.port}`, "s3"], {
    AWS_REGION: "us-east-1",
    AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/offmenu-demo-fetcher",
    AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/offmenu/aws/token",
    AWS_ENDPOINT_URL_STS: "https://sts.us-east-1.amazonaws.com",
    OFFMENU_S3_STS_URL: `https://host.docker.internal:${a.port}`,
  });
  const status = await statusOf(pod, (s) => Boolean(s.error));
  assert.match(status.error, /a credential with a character a header cannot carry/);
  assert.deepEqual(reads, [], "no read with that session");
});

test("T3: a CR in Google's access token is refused before it reaches a header", SKIP, async (t) => {
  const reads: string[] = [];
  const a = await listen((req, res) => {
    if (req.method === "POST") return send(res, Buffer.from('{"access_token":"ya29.abc\\rX-Injected: 1"}'.replace("\\r", "\r")));
    reads.push(req.url!);
    send(res, Buffer.from("{}"));
  });
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo"], {
    OFFMENU_STORAGE_API: `http://host.docker.internal:${a.port}`,
    OFFMENU_STS_URL: `http://host.docker.internal:${a.port}/v1/token`,
  });
  const status = await statusOf(pod, (s) => Boolean(s.error));
  assert.match(status.error, /an access token with a character a header cannot carry/);
  assert.deepEqual(reads, []);
});

// ---- in one container (the fetcher runs only inside the image) ------------------

const box = startBox();
afterAll(() => stopBox(box));
const IN_IMAGE = { skip: NEEDS_IMAGE, timeout: 120_000 };
/** The fetcher in the box for a few seconds (test/recorder.ts): its exit status and stderr. */
const fetchSh = (args: string[], env: Record<string, string> = {}) => runFetch(box!, args, env);

test("T2: the HMAC equals node:crypto's for keys of 1 to 200 bytes (longer than the block: hashed first, RFC 2104)", IN_IMAGE, () => {
  for (const length of [1, 32, 63, 64, 65, 100, 128, 129, 150, 200]) {
    const key = randomBytes(length);
    const data = `offmenu ${length}`;
    const r = boxExec(box!, ["/usr/local/bin/offmenu-fetch", "--hmac", data], { env: { OFFMENU_HMAC_KEY_HEX: key.toString("hex") } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), createHmac("sha256", key).update(data).digest("hex"), `key of ${length} bytes`);
  }
});

const SIGNED = {
  AWS_REGION: "us-east-1",
  AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/offmenu-site-fetcher",
  AWS_WEB_IDENTITY_TOKEN_FILE: "/nonexistent/token",
  AWS_ENDPOINT_URL_STS: "https://sts.us-east-1.amazonaws.com",
};

test("T4: with AWS_ROLE_ARN the fetcher refuses a plain-http endpoint or exchange: no session token or signature travels unencrypted", IN_IMAGE, () => {
  const plain = fetchSh(["offmenu-static-test", "site", "http://storage.offmenu-storage.svc.cluster.local:4443", "s3"], SIGNED);
  assert.equal(plain.status, 2);
  assert.match(plain.stderr, /a signed read needs an https endpoint/);
  const exchange = fetchSh(["offmenu-static-test", "site", "https://s3.us-east-1.amazonaws.com", "s3"], {
    ...SIGNED,
    OFFMENU_S3_STS_URL: "http://127.0.0.1:9",
  });
  assert.equal(exchange.status, 2);
  assert.match(exchange.stderr, /the web-identity exchange needs https/);
  // The local profile's unsigned read over http stays.
  const unsigned = fetchSh(["offmenu-static-test", "site", "http://storage.offmenu-storage.svc.cluster.local:4443", "s3"]);
  assert.notEqual(unsigned.status, 2, unsigned.stderr);
});

test("T5: on every path the bucket is a DNS label (it goes into a request line or a host name); today's bucket names pass", IN_IMAGE, () => {
  for (const bucket of [
    "offmenu-x/../y",
    "offmenu-UPPER",
    "offmenu-a b",
    "offmenu-x?y",
    "offmenu-x#y",
    "offmenu-x%2Fy",
    "offmenu-",
    `offmenu-${"a".repeat(60)}`,
  ]) {
    for (const args of [
      [bucket, "site"],
      [bucket, "site", "http://storage.example.test:4443"],
    ]) {
      const r = fetchSh(args);
      assert.equal(r.status, 2, `${JSON.stringify(bucket)} ${args.length}`);
      assert.match(r.stderr, /not a bucket name|bucket must be a offmenu bucket/);
    }
  }
  for (const bucket of ["offmenu-static-not-a-google-project", "offmenu-static-offmenu-local", "offmenu-static-acme-offmenu"]) {
    const r = fetchSh([bucket, "site", "http://storage.example.test:4443"]);
    assert.notEqual(r.status, 2, `${bucket}: ${r.stderr}`);
  }
});

// ----

test("F1: over TLS, a whole answer from a server that closes without a close_notify is accepted (current.json and the release)", SKIP, async (t) => {
  const tarball = tarGz([{ name: "index.html", data: Buffer.from("<h1>abrupt</h1>") }]);
  const digest = sha256(tarball);
  const abrupt = (res: ServerResponse, bytes: Buffer) => {
    res.writeHead(200, { "content-length": String(bytes.length) });
    res.write(bytes, () => setTimeout(() => res.socket?.destroy(), 100));
  };
  const a = await listen(
    (req, res) => (req.url!.endsWith("/current.json") ? abrupt(res, Buffer.from(JSON.stringify({ digest }))) : abrupt(res, tarball)),
    true,
  );
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `https://host.docker.internal:${a.port}`, "s3"]);
  const status = await statusOf(pod, (s) => s.served === digest || Boolean(s.error));
  assert.equal(status.served, digest, JSON.stringify(status));
});

test("F1: over TLS, a server that closes before the whole body is a read error, not a rejected release", SKIP, async (t) => {
  const tarball = tarGz([
    { name: "index.html", data: Buffer.from("<h1>x</h1>") },
    { name: "pad.bin", data: randomBytes(64 * 1024) },
  ]);
  const digest = sha256(tarball);
  const a = await listen((req, res) => {
    if (req.url!.endsWith("/current.json")) return send(res, Buffer.from(JSON.stringify({ digest })));
    res.writeHead(200, { "content-length": String(tarball.length) });
    res.write(tarball.subarray(0, 2000), () => setTimeout(() => res.socket?.destroy(), 100));
  }, true);
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `https://host.docker.internal:${a.port}`, "s3"]);
  const status = await statusOf(pod, (s) => Boolean(s.error && s.error.includes("releases")));
  assert.match(status.error, /cut off \(2000 of \d+ bytes\)/);
  assert.equal(status.rejected, "");
});

const HUGE = "99999999999999999999999";
/** An answer written on the socket by hand: Node refuses to send a Content-Length that large itself. */
const raw = (res: ServerResponse, body: Buffer) =>
  res.socket!.end(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${HUGE}\r\nConnection: close\r\n\r\n`), body]));

test("F2: a Content-Length of more than 12 digits counts as none: a release under it is a read error, never judged by its digest", SKIP, async (t) => {
  const tarball = tarGz([{ name: "index.html", data: Buffer.from("<h1>x</h1>") }]);
  const digest = sha256(tarball);
  const a = await listen((req, res) => {
    if (req.url!.endsWith("/current.json")) return send(res, Buffer.from(JSON.stringify({ digest })));
    raw(res, tarball.subarray(0, 1000));
  });
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `http://host.docker.internal:${a.port}`, "s3"]);
  const status = await statusOf(pod, (s) => Boolean(s.error && s.error.includes("releases")));
  assert.match(status.error, /named no Content-Length for a release/);
  assert.equal(status.rejected, "");
});

test("F2: a small answer under a Content-Length of more than 12 digits is read as one with no length (the poll goes on)", SKIP, async (t) => {
  const digest = "c".repeat(64);
  const a = await listen((req, res) => {
    if (req.url!.endsWith("/current.json")) {
      raw(res, Buffer.from(JSON.stringify({ digest })));
      return;
    }
    res.writeHead(404).end();
  });
  t.onTestFinished(() => void a.server.close());
  const pod = start(t, [BUCKET, "demo", `http://host.docker.internal:${a.port}`, "s3"]);
  const status = await statusOf(pod, (s) => Boolean(s.error));
  assert.equal(status.pointer, digest, JSON.stringify(status));
  assert.match(status.error, /releases\/c{64}\.tar\.gz failed: .*answered 404/);
});

/**
 * Runs the fetcher against a refused port in a detached container and counts its ended polls from its log, until
 * <polls> or the deadline; the container is removed whatever happens, so a hung fetcher fails the test and never
 * hangs it.
 */
async function refusedPolls(polls: number, deadlineSeconds: number, env: Record<string, string> = {}) {
  const docker = ["run", "-d", "--pull=never", "--read-only", "--tmpfs", "/tmp:rw,size=16m", "--tmpfs", "/site:rw,size=16m,mode=1777"];
  docker.push("--user", "10001:10001", "-e", "OFFMENU_INTERVAL=0");
  for (const [k, v] of Object.entries(env)) docker.push("-e", `${k}=${v}`);
  docker.push("--entrypoint", "/usr/local/bin/offmenu-fetch", IMAGE, "offmenu-static-test", "demo", "http://127.0.0.1:1", "s3");
  const started = spawnSync("docker", docker, { encoding: "utf8" });
  assert.equal(started.status, 0, started.stderr);
  const id = started.stdout.trim();
  let lines: string[] = [];
  try {
    const deadline = Date.now() + deadlineSeconds * 1000;
    while (Date.now() < deadline) {
      const logs = spawnSync("docker", ["logs", id], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      lines = `${logs.stdout}${logs.stderr}`.split("\n").filter((line) => line.includes("current.json failed"));
      if (lines.length >= polls) break;
      await sleep(1000);
    }
  } finally {
    spawnSync("docker", ["rm", "-f", id]);
  }
  return lines.slice(0, polls);
}

test(
  "F3: connection refused on the plain-http path, 200 polls in a row: none hangs, each ends within a few seconds",
  { ...SKIP, timeout: 480_000 },
  async () => {
    const lines = await refusedPolls(200, 420);
    assert.equal(lines.length, 200, `${lines.length} polls ended: ${lines.slice(-2).join(" | ")}`);
    const seconds = lines.map((line) => Date.parse(line.slice(0, 20)) / 1000);
    const gaps = seconds.slice(1).map((value, i) => value - seconds[i]);
    // A hang never ends; a busy machine can stretch one poll to some seconds (one run under a load of 56 had a gap of
    // more than 5 s), so the bound is 30 s, half the time limit of one small read.
    assert.ok(Math.max(...gaps) <= 30, `the longest gap between two polls was ${Math.max(...gaps)} s`);
  },
);

test(
  "F3: connection refused while the reader is slow to start (the background job surely ends first): every poll still ends",
  { ...SKIP, timeout: 240_000 },
  async () => {
    const lines = await refusedPolls(20, 120, { OFFMENU_TEST_SLOW_READER: "1" });
    assert.equal(lines.length, 20, `${lines.length} polls ended: ${lines.slice(-2).join(" | ")}`);
  },
);
