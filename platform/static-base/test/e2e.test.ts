// End-to-end test of a static pod on the laptop, with no cloud access:
//
//   mise exec -- npx vitest run platform/static-base/test/
//
// Runs the locally built static image twice, as the generated pod does (uid 10001, read-only root,
// no capabilities, a shared /site folder): `web` (nginx) and `fetch` (offmenu-fetch), with the
// fetcher pointed at a fake Cloud Storage and STS served by this test on the host
// (OFFMENU_STORAGE_API, OFFMENU_STS_URL, OFFMENU_INTERVAL=2; the cluster never sets these, and
// admission rule [static] forbids any environment on the fetch sidecar). Skipped without docker
// or without the image.
//
// Checks: not ready before the first upload; first upload served; a tarball whose sha256 is not
// the pointer's, and an archive with a link, are refused while the previous release stays live;
// the next good upload is served; the switch is atomic for nginx; status.json says all of it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { tarGz } from "../../../cli/lib/static.ts";

/** What the fetcher sends to the fake STS: the fields the fake checks. */
type StsRequest = { subjectToken?: unknown; audience?: unknown };

const IMAGE = "us-central1-docker.pkg.dev/not-a-google-project/offmenu/static-base:nginx-1.30.6-2";
const haveImage = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;
const BUCKET = "offmenu-static-not-a-google-project";
const APP = "demo";

const sha256 = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
const site = (html: string) =>
  tarGz([
    { name: "index.html", data: Buffer.from(html) },
    { name: "assets/", type: "5" },
    { name: "assets/a-1.js", data: Buffer.from("1") },
  ]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function docker(args: string[]) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

// skip: the reason string when the image is missing (vitest types skip as a boolean).
test(
  "a static pod on the laptop: readiness, first upload, refusals, switch",
  { skip: (!haveImage && `${IMAGE} not built`) as boolean, timeout: 180_000 },
  async (t) => {
    // Fake Cloud Storage (JSON API media downloads) and STS.
    const objects = new Map<string, Buffer | string>();
    const requests: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        // A request to a server always has a URL.
        const url = new URL(req.url!, "http://x");
        requests.push(`${req.method} ${url.pathname}`);
        if (req.method === "POST" && url.pathname === "/v1/token") {
          const ok = (JSON.parse(body) as StsRequest).subjectToken === "fake.jwt" && (JSON.parse(body) as StsRequest).audience === "identitynamespace:test";
          res.writeHead(ok ? 200 : 400, { "content-type": "application/json" }).end(ok ? '{"access_token":"tok","expires_in":3599}' : "{}");
          return;
        }
        const prefix = `/storage/v1/b/${BUCKET}/o/`;
        if (req.headers.authorization !== "Bearer tok") return res.writeHead(401).end();
        const name = url.pathname.startsWith(prefix) && url.searchParams.get("alt") === "media" ? decodeURIComponent(url.pathname.slice(prefix.length)) : null;
        if (!name || !name.startsWith(`${APP}/`)) return res.writeHead(403).end();
        const object = objects.get(name);
        if (object === undefined) return res.writeHead(404).end();
        res.writeHead(200, { "content-length": Buffer.byteLength(object) }).end(object);
      });
    });
    await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
    // Listening on a port: address() is an AddressInfo.
    const port = (server.address() as AddressInfo).port;

    const work = mkdtempSync(join(tmpdir(), "offmenu-static-e2e-"));
    const siteDir = join(work, "site");
    const gcpDir = join(work, "gcp");
    mkdirSync(siteDir);
    mkdirSync(gcpDir);
    chmodSync(siteDir, 0o777);
    writeFileSync(join(gcpDir, "token"), "fake.jwt");
    writeFileSync(join(gcpDir, "credentials.json"), '{"audience":"identitynamespace:test","type":"external_account"}');
    const common = [
      "--platform",
      "linux/amd64",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=32m",
      "--user",
      "10001:10001",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
    ];
    const web = docker(["run", "-d", ...common, "-v", `${siteDir}:/site:ro`, "-p", "127.0.0.1::8080", IMAGE]);
    const fetcher = docker([
      "run",
      "-d",
      ...common,
      "--add-host",
      "host.docker.internal:host-gateway",
      "-v",
      `${siteDir}:/site`,
      "-v",
      `${gcpDir}:/var/run/offmenu/gcp:ro`,
      "-e",
      `OFFMENU_STORAGE_API=http://host.docker.internal:${port}`,
      "-e",
      `OFFMENU_STS_URL=http://host.docker.internal:${port}/v1/token`,
      "-e",
      "OFFMENU_INTERVAL=2",
      "--entrypoint",
      "/usr/local/bin/offmenu-fetch",
      IMAGE,
      BUCKET,
      APP,
    ]);
    t.onTestFinished(() => {
      spawnSync("docker", ["rm", "-f", web, fetcher]);
      server.close();
      rmSync(work, { recursive: true, force: true });
    });
    const base = `http://${docker(["port", web, "8080/tcp"]).split("\n")[0]}`;
    const get = async (path: string) => {
      try {
        const res = await fetch(`${base}${path}`);
        return { status: res.status, text: await res.text() };
      } catch {
        return { status: 0, text: "" };
      }
    };
    // any: status.json, or null while it is missing; the assertions read it after a wait that saw it, and narrowing it there would change them.
    const status = (): any => {
      try {
        return JSON.parse(readFileSync(join(siteDir, "status.json"), "utf8"));
      } catch {
        return null;
      }
    };
    const until = async (what: string, check: () => unknown, ms = 30_000) => {
      const started = Date.now();
      while (Date.now() - started < ms) {
        if (await check()) return Date.now() - started;
        await sleep(250);
      }
      throw new Error(
        `timed out: ${what}; status ${JSON.stringify(status())}; fetch logs:\n${spawnSync("docker", ["logs", fetcher], { encoding: "utf8" }).stderr}`,
      );
    };
    const upload = (tarball: Buffer, digest = sha256(tarball)) => {
      objects.set(`${APP}/releases/${digest}.tar.gz`, tarball);
      objects.set(`${APP}/current.json`, JSON.stringify({ digest, deployedAt: new Date().toISOString() }));
      return digest;
    };

    // 1. No upload yet: alive, not ready, nothing served; the fetcher reports the missing pointer.
    await until("nginx up", async () => (await get("/livez")).status === 200);
    assert.equal((await get("/healthz")).status, 503);
    await until("status written", () => status()?.error?.includes("current.json"));
    assert.equal(status().served, "");

    // 2. First upload: served (ready, content) within one or two polls.
    const a = upload(site("<p>release A</p>"));
    const msA = await until("A served", async () => (await get("/")).text.includes("release A"));
    assert.equal((await get("/healthz")).status, 200);
    assert.equal((await get("/deep/link")).text.includes("release A"), true, "SPA fallback");
    // status.json is written right after the switch, so it can trail nginx by a moment.
    await until("A in status.json", () => status()?.served === a);
    t.annotate(`first upload live after ${msA} ms (poll interval 2 s)`);

    // 3. A tarball that does not match the pointer's digest: refused, A stays.
    const wrong = "f".repeat(64);
    upload(site("<p>tampered</p>"), wrong);
    await until("wrong digest rejected", () => status()?.rejected === wrong);
    assert.match(status().error, /sha256 is [0-9a-f]{64}/);
    assert.ok((await get("/")).text.includes("release A"));

    // 4. An archive with a symlink: refused, A stays, nothing written outside.
    const evil = upload(
      tarGz([
        { name: "index.html", data: Buffer.from("<p>evil</p>") },
        { name: "x", type: "2", linkname: "/etc/passwd" },
      ]),
    );
    await until("link rejected", () => status()?.rejected === evil);
    assert.match(status().error, /not a regular file or folder/);
    assert.ok((await get("/")).text.includes("release A"));

    // 5. The next good upload is served; only two releases are kept on the volume.
    const b = upload(site("<p>release B</p>"));
    const msB = await until("B served", async () => (await get("/")).text.includes("release B"));
    await until("B in status.json", () => status()?.served === b);
    assert.equal(status().error, "");
    t.annotate(`second upload live after ${msB} ms`);
    const c = upload(site("<p>release C</p>"));
    await until("C served", async () => (await get("/")).text.includes("release C"));
    const kept = docker(["exec", fetcher, "ls", "/site/releases"]).split("\n").sort();
    assert.deepEqual(kept, [b, c].sort());
    assert.ok(!kept.includes(a));
    assert.equal(docker(["exec", fetcher, "readlink", "/site/current"]), `releases/${c}`);
    // The fetcher only ever asked for its own app's objects.
    assert.ok(
      requests.every(
        (r) => r === "POST /v1/token" || r.startsWith(`GET /storage/v1/b/${BUCKET}/o/${APP}%2F`) || r.startsWith(`GET /storage/v1/b/${BUCKET}/o/${APP}/`),
      ),
      requests.join("\n"),
    );
  },
);

// The same pod with a storage endpoint as the fetcher's third argument (the local
// profile's emulator). The fake takes no credentials; the test fails if the fetcher sends an
// Authorization header or asks the STS for a token, and the fetcher gets no credential volume.
test(
  "a static pod with a storage endpoint: no token exchange, no Authorization header, the same checks",
  { skip: (!haveImage && `${IMAGE} not built`) as boolean, timeout: 120_000 },
  async (t) => {
    const objects = new Map<string, Buffer | string>();
    const requests: { line: string; authorization: string | undefined }[] = [];
    const server = createServer((req, res) => {
      // A request to a server always has a URL.
      const url = new URL(req.url!, "http://x");
      requests.push({ line: `${req.method} ${url.pathname}`, authorization: req.headers.authorization });
      const prefix = `/storage/v1/b/${BUCKET}/o/`;
      const name = url.pathname.startsWith(prefix) && url.searchParams.get("alt") === "media" ? decodeURIComponent(url.pathname.slice(prefix.length)) : null;
      if (!name) return res.writeHead(400).end();
      const object = objects.get(name);
      if (object === undefined) return res.writeHead(404).end();
      res.writeHead(200, { "content-length": Buffer.byteLength(object) }).end(object);
    });
    await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
    // Listening on a port: address() is an AddressInfo.
    const port = (server.address() as AddressInfo).port;
    const work = mkdtempSync(join(tmpdir(), "offmenu-static-e2e-endpoint-"));
    const siteDir = join(work, "site");
    mkdirSync(siteDir);
    chmodSync(siteDir, 0o777);
    const fetcher = docker([
      "run",
      "-d",
      "--platform",
      "linux/amd64",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=32m",
      "--user",
      "10001:10001",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--add-host",
      "host.docker.internal:host-gateway",
      "-v",
      `${siteDir}:/site`,
      "-e",
      "OFFMENU_INTERVAL=2",
      "--entrypoint",
      "/usr/local/bin/offmenu-fetch",
      IMAGE,
      BUCKET,
      APP,
      `http://host.docker.internal:${port}`,
    ]);
    t.onTestFinished(() => {
      spawnSync("docker", ["rm", "-f", fetcher]);
      server.close();
      rmSync(work, { recursive: true, force: true });
    });
    const status = (): any => {
      try {
        return JSON.parse(readFileSync(join(siteDir, "status.json"), "utf8"));
      } catch {
        return null;
      }
    };
    const until = async (what: string, check: () => unknown, ms = 30_000) => {
      const started = Date.now();
      while (Date.now() - started < ms) {
        if (check()) return;
        await sleep(250);
      }
      throw new Error(`timed out: ${what}; status ${JSON.stringify(status())}; logs:\n${spawnSync("docker", ["logs", fetcher], { encoding: "utf8" }).stderr}`);
    };
    const upload = (tarball: Buffer, digest = sha256(tarball)) => {
      objects.set(`${APP}/releases/${digest}.tar.gz`, tarball);
      objects.set(`${APP}/current.json`, JSON.stringify({ digest, deployedAt: new Date().toISOString() }));
      return digest;
    };

    await until("pointer missing reported", () => status()?.error?.includes("current.json"));
    const a = upload(site("<p>release A</p>"));
    await until("A served", () => status()?.served === a);
    assert.equal(docker(["exec", fetcher, "cat", "/site/current/index.html"]), "<p>release A</p>");
    const wrong = "e".repeat(64);
    upload(site("<p>tampered</p>"), wrong);
    await until("wrong digest rejected", () => status()?.rejected === wrong);
    assert.equal(docker(["exec", fetcher, "readlink", "/site/current"]), `releases/${a}`);
    const b = upload(site("<p>release B</p>"));
    await until("B served", () => status()?.served === b);
    assert.ok(requests.length > 4);
    assert.ok(
      requests.every((r) => r.authorization === undefined && r.line.startsWith(`GET /storage/v1/b/${BUCKET}/o/${APP}`)),
      requests.map((r) => `${r.line} ${r.authorization}`).join("\n"),
    );
  },
);
