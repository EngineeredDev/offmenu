// Run: mise exec -- npx vitest run cli/
// Static apps: the tarball, the pointer, the workflow `offmenu init` writes, the
// status lines, and the fetcher's archive checks. The last part runs the real fetcher
// (platform/static-base/offmenu-fetch) in the locally built static image when docker and that
// image are present, and is skipped otherwise; everything else is offline and needs nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll as after, test } from "vitest";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import type { PlatformConfig } from "../generator/records.ts";
import { checkStaticFolder } from "./lib/deploy.ts";
import {
  ACTIONS,
  describeServing,
  makePointer,
  MAX_TARBALL,
  pointerObject,
  readPointer,
  releaseLogObject,
  releaseObject,
  siteTarball,
  tarGz,
  workflow,
  WORKFLOW_PATH,
} from "./lib/static.ts";
import type { FetchStatus } from "./lib/static.ts";
import { githubProvider } from "./offmenu.ts";
import { checkLogRecord, logObjectName } from "../infra/scripts/deploy-log.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");
const TEST_SITE = here("../platform/static-base/test-site");
const EXAMPLE = here("../examples/static-test-app");
const PLATFORM: PlatformConfig = JSON.parse(readFileSync(here("../generator/platform.json"), "utf8"));
const GITHUB_PROVIDER = githubProvider(PLATFORM);
const SITE = { domain: PLATFORM.domain, branch: PLATFORM.github.deployBranch };
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-static-test-"));
  made.push(dir);
  return dir;
};
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** Entry names and types of an uncompressed ustar archive (enough for our own output). */
function listTar(buffer: Buffer) {
  const tar = gunzipSync(buffer);
  const out = [];
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start: number, length: number) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0.*$/s, "");
    const name = field(345, 155) ? `${field(345, 155)}/${field(0, 100)}` : field(0, 100);
    const size = parseInt(field(124, 12), 8);
    out.push({ name, type: field(156, 1), mode: parseInt(field(100, 8), 8), mtime: parseInt(field(136, 12), 8), size });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

test("the release tarball: deterministic, folders then files, root-relative, no links, mtime 0", () => {
  const folder = checkStaticFolder(TEST_SITE);
  const one = siteTarball(TEST_SITE, folder.files);
  const two = siteTarball(TEST_SITE, [...folder.files].reverse());
  assert.equal(one.digest, two.digest);
  assert.equal(one.digest, createHash("sha256").update(one.tarball).digest("hex"));
  assert.equal(one.bytes, one.tarball.length);
  assert.deepEqual(
    listTar(one.tarball).map(({ name, type, mode, mtime }) => [name, type, mode.toString(8), mtime]),
    [
      ["assets/", "5", "755", 0],
      ["assets/app-3f2a9c1e.js", "0", "644", 0],
      ["index.html", "0", "644", 0],
    ],
  );
  // Long paths use the ustar prefix field; past 255 bytes they are refused.
  const long = `${"d".repeat(120)}/${"e".repeat(80)}/index.html`;
  assert.equal(listTar(tarGz([{ name: long, data: Buffer.from("x") }]))[0].name, long);
  assert.throws(() => tarGz([{ name: `${"x".repeat(300)}.html` }]), /too long/);
  assert.equal(MAX_TARBALL, 128 * 1024 * 1024);
  // The fetcher's cap is the same number.
  assert.match(readFileSync(here("../platform/static-base/offmenu-fetch"), "utf8"), /^MAX_TARBALL=\$\(\(128 \* 1024 \* 1024\)\)$/m);
});

test("object names, the pointer and reading pointers from either deployer", () => {
  const digest = "a".repeat(64);
  const pointer = makePointer({
    digest,
    deployedAt: "2026-11-12T10:00:00.123Z",
    deployer: "pat@example.org",
    revision: "b".repeat(40),
    dirty: true,
    contentHash: `sha256:${"c".repeat(64)}`,
  });
  assert.equal(releaseObject("site", digest), `site/releases/${digest}.tar.gz`);
  assert.equal(pointerObject("site"), "site/current.json");
  assert.equal(releaseLogObject("site", pointer), "site/release-log/20261112T100000Z-aaaaaaaaaaaa.json");
  assert.deepEqual(readPointer(JSON.stringify(pointer)), {
    digest,
    deployedAt: "2026-11-12T10:00:00.123Z",
    deployer: "pat@example.org",
    revision: "b".repeat(40),
  });
  // What the workflow writes.
  const ci = `{"digest":"${digest}","deployedAt":"2026-11-12T10:00:00Z","deployer":"github:example-org/x/actions/runs/1","revision":"${"d".repeat(40)}"}`;
  assert.equal(readPointer(ci).deployer, "github:example-org/x/actions/runs/1");
  for (const bad of ['{"digest":"ABC"}', "{}", "[]", `{"digest":"${"a".repeat(63)}"}`]) assert.throws(() => readPointer(bad), /not a pointer/);
  // A pointer is not makePointer's input (its contentHash is under source); the digest check throws first.
  assert.throws(() => makePointer({ ...pointer, digest: "x" } as typeof pointer & { contentHash: string }), /64 lowercase hex/);
  // The fetcher reads the same field: one 64-hex "digest" (offmenu-fetch, poll()).
  const fetch = readFileSync(here("../platform/static-base/offmenu-fetch"), "utf8");
  assert.ok(fetch.includes(`"$APP%2Fcurrent.json"`) && fetch.includes(`"$APP%2Freleases%2F$POINTER.tar.gz"`));
});

test("readPointer: a digest that is not a string is refused like a malformed one", () => {
  for (const digest of ["A".repeat(64), ["a".repeat(64)]])
    assert.throws(() => readPointer(JSON.stringify({ digest })), /^Error: not a pointer: no digest of 64 lowercase hex$/);
});

test("status: in sync, catching up, rejected, nothing uploaded, no pod", () => {
  const p = { digest: "a".repeat(64), deployedAt: "2026-11-12T10:00:00Z", revision: "b".repeat(40) };
  const status = (edit?: Partial<FetchStatus>) => ({
    served: p.digest,
    servedSince: "2026-11-12T10:00:20Z",
    rejected: "",
    checkedAt: "2026-11-12T10:01:00Z",
    error: "",
    ...edit,
  });
  assert.equal(describeServing({ pointer: p, status: status() }).verdict, "in sync: serving the pointer's release");
  assert.match(describeServing({ pointer: p, status: status({ served: "c".repeat(64) }) }).verdict, /not yet/);
  const rejected = describeServing({ pointer: p, status: status({ served: "c".repeat(64), rejected: p.digest, error: "release … rejected: a link: …" }) });
  assert.match(rejected.verdict, /REJECTED/);
  assert.match(rejected.lines.join("\n"), /fetcher: {3}release … rejected/);
  assert.equal(describeServing({ pointer: null, status: status({ served: "" }) }).verdict, "waiting for the first upload");
  assert.equal(describeServing({ pointer: p, status: null }).verdict, "pod not running");
});

test("offmenu init: the workflow is short, pinned, ordered, and only for the registered app", () => {
  const text = workflow({
    app: "static-test",
    ...SITE,
    bucket: PLATFORM.static.bucket,
    logBucket: PLATFORM.deployLog.bucket,
    provider: GITHUB_PROVIDER,
    build: "npm ci && npm run build",
    out: "dist",
  });
  const lines = text.trimEnd().split("\n");
  assert.ok(lines.length <= 24, `${lines.length} lines`);
  assert.equal(GITHUB_PROVIDER, "projects/210987654321/locations/global/workloadIdentityPools/offmenu-github/providers/github");
  assert.ok(text.includes(`workload_identity_provider: ${GITHUB_PROVIDER}`));
  // Every action pinned by a full commit SHA.
  const uses = [...text.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.deepEqual(uses, [ACTIONS.checkout.split(" ")[0], ACTIONS.auth.split(" ")[0]]);
  for (const ref of uses) assert.match(ref, /@[0-9a-f]{40}$/);
  // Push and manual runs only (the provider rejects anything else); an OIDC token, read access.
  assert.match(text, /^on: \{ push: \{ branches: \[main\] \}, workflow_dispatch: \{\} \}$/m);
  assert.match(text, /^permissions: \{ contents: read, id-token: write \}$/m);
  assert.doesNotMatch(text, /pull_request|secrets\.|service_account/);
  // Build, tar, then log in (the credential file never enters the tarball), then upload the
  // tarball, the create-only deploy record, the create-only log entry and, last, the
  // pointer.
  const order = [
    "npm ci && npm run build",
    'tar -czf "$RUNNER_TEMP/site.tar.gz" -C "dist" .',
    "google-github-actions/auth@",
    '"$b/releases/$d.tar.gz"',
    `"https://storage.googleapis.com/upload/storage/v1/b/${PLATFORM.deployLog.bucket}/o?uploadType=media&ifGenerationMatch=0&name=static-test/\${t//[-:]/}-\${d:0:12}.json"`,
    '"$b/release-log/',
    '"$b/current.json" --cache-control=no-store',
  ];
  const at = order.map((s) => text.indexOf(s));
  assert.ok(
    at.every((i) => i >= 0),
    JSON.stringify(at),
  );
  assert.deepEqual(
    [...at].sort((a, b) => a - b),
    at,
  );
  assert.ok(text.includes("b=gs://offmenu-static-not-a-google-project/static-test"));
  for (const [edit, pattern] of [
    [{ out: "." }, /not its root/],
    [{ out: "../x" }, /not its root/],
    [{ out: "/abs" }, /not its root/],
    [{ build: "a\nb" }, /one line/],
    [{ bucket: "someone-else" }, /offmenu bucket/],
    [{ logBucket: "someone-else" }, /logBucket must be a offmenu bucket/],
    [{ logBucket: undefined }, /logBucket must be a offmenu bucket/],
    [{ app: "Bad" }, /not an app name/],
    [{ domain: "Bad Domain" }, /bad domain/],
    [{ branch: "a b" }, /bad branch/],
  ] as [Partial<Parameters<typeof workflow>[0]>, RegExp][]) {
    assert.throws(
      () =>
        workflow({
          app: "static-test",
          ...SITE,
          bucket: PLATFORM.static.bucket,
          logBucket: PLATFORM.deployLog.bucket,
          provider: GITHUB_PROVIDER,
          build: "true",
          out: "dist",
          ...edit,
        }),
      pattern,
    );
  }
});

test(
  "the workflow's deploy record is a valid record, at the name offmenu log expects",
  // vitest types skip as a boolean; the string is kept as it is.
  { skip: (spawnSync("bash", ["-c", "true"]).status !== 0 && "no bash") as boolean },
  () => {
    const text = workflow({
      app: "static-test",
      ...SITE,
      bucket: PLATFORM.static.bucket,
      logBucket: PLATFORM.deployLog.bucket,
      provider: GITHUB_PROVIDER,
      build: "true",
      out: "dist",
    });
    // The shell lines that build the record and its object name, run with GitHub's variables; the
    // upload line's URL is echoed instead of called. The upload is a create-only API call, not
    // `gcloud storage cp`, which reads the destination first and objectCreator may not read.
    const script = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("d=$(") || line.includes('> "$RUNNER_TEMP/log.json"') || line.includes('--data-binary "@$RUNNER_TEMP/log.json"'))
      .map((line) => (line.startsWith("curl ") ? `echo ${line.match(/"https:[^"]+"/)![0]}` : line));
    assert.equal(script.length, 3, script.join("\n"));
    const work = tmp();
    writeFileSync(join(work, "site.tar.gz"), "x");
    const run = spawnSync("bash", ["-e", "-c", script.join("\n")], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: work,
        GITHUB_SHA: "c".repeat(40),
        GITHUB_REPOSITORY: "example-org/offmenu-static-test-app",
        GITHUB_RUN_ID: "19234567890",
      },
    });
    if (run.status !== 0 && /sha256sum: (command )?not found/.test(run.stderr)) return; // macOS without coreutils
    assert.equal(run.status, 0, run.stderr);
    const record = checkLogRecord(JSON.parse(readFileSync(join(work, "log.json"), "utf8")));
    assert.equal(record.digest, `sha256:${createHash("sha256").update("x").digest("hex")}`);
    assert.deepEqual([record.app, record.kind, record.source, record.revision], ["static-test", "static", "github", "c".repeat(40)]);
    assert.equal(record.deployer, "github:example-org/offmenu-static-test-app/actions/runs/19234567890");
    assert.equal(
      run.stdout.trim(),
      `https://storage.googleapis.com/upload/storage/v1/b/${PLATFORM.deployLog.bucket}/o?uploadType=media&ifGenerationMatch=0&name=${logObjectName(record)}`,
    );
    assert.match(text, /curl -sS --fail-with-body .* -H "Content-Type: application\/json" --data-binary "@\$RUNNER_TEMP\/log\.json"/);
  },
);

test("examples/static-test-app holds exactly what offmenu init writes for apps/static-test.yaml", () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, [here("./offmenu.ts"), ...args], { cwd: ROOT, encoding: "utf8" });
  const build = 'sed -i "s|@BUILT@|$(date -u +%Y-%m-%dT%H:%M:%SZ) from ${GITHUB_SHA:0:12}|" site/index.html';
  const repo = tmp();
  const written = cli("init", "static-test", "--repo", repo, "--build", build, "--out", "site");
  assert.equal(written.status, 0, written.stderr);
  const text = readFileSync(join(repo, WORKFLOW_PATH), "utf8");
  assert.equal(text, readFileSync(join(EXAMPLE, WORKFLOW_PATH), "utf8"));
  assert.match(readFileSync(join(EXAMPLE, "site/index.html"), "utf8"), /@BUILT@/);
  checkStaticFolder(join(EXAMPLE, "site"));
  // Refusals: an existing file, a laptop app, a container app, an unknown app.
  for (const [args, pattern] of [
    [["init", "static-test", "--repo", repo, "--build", "true", "--out", "site"], /exists; pass --force/],
    [["init", "manuals", "--repo", repo, "--build", "true", "--out", "dist"], /laptop-built/],
    [["init", "nosuch", "--repo", repo, "--build", "true", "--out", "dist"], /unknown app nosuch/],
    [["init", "static-test", "--repo", repo, "--build", "true", "--out", ".", "--force"], /not its root/],
    [["init", "static-test", "--repo", repo], /needs --repo/],
  ] as [string[], RegExp][]) {
    const result = cli(...args);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, pattern);
  }
  const container = cli("init", "container-test", "--apps", here("./testdata/apps"), "--repo", repo, "--build", "true", "--out", "dist");
  assert.match(container.stderr, /only static apps deploy from GitHub/);
});

// ---------------------------------------------------------------------------------------------
// The fetcher's archive checks, run for real in the static image (BusyBox tar). Skipped without
// docker or without the image built ("Build and test").

const IMAGE = "us-central1-docker.pkg.dev/not-a-google-project/offmenu/static-base:nginx-1.30.6-2";
const docker = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" });
// vitest types skip as a boolean; the string is kept as it is.
const skip = (docker.status === 0 ? false : `docker or ${IMAGE} not available: docker build platform/static-base`) as boolean;

test("fetcher archive checks: good sites pass; links, devices, escapes and bombs are refused", { skip }, () => {
  const dir = tmp();
  chmodSync(dir, 0o755); // the container's user reads it
  const file = (name: string, data = "x") => ({ name, data: Buffer.from(data) });
  const archives: [string, boolean, Buffer][] = [
    ["ok-ours", true, siteTarball(TEST_SITE, checkStaticFolder(TEST_SITE).files).tarball],
    ["ok-dot-prefix", true, tarGz([{ name: "./", type: "5" }, file("./index.html"), { name: "./a/", type: "5" }, file("./a/b.js")])],
    ["symlink", false, tarGz([file("index.html"), { name: "evil", type: "2", linkname: "/etc" }])],
    ["symlink-then-write-through", false, tarGz([{ name: "d", type: "2", linkname: "/tmp" }, file("d/x"), file("index.html")])],
    ["hardlink", false, tarGz([file("index.html"), { name: "h", type: "1", linkname: "index.html" }])],
    ["hardlink-outside", false, tarGz([file("index.html"), { name: "h", type: "1", linkname: "../../etc/passwd" }])],
    ["absolute", false, tarGz([file("index.html"), file("/tmp/x")])],
    ["dotdot", false, tarGz([file("index.html"), file("../x")])],
    ["dotdot-inside", false, tarGz([file("index.html"), file("a/../../x")])],
    ["chardev", false, tarGz([file("index.html"), { name: "null", type: "3" }])],
    ["fifo", false, tarGz([file("index.html"), { name: "p", type: "6" }])],
    ["no-index", false, tarGz([file("other.html")])],
    ["not-gzip", false, Buffer.from("plain text")],
    ["bomb", false, tarGz([file("index.html"), { name: "big.bin", data: Buffer.alloc(257 * 1024 * 1024) }])],
  ];
  for (const [name, , buffer] of archives) {
    writeFileSync(join(dir, `${name}.tar.gz`), buffer);
    chmodSync(join(dir, `${name}.tar.gz`), 0o644);
  }
  const script = archives.map(([name]) => `printf '%s ' ${name}; offmenu-fetch --check-tar /in/${name}.tar.gz | tail -1`).join("; ");
  const run = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      "--network",
      "none",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=600m",
      "--user",
      "10001:10001",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "-v",
      `${dir}:/in:ro`,
      "--entrypoint",
      "sh",
      IMAGE,
      "-c",
      script,
    ],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  const results = Object.fromEntries(
    run.stdout
      .trim()
      .split("\n")
      .map((line) => [line.split(" ")[0], line.slice(line.indexOf(" ") + 1)]),
  );
  for (const [name, ok] of archives) {
    if (ok) assert.equal(results[name], "accepted", `${name}: ${results[name]}`);
    else assert.match(results[name] ?? "", /^rejected: /, `${name}: ${results[name]}`);
  }
  assert.match(results.symlink, /not a regular file or folder/);
  assert.match(results.hardlink, /a link/);
  assert.match(results.absolute, /outside the archive root/);
  assert.match(results.dotdot, /outside the archive root/);
  assert.match(results.bomb, /more than 268435456 bytes unpacked/);
});
