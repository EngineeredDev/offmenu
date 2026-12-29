// Run: mise exec -- npx vitest run platform/static-base/test/fetch-s3.test.ts
// Offmenu-fetch's S3 read path (the fourth argument s3 or s3-vhost).
//
// Without the image: the script under the host's `sh` with stand-in network clients that record what it is asked to
// read (the arguments, unsigned path-style and virtual-hosted addresses, the checks on the credential
// environment), and its Signature Version 4 code (--sign-v4) against AWS's published examples, with the host's
// sha256sum and xxd (the HMAC no longer uses openssl). With the image built as offmenu-static-base:test:
// the same examples with the image's BusyBox, and the fetcher end to end against the fake S3 of step b
// (providers/storage/testdata/fake-s3.ts, which checks every signature) behind a socket, with a fake STS: an
// unsigned read, a signed read with a web-identity session, and a refused exchange.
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
import { boxExec, boxWrite, NEEDS_IMAGE, requestLine, runFetch, startBox, stopBox } from "./recorder.ts";
import { certificates, haveOpenssl } from "./tls.ts";
import type { Recorded } from "./recorder.ts";
import { fakeS3 } from "../../../providers/storage/testdata/fake-s3.ts";
import { S3_EXAMPLES, S3_CREDENTIALS, S3_DATE, SUITE, SUITE_CREDENTIALS, SUITE_DATE } from "../../../providers/storage/testdata/sigv4-vectors.ts";

const IMAGE = process.env.OFFMENU_STATIC_BASE_IMAGE ?? "offmenu-static-base:test";
const haveDocker = spawnSync("docker", ["version"], { encoding: "utf8" }).status === 0;
const haveImage = haveDocker && spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;
// The fetcher runs only inside the image, here in one container for the file.
const box = startBox();
afterAll(() => stopBox(box));
const IN_IMAGE = { skip: NEEDS_IMAGE, timeout: 120_000 };
const work = mkdtempSync(join(tmpdir(), "offmenu-fetch-s3-"));
const CERTS = haveImage && haveOpenssl ? certificates(work) : null;
// spawnSync's timeout kills only sh; its children may still write here for a moment, so retry.
afterAll(() => rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
const BUCKET = "offmenu-static-offmenu-local";
const ENDPOINT = "http://storage.offmenu-storage.svc.cluster.local:4443";

/** Runs the fetcher in the box for a few seconds with `env`; the stand-in clients record each request (test/recorder.ts). */
const run = (args: string[], env: Record<string, string> = {}) => {
  const r = runFetch(box!, args, env);
  return { ...r, wget: r.requests };
};
/** Where a recorded request went and its request line: "host:port GET /path HTTP/1.0". */
const sent = (r: Recorded) => `${r.target} ${requestLine(r)}`;

/** The fetcher signs only over https. */
const SIGNED_ENDPOINT = "https://s3.us-east-1.amazonaws.com";
const SIGNED_ENV = {
  AWS_REGION: "us-east-1",
  AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/offmenu-site-fetcher",
  AWS_WEB_IDENTITY_TOKEN_FILE: "/nonexistent/token",
  AWS_ENDPOINT_URL_STS: "https://sts.us-east-1.amazonaws.com",
};

test("the fourth argument is s3 or s3-vhost, after an endpoint; anything else is the usage line", IN_IMAGE, () => {
  for (const args of [
    [BUCKET, "site", ENDPOINT, "S3"],
    [BUCKET, "site", ENDPOINT, "gcs"],
    [BUCKET, "site", ENDPOINT, "s3", "extra"],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /usage: offmenu-fetch <bucket> <app> \[<storage endpoint>\] \[s3\|s3-vhost\]/);
    assert.deepEqual(r.wget, []);
  }
  const bad = run([BUCKET, "site", "http://x/path", "s3"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /not a storage endpoint/);
});

test("unsigned S3 reads: path-style <endpoint>/<bucket>/<app>/current.json, or virtual-hosted <bucket>.<host>; no header, no exchange", IN_IMAGE, () => {
  const path = run([BUCKET, "site", ENDPOINT, "s3"]);
  assert.notEqual(path.status, 2, path.stderr);
  assert.equal(sent(path.wget[0]), `storage.offmenu-storage.svc.cluster.local:4443 GET /${BUCKET}/site/current.json HTTP/1.0`);
  const vhost = run(["offmenu-static-acme", "wiki", "https://s3.us-east-1.amazonaws.com", "s3-vhost"]);
  assert.equal(sent(vhost.wget[0]), "offmenu-static-acme.s3.us-east-1.amazonaws.com:443 GET /wiki/current.json HTTP/1.0");
  assert.match(
    vhost.wget[0].args,
    /-servername offmenu-static-acme\.s3\.us-east-1\.amazonaws\.com -verify_hostname offmenu-static-acme\.s3\.us-east-1\.amazonaws\.com -verify_return_error/,
  );
  for (const r of [path, vhost]) {
    assert.ok(!r.wget.some((x) => /^(authorization|x-amz-security-token):/im.test(x.request) || x.request.startsWith("POST")), JSON.stringify(r.wget));
    assert.match(r.stderr, /reading s3:\/\//);
  }
});

test("signed S3 reads need the whole credential environment, a role ARN, a region and an https STS endpoint; the token comes first", IN_IMAGE, () => {
  for (const [name, value, message] of [
    ["AWS_REGION", "", /AWS_ROLE_ARN is set, so AWS_REGION must be too/],
    ["AWS_ENDPOINT_URL_STS", "", /so AWS_ENDPOINT_URL_STS must be too/],
    ["AWS_ROLE_ARN", "arn:aws:iam::12:role/x", /not a role ARN/],
    ["AWS_REGION", "US East", /not a region/],
    ["AWS_ENDPOINT_URL_STS", "http://sts.us-east-1.amazonaws.com", /not an STS endpoint/],
    ["AWS_ENDPOINT_URL_STS", "https://sts.example.com/path", /not an STS endpoint/],
  ] as const) {
    const r = run([BUCKET, "site", SIGNED_ENDPOINT, "s3"], { ...SIGNED_ENV, [name]: value });
    assert.equal(r.status, 2, `${name}=${value}`);
    assert.match(r.stderr, message);
  }
  const r = run([BUCKET, "site", SIGNED_ENDPOINT, "s3"], SIGNED_ENV);
  assert.notEqual(r.status, 2, r.stderr);
  assert.match(r.stderr, /no web-identity token at \/nonexistent\/token/);
  assert.deepEqual(r.wget, [], "no read before a session");
});

/** --sign-v4 with the image's BusyBox, in the box. */
function sign(keys: { accessKeyId: string; secretAccessKey: string }, args: string[]): string {
  const result = boxExec(box!, ["/usr/local/bin/offmenu-fetch", "--sign-v4", ...args], {
    env: { OFFMENU_SIGN_KEY_ID: keys.accessKeyId, OFFMENU_SIGN_SECRET: keys.secretAccessKey },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** AWS's examples the fetcher's signer covers: no query string (the fetcher sends none). */
function examples() {
  const suite = SUITE.filter((c) => !c.query.length).map((c) => ({
    name: c.name,
    keys: SUITE_CREDENTIALS,
    args: [
      c.method,
      c.path,
      "us-east-1",
      "service",
      SUITE_DATE,
      createHash("sha256").update(c.body).digest("hex"),
      "host:example.amazonaws.com",
      `x-amz-date:${SUITE_DATE}`,
      ...c.headers.map(([name, value]) => `${name}:${value}`),
    ],
    signature: c.signature,
  }));
  const s3 = S3_EXAMPLES.filter((c) => !c.query.length && c.method === "GET").map((c) => ({
    name: `S3 ${c.name}`,
    keys: S3_CREDENTIALS,
    args: [
      c.method,
      c.path,
      "us-east-1",
      "s3",
      S3_DATE,
      createHash("sha256").update(c.body).digest("hex"),
      ...c.headers.map(([name, value]) => `${name}:${value}`),
    ],
    signature: c.signature,
  }));
  // Paths with characters the signer must encode itself are not the fetcher's (its keys are [a-z0-9./-]).
  return [...suite, ...s3].filter((c) => /^\/[A-Za-z0-9._~/-]*$/.test(c.args[1]));
}

test(
  "--sign-v4 gives AWS's published signatures with the image's BusyBox (every example without a query string)",
  { skip: NEEDS_IMAGE, timeout: 300_000 },
  () => {
    const cases = examples();
    assert.ok(cases.length >= 10, `${cases.length} examples`);
    assert.ok(
      cases.some((c) => c.name.startsWith("S3 ")),
      "the S3 GET Object example",
    );
    assert.ok(
      cases.some((c) => c.name.includes("sts")),
      "the session token example",
    );
    for (const c of cases) assert.match(sign(c.keys, c.args), new RegExp(`, Signature=${c.signature}$`), c.name);
  },
);

// ---- end to end, with the image ----------------------------------------------------------

const sha256 = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SESSION = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "offmenu-test-session-token",
};
const ROLE = "arn:aws:iam::111122223333:role/offmenu-demo-fetcher";
const WEB_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2ln";

/** The fake S3 behind a socket, beside a fake STS at /sts that answers only the right role and token. */
async function serve(signed: boolean) {
  const sts: Record<string, string>[] = [];
  const holder: { fake?: ReturnType<typeof fakeS3> } = {};
  // A signed server speaks https, with the test authority's certificate.
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      if (req.url === "/sts/" && req.method === "POST") {
        const form = Object.fromEntries(new URLSearchParams(body.toString()));
        sts.push(form);
        const ok = form.Action === "AssumeRoleWithWebIdentity" && form.RoleArn === ROLE && form.WebIdentityToken === WEB_TOKEN;
        res.writeHead(ok ? 200 : 403, { "content-type": "text/xml" });
        res.end(
          ok
            ? `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>\n<AccessKeyId>${SESSION.accessKeyId}</AccessKeyId>\n<SecretAccessKey>${SESSION.secretAccessKey}</SecretAccessKey>\n<SessionToken>${SESSION.sessionToken}</SessionToken>\n<Expiration>2030-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`
            : "<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>",
        );
        return;
      }
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
      const answer = await holder.fake!.fetchImpl(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body });
      const bytes = Buffer.from(await answer.arrayBuffer());
      res.writeHead(answer.status, { ...Object.fromEntries(answer.headers), "content-length": String(bytes.length) });
      res.end(bytes);
    });
  };
  const server = signed ? createTlsServer(CERTS!.good, onRequest) : createServer(onRequest);
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
  const port = (server.address() as AddressInfo).port;
  const host = `host.docker.internal:${port}`;
  holder.fake = fakeS3({ buckets: ["offmenu-static-test"], host, ...(signed ? { credentials: SESSION } : {}) });
  const put = (key: string, bytes: Buffer) =>
    holder
      .fake!.store.get("offmenu-static-test")!
      .set(key, { bytes, etag: `"${createHash("md5").update(bytes).digest("hex")}"`, modified: new Date(), contentType: "application/octet-stream" });
  return { server, port, sts, fake: holder.fake, put, scheme: signed ? "https" : "http" };
}

function fetcher(port: number, dir: string, env: Record<string, string>, scheme = "http") {
  const args = [
    "run",
    "-d",
    "--pull=never",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,size=32m",
    "--user",
    "10001:10001",
    "--cap-drop",
    "ALL",
    "--add-host",
    "host.docker.internal:host-gateway",
  ];
  args.push("-v", `${dir}/site:/site`, "-v", `${dir}/aws:/var/run/offmenu/aws:ro`, "-e", "OFFMENU_INTERVAL=1");
  if (scheme === "https") args.push("-v", `${CERTS!.ca}:/test-ca.pem:ro`, "-e", "OFFMENU_CA_FILE=/test-ca.pem");
  for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
  args.push("--entrypoint", "/usr/local/bin/offmenu-fetch", IMAGE, "offmenu-static-test", "demo", `${scheme}://host.docker.internal:${port}`, "s3");
  const result = spawnSync("docker", args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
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

for (const signed of [false, true]) {
  test(
    `end to end against the fake S3: ${signed ? "a signed read with a web-identity session (every signature checked)" : "an unsigned read (the local profile)"}`,
    { skip: (!haveImage && `${IMAGE} not built`) as boolean, timeout: 120_000 },
    async (t) => {
      const { server, port, sts, fake, put, scheme } = await serve(signed);
      const dir = mkdtempSync(join(work, "e2e-"));
      mkdirSync(join(dir, "site"));
      mkdirSync(join(dir, "aws"));
      chmodSync(join(dir, "site"), 0o777);
      writeFileSync(join(dir, "aws/token"), WEB_TOKEN);
      const tarball = tarGz([{ name: "index.html", data: Buffer.from(`<h1>${signed ? "signed" : "unsigned"}</h1>`) }]);
      const digest = sha256(tarball);
      put(`demo/releases/${digest}.tar.gz`, tarball);
      put("demo/current.json", Buffer.from(JSON.stringify({ digest })));
      const env: Record<string, string> = signed
        ? {
            AWS_REGION: "us-east-1",
            AWS_ROLE_ARN: ROLE,
            AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/offmenu/aws/token",
            AWS_ENDPOINT_URL_STS: "https://sts.us-east-1.amazonaws.com",
            OFFMENU_S3_STS_URL: `https://host.docker.internal:${port}/sts`,
          }
        : {};
      const id = fetcher(port, dir, env, scheme);
      t.onTestFinished(() => {
        spawnSync("docker", ["rm", "-f", id]);
        server.close();
      });
      const status = await statusOf(dir, (s) => s.served === digest);
      assert.equal(status.served, digest, JSON.stringify(status));
      assert.equal(readFileSync(join(dir, "site/current/index.html"), "utf8"), `<h1>${signed ? "signed" : "unsigned"}</h1>`);
      const gets = fake.requests.filter((r) => r.method === "GET");
      assert.ok(gets.length >= 2);
      for (const r of gets) {
        if (signed) {
          assert.match(
            r.headers.authorization,
            /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
          );
          assert.equal(r.headers["x-amz-security-token"], SESSION.sessionToken);
        } else assert.equal(r.headers.authorization, undefined);
      }
      assert.equal(sts.length, signed ? 1 : 0, "one exchange, kept for the next reads");
      if (signed) assert.equal(sts[0].RoleSessionName, "offmenu-fetch-demo");
    },
  );
}

test(
  "end to end: a refused web-identity exchange is an error in status.json and nothing is read",
  { skip: (!haveImage && `${IMAGE} not built`) as boolean, timeout: 120_000 },
  async (t) => {
    const { server, port, fake, scheme } = await serve(true);
    const dir = mkdtempSync(join(work, "e2e-"));
    mkdirSync(join(dir, "site"));
    mkdirSync(join(dir, "aws"));
    chmodSync(join(dir, "site"), 0o777);
    writeFileSync(join(dir, "aws/token"), "eyJ.another.token");
    const id = fetcher(
      port,
      dir,
      {
        AWS_REGION: "us-east-1",
        AWS_ROLE_ARN: ROLE,
        AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/offmenu/aws/token",
        AWS_ENDPOINT_URL_STS: "https://sts.us-east-1.amazonaws.com",
        OFFMENU_S3_STS_URL: `https://host.docker.internal:${port}/sts`,
      },
      scheme,
    );
    t.onTestFinished(() => {
      spawnSync("docker", ["rm", "-f", id]);
      server.close();
    });
    const status = await statusOf(dir, (s) => Boolean(s.error));
    assert.match(status.error, /web-identity exchange at https:\/\/host\.docker\.internal:\d+\/sts failed/);
    assert.equal(fake.requests.length, 0);
    assert.ok(!JSON.stringify(status).includes("eyJ.another.token"), "the token never reaches status.json");
  },
);

// ---- A pinned fetcher (a static preview) ------------------------------

const PIN = "c".repeat(64);

test("a pinned fetcher reads releases/<pin>.tar.gz and never current.json, on every path; a malformed pin is the usage error", IN_IMAGE, () => {
  const s3 = run([BUCKET, "site-pv1", ENDPOINT, "s3", `sha256:${PIN}`]);
  assert.equal(sent(s3.wget[0]), `storage.offmenu-storage.svc.cluster.local:4443 GET /${BUCKET}/site-pv1/releases/${PIN}.tar.gz HTTP/1.0`);
  const gcs = run([BUCKET, "site-pv1", ENDPOINT, `sha256:${PIN}`]);
  assert.equal(
    sent(gcs.wget[0]),
    `storage.offmenu-storage.svc.cluster.local:4443 GET /storage/v1/b/${BUCKET}/o/site-pv1%2Freleases%2F${PIN}.tar.gz?alt=media HTTP/1.0`,
  );
  for (const r of [s3, gcs]) {
    assert.ok(!r.wget.some((x) => x.request.includes("current.json")), JSON.stringify(r.wget));
    assert.match(r.stderr, /serving only .*site-pv1\/releases\/c{64}\.tar\.gz \(pinned\)/);
  }
  for (const bad of ["sha256:", `sha256:${PIN}0`, `sha256:${"C".repeat(64)}`, `sha256:${PIN.slice(1)}\n${"d".repeat(64)}`]) {
    const r = run([BUCKET, "site-pv1", ENDPOINT, "s3", bad]);
    assert.equal(r.status, 2, JSON.stringify(bad));
    assert.match(r.stderr, /not a pinned release/);
  }
});

test(
  "end to end against the fake S3: a pinned fetcher serves its own site although current.json names another upload",
  { skip: (!haveImage && `${IMAGE} not built`) as boolean, timeout: 120_000 },
  async (t) => {
    const { server, port, fake, put } = await serve(false);
    const dir = mkdtempSync(join(work, "e2e-"));
    mkdirSync(join(dir, "site"));
    mkdirSync(join(dir, "aws"));
    chmodSync(join(dir, "site"), 0o777);
    const mine = tarGz([{ name: "index.html", data: Buffer.from("<h1>preview 7</h1>") }]);
    const other = tarGz([{ name: "index.html", data: Buffer.from("<h1>preview 8</h1>") }]);
    put(`demo/releases/${sha256(mine)}.tar.gz`, mine);
    put(`demo/releases/${sha256(other)}.tar.gz`, other);
    put("demo/current.json", Buffer.from(JSON.stringify({ digest: sha256(other) })));
    const args = [
      "run",
      "-d",
      "--pull=never",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=32m",
      "--user",
      "10001:10001",
      "--cap-drop",
      "ALL",
      "--add-host",
      "host.docker.internal:host-gateway",
    ];
    args.push("-v", `${dir}/site:/site`, "-e", "OFFMENU_INTERVAL=1", "--entrypoint", "/usr/local/bin/offmenu-fetch", IMAGE);
    args.push("offmenu-static-test", "demo", `http://host.docker.internal:${port}`, "s3", `sha256:${sha256(mine)}`);
    const started = spawnSync("docker", args, { encoding: "utf8" });
    assert.equal(started.status, 0, started.stderr);
    t.onTestFinished(() => {
      spawnSync("docker", ["rm", "-f", started.stdout.trim()]);
      server.close();
    });
    const status = await statusOf(dir, (s) => s.served === sha256(mine));
    assert.equal(status.served, sha256(mine), JSON.stringify(status));
    await sleep(3000);
    assert.equal(readFileSync(join(dir, "site/current/index.html"), "utf8"), "<h1>preview 7</h1>");
    assert.ok(!fake.requests.some((r) => r.url.pathname.endsWith("/current.json")), "the pointer is never read");
  },
);

// ---- no credential in a process's arguments --------------------------------

test("the web-identity token goes to the STS host on the client's stdin, never in its arguments; TLS verifies the name", IN_IMAGE, () => {
  boxWrite(box!, "/tmp/token-test/token", WEB_TOKEN);
  const r = run([BUCKET, "site", SIGNED_ENDPOINT, "s3"], { ...SIGNED_ENV, AWS_WEB_IDENTITY_TOKEN_FILE: "/tmp/token-test/token" });
  assert.equal(r.wget.length, 1, JSON.stringify(r.wget));
  const [exchange] = r.wget;
  assert.equal(exchange.client, "openssl");
  assert.equal(exchange.target, "sts.us-east-1.amazonaws.com:443");
  assert.match(exchange.args, /-servername sts\.us-east-1\.amazonaws\.com -verify_hostname sts\.us-east-1\.amazonaws\.com -verify_return_error -CAfile /);
  assert.ok(exchange.request.startsWith("POST / HTTP/1.0\r\nHost: sts.us-east-1.amazonaws.com\r\n"), exchange.request);
  assert.ok(exchange.request.includes(`WebIdentityToken=${WEB_TOKEN}`));
  assert.ok(!exchange.args.includes(WEB_TOKEN), "the token is not an argument");
});

test("signing runs no openssl (the key would be one of its arguments): sha256sum and xxd read it on stdin", IN_IMAGE, () => {
  boxWrite(box!, "/tmp/no-openssl/openssl", `#!/bin/sh\necho "openssl was run: $*" >&2\nexit 99\n`);
  assert.equal(boxExec(box!, ["chmod", "0755", "/tmp/no-openssl/openssl"]).status, 0);
  const c = examples()[0];
  const r = boxExec(box!, ["sh", "-c", 'PATH="/tmp/no-openssl:$PATH" exec /usr/local/bin/offmenu-fetch --sign-v4 "$@"', "sh", ...c.args], {
    env: { OFFMENU_SIGN_KEY_ID: c.keys.accessKeyId, OFFMENU_SIGN_SECRET: c.keys.secretAccessKey },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stderr.includes("openssl was run"), r.stderr);
  assert.match(r.stdout.trim(), new RegExp(`, Signature=${c.signature}$`));
});
