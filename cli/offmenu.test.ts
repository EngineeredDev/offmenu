// Run: mise exec -- npx vitest run cli/
// The deploy command's pure parts and its refusal paths. Nothing here runs docker, gcloud or
// kubectl: the end-to-end dry runs are.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll as after, test } from "vitest";
import { fileURLToPath } from "node:url";

import { checkRelease } from "../generator/generate.ts";
import type { PlatformConfig } from "../generator/records.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";
import { normalize, validateAll } from "../manifest/validate.ts";
import { parseCommand } from "./offmenu.ts";
import { describeBackup, litestreamPodState, needsPosition, replicaTxid } from "./lib/backup.ts";
import {
  checkDeployOptions,
  checkRelativeOut,
  checkStaticFolder,
  copyFilter,
  listTree,
  makeRelease,
  previousImageOf,
  secretReason,
  sourceTag,
  staticDockerfile,
  UsageError,
  writeStaticContext,
} from "./lib/deploy.ts";
import type { DeployOptions } from "./lib/deploy.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");
const TEST_APPS = here("./testdata/apps");
const TEST_SITE = here("../platform/static-base/test-site");
const PLATFORM: PlatformConfig = JSON.parse(readFileSync(here("../generator/platform.json"), "utf8"));
const PUBLISHED = { ...PLATFORM, staticBaseImage: `${PLATFORM.registry}/static-base@sha256:${"b".repeat(64)}`, staticBaseImageIsPlaceholder: false };
const APPS = new Map(validateAll(TEST_APPS).apps.map(({ manifest }) => [manifest.name, manifest]));
const REAL_APPS = new Map(validateAll(here("../manifest/examples/valid")).apps.map(({ manifest }) => [manifest.name, manifest]));

const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-cli-test-"));
  made.push(dir);
  return dir;
};
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const options = (edit: DeployOptions) => ({ apps: TEST_APPS, "dry-run": false, ...edit });

// ---------------------------------------------------------------------------------------------
// Argument handling.

test("parseCommand: commands, one app for deploy, names, numbers, kube context", () => {
  const ok = parseCommand(["deploy", "manuals", "--dist", "x", "--dry-run"]);
  assert.equal(ok.command, "deploy");
  assert.equal(ok.app, "manuals");
  assert.equal(ok.values["dry-run"], true);
  assert.equal(ok.values["kube-context"], "offmenu");
  assert.equal(ok.values.apps, join(ROOT, "apps"));
  assert.equal(parseCommand(["status"]).app, undefined);
  assert.equal(parseCommand(["status", "manuals"]).app, "manuals");
  assert.equal(parseCommand(["publish", "--dry-run", "--max-prune", "2"]).values["max-prune"], "2");
  const log = parseCommand(["log", "manuals", "--limit", "5", "--who"]);
  assert.deepEqual([log.command, log.app, log.values.limit, log.values.who], ["log", "manuals", "5", true]);
  assert.deepEqual([parseCommand(["log", "manuals"]).values.limit, parseCommand(["log", "manuals"]).values.who], ["20", false]);
  for (const [argv, pattern] of [
    [[], /usage:/],
    [["help"], /usage:/],
    [["remove", "x"], /unknown command remove/],
    [["deploy"], /exactly one app/],
    [["deploy", "a", "b"], /exactly one app/],
    [["status", "a", "b"], /at most one app/],
    [["publish", "manuals"], /no app expected/],
    [["deploy", "Fe_Spec"], /not an app name/],
    [["deploy", "../x"], /not an app name/],
    [["deploy", "manuals", "--unknown"], /Unknown option/],
    [["deploy", "manuals", "--timeout", "5m"], /--timeout is whole seconds/],
    [["publish", "--max-prune=-1"], /--max-prune must be a whole number/],
    [["status", "--kube-context", "prod"], /must contain "offmenu"/],
    [["log"], /exactly one app/],
    [["log", "a", "b"], /exactly one app/],
    [["log", "manuals", "--limit", "0"], /--limit is a whole number/],
    [["log", "manuals", "--limit", "x"], /--limit is a whole number/],
    [["log", "manuals", "--dry-run"], /Unknown option/],
  ] as [string[], RegExp][]) {
    assert.throws(
      () => parseCommand(argv),
      (e) => e instanceof UsageError && pattern.test(e.message),
      argv.join(" "),
    );
  }
});

test("deploy options: refusals say what to do instead", () => {
  const site = APPS.get("static-test");
  const container = APPS.get("container-test");
  const cases: [NormalizedManifest | undefined, DeployOptions, RegExp][] = [
    [undefined, {}, /unknown app nosuch: no valid nosuch\.yaml/],
    [APPS.get("from-github"), { dist: "d" }, /GitHub repository 123456789; it deploys through its workflow/],
    [site, {}, /type: static: give --dist/],
    [site, { image: "x" }, /--image are for container apps/],
    [site, { dist: "d", from: "s" }, /--dist or --from, not both/],
    [site, { dist: "d", build: "make" }, /--build and --out go with --from/],
    [site, { from: "s", out: "dist" }, /--from needs --build/],
    [site, { from: "s", build: "make" }, /--from needs --out/],
    [site, { from: "s", build: "make", out: "/abs" }, /--out must be a folder inside the source/],
    [site, { from: "s", build: "make", out: "../up" }, /--out must be a folder inside the source/],
    [site, { from: "s", build: "make", out: "." }, /--out must be a folder inside the source/],
    [container, {}, /type: container: give --context/],
    [container, { dist: "d" }, /--dist are for static apps/],
    [container, { context: "c", image: "i" }, /--context or --image, not both/],
    [container, { image: "i", dockerfile: "f" }, /--dockerfile goes with --context/],
    // Build arguments with --context only, plain values only; allowed paths inside the image.
    [site, { dist: "d", "build-arg": ["A=b"] }, /--build-arg are for container apps/],
    [container, { image: "i", "build-arg": ["A=b"] }, /--build-arg goes with --context/],
    [container, { context: "c", "build-arg": ["NOVALUE"] }, /NAME=VALUE expected/],
    [container, { context: "c", "build-arg": ["SENTRY_AUTH_TOKEN=x"] }, /looks like a secret; build arguments stay in the image's history/],
    [container, { context: "c", "build-arg": ["turbo_token=x"] }, /looks like a secret/],
    [container, { context: "c", "build-arg": [`SEED=${"0123456789abcdef".repeat(4)}`] }, /the value looks like a secret \(a long unbroken token\)/],
    [container, { context: "c", "build-arg": ["A=1", "A=2"] }, /given twice/],
    [container, { image: "i", "allow-path": ["/etc/x.pem"] }, /a path inside the image as the check prints it/],
    [container, { image: "i", "allow-path": ["app/../etc/x.pem"] }, /no \.\./],
  ];
  for (const [manifest, edit, pattern] of cases) {
    assert.throws(
      () => checkDeployOptions(manifest?.name ?? "nosuch", manifest, options(edit)),
      (e) => e instanceof UsageError && pattern.test(e.message),
      JSON.stringify(edit),
    );
  }
  assert.deepEqual(checkDeployOptions("static-test", site, options({ dist: "d" })), { mode: "dist" });
  assert.deepEqual(checkDeployOptions("static-test", site, options({ from: "s", build: "pnpm build", out: "dist" })), { mode: "from" });
  assert.deepEqual(checkDeployOptions("container-test", container, options({ context: "c", dockerfile: "f" })), {
    mode: "context",
    buildArgs: [],
    allowPaths: [],
  });
  assert.deepEqual(checkDeployOptions("container-test", container, options({ image: "i" })), { mode: "image", buildArgs: [], allowPaths: [] });
  assert.deepEqual(
    checkDeployOptions(
      "container-test",
      container,
      options({ context: "c", "build-arg": ["ASSETS_BASE_URL=", "TURBO_TEAM=atlas"], "allow-path": ["app/x.pem", "app/x.pem"] }),
    ),
    {
      mode: "context",
      buildArgs: [
        ["ASSETS_BASE_URL", ""],
        ["TURBO_TEAM", "atlas"],
      ],
      allowPaths: ["app/x.pem"],
    },
  );
  // manuals as registered: static and from a laptop, so its one-command deploy is accepted.
  assert.deepEqual(
    checkDeployOptions("manuals", REAL_APPS.get("manuals"), options({ from: "s", build: "pnpm install --frozen-lockfile && pnpm run build", out: "dist" })),
    { mode: "from" },
  );
  assert.equal(checkRelativeOut("dist/"), "dist");
  assert.equal(checkRelativeOut("./build/site"), "build/site");
});

// The command refuses before it touches docker, gcloud or kubectl.
test("CLI refusal paths exit 2 with a message, before any external call", () => {
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [here("./offmenu.ts"), ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: "/nonexistent" } });
  for (const [args, pattern] of [
    [["deploy", "nosuch", "--apps", TEST_APPS, "--dist", "x"], /unknown app nosuch/],
    [["deploy", "from-github", "--apps", TEST_APPS, "--dist", "x"], /deploys through its workflow/],
    [["deploy", "container-test", "--apps", TEST_APPS, "--dist", "x"], /are for static apps/],
    [["deploy", "manuals", "--apps", here("../manifest/examples/invalid")], /are not all valid; nothing done/],
    [["status", "nosuch", "--apps", TEST_APPS], /unknown app nosuch/],
    [["deploy", "static-test", "--apps", "/nonexistent-folder"], /is not a folder/],
  ] as [string[], RegExp][]) {
    const result = cli(...args);
    assert.equal(result.status, 2, `${args.join(" ")}\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, pattern);
    assert.equal(result.stdout, "", args.join(" "));
  }
});

// ---------------------------------------------------------------------------------------------
// What may enter an image.

test("secret-looking paths: strict for a static folder, system certificates allowed in images", () => {
  for (const path of [
    ".npmrc",
    "assets/.npmrc",
    ".yarnrc.yml",
    ".env",
    ".env.local",
    "id_rsa",
    "x/id_ed25519",
    ".netrc",
    ".git-credentials",
    "server.pem",
    "tls.key",
    "store.p12",
    ".docker/config.json",
    ".git/config",
    ".git/",
    ".ssh/known_hosts",
    ".aws/credentials",
    ".config/gcloud/credentials.db",
    "terraform.tfstate",
    ".pgpass",
  ]) {
    assert.ok(secretReason(path), path);
  }
  for (const path of ["index.html", "assets/app-123.js", "id_rsa.pub", "environment.js", "keys.json", "pem.svg", "assets/env-abc.js"]) {
    assert.equal(secretReason(path), null, path);
  }
  for (const path of ["etc/ssl/cert.pem", "etc/ssl1.1/cert.pem", "usr/share/ca-certificates/mozilla/x.crt", "app/node_modules/x/test/key.pem"]) {
    assert.equal(secretReason(path, { image: true }), null, path);
    assert.ok(secretReason(path) || !/\.(pem|key)$/.test(path), path);
  }
  for (const path of ["app/.npmrc", "root/.docker/config.json", "app/.env", "app/server.key", "home/node/.ssh/id_rsa", "app/node_modules/x/.env"]) {
    assert.ok(secretReason(path, { image: true }), path);
  }
});

test("static folder check: the test site passes with a stable hash; anything risky is refused", () => {
  const ok = checkStaticFolder(TEST_SITE);
  assert.deepEqual(ok.files, ["assets/app-3f2a9c1e.js", "index.html"]);
  assert.equal(ok.contentHash, checkStaticFolder(TEST_SITE).contentHash);
  assert.match(ok.contentHash, /^sha256:[0-9a-f]{64}$/);

  const plant = (edit: (dir: string) => void) => {
    const dir = join(tmp(), "site");
    cpSync(TEST_SITE, dir, { recursive: true });
    edit(dir);
    return dir;
  };
  const cases: [(dir: string) => void, RegExp][] = [
    [(d) => writeFileSync(join(d, ".npmrc"), "//r/:_authToken=x\n"), /\.npmrc: npm registry config/],
    [(d) => writeFileSync(join(d, "assets", ".env.production"), "X=1\n"), /assets\/\.env\.production: environment file/],
    [(d) => writeFileSync(join(d, "id_rsa"), "x"), /id_rsa: SSH private key/],
    [(d) => mkdirSync(join(d, ".git")), /\.git: git metadata/],
    [(d) => symlinkSync("/etc/passwd", join(d, "passwd")), /passwd: a symbolic link/],
    [(d) => rmSync(join(d, "index.html")), /index\.html: missing/],
  ];
  for (const [edit, pattern] of cases) {
    assert.throws(() => checkStaticFolder(plant(edit)), pattern);
  }
});

test("static build context: exactly Dockerfile and site/, readable by any uid, no source or package config", () => {
  const work = tmp();
  // A source tree as --from copies it: registry config at the top, the build output in dist/.
  const source = join(work, "src");
  mkdirSync(join(source, "dist", "assets"), { recursive: true });
  writeFileSync(join(source, ".npmrc"), "@twingate:registry=https://example.invalid/\n//example.invalid/:_authToken=secret\n");
  writeFileSync(join(source, "package.json"), "{}\n");
  writeFileSync(join(source, "dist", "index.html"), "<!doctype html>\n");
  writeFileSync(join(source, "dist", "assets", "a-1.js"), "1\n");
  const site = checkStaticFolder(join(source, "dist"));
  const dockerfile = staticDockerfile({ app: "demo", baseRef: PUBLISHED.staticBaseImage, revision: "a".repeat(40), dirty: false });
  const context = join(work, "context");
  const contents = writeStaticContext({ siteDir: join(source, "dist"), files: site.files, contextDir: context, dockerfile });
  assert.deepEqual(contents, ["Dockerfile", "site/", "site/assets/", "site/assets/a-1.js", "site/index.html"]);
  assert.ok(!contents.some((p) => p.includes("npmrc") || p.includes("package.json")));
  assert.equal(statSync(join(context, "site", "index.html")).mode & 0o777, 0o644);
  assert.equal(statSync(join(context, "site", "assets")).mode & 0o777, 0o755);
  const text = readFileSync(join(context, "Dockerfile"), "utf8");
  assert.match(text, new RegExp(`^FROM ${PUBLISHED.staticBaseImage.replaceAll(".", "\\.")}$`, "m"));
  assert.match(text, /^COPY site\/ \/usr\/share\/nginx\/html\/$/m);
  assert.equal(text.match(/^(FROM|COPY|ADD|RUN)\b/gm)!.join(","), "FROM,COPY");
  assert.deepEqual(listTree(context), contents);
  // The dist folder itself carrying an .npmrc never gets this far.
  writeFileSync(join(source, "dist", ".npmrc"), "x");
  assert.throws(() => checkStaticFolder(join(source, "dist")), /\.npmrc/);
});

test("the --from copy leaves out node_modules, dist, .git and the output folder", () => {
  const root = "/src";
  const keep = copyFilter(root, "build");
  for (const path of ["/src", "/src/package.json", "/src/.npmrc", "/src/src/app.ts", "/src/specs/a.md", "/src/builder.ts"]) {
    assert.equal(keep(path), true, path);
  }
  for (const path of [
    "/src/node_modules",
    "/src/node_modules/x/index.js",
    "/src/packages/a/node_modules",
    "/src/dist",
    "/src/dist/index.html",
    "/src/.git",
    "/src/.git/config",
    "/src/build",
    "/src/build/index.html",
  ]) {
    assert.equal(keep(path), false, path);
  }
});

// ---------------------------------------------------------------------------------------------
// Tags and the release record.

test("source tags: short commit, -dirty, or a content hash without git", () => {
  const hash = `sha256:${"c".repeat(64)}`;
  assert.equal(sourceTag({ revision: "1a2b3c49eb5ef65c5680f96726a6c208e8830953", dirty: false, contentHash: hash }), "1a2b3c4");
  assert.equal(sourceTag({ revision: "1a2b3c49eb5ef65c5680f96726a6c208e8830953", dirty: true, contentHash: hash }), "1a2b3c4-dirty");
  assert.equal(sourceTag({ revision: null, dirty: null, contentHash: hash }), "c-cccccccccccc");
});

test("release record: valid for the generator, carries the deploy log fields", () => {
  const digest = `sha256:${"d".repeat(64)}`;
  const record = makeRelease({
    app: "manuals",
    registry: PLATFORM.registry,
    digest,
    deployedAt: "2026-11-11T21:04:26.034Z",
    deployer: "pat.deployer@example.org",
    source: { revision: "1a2b3c49eb5ef65c5680f96726a6c208e8830953", dirty: true, contentHash: `sha256:${"c".repeat(64)}`, tag: "1a2b3c4-dirty" },
    previousImage: `${PLATFORM.registry}/manuals@sha256:4929dd76fbaec3a451167829c8de4dfe8c4e8a6434bf88e4aa713debe79d8079`,
    platform: PLATFORM,
  });
  checkRelease("manuals", record, PLATFORM);
  assert.equal(record.image, `${PLATFORM.registry}/manuals@${digest}`);
  assert.deepEqual(Object.keys(record.meta), ["deployedAt", "deployer", "source", "tool", "previousImage"]);
  assert.equal(record.meta.source.dirty, true);
  const noGit = makeRelease({
    app: "manuals",
    registry: PLATFORM.registry,
    digest,
    deployedAt: "2026-11-11T21:04:26.034Z",
    deployer: "pat.deployer@example.org",
    source: { revision: null, dirty: true, contentHash: `sha256:${"c".repeat(64)}`, tag: "c-cccccccccccc" },
    previousImage: null,
    platform: PLATFORM,
  });
  assert.equal(noGit.meta.source.dirty, null);
  // Another app's path, or a tag, is never accepted as the image.
  assert.throws(
    () => makeRelease({ ...record.meta, app: "manuals", registry: `${PLATFORM.registry}/x`, digest, source: record.meta.source, platform: PLATFORM }),
    /image must be/,
  );
  assert.equal(previousImageOf("manuals", { image: "docker.io/x:latest" }, PLATFORM), null);
  assert.equal(previousImageOf("manuals", null, PLATFORM), null);
  assert.equal(previousImageOf("manuals", record, PLATFORM), record.image);
});

test("apps/manuals.yaml is laptop-built and static, as its one-command deploy needs", () => {
  const real = validateAll(here("../apps"));
  assert.deepEqual(real.errors, []);
  const feDocs = real.apps.find((a) => a.manifest.name === "manuals")!.manifest;
  assert.deepEqual(feDocs, normalize(REAL_APPS.get("manuals")));
  assert.equal(feDocs.source.laptop, true);
  assert.equal(feDocs.type, "static");
});

// What `offmenu status` says about a sqlite app's backup.
test("status: backup current, stale, empty, and a pod held back by a failing backup check", () => {
  const url = "gs://offmenu-sqlite-backups-not-a-google-project/notes/";
  const now = Date.parse("2026-11-12T12:00:00Z");
  const objects = [
    { name: "notes/app.db/ltx/9/0000000000000001-0000000000000001.ltx", size: "658", update_time: "2026-11-12T11:00:00Z" },
    { name: "notes/app.db/ltx/0/0000000000000002-0000000000000002.ltx", size: "100", update_time: "2026-11-12T11:59:30Z" },
  ];
  const sidecar = { sidecar: { ready: true, restarts: 0 }, failing: [] };
  const current = describeBackup({ url, objects, pod: sidecar, now });
  assert.equal(current.verdict, "backup current");
  assert.match(current.lines[0], /2 objects, 758 bytes, 1 snapshot\(s\); newest 2026-11-12T11:59:30Z \(30 s ago\)/);
  assert.match(current.lines[1], /sidecar litestream: running, 0 restart/);
  const old = objects.map((o) => ({ ...o, update_time: "2026-11-10T00:00:00Z" }));
  assert.match(describeBackup({ url, objects: old, pod: sidecar, now }).verdict!, /backup STALE: nothing written for 60\.0 h/);
  // An idle database gets no new object: the transactions decide, not the age.
  assert.equal(needsPosition(objects, now), false);
  assert.equal(needsPosition(old, now), true);
  assert.equal(needsPosition([old[0], objects[1]], now), false);
  assert.equal(needsPosition([], now), false);
  assert.equal(replicaTxid(objects), "0000000000000002");
  assert.equal(replicaTxid([{ name: "notes/other" }]), null);
  const at = (localTxid: string | null, list = old, pod = sidecar) => describeBackup({ url, objects: list, pod, localTxid, now }).verdict!;
  assert.equal(at("0000000000000002"), "backup current: no write to copy for 60.0 h; it holds the last recorded transaction (2)");
  assert.match(at("000000000000001f"), /backup STALE: .* ends at transaction 2, the database is at 31$/);
  assert.match(at("0000000000000001"), /backup STALE: .* ends at transaction 2, the database is at 1$/);
  assert.match(at(null), /backup STALE: .* could not be compared/);
  assert.match(at("0000000000000002", [{ ...old[0], name: "notes/other" }]), /backup STALE: .* could not be compared/);
  assert.match(at("0000000000000002", old, { sidecar: { ready: false, restarts: 3 }, failing: [] }), /sidecar is down/);
  assert.equal(describeBackup({ url, objects: [], pod: null, now }).verdict, null);
  assert.match(describeBackup({ url, objects: [], pod: null, now }).lines[0], /empty \(no replica yet\)/);
  assert.match(describeBackup({ url, objects: null, pod: null, now }).lines[0], /could not list/);
  assert.match(describeBackup({ url, objects, pod: { sidecar: { ready: false, restarts: 3 }, failing: [] }, now }).verdict!, /sidecar is down/);

  // The grant is not applied: backup-check exits 1 and the pod waits in Init:CrashLoopBackOff.
  const pod = {
    status: {
      initContainerStatuses: [
        {
          name: "backup-check",
          ready: false,
          restartCount: 4,
          state: { waiting: { reason: "CrashLoopBackOff" } },
          lastState: { terminated: { exitCode: 1, message: "googleapi: Error 403: ... does not have storage.objects.list access\n" } },
        },
        { name: "restore", ready: false, restartCount: 0, state: { waiting: { reason: "PodInitializing" } } },
        { name: "litestream", ready: false, restartCount: 0, state: { waiting: { reason: "PodInitializing" } } },
      ],
    },
  };
  const state = litestreamPodState(pod);
  assert.deepEqual(state.failing, [
    { name: "backup-check", detail: "CrashLoopBackOff, last exit 1: googleapi: Error 403: ... does not have storage.objects.list access" },
  ]);
  const broken = describeBackup({ url, objects: [], pod: state, now });
  assert.match(broken.verdict!, /backup BROKEN: backup-check failing; the pod does not start without a working backup/);
  assert.deepEqual(
    litestreamPodState({
      status: {
        initContainerStatuses: [
          { name: "backup-check", state: { terminated: { exitCode: 0 } } },
          { name: "restore", state: { terminated: { exitCode: 0 } } },
          { name: "litestream", ready: true, restartCount: 1, state: { running: {} } },
        ],
      },
    }),
    { sidecar: { ready: true, restarts: 1 }, failing: [] },
  );
});

// Only a fake gcloud and kubectl are on PATH: the bucket holds $RELEASE as container-test's
// release and no Deployment, the cluster has nothing.
test("status: a release whose meta has no source is shown (INVALID); a valid one prints as before", () => {
  const bin = tmp();
  const gcloud = `#!/bin/sh
case "$1 $2 $3" in
  "config get-value account") echo pat.deployer@example.org ;;
  "storage objects list") echo '[{"name":"releases/container-test.json","generation":"1"}]' ;;
  "storage cat "*"/releases/container-test.json#1") printf '%s' "$RELEASE" ;;
  *) echo "ERROR: not found: 404" >&2; exit 1 ;;
esac
`;
  writeFileSync(join(bin, "gcloud"), gcloud, { mode: 0o755 });
  writeFileSync(join(bin, "kubectl"), '#!/bin/sh\necho "Error from server (NotFound): deployments.apps not found" >&2\nexit 1\n', { mode: 0o755 });
  const status = (release: unknown) =>
    spawnSync(process.execPath, [here("./offmenu.ts"), "status", "container-test", "--apps", TEST_APPS], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, PATH: bin, RELEASE: JSON.stringify(release) },
    });
  const valid = makeRelease({
    app: "container-test",
    registry: PLATFORM.registry,
    digest: `sha256:${"d".repeat(64)}`,
    deployedAt: "2026-11-11T21:04:26.034Z",
    deployer: "pat.deployer@example.org",
    source: { revision: "1a2b3c49eb5ef65c5680f96726a6c208e8830953", dirty: true, contentHash: `sha256:${"c".repeat(64)}`, tag: "1a2b3c4-dirty" },
    previousImage: null,
    platform: PLATFORM,
  });
  const good = status(valid);
  assert.equal(good.status, 0, good.stderr);
  assert.match(
    good.stdout,
    /\n {2}release: {3}\S+@sha256:d{64}\n {13}deployed 2026-11-11T21:04:26\.034Z by you; tag 1a2b3c4-dirty, revision 1a2b3c49eb5ef65c5680f96726a6c208e8830953 \(dirty\)\n {13}previous none\n/,
  );
  // JSON.stringify leaves out a key whose value is undefined: a meta without source.
  const bad = status({ ...valid, meta: { ...valid.meta, source: undefined } });
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(bad.stdout, /^warning: release container-test: meta\.source: is required$/m);
  assert.match(
    bad.stdout,
    /\n {2}release: {3}\S+@sha256:d{64} \(INVALID\)\n {13}deployed 2026-11-11T21:04:26\.034Z by you; tag none, revision none\n {13}previous none\n/,
  );
});

// ---- Offmenu secret set|list (cli/lib/secret.ts).

test("secret: parse set and list, nothing else", async () => {
  const set = parseCommand(["secret", "set", "tier1-test", "TEST_TOKEN", "--dry-run"]);
  assert.deepEqual([set.command, set.action, set.app, set.name, set.values["dry-run"]], ["secret", "set", "tier1-test", "TEST_TOKEN", true]);
  const list = parseCommand(["secret", "list", "tier1-test"]);
  assert.deepEqual([list.action, list.app, list.name], ["list", "tier1-test", undefined]);
  const removal = parseCommand(["secret", "delete", "tier1-test", "TEST_TOKEN"]);
  assert.deepEqual([removal.action, removal.app, removal.name], ["delete", "tier1-test", "TEST_TOKEN"]);
  for (const argv of [
    ["secret", "delete", "a"],
    ["secret", "delete", "a", "B", "C"],
  ])
    assert.throws(() => parseCommand(argv), UsageError, argv.join(" "));
  for (const argv of [
    ["secret"],
    ["secret", "get", "a", "B"],
    ["secret", "set", "a"],
    ["secret", "list", "a", "B"],
    ["secret", "set", "Bad", "X"],
    ["secret", "set", "a", "B", "--value", "x"],
  ]) {
    assert.throws(() => parseCommand(argv), UsageError, argv.join(" "));
  }
});

test("secret: only a declared secret of a tier 1 app; the value from a pipe, never a terminal", async () => {
  const { secretTarget, checkValue, readStdin, formatSecretList, MAX_SECRET_BYTES } = await import("./lib/secret.ts");
  const t1 = normalize({
    name: "tier1-test",
    description: "d",
    owner: "jane.doe@example.org",
    tier: 1,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { groups: ["g"] },
    secrets: ["TEST_TOKEN"],
  });
  const t0 = normalize({
    name: "web",
    description: "d",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { groups: ["g"] },
  });
  const apps = new Map([
    [t1.name, t1],
    [t0.name, t0],
  ]);
  assert.deepEqual(secretTarget(apps, "tier1-test", "TEST_TOKEN"), { id: "offmenu-tier1-test-TEST_TOKEN", app: "tier1-test", name: "TEST_TOKEN" });
  assert.throws(() => secretTarget(apps, "tier1-test", "OTHER"), /does not declare OTHER/);
  assert.throws(() => secretTarget(apps, "web", "TEST_TOKEN"), /only a tier 1 app holds secrets/);
  assert.throws(() => secretTarget(apps, "gone", "TEST_TOKEN"), /no app named gone/);
  assert.throws(() => secretTarget(apps, "tier1-test", "lower"), /not a secret name/);
  assert.throws(() => checkValue(Buffer.alloc(0)), /no value on stdin/);
  assert.throws(() => checkValue(Buffer.alloc(MAX_SECRET_BYTES + 1)), /at most 65536/);
  assert.equal(checkValue(Buffer.from("x")).length, 1);
  await assert.rejects(readStdin({ isTTY: true }), /refusing to read a secret from a terminal/);
  const piped = (async function* () {
    yield Buffer.from("ab");
    yield Buffer.from("c");
  })();
  assert.equal((await readStdin(piped)).toString(), "abc");
  const text = formatSecretList(
    "tier1-test",
    ["A", "B", "C"],
    new Map([
      [
        "offmenu-tier1-test-A",
        [
          { name: "projects/1/secrets/offmenu-tier1-test-A/versions/2", state: "ENABLED", createTime: "2026-11-12T10:00:00Z" },
          { name: "projects/1/secrets/offmenu-tier1-test-A/versions/1", state: "DISABLED", createTime: "2026-11-11T10:00:00Z" },
        ],
      ],
      ["offmenu-tier1-test-B", []],
      ["offmenu-tier1-test-C", null],
    ]),
  );
  assert.match(text, /A +offmenu-tier1-test-A: set, version 2 added 2026-11-12T10:00:00Z/);
  assert.match(text, /B +offmenu-tier1-test-B: NO VALUE: offmenu secret set tier1-test B/);
  assert.match(text, /C +offmenu-tier1-test-C: no secret yet/);
});

test("secret delete: a declared name, or a key the Secret holds that the manifest no longer declares", async () => {
  const { removalTarget } = await import("./lib/secret.ts");
  const app = (name: string, extra: Record<string, unknown>) =>
    normalize({
      name,
      description: "d",
      owner: "jane.doe@example.org",
      source: { laptop: true },
      type: "container",
      port: 8080,
      access: { groups: ["g"] },
      ...extra,
    });
  const apps = new Map([
    ["tier1-test", app("tier1-test", { tier: 1, secrets: ["TEST_TOKEN"] })],
    ["web", app("web", { tier: 0 })],
  ]);
  let reads = 0;
  const held = (keys: string[]) => async () => {
    reads++;
    return keys;
  };
  const id = (a: string, n: string) => `offmenu-secrets/${n}`;
  assert.deepEqual(await removalTarget(apps, "tier1-test", "TEST_TOKEN", held([]), id), {
    id: "offmenu-secrets/TEST_TOKEN",
    app: "tier1-test",
    name: "TEST_TOKEN",
  });
  assert.equal(reads, 0, "a declared name needs no read of the Secret");
  assert.deepEqual(await removalTarget(apps, "tier1-test", "OLD_KEY", held(["OLD_KEY"]), id), {
    id: "offmenu-secrets/OLD_KEY",
    app: "tier1-test",
    name: "OLD_KEY",
  });
  assert.deepEqual((await removalTarget(apps, "web", "LEFT_OVER", held(["LEFT_OVER"]), id)).name, "LEFT_OVER", "an app that left tier 1 may still clean up");
  await assert.rejects(removalTarget(apps, "tier1-test", "NOPE", held(["OLD_KEY"]), id), /does not declare NOPE, and its Secret holds no key NOPE/);
  const before = reads;
  await assert.rejects(removalTarget(apps, "tier1-test", "lower", held(["lower"]), id), /not a secret name/);
  await assert.rejects(removalTarget(apps, "gone", "OLD_KEY", held(["OLD_KEY"]), id), /no app named gone/);
  assert.equal(reads, before, "a bad name or an unknown app is refused before the Secret is read");
});

test("secret set --dry-run checks everything and sends nothing; the value never reaches the output", async () => {
  const { main } = await import("./offmenu.ts");
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-secret-"));
  try {
    cpSync(new URL("../platform/tier1/test/apps/tier1-test.yaml", import.meta.url), join(tmp, "tier1-test.yaml"));
    const lines: string[] = [];
    const value = "do-not-print-this-value";
    const stdin = (async function* () {
      yield Buffer.from(value);
    })();
    assert.equal(await main(["secret", "set", "tier1-test", "TEST_TOKEN", "--dry-run", "--apps", tmp], (l) => lines.push(l), stdin), 0);
    assert.match(
      lines.join("\n"),
      /dry run: would add a version of offmenu-tier1-test-TEST_TOKEN in not-a-google-project \(23 bytes from stdin\); nothing sent/,
    );
    assert.ok(!lines.join("\n").includes(value));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("publish --wait: appliedState says done only when the app's Kustomization applied a fetch that holds the upload", async () => {
  const { appliedState } = await import("./lib/cluster.ts");
  const at = "2026-12-29T14:02:40.500Z";
  const soon = Date.parse(at) + 10_000;
  const late = Date.parse(at) + 91_000;
  const bucket = (lastUpdateTime: string, more: object = {}, ready = "True") => ({
    spec: { interval: "1m0s", ...more },
    status: { artifact: { revision: "sha256:new", lastUpdateTime }, conditions: [{ type: "Ready", status: ready, message: "no access" }] },
  });
  const sync = (more: object = {}) => ({
    kustomization: "offmenu-app-site",
    found: true,
    ready: true,
    reason: null,
    message: null,
    appliedRevision: "sha256:new",
    attemptedRevision: null,
    lastReconciled: null,
    suspended: false,
    ...more,
  });
  const fresh = bucket("2026-12-29T14:03:01Z");
  const older = bucket("2026-12-29T14:02:39Z");
  assert.equal(appliedState(fresh, sync(), at, soon), "done");
  assert.match(appliedState(older, sync(), at, soon), /has not fetched the publish yet$/);
  assert.equal(appliedState(older, sync(), at, late), "done", "an interval later the Bucket has looked again and found nothing newer");
  assert.match(appliedState(bucket("2026-12-29T14:02:39Z", {}, "False"), sync(), at, late), /has not fetched the publish yet \(no access\)$/);
  assert.match(appliedState(bucket("2026-12-29T14:02:39Z", { interval: "5m0s" }), sync(), at, late), /has not fetched/);
  assert.match(appliedState(fresh, sync({ appliedRevision: "sha256:old" }), at, soon), /has not applied the publish yet/);
  assert.match(appliedState(fresh, sync({ ready: null }), at, soon), /has not applied the publish yet/);
  assert.match(appliedState(fresh, sync({ ready: false, message: "denied" }), at, soon), /is not Ready: denied/);
  assert.match(appliedState(fresh, sync({ found: false }), at, soon), /does not exist yet/);
  assert.match(appliedState(fresh, sync({ suspended: true }), at, soon), /^REJECTED: .*offmenu-app-site is suspended/);
  assert.match(appliedState(bucket("2026-12-29T14:03:01Z", { suspend: true }), sync(), at, soon), /^REJECTED: .*Bucket/);
  assert.match(appliedState(null, sync(), at, soon), /cannot read/);
});
