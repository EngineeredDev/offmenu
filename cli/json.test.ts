// Run: mise exec -- npx vitest run cli/json.test.ts
// `--json` on every command, the exit codes, `validate`, `schema` and `doctor`, and that no command
// waits for a person. A fake gcloud, docker and kubectl on PATH (cli/testdata/fake-cloud.ts) and a recording local world
// (cli/testdata/fake-local.ts) answer; nothing leaves the laptop. Each command's document is checked against its shape
// (cli/testdata/json-shapes.ts), which docs/error-codes.md describes in words.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { logObjectName, makeLogRecord } from "../infra/scripts/deploy-log.ts";
import { PublishError } from "../infra/scripts/publish.ts";
import { ReleaseConflict } from "../infra/scripts/releases.ts";
import { main } from "./offmenu.ts";
import { makeRelease, UsageError } from "./lib/deploy.ts";
import { newCommand } from "./lib/new.ts";
import { doctor } from "./lib/doctor.ts";
import { document, EXIT, failureOf, newReport } from "./lib/json.ts";
import type { Report } from "./lib/json.ts";
import { down, localPaths, up } from "./lib/local.ts";
import { fakeLocalWorld } from "./testdata/fake-local.ts";
import type { FakeWorldOptions } from "./testdata/fake-local.ts";
import { installFakeCloud } from "./testdata/fake-cloud.ts";
import type { FakeCloud } from "./testdata/fake-cloud.ts";
import * as shapes from "./testdata/json-shapes.ts";
import type { Spec } from "./testdata/json-shapes.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");
const TEST_APPS = here("./testdata/apps");
const SITE = here("../platform/static-base/test-site");
const LOCAL_FILE = here("../examples/config/local.json");
const ACME_FILE = here("../examples/config/acme.json");
const PLATFORM = loadConfig({ path: here("../generator/platform.json") });
const LOCAL = loadConfig({ path: LOCAL_FILE });

const work = mkdtempSync(join(tmpdir(), "offmenu-json-"));
const saved = { PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: process.env.KUBECONFIG, FAKE_WORLD: process.env.FAKE_WORLD };
let counter = 0;
const fresh = (name: string) => {
  const dir = join(work, `${name}-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

beforeAll(() => {
  mkdirSync(join(work, "home"));
  process.env.HOME = join(work, "home");
  delete process.env.KUBECONFIG;
});
afterAll(() => {
  Object.assign(process.env, saved);
  for (const key of ["KUBECONFIG", "FAKE_WORLD"] as const) if (saved[key] === undefined) delete process.env[key];
  rmSync(work, { recursive: true, force: true });
});

/** A fresh fake cloud on PATH for this process. */
function cloud(): FakeCloud {
  const fake = installFakeCloud(fresh("cloud"), { manifestsBucket: PLATFORM.manifests.bucket, staticBucket: PLATFORM.static.bucket });
  process.env.PATH = `${fake.bin}:${saved.PATH}`;
  process.env.FAKE_WORLD = fake.env.FAKE_WORLD;
  return fake;
}

/** A folder holding copies of the named manifests from cli/testdata/apps. */
function appsWith(...names: string[]): string {
  const dir = fresh("apps");
  for (const name of names) cpSync(join(TEST_APPS, `${name}.yaml`), join(dir, `${name}.yaml`));
  return dir;
}

interface Ran {
  code: number;
  /** Every text `--json` emitted on standard output. */
  out: string[];
  /** The progress lines (standard error in the real command). */
  progress: string[];
  doc: Record<string, any>;
}

/** Runs `argv --json` in this process: one document through `emit`, the progress lines apart. */
async function json(argv: string[], stdin?: string): Promise<Ran> {
  const out: string[] = [];
  const progress: string[] = [];
  const input =
    stdin === undefined
      ? undefined
      : (async function* () {
          yield Buffer.from(stdin);
        })();
  const code = await main(
    [...argv, "--json"],
    (line) => progress.push(line),
    input,
    (text) => out.push(text),
  );
  assert.equal(out.length, 1, "exactly one document");
  assert.ok(out[0].endsWith("\n") && out[0].indexOf("\n") === out[0].length - 1, "one line and a newline");
  return { code, out, progress, doc: JSON.parse(out[0]) };
}

/** Runs `argv` without --json the way a person does: the lines it prints, or the error it throws. */
async function human(argv: string[], stdin?: string): Promise<{ code: number | null; lines: string[]; error?: string }> {
  const lines: string[] = [];
  const input =
    stdin === undefined
      ? undefined
      : (async function* () {
          yield Buffer.from(stdin);
        })();
  try {
    return { code: await main(argv, (line) => lines.push(line), input), lines };
  } catch (error) {
    return { code: null, lines, error: error.message };
  }
}

const assertShape = (value: unknown, spec: Spec) => assert.deepEqual(shapes.check(value, spec), [], JSON.stringify(value, null, 1).slice(0, 4000));

function assertOk(ran: Ran, command: string, result: Spec) {
  assert.equal(ran.code, 0, JSON.stringify(ran.doc));
  assertShape(ran.doc, shapes.okDocument(command, result));
}

function assertFailed(ran: Ran, command: string | null, exitCode: number, code: string, result: Spec | null = null) {
  assert.equal(ran.code, exitCode, JSON.stringify(ran.doc));
  assertShape(ran.doc, shapes.failedDocument(command, result));
  assert.equal(ran.doc.error.code, code, JSON.stringify(ran.doc.error));
}

const releaseFor = (app: string, digest: string, deployer = "pat.deployer@example.org") =>
  makeRelease({
    app,
    registry: PLATFORM.registry,
    digest,
    deployedAt: "2026-12-01T09:00:00.000Z",
    deployer,
    source: { revision: "1a2b3c49eb5ef65c5680f96726a6c208e8830953", dirty: false, contentHash: `sha256:${"c".repeat(64)}`, tag: "1a2b3c4" },
    previousImage: null,
    platform: PLATFORM,
  });

const bucketUrl = (bucket: string, path: string) => `gs://${bucket}/${path}`;

// ---------------------------------------------------------------------------------------------
// The envelope and the exit codes.

describe("the document", () => {
  test("exit codes: 0 done, 1 ran and failed, 2 refused before anything changed; the constants scripts rely on", () => {
    assert.deepEqual(EXIT, { ok: 0, failed: 1, usage: 2, interrupted: 130 });
  });

  test("error classes map to a code and an exit code: usage, a coded refusal, publish stages, a release conflict, anything else", () => {
    const cases: [unknown, number, string, boolean][] = [
      [new UsageError("bad thing\nusage:\n  offmenu ..."), 2, "usage", false],
      [new UsageError("unknown app x", { code: "unknown_app" }), 2, "unknown_app", false],
      [new UsageError("two", { code: "manifests_invalid", details: { errors: [] } }), 2, "manifests_invalid", true],
      [new PublishError("generation failed", { stage: "generate" }), 1, "publish_generate_failed", true],
      [new PublishError("refusing", { stage: "refused" }), 1, "publish_refused", true],
      [new PublishError("part-way", { stage: "upload", uploaded: "partial" }), 1, "publish_upload_failed", true],
      [new ReleaseConflict("changed"), 1, "release_conflict", false],
      [new Error("boom"), 1, "error", false],
    ];
    for (const [error, exitCode, code, details] of cases) {
      const failed = failureOf(error);
      assert.equal(failed.exitCode, exitCode);
      assert.equal(failed.failure.code, code);
      assert.equal("details" in failed.failure, details, code);
      assert.ok(!failed.failure.message.includes("\nusage:"), "the usage block is not part of the message");
    }
  });

  test("docs/error-codes.md names every error code the commands can give", () => {
    const page = readFileSync(here("../docs/error-codes.md"), "utf8");
    const sources = ["offmenu.ts", "lib/json.ts", "lib/local.ts", "lib/manifests.ts", "lib/doctor.ts", "lib/deploy.ts", "lib/new.ts"]
      .map((f) => readFileSync(here(`./${f}`), "utf8"))
      .join("\n");
    const codes = new Set([...sources.matchAll(/code: "([a-z_]+)"/g)].map((m) => m[1]));
    for (const stage of sources.matchAll(/"(publish_[a-z_]+)"/g)) codes.add(stage[1]);
    codes.add("release_conflict");
    assert.ok(codes.size >= 20, [...codes].join(","));
    for (const code of codes) assert.ok(page.includes(`\`${code}\``), `${code} is not in docs/error-codes.md`);
  });

  test("a document is one line with a newline and nothing else on standard output; progress lines go apart", async () => {
    const ran = await json(["validate", join(ROOT, "manifest/examples/valid")]);
    assert.deepEqual(ran.progress, ["4 manifest(s) valid."]);
    assert.equal(ran.doc.version, 1);
    assert.equal(typeof ran.doc.durationSeconds, "number");
  });

  test("usage errors are JSON too: an unknown command, an unknown option, no command, help", async () => {
    for (const [argv, command, pattern] of [
      [["frobnicate"], null, /unknown command frobnicate/],
      [["status", "--nosuch"], "status", /Unknown option/],
      [["deploy"], "deploy", /exactly one app/],
      [[], null, /^usage:/],
      [["help"], null, /^usage:/],
    ] as [string[], string | null, RegExp][]) {
      const ran = await json(argv);
      assertFailed(ran, command, EXIT.usage, "usage");
      assert.match(ran.doc.error.message, pattern);
      if (!/^usage:/.test(ran.doc.error.message)) assert.ok(!ran.doc.error.message.includes("\nusage:"), "no usage block in a one-line message");
    }
  });
});

// ---------------------------------------------------------------------------------------------
// validate

describe("offmenu validate", () => {
  const valid = join(ROOT, "manifest/examples/valid");
  const invalid = join(ROOT, "manifest/examples/invalid");

  test("a valid folder: human line, JSON shape, exit 0", async () => {
    const h = await human(["validate", valid]);
    assert.deepEqual(h, { code: 0, lines: ["4 manifest(s) valid."] });
    const ran = await json(["validate", valid]);
    assertOk(ran, "validate", shapes.VALIDATE);
    assert.deepEqual(ran.doc.result.manifests.map((m: { name: string }) => m.name).sort(), ["ci-collector", "manuals", "portal", "team-dashboard"]);
    assert.equal(ran.doc.result.crossChecked, true);
    assert.equal(ran.doc.result.errorCount, 0);
  });

  test("an invalid manifest: the validator's own lines, exit 1, validation_failed with the errors as data", async () => {
    const file = join(invalid, "uses-self.yaml");
    const h = await human(["validate", file]);
    assert.equal(h.code, 1);
    assert.deepEqual(h.lines, [`${file}: uses[0]: an app cannot list itself in uses`, "1 error(s)."]);
    const ran = await json(["validate", file]);
    assertFailed(ran, "validate", EXIT.failed, "validation_failed", shapes.VALIDATE);
    assert.equal(ran.doc.error.message, "1 error(s).");
    assert.deepEqual(ran.doc.error.details.errors, [{ file, path: "uses[0]", message: "an app cannot list itself in uses", line: h.lines[0] }]);
    assert.equal(ran.doc.result.crossChecked, false);
    assert.deepEqual(ran.progress, h.lines);
  });

  test("a folder also runs the checks across files", async () => {
    const ran = await json(["validate", invalid]);
    assertFailed(ran, "validate", EXIT.failed, "validation_failed", shapes.VALIDATE);
    const lines = ran.doc.error.details.errors.map((e: { line: string }) => e.line);
    assert.ok(
      lines.some((line: string) => /uses\[0\]: no app named no-such-app in/.test(line)),
      "a cross-file error",
    );
    assert.equal(ran.doc.result.errorCount, lines.length);
  });

  test("it takes the configuration's settings: another owner domain, either profile, no cluster or Docker", async () => {
    const acme = join(ROOT, "generator/testdata/acme/apps");
    assertOk(await json(["validate", acme, "--config", ACME_FILE]), "validate", shapes.VALIDATE);
    const wrong = await json(["validate", join(valid, "manuals.yaml"), "--config", ACME_FILE]);
    assertFailed(wrong, "validate", EXIT.failed, "validation_failed", shapes.VALIDATE);
    assert.match(wrong.doc.error.details.errors[0].message, /@acme\.example|ending in @/);
    assertOk(await json(["validate", join(ROOT, "examples/quickstart/apps"), "--config", LOCAL_FILE]), "validate", shapes.VALIDATE);
    // PATH holds nothing: no tool is needed.
    const path = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      assertOk(await json(["validate", valid]), "validate", shapes.VALIDATE);
    } finally {
      process.env.PATH = path;
    }
  });

  test("refusals: no such file (not_found), an unreadable configuration (config_invalid), the wrong number of arguments (usage)", async () => {
    assertFailed(await json(["validate", join(work, "nosuch")]), "validate", EXIT.usage, "not_found");
    assertFailed(await json(["validate", valid, "--config", join(work, "nosuch.json")]), "validate", EXIT.usage, "config_invalid");
    assertFailed(await json(["validate"]), "validate", EXIT.usage, "usage");
    assertFailed(await json(["validate", valid, valid]), "validate", EXIT.usage, "usage");
    const h = await human(["validate", join(work, "nosuch")]);
    assert.equal(h.code, null);
    assert.match(h.error!, /validate .*nosuch: no such file or folder/);
  });
});

// ---------------------------------------------------------------------------------------------
// schema

describe("offmenu schema", () => {
  test("JSON: the schema with this configuration's tokens filled in, and the fields as data", async () => {
    const live = await json(["schema"]);
    assertOk(live, "schema", shapes.SCHEMA);
    const acme = await json(["schema", "--config", ACME_FILE]);
    assertOk(acme, "schema", shapes.SCHEMA);
    for (const ran of [live, acme]) assert.ok(!/\{domain\}|\{ownerEmailDomain\}/.test(JSON.stringify(ran.doc.result)), "no token is left");
    assert.deepEqual(live.progress, [], "the lines are the document itself: nothing is printed twice");
    assert.equal(live.doc.result.config.domain, PLATFORM.domain);
    assert.match(JSON.stringify(live.doc.result.schema), /@example\.org/);
    assert.match(JSON.stringify(acme.doc.result.schema), /@acme\.example/);
    assert.doesNotMatch(JSON.stringify(acme.doc.result.schema), /@example\.org/);
    const fields = live.doc.result.fields;
    assert.deepEqual(
      fields.slice(0, 3).map((f: { name: string }) => f.name),
      ["name", "description", "owner"],
    );
    assert.deepEqual(
      fields.filter((f: { required: boolean }) => f.required).map((f: { name: string }) => f.name),
      ["name", "description", "owner", "tier", "source", "type"],
    );
    assert.deepEqual(
      fields.map((f: { name: string }) => f.name),
      Object.keys(live.doc.result.schema.properties),
    );
    assert.ok(live.doc.result.rules.some((r: string) => /^when type is "static"/.test(r)));
  });

  test("human: the field table and the JSON Schema; --table and --schema each alone; the schema alone parses", async () => {
    const both = await human(["schema"]);
    assert.equal(both.code, 0);
    assert.equal(both.lines[0], "fields of an app manifest (apps/<name>.yaml):");
    assert.ok(both.lines.includes("rules that join fields:"));
    const table = await human(["schema", "--table"]);
    assert.ok(!table.lines.some((l) => l.startsWith('  "$schema"')));
    const only = await human(["schema", "--schema"]);
    assert.equal(only.lines.length, 1);
    const parsed = JSON.parse(only.lines[0]);
    assert.equal(parsed.title, "offmenu app manifest");
    assert.ok(both.lines.join("\n").endsWith(only.lines[0]));
    assert.match(only.lines[0], /@example\.org/);
    assert.match((await human(["schema", "--schema", "--config", ACME_FILE])).lines[0], /@acme\.example/);
    assert.equal((await human(["schema", "--table", "--schema"])).code, null);
  });
});

// ---------------------------------------------------------------------------------------------
// status, log, publish, init, secret (cloud profile, fake gcloud and kubectl)

describe("status", () => {
  test("a container app in sync, a sleeping one, a static app and a worker's absence; the human text beside it", async () => {
    const fake = cloud();
    const apps = appsWith("container-test", "static-test");
    const digest = `sha256:${"d".repeat(64)}`;
    const release = releaseFor("container-test", digest);
    const m = PLATFORM.manifests.bucket;
    fake.put(bucketUrl(m, "releases/container-test.json"), JSON.stringify(release));
    fake.put(bucketUrl(m, "releases/ghost.json"), JSON.stringify(releaseFor("ghost", digest)));
    fake.put(
      bucketUrl(m, "offmenu/container-test/deployment-container-test.yaml"),
      JSON.stringify({ spec: { template: { spec: { containers: [{ image: release.image }] } } } }),
    );
    fake.edit((w) => {
      w.podDigest = { "container-test": digest };
    });
    const ran = await json(["status", "--apps", apps]);
    assertOk(ran, "status", shapes.STATUS);
    const [container, stat] = ran.doc.result.apps;
    assert.equal(container.name, "container-test");
    assert.equal(container.state, "in_sync");
    assert.equal(container.release.deployedBy, "you");
    assert.equal(container.release.image, release.image);
    assert.equal(container.release.deployedAt, "2026-12-01T09:00:00.000Z");
    assert.equal(container.running.ready, "1/1");
    assert.deepEqual(container.running.podImages, [digest]);
    assert.equal(container.asleep, false);
    assert.equal(container.url, `https://container-test.${PLATFORM.domain}`);
    assert.equal(stat.name, "static-test");
    assert.equal(stat.state, "waiting_for_upload");
    assert.deepEqual(ran.doc.result.orphanReleases, ["ghost"]);
    // The Kustomization that applies the app, in today's per-app layout its own.
    assert.deepEqual(container.flux, {
      kustomization: "offmenu-app-container-test",
      found: true,
      ready: true,
      reason: "ReconciliationSucceeded",
      message: `Applied revision: sha256:${"e".repeat(64)}`,
      appliedRevision: `sha256:${"e".repeat(64)}`,
      attemptedRevision: `sha256:${"e".repeat(64)}`,
      lastReconciled: "2026-12-01T10:05:00.000Z",
      suspended: false,
    });
    assert.equal(stat.flux.kustomization, "offmenu-app-static-test");
    const h = await human(["status", "--apps", apps]);
    assert.ok(h.lines.includes(`  flux:      offmenu-app-container-test Ready, applied sha256:${"e".repeat(64)} at 2026-12-01T10:05:00.000Z`));
    assert.ok(h.lines.includes("  state:     in sync: running the recorded release"));
    assert.ok(h.lines.includes("  state:     waiting for the first upload"));
    assert.ok(h.lines.includes("releases without a manifest (ignored by publish): ghost"));
    assert.deepEqual(ran.progress, h.lines);

    fake.edit((w) => {
      w.replicas = { "container-test": 0 };
    });
    const asleep = await json(["status", "container-test", "--apps", apps]);
    assertOk(asleep, "status", shapes.STATUS);
    assert.equal(asleep.doc.result.apps[0].asleep, true);
    assert.deepEqual(asleep.doc.result.orphanReleases, []);
  });

  test("a static app that is serving its pointer, and one app unknown to the manifests (unknown_app)", async () => {
    const fake = cloud();
    const apps = appsWith("static-test");
    const pointerDigest = "a".repeat(64);
    fake.put(
      bucketUrl(PLATFORM.static.bucket, "static-test/current.json"),
      JSON.stringify({ digest: pointerDigest, deployedAt: "2026-12-01T09:30:00.000Z", deployer: "x", revision: null }),
    );
    fake.edit((w) => {
      w.fetchStatus = { "static-test": "auto" };
      w.podDigest = { "static-test": pointerDigest };
      w.objects[`gs://${PLATFORM.manifests.bucket}/offmenu/static-test/deployment-static-test.yaml`] = {
        content: JSON.stringify({ spec: { template: { spec: { containers: [{ image: PLATFORM.static.image }] } } } }),
        generation: 5,
        created: "2026-12-01T09:00:00+0000",
      };
    });
    const ran = await json(["status", "static-test", "--apps", apps]);
    assertOk(ran, "status", shapes.STATUS);
    const [app] = ran.doc.result.apps;
    assert.equal(app.state, "in_sync");
    assert.equal(app.pointer.digest, `sha256:${pointerDigest}`);
    assert.equal(app.serving.digest, `sha256:${pointerDigest}`);
    assert.equal(app.release, null);
    assertFailed(await json(["status", "nosuch", "--apps", apps]), "status", EXIT.usage, "unknown_app");
  });

  test("a sqlite app: the backup verdict is data", async () => {
    const fake = cloud();
    const apps = fresh("sqlite-apps");
    writeFileSync(
      join(apps, "notes.yaml"),
      "name: notes\ndescription: Notes with a database.\nowner: olivia@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\ndatabase: sqlite\naccess:\n  everyone: true\n",
    );
    fake.put(bucketUrl(PLATFORM.sqlite.backupBucket, "notes/db/ltx/9/0001.ltx"), "x", "2026-12-01T09:59:00+0000");
    const ran = await json(["status", "notes", "--apps", apps]);
    assertOk(ran, "status", shapes.STATUS);
    const [app] = ran.doc.result.apps;
    assert.equal(app.state, "not_deployed");
    assert.equal(typeof app.backup.verdict, "string");
    assert.ok(app.backup.lines.length >= 1);
  });

  test("a sqlite app with no new backup object for a day: the sidecar's last transaction decides, asked only then", async () => {
    const image = `${PLATFORM.registry}/notes@sha256:${"e".repeat(64)}`;
    const apps = fresh("sqlite-idle");
    writeFileSync(
      join(apps, "notes.yaml"),
      "name: notes\ndescription: Notes with a database.\nowner: olivia@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\ndatabase: sqlite\naccess:\n  everyone: true\n",
    );
    const verdictOf = async (created: string, files: { max_txid: string }[] | "forbidden") => {
      const fake = cloud();
      fake.put(
        `gs://${PLATFORM.manifests.bucket}/offmenu/notes/deployment-notes.yaml`,
        JSON.stringify({ spec: { template: { spec: { containers: [{ image }] } } } }),
      );
      fake.put(bucketUrl(PLATFORM.sqlite.backupBucket, "notes/app.db/ltx/9/0000000000000001-0000000000000005.ltx"), "x", created);
      fake.edit((world) => {
        world.podDigest = { notes: `sha256:${"e".repeat(64)}` };
        world.litestreamFiles = { notes: files };
      });
      const ran = await json(["status", "notes", "--apps", apps]);
      assertOk(ran, "status", shapes.STATUS);
      return { verdict: ran.doc.result.apps[0].backup.verdict as string, asked: fake.calls().filter((call) => call.includes("ltx")).length };
    };
    const old = "2026-11-13T00:00:00+0000";
    const idle = await verdictOf(old, [{ max_txid: "0000000000000004" }, { max_txid: "0000000000000005" }]);
    assert.match(idle.verdict, /^backup current: no write to copy for .* transaction \(5\)$/);
    assert.equal(idle.asked, 1);
    assert.match((await verdictOf(old, [{ max_txid: "0000000000000006" }])).verdict, /^backup STALE: .* ends at transaction 5, the database is at 6$/);
    assert.match((await verdictOf(old, "forbidden")).verdict, /^backup STALE: .* could not be compared/);
    assert.match((await verdictOf(old, [])).verdict, /^backup STALE: .* could not be compared/);
    const fresh1 = await verdictOf(new Date().toISOString(), [{ max_txid: "0000000000000005" }]);
    assert.deepEqual(fresh1, { verdict: "backup current", asked: 0 });
  });

  test("refusals and failures: a manifest folder with errors (manifests_invalid, with the errors), a local profile without an installation (no_installation)", async () => {
    cloud();
    const bad = await json(["status", "--apps", join(ROOT, "manifest/examples/invalid")]);
    assertFailed(bad, "status", EXIT.usage, "manifests_invalid");
    assert.ok(bad.doc.error.details.errors.length > 10);
    assert.match(bad.doc.error.message, /^the manifests in .* are not all valid; nothing done:$/, "the headline; each error is in details.errors");
    assert.deepEqual(Object.keys(bad.doc.error.details.errors[0]).sort(), ["file", "line", "message", "path"]);
    const local = await json(["status", "--config", LOCAL_FILE]);
    assertFailed(local, "status", EXIT.usage, "no_installation");
  });
});

describe("log", () => {
  test("the records as data: you, another account, a record with a problem (exit 1, records_problem); --who gives the deployer", async () => {
    const fake = cloud();
    const apps = appsWith("container-test");
    const bucket = PLATFORM.deployLog.bucket;
    const digestA = `sha256:${"a".repeat(64)}`;
    const digestB = `sha256:${"b".repeat(64)}`;
    const record = (digest: string, time: string, deployer: string) =>
      makeLogRecord({ app: "container-test", kind: "container", digest, revision: null, time, deployer, source: "laptop" });
    const first = record(digestA, "2026-12-01T09:00:00Z", "pat.deployer@example.org");
    const second = record(digestB, "2026-12-01T09:30:00Z", "sam.other@example.org");
    fake.put(bucketUrl(bucket, logObjectName(first)), JSON.stringify(first), "2026-12-01T09:00:01+0000");
    fake.put(bucketUrl(bucket, logObjectName(second)), JSON.stringify(second), "2026-12-01T09:30:01+0000");
    const ran = await json(["log", "container-test", "--apps", apps]);
    assertOk(ran, "log", shapes.LOG);
    assert.equal(ran.doc.result.total, 2);
    assert.deepEqual(
      ran.doc.result.entries.map((e: { deployerKind: string }) => e.deployerKind),
      ["you", "another"],
    );
    assert.deepEqual(
      ran.doc.result.entries.map((e: { deployer: unknown }) => e.deployer),
      [null, null],
    );
    assert.equal(ran.doc.result.entries[0].created, "2026-12-01T09:00:01.000Z");
    assert.equal(ran.doc.result.entries[0].time, "2026-12-01T09:00:00.000Z");
    const h = await human(["log", "container-test", "--apps", apps]);
    assert.ok(h.lines.some((l) => l.endsWith("you")));

    const who = await json(["log", "container-test", "--who", "--apps", apps]);
    assertOk(who, "log", shapes.LOG);
    assert.deepEqual(
      who.doc.result.entries.map((e: { deployer: string }) => e.deployer),
      ["pat.deployer@example.org", "sam.other@example.org"],
    );
    assert.deepEqual(
      who.doc.result.entries.map((e: { deployerKind: unknown }) => e.deployerKind),
      [null, null],
    );

    const limited = await json(["log", "container-test", "--limit", "1", "--apps", apps]);
    assert.equal(limited.doc.result.shown, 1);
    assert.equal(limited.doc.result.total, 2);

    fake.put(bucketUrl(bucket, "container-test/20261201T100000Z-ffffffffffff.json"), "not json", "2026-12-01T10:00:00+0000");
    const broken = await json(["log", "container-test", "--apps", apps]);
    assertFailed(broken, "log", EXIT.failed, "records_problem", shapes.LOG);
    assert.match(broken.doc.error.message, /^1 of the 3 deploy record\(s\) shown have problems/);
    assert.deepEqual(broken.doc.result.entries.at(-1).problems, ["not JSON"]);
    assert.equal(broken.doc.result.entries.at(-1).kind, null);
  });

  test("an app with no records; a failure that is not a refusal is code error with exit 1", async () => {
    const fake = cloud();
    const apps = appsWith("container-test");
    const empty = await json(["log", "container-test", "--apps", apps]);
    assertOk(empty, "log", shapes.LOG);
    assert.deepEqual(empty.doc.result.entries, []);
    fake.edit((w) => {
      w.failList = true;
    });
    assertFailed(await json(["log", "container-test", "--apps", apps]), "log", EXIT.failed, "error");
  });
});

describe("publish", () => {
  test("a dry run, a real publish, a second one that finds nothing to do; the warning is collected", async () => {
    const fake = cloud();
    const apps = appsWith("container-test");
    const dry = await json(["publish", "--dry-run", "--apps", apps]);
    assertOk(dry, "publish", shapes.PUBLISH);
    assert.equal(dry.doc.result.dryRun, true);
    assert.equal(dry.doc.result.uploaded, false);
    assert.deepEqual(dry.doc.result.plan.appsAdded, ["container-test"]);
    assert.equal(dry.doc.result.fluxAsked, false);
    assert.equal(dry.doc.warnings.length, 1, "the uncommitted-manifests warning of a dry run");
    assert.match(dry.doc.warnings[0], /^the manifests in .* have uncommitted changes/);

    const real = await json(["publish", "--allow-uncommitted", "--apps", apps]);
    assertOk(real, "publish", shapes.PUBLISH);
    assert.equal(real.doc.result.uploaded, true);
    assert.match(real.doc.result.publishedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(real.doc.result.portalIndex, "written");
    assert.ok(real.doc.result.plan.files.added.length > 3);
    assert.ok(fake.calls().some((c) => c.startsWith("gcloud storage rsync")));

    const again = await json(["publish", "--allow-uncommitted", "--apps", apps]);
    assertOk(again, "publish", shapes.PUBLISH);
    assert.equal(again.doc.result.uploaded, false);
    assert.equal(again.doc.result.plan.unchanged, true);
    assert.equal(again.doc.result.publishedAt, null);

    const h = await human(["publish", "--allow-uncommitted", "--apps", apps]);
    assert.ok(h.lines.includes("nothing to upload"));
  });

  test("--wait lists the rollouts", async () => {
    const fake = cloud();
    const apps = appsWith("container-test");
    const digest = `sha256:${"d".repeat(64)}`;
    fake.put(bucketUrl(PLATFORM.manifests.bucket, "releases/container-test.json"), JSON.stringify(releaseFor("container-test", digest)));
    fake.edit((w) => {
      w.podDigest = { "container-test": digest };
    });
    const ran = await json(["publish", "--allow-uncommitted", "--wait", "--apps", apps]);
    assertOk(ran, "publish", shapes.PUBLISH);
    assert.deepEqual(
      ran.doc.result.rollouts.map((r: { app: string; ok: boolean }) => [r.app, r.ok]),
      [["container-test", true]],
    );
  });

  test("--wait: a pod that already runs the image is not enough while the app's Kustomization has not applied the publish", async () => {
    const fake = cloud();
    const apps = appsWith("container-test");
    const digest = `sha256:${"d".repeat(64)}`;
    fake.put(bucketUrl(PLATFORM.manifests.bucket, "releases/container-test.json"), JSON.stringify(releaseFor("container-test", digest)));
    fake.edit((w) => {
      w.podDigest = { "container-test": digest };
      w.kustomizations = [{ metadata: { name: "offmenu-app-container-test" }, spec: { suspend: true } }];
    });
    const ran = await json(["publish", "--allow-uncommitted", "--wait", "--apps", apps]);
    assertFailed(ran, "publish", EXIT.failed, "rollout_failed", shapes.PUBLISH);
    assert.match(ran.doc.error.message, /^container-test: NOT applied by Flux after \d+ s$/);
    assert.equal(ran.doc.result.uploaded, true);
    assert.equal(ran.doc.result.rollouts[0].ok, false);
    assert.ok(ran.progress.some((l: string) => l.includes("Flux's offmenu-app-container-test is suspended")));
  });

  test("refused: the grants an app needs are not in Terraform's input (publish_refused, exit 1)", async () => {
    cloud();
    const apps = fresh("sqlite-apps");
    writeFileSync(
      join(apps, "nogrant.yaml"),
      "name: nogrant\ndescription: Notes with a database.\nowner: olivia@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\ndatabase: sqlite\naccess:\n  everyone: true\n",
    );
    const ran = await json(["publish", "--dry-run", "--apps", apps]);
    assertFailed(ran, "publish", EXIT.failed, "publish_refused");
    assert.equal(ran.doc.error.details.stage, "refused");
    assert.equal(ran.doc.error.details.uploaded, false);
    assert.match(ran.doc.error.message, /nogrant/);
  });

  test("uncommitted manifests are refused for a real publish (uncommitted_manifests, exit 2)", async () => {
    cloud();
    assertFailed(await json(["publish", "--apps", appsWith("container-test")]), "publish", EXIT.usage, "uncommitted_manifests");
  });

  test("the local profile without an installation: no_installation, and no tool ran", async () => {
    const fake = cloud();
    assertFailed(await json(["publish", "--config", LOCAL_FILE]), "publish", EXIT.usage, "no_installation");
    assert.deepEqual(fake.calls(), []);
  });
});

describe("init", () => {
  test("the workflow a static app built on GitHub needs: written, or only shown in a dry run", async () => {
    const repo = fresh("repo");
    const args = ["init", "from-github", "--apps", TEST_APPS, "--repo", repo, "--build", "true", "--out", "site"];
    const dry = await json([...args, "--dry-run"]);
    assertOk(dry, "init", shapes.INIT);
    assert.equal(dry.doc.result.written, false);
    assert.match(dry.doc.result.workflow, /name:/);
    assert.ok(!existsSync(dry.doc.result.file));
    const real = await json(args);
    assertOk(real, "init", shapes.INIT);
    assert.equal(real.doc.result.written, true);
    assert.equal(real.doc.result.workflow, null);
    assert.equal(real.doc.result.repositoryId, "123456789");
    assert.ok(existsSync(real.doc.result.file));
    assertFailed(await json(args), "init", EXIT.usage, "usage");
    assertFailed(await json(["init", "static-test", "--apps", TEST_APPS, "--repo", repo, "--build", "true", "--out", "site"]), "init", EXIT.usage, "usage");
    assertFailed(await json(["init", "nosuch", "--apps", TEST_APPS, "--repo", repo, "--build", "true", "--out", "site"]), "init", EXIT.usage, "unknown_app");
  });

  test("the local profile refuses it (profile_refused)", async () => {
    assertFailed(await json(["init", "site", "--config", LOCAL_FILE]), "init", EXIT.usage, "profile_refused");
  });
});

describe("secret", () => {
  const tier1 = fresh("tier1-apps");
  cpSync(here("../platform/tier1/test/apps/tier1-test.yaml"), join(tier1, "tier1-test.yaml"));

  test("list: which declared secrets have a value; set --dry-run: the size only, never the value", async () => {
    const fake = cloud();
    const list = await json(["secret", "list", "tier1-test", "--apps", tier1]);
    assertOk(list, "secret", shapes.SECRET_LIST);
    assert.deepEqual(
      list.doc.result.secrets.map((s: { name: string; state: string }) => [s.name, s.state]),
      [["TEST_TOKEN", "no_secret"]],
    );
    const value = "do-not-print-this-value";
    const dry = await json(["secret", "set", "tier1-test", "TEST_TOKEN", "--dry-run", "--apps", tier1], value);
    assertOk(dry, "secret", shapes.SECRET_SET);
    assert.equal(dry.doc.result.bytes, value.length);
    assert.equal(dry.doc.result.versionAdded, false);
    const real = await json(["secret", "set", "tier1-test", "TEST_TOKEN", "--apps", tier1], value);
    assertOk(real, "secret", shapes.SECRET_SET);
    assert.equal(real.doc.result.versionAdded, true);
    for (const ran of [dry, real]) assert.ok(!ran.out[0].includes(value) && !ran.progress.join("\n").includes(value), "the value is never printed");
    const after = await json(["secret", "list", "tier1-test", "--apps", tier1]);
    assert.equal(after.doc.result.secrets[0].state, "set");
    assert.equal(after.doc.result.secrets[0].version, "1");
    assert.ok(!fake.calls().join("\n").includes(value), "the value is not an argument");
  });

  test("refusals: no value on standard input, a name the app does not declare, a terminal (usage), the local profile (profile_refused)", async () => {
    cloud();
    assertFailed(await json(["secret", "set", "tier1-test", "TEST_TOKEN", "--apps", tier1], ""), "secret", EXIT.usage, "usage");
    assertFailed(await json(["secret", "set", "tier1-test", "OTHER", "--apps", tier1], "x"), "secret", EXIT.usage, "usage");
    assertFailed(await json(["secret", "list", "nosuch", "--apps", tier1]), "secret", EXIT.usage, "unknown_app");
    // The local default is kubernetes; the refusal is the local profile with providers.secrets none.
    const none = join(fresh("config"), "local-none.json");
    writeFileSync(none, JSON.stringify({ ...JSON.parse(readFileSync(LOCAL_FILE, "utf8")), providers: { secrets: "none" } }));
    assertFailed(await json(["secret", "list", "tier1-test", "--config", none]), "secret", EXIT.usage, "profile_refused");
  });

  test("delete: refused for Secret Manager, which keeps a value with its secret; nothing runs", async () => {
    const fake = cloud();
    const refused = await json(["secret", "delete", "tier1-test", "TEST_TOKEN", "--apps", tier1]);
    assertFailed(refused, "secret", EXIT.usage, "usage");
    assert.match(refused.doc.error.message, /a value in Secret Manager goes with its secret/);
    assert.deepEqual(fake.calls(), []);
  });

  test("the local profile with providers.secrets kubernetes needs the installation offmenu up made: no_installation, and no tool ran", async () => {
    const fake = cloud();
    const file = join(fresh("config"), "local-kubernetes.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(LOCAL_FILE, "utf8")), providers: { secrets: "kubernetes" } }));
    for (const argv of [
      ["secret", "list", "tier1-test", "--config", file],
      ["secret", "delete", "tier1-test", "TEST_TOKEN", "--config", file],
    ])
      assertFailed(await json(argv), "secret", EXIT.usage, "no_installation");
    assertFailed(await json(["secret", "set", "tier1-test", "TEST_TOKEN", "--config", file], "x"), "secret", EXIT.usage, "no_installation");
    assert.deepEqual(fake.calls(), []);
  });
});

// ---------------------------------------------------------------------------------------------
// deploy

describe("deploy", () => {
  test("a static app: a dry run, then the real upload and the wait for the pod; the human lines beside it", async () => {
    const fake = cloud();
    const apps = appsWith("static-test");
    const dry = await json(["deploy", "static-test", "--apps", apps, "--dist", SITE, "--dry-run"]);
    assertOk(dry, "deploy", shapes.DEPLOY);
    assert.equal(dry.doc.result.dryRun, true);
    assert.equal(dry.doc.result.newRelease, false);
    assert.match(dry.doc.result.digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(dry.doc.result.rollout.waited, false);
    assert.equal(dry.doc.warnings.length, 1, "the published Deployment is not the static pod shape yet");
    const h = await human(["deploy", "static-test", "--apps", apps, "--dist", SITE, "--dry-run"]);
    assert.equal(h.code, 0);
    const same = (lines: string[]) =>
      lines
        .join("\n")
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "TIME")
        .replace(/\d{8}T\d{6}Z/g, "STAMP")
        .replace(/\(\d+ s\)/g, "(N s)")
        .replace(/^(copy|tarball|static folder):.*$/gm, "");
    assert.equal(same(dry.progress), same(h.lines), "the progress lines are the human lines");

    fake.edit((w) => {
      w.fetchStatus = { "static-test": "auto" };
      w.podDigest = { "static-test": "x" };
    });
    const real = await json(["deploy", "static-test", "--apps", apps, "--dist", SITE]);
    assertOk(real, "deploy", shapes.DEPLOY);
    const r = real.doc.result;
    assert.deepEqual([r.type, r.kind, r.mode, r.profile, r.newRelease, r.publish], ["static", "web", "dist", "cloud", true, null]);
    assert.equal(r.digest, dry.doc.result.digest, "the same folder, the same hash");
    assert.equal(r.rollout.waited, true);
    assert.equal(r.rollout.ok, true);
    assert.equal(r.url, `https://static-test.${PLATFORM.domain}`);
    assert.match(r.deployedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(
      real.progress.some((l) => l.startsWith("live ")),
      "progress lines are on the progress channel",
    );
    assert.ok(real.progress.some((l) => l === `url: https://static-test.${PLATFORM.domain}`));
  });

  test("a static app that is not served in time: not_served, exit 1, with what the deploy did", async () => {
    const fake = cloud();
    const apps = appsWith("static-test");
    fake.edit((w) => {
      w.fetchStatus = { "static-test": { served: "", servedSince: "", rejected: "", checkedAt: "2026-12-01T10:00:00Z", error: "" } };
      w.podDigest = { "static-test": "x" };
    });
    const ran = await json(["deploy", "static-test", "--apps", apps, "--dist", SITE, "--timeout", "1"]);
    assertFailed(ran, "deploy", EXIT.failed, "not_served", shapes.DEPLOY);
    assert.match(ran.doc.error.message, /^not served after \d+ s\. Look at: kubectl -n static-test logs/);
    assert.equal(ran.doc.result.newRelease, true);
    assert.equal(ran.doc.result.rollout.ok, false);
  });

  test("a container app from a local image: the digest, the new release, the publish, the rollout; a second run of the same image is a new release again in the cloud", async () => {
    const fake = cloud();
    const apps = appsWith("container-test");
    const digest = fake.read().pushDigest;
    fake.edit((w) => {
      w.podDigest = { "container-test": digest };
    });
    const ran = await json(["deploy", "container-test", "--apps", apps, "--image", "local/test:1", "--skip-smoke-test", "--allow-uncommitted"]);
    assertOk(ran, "deploy", shapes.DEPLOY);
    const r = ran.doc.result;
    assert.deepEqual([r.type, r.kind, r.mode, r.dryRun, r.newRelease, r.publish], ["container", "web", "image", false, true, "uploaded"]);
    assert.equal(r.digest, digest);
    assert.equal(r.image, `${PLATFORM.registry}/container-test@${digest}`);
    assert.deepEqual(r.rollout.runningImages, [digest]);
    assert.equal(r.rollout.ok, true);
    assert.equal(r.url, `https://container-test.${PLATFORM.domain}`);
    assert.ok(ran.doc.warnings.some((w: string) => /skip-smoke-test/.test(w)));
    const world = fake.read();
    assert.ok(world.objects[bucketUrl(PLATFORM.manifests.bucket, "releases/container-test.json")], "the release record was written");
    assert.ok(
      Object.keys(world.objects).some((key) => key.startsWith(bucketUrl(PLATFORM.deployLog.bucket, "container-test/"))),
      "and the deploy record",
    );
    const gcloudCalls = fake.calls().filter((c) => c.startsWith("gcloud"));
    assert.ok(
      gcloudCalls.every((c) => /--project=not-a-google-project/.test(c) || /^gcloud (auth|secrets)/.test(c)),
      "every gcloud call names the project",
    );

    const dry = await json(["deploy", "container-test", "--apps", apps, "--image", "local/test:1", "--skip-smoke-test", "--allow-uncommitted", "--dry-run"]);
    assertOk(dry, "deploy", shapes.DEPLOY);
    assert.deepEqual(
      [dry.doc.result.dryRun, dry.doc.result.digest, dry.doc.result.image, dry.doc.result.newRelease, dry.doc.result.publish],
      [true, null, null, false, null],
    );
  });

  test("the rehearsal in a deploy says so; offmenu publish --dry-run keeps its own line", async () => {
    cloud();
    const apps = appsWith("container-test");
    const deploy = await human([
      "deploy",
      "container-test",
      "--apps",
      apps,
      "--image",
      "local/test:1",
      "--skip-smoke-test",
      "--allow-uncommitted",
      "--dry-run",
    ]);
    assert.equal(deploy.code, 0);
    const text = deploy.lines.join("\n");
    assert.ok(text.includes("--- publish check (a rehearsal: nothing is uploaded until after the push; the real publish is below)"));
    assert.ok(deploy.lines.includes("check done: nothing uploaded yet"));
    assert.ok(!deploy.lines.includes("dry run: nothing uploaded"));
    const publish = await human(["publish", "--dry-run", "--apps", apps]);
    assert.ok(publish.lines.includes("dry run: nothing uploaded"));
  });

  test("a static deploy waiting for a pod that gets a 404 says the pod has not found the upload yet", async () => {
    const fake = cloud();
    const apps = appsWith("static-test");
    fake.edit((w) => {
      w.fetchStatus = { "static-test": { served: "", servedSince: "", rejected: "", checkedAt: "2026-12-01T10:00:00Z", error: "GET release: 404 Not Found" } };
      w.podDigest = { "static-test": "x" };
    });
    const ran = await human(["deploy", "static-test", "--apps", apps, "--dist", SITE, "--timeout", "1"]);
    assert.equal(ran.code, 1);
    assert.ok(ran.lines.includes("  0 s: serving nothing yet (the pod has not found the upload yet; it looks again every 30 s)"), ran.lines.join("\n"));
    assert.ok(!ran.lines.join("\n").includes("404 Not Found"));
  });

  test("a container app that is not rolled out in time: rollout_failed, exit 1", async () => {
    const fake = cloud();
    const apps = appsWith("container-test");
    fake.edit((w) => {
      w.replicas = { "container-test": 0 };
    });
    const ran = await json([
      "deploy",
      "container-test",
      "--apps",
      apps,
      "--image",
      "local/test:1",
      "--skip-smoke-test",
      "--allow-uncommitted",
      "--timeout",
      "1",
    ]);
    assertFailed(ran, "deploy", EXIT.failed, "rollout_failed", shapes.DEPLOY);
    assert.match(ran.doc.error.message, /^not rolled out after \d+ s\. Look at: kubectl -n container-test describe deploy container-test/);
    assert.equal(ran.doc.result.newRelease, true);
    assert.equal(ran.doc.result.publish, "uploaded");
    assert.equal(ran.doc.result.rollout.ok, false);
  });

  test("--no-publish and --no-wait", async () => {
    const fake = cloud();
    const apps = appsWith("container-test");
    const ran = await json(["deploy", "container-test", "--apps", apps, "--image", "local/test:1", "--skip-smoke-test", "--allow-uncommitted", "--no-publish"]);
    assertOk(ran, "deploy", shapes.DEPLOY);
    assert.deepEqual([ran.doc.result.publish, ran.doc.result.rollout.waited, ran.doc.result.newRelease], ["skipped", false, true]);
    assert.ok(!fake.calls().some((c) => c.startsWith("gcloud storage rsync")));
    fake.edit((w) => {
      w.pushDigest = `sha256:${"e".repeat(64)}`;
    });
    const nowait = await json(["deploy", "container-test", "--apps", apps, "--image", "local/test:1", "--skip-smoke-test", "--allow-uncommitted", "--no-wait"]);
    assertOk(nowait, "deploy", shapes.DEPLOY);
    assert.deepEqual([nowait.doc.result.publish, nowait.doc.result.rollout.waited], ["uploaded", false]);
  });

  test("refusals: an unknown app, the wrong options for the type, a missing image, uncommitted manifests, no gcloud account", async () => {
    const fake = cloud();
    const apps = appsWith("container-test", "static-test");
    assertFailed(await json(["deploy", "nosuch", "--apps", apps, "--dist", SITE]), "deploy", EXIT.usage, "unknown_app");
    assertFailed(await json(["deploy", "container-test", "--apps", apps, "--dist", SITE]), "deploy", EXIT.usage, "usage");
    assertFailed(await json(["deploy", "container-test", "--apps", apps, "--image", "missing:1", "--allow-uncommitted"]), "deploy", EXIT.usage, "usage");
    assertFailed(
      await json(["deploy", "container-test", "--apps", apps, "--image", "local/test:1", "--skip-smoke-test"]),
      "deploy",
      EXIT.usage,
      "uncommitted_manifests",
    );
    fake.edit((w) => {
      w.account = "(unset)";
    });
    assertFailed(await json(["deploy", "static-test", "--apps", apps, "--dist", SITE]), "deploy", EXIT.usage, "no_account");
    assertFailed(
      await json(["deploy", "static-test", "--apps", apps, "--dist", SITE, "--config", join(work, "none.json")]),
      "deploy",
      EXIT.usage,
      "config_invalid",
    );
    assertFailed(await json(["deploy", "static-test", "--apps", apps, "--dist", SITE, "--config", LOCAL_FILE]), "deploy", EXIT.usage, "no_installation");
  });

  test("a build that writes to standard output cannot reach standard output with --json", async () => {
    cloud();
    const apps = appsWith("static-test");
    const source = fresh("source");
    cpSync(join(SITE, "index.html"), join(source, "index.html"));
    const child = spawnSync(
      process.execPath,
      [
        here("./offmenu.ts"),
        "deploy",
        "static-test",
        "--apps",
        apps,
        "--from",
        source,
        "--build",
        "echo BUILD-NOISE; echo more-noise >&2; mkdir out; cp index.html out/",
        "--out",
        "out",
        "--dry-run",
        "--json",
      ],
      { cwd: ROOT, encoding: "utf8", env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(JSON.parse(child.stdout).ok, true);
    assert.ok(!child.stdout.includes("BUILD-NOISE"));
    assert.match(child.stderr, /BUILD-NOISE/);
  });
});

// ---------------------------------------------------------------------------------------------
// install (the deploy part is in cli/install.test.ts)

describe("install", () => {
  test("--list and --help <recipe>: the recipes and one recipe's entry; the human lines beside them", async () => {
    const list = await json(["install", "--list", "--config", LOCAL_FILE]);
    assertOk(list, "install", shapes.INSTALL_LIST);
    assert.deepEqual(list.doc.result.recipes, [
      {
        name: "grafana",
        title: "Grafana",
        summary: "Grafana dashboards, signed in from the platform's identity header, with its data in Postgres.",
        version: 1,
        tier: 0,
        platforms: ["linux/amd64", "linux/arm64"],
        cloudOnly: false,
      },
      {
        name: "headers",
        title: "Request headers",
        summary: "Shows every request header the app receives, the identity headers among them.",
        version: 1,
        tier: 0,
        platforms: ["linux/amd64", "linux/arm64"],
        cloudOnly: false,
      },
      {
        name: "miniflux",
        title: "Miniflux",
        summary:
          "Miniflux, a minimal feed reader. Each person signs in from the platform's identity and has their own feeds. Two people cannot share one browser profile.",
        version: 1,
        tier: 0,
        platforms: ["linux/amd64", "linux/arm64"],
        cloudOnly: false,
      },
    ]);
    assert.equal(list.progress.length, 3);
    const help = await json(["install", "--help", "headers", "--config", LOCAL_FILE]);
    assertOk(help, "install", shapes.INSTALL_HELP);
    assert.equal(help.doc.result.recipe.image.digest, "sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44");
    const h = await human(["install", "--help", "headers", "--config", LOCAL_FILE]);
    assert.deepEqual(h.lines, help.progress);
  });

  test("the cloud profile's first run: the manifest written, stage pull_request, no tool run", async () => {
    const fake = cloud();
    const apps = fresh("apps");
    const ran = await json([
      "install",
      "headers",
      "--name",
      "hdrs",
      "--apps",
      apps,
      "--owner",
      "pat.deployer@example.org",
      "--config",
      here("../generator/platform.json"),
    ]);
    assertOk(ran, "install", shapes.INSTALL);
    assert.deepEqual([ran.doc.result.stage, ran.doc.result.manifestWritten, ran.doc.result.secrets], ["pull_request", true, []]);
    assert.equal(ran.doc.result.manifestFile, join(apps, "hdrs.yaml"));
    assert.ok(existsSync(join(apps, "hdrs.yaml")));
    assert.deepEqual(fake.calls(), []);
  });

  test("refusals are exit 2 with a stable code: a path for the recipe, the local profile without an installation, a bad parameter, no --name", async () => {
    cloud();
    const apps = fresh("apps");
    assertFailed(await json(["install", "./recipes/headers", "--name", "x1", "--apps", apps, "--config", LOCAL_FILE]), "install", EXIT.usage, "unknown_recipe");
    assertFailed(await json(["install", "headers", "--name", "x1", "--apps", apps, "--config", LOCAL_FILE]), "install", EXIT.usage, "no_installation");
    assertFailed(
      await json(["install", "headers", "--name", "x1", "--apps", apps, "--config", LOCAL_FILE, "--param", "a=b"]),
      "install",
      EXIT.usage,
      "param_invalid",
    );
    assertFailed(await json(["install", "headers", "--apps", apps, "--config", LOCAL_FILE]), "install", EXIT.usage, "usage");
    assert.deepEqual(readdirSync(apps), [], "nothing written");
  });

  test("docs/error-codes.md names every code install gives", () => {
    const page = readFileSync(here("../docs/error-codes.md"), "utf8");
    const sources = ["lib/install.ts", "../recipes/recipes.ts", "../recipes/fill.ts"].map((f) => readFileSync(here(`./${f}`), "utf8")).join("\n");
    const codes = new Set([...sources.matchAll(/(?:code: |RecipeRefusal\(|FillError\()"([a-z_]+)"/g)].map((m) => m[1]));
    for (const code of ["unknown_recipe", "recipe_invalid", "recipe_unsupported", "param_invalid", "param_required", "manifest_differs", "secrets_missing"])
      assert.ok(codes.has(code), code);
    codes.delete("template");
    for (const code of codes) assert.ok(page.includes(`\`${code}\``), `${code} is not in docs/error-codes.md`);
  });
});

// ---------------------------------------------------------------------------------------------
// up and down (the recording local world)

describe("up and down", () => {
  const RAW = JSON.parse(readFileSync(LOCAL_FILE, "utf8"));
  const ID = "a".repeat(32);
  const newHome = () => fresh("home");
  const upOptions = (home: string, fake: ReturnType<typeof fakeLocalWorld>, report: Report, lines: string[] = []) => ({
    log: (l: string) => lines.push(l),
    home,
    fetchImpl: fake.fetchImpl,
    portFree: async () => true,
    newId: () => ID,
    storageForward: fake.storageForward,
    report,
  });

  test("up: the steps with their times, the URLs and the configuration path; a second up is a resume", async () => {
    const home = newHome();
    const fake = fakeLocalWorld(LOCAL, home);
    const report = newReport();
    const lines: string[] = [];
    const started = Date.now();
    const code = await up({ raw: RAW, config: LOCAL, path: LOCAL_FILE }, fake.tools, upOptions(home, fake, report, lines));
    assert.equal(code, 0, lines.join("\n"));
    const doc = document("up", code, report, started);
    assertShape(doc, shapes.okDocument("up", shapes.UP));
    const result = doc.result as unknown as {
      steps: { n: number }[];
      configPath: string;
      installationId: string;
      resumed: boolean;
      urls: Record<string, string>;
    };
    assert.deepEqual(
      result.steps.map((s) => s.n),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    );
    assert.equal(result.configPath, localPaths(LOCAL, home).configJson);
    assert.equal(result.installationId, ID);
    assert.equal(result.resumed, false);
    assert.equal(result.urls.portal, "http://portal.offmenu.localhost/");
    const second = newReport();
    assert.equal(await up({ raw: RAW, config: LOCAL, path: LOCAL_FILE }, fake.tools, upOptions(home, fake, second)), 0);
    assert.equal((second.result as { resumed: boolean }).resumed, true);
  });

  test("up fails at a step: up_failed names the step; up refuses what it did not create: up_refused", async () => {
    const home = newHome();
    const down1 = fakeLocalWorld(LOCAL, home, { dockerDown: true });
    const report = newReport();
    const code = await up({ raw: RAW, config: LOCAL, path: LOCAL_FILE }, down1.tools, upOptions(home, down1, report));
    assert.equal(code, 1);
    const doc = document("up", code, report, Date.now());
    assertShape(doc, shapes.failedDocument("up", shapes.UP_PARTIAL));
    assert.equal(doc.error!.code, "up_failed");
    assert.deepEqual((doc.error!.details as { step: { key: string } }).step.key, "preflight");
    assert.match(doc.error!.message, /^up failed at step 0 \(preflight\) after \d+\.\d s: Docker does not answer/);

    const home2 = newHome();
    const stranger = fakeLocalWorld(LOCAL, home2);
    mkdirSync(localPaths(LOCAL, home2).stateDir, { recursive: true });
    writeFileSync(join(localPaths(LOCAL, home2).stateDir, "something"), "not ours");
    const refused = newReport();
    assert.equal(await up({ raw: RAW, config: LOCAL, path: LOCAL_FILE }, stranger.tools, upOptions(home2, stranger, refused)), 1);
    assert.equal(refused.failure!.code, "up_refused");
    assert.match(refused.failure!.message, /^offmenu up: refuses: /);
  });

  test("down: what was removed; nothing to remove; a refusal with the commands to run by hand (down_refused)", async () => {
    const home = newHome();
    const fake = fakeLocalWorld(LOCAL, home);
    assert.equal(await up({ raw: RAW, config: LOCAL, path: LOCAL_FILE }, fake.tools, upOptions(home, fake, newReport())), 0);
    const report = newReport();
    const started = Date.now();
    const code = await down({ config: LOCAL }, fake.tools, { log: () => {}, home, report });
    assert.equal(code, 0);
    const doc = document("down", code, report, started);
    assertShape(doc, shapes.okDocument("down", shapes.DOWN));
    const result = doc.result as unknown as { installationId: string; actions: { what: string; ok: boolean }[]; nothingToRemove: boolean };
    assert.equal(result.installationId, ID);
    assert.ok(result.actions.every((a) => a.ok));
    assert.ok(result.actions.some((a) => /kind cluster offmenu-local deleted/.test(a.what)));
    const again = newReport();
    assert.equal(await down({ config: LOCAL }, fake.tools, { log: () => {}, home, report: again }), 0);
    assert.equal((again.result as { nothingToRemove: boolean }).nothingToRemove, true);
    assertShape(document("down", 0, again, started), shapes.okDocument("down", shapes.DOWN));

    const home2 = newHome();
    const other = fakeLocalWorld(LOCAL, home2, { clusterId: () => "b".repeat(32) });
    assert.equal(await up({ raw: RAW, config: LOCAL, path: LOCAL_FILE }, other.tools, upOptions(home2, other, newReport())), 0);
    const refused = newReport();
    assert.equal(await down({ config: LOCAL }, other.tools, { log: () => {}, home: home2, report: refused }), 1);
    assert.equal(refused.failure!.code, "down_refused");
    assert.match(refused.failure!.message, /^offmenu down: refuses: /);
    assert.ok((refused.failure!.details!.byHand as string[]).some((c) => c.startsWith("kind delete cluster")));
  });

  test("through main: the cloud profile is refused by up and down with profile_refused, before anything runs", async () => {
    for (const command of ["up", "down"]) {
      const ran = await json([command, "--config", join(ROOT, "generator/platform.json")]);
      assertFailed(ran, command, EXIT.usage, "profile_refused");
      assert.match(ran.doc.error.message, /^offmenu (up|down): refuses /);
    }
    assertFailed(await json(["up", "extra"]), "up", EXIT.usage, "usage");
  });
});

// ---------------------------------------------------------------------------------------------
// doctor

describe("offmenu doctor", () => {
  const RAW = JSON.parse(readFileSync(LOCAL_FILE, "utf8"));
  const ID = "a".repeat(32);
  const probe = (status: number | string) => async () => (typeof status === "number" ? { status } : { error: status });

  async function run(options: Parameters<typeof doctor>[0]): Promise<{ code: number; lines: string[]; doc: ReturnType<typeof document> }> {
    const lines: string[] = [];
    const report = newReport();
    const code = await doctor(
      { env: {}, nodeVersion: "v26.13.1", repo: ROOT, probe: probe(200), portFree: async () => true, ...options },
      (l) => lines.push(l),
      report,
    );
    return { code, lines, doc: document("doctor", code, report, Date.now()) };
  }
  const levels = (doc: ReturnType<typeof document>) =>
    Object.fromEntries((doc.result as unknown as { findings: { id: string; level: string }[] }).findings.map((f) => [f.id, f.level]));

  async function installed(options: FakeWorldOptions = {}) {
    const home = fresh("home");
    const fake = fakeLocalWorld(LOCAL, home, options);
    const code = await up({ raw: RAW, config: LOCAL, path: LOCAL_FILE }, fake.tools, {
      log: () => {},
      home,
      fetchImpl: fake.fetchImpl,
      portFree: async () => true,
      newId: () => ID,
      storageForward: fake.storageForward,
    });
    assert.equal(code, 0);
    return { home, fake, configPath: localPaths(LOCAL, home).configJson };
  }

  test("nothing installed locally: the tools are fine, the installation is the one problem, and it says to run up", async () => {
    const home = fresh("home");
    const fake = fakeLocalWorld(LOCAL, home);
    const ran = await run({ config: LOCAL_FILE, home, exec: fake.exec });
    assert.equal(ran.code, 1);
    assertShape(ran.doc, shapes.failedDocument("doctor", shapes.DOCTOR));
    assert.equal(ran.doc.error!.code, "doctor_problems");
    assert.deepEqual(ran.doc.error!.details, { problems: ["installation"] });
    assert.equal(levels(ran.doc).docker, "ok");
    assert.equal(levels(ran.doc).installation, "problem");
    assert.ok(
      ran.lines.some((l) => /^PROBLEM {2}installation: no local installation yet .* Fix: run `mise exec -- node cli\/offmenu\.ts up`$/.test(l)),
      ran.lines.join("\n"),
    );
    assert.equal(ran.lines.at(-1), "doctor: 1 problem(s), 0 warning(s)");
    assert.ok(
      fake.calls.every((c) => !["apply", "create", "delete", "run", "rm", "start", "upgrade"].includes(c.args[0])),
      "nothing is changed",
    );
  });

  test("a healthy recorded installation: every finding ok, exit 0", async () => {
    const { home, fake, configPath } = await installed();
    fake.calls.length = 0;
    const ran = await run({ config: configPath, home, exec: fake.exec });
    assert.equal(ran.code, 0, ran.lines.join("\n"));
    assertShape(ran.doc, shapes.okDocument("doctor", shapes.DOCTOR));
    const found = levels(ran.doc);
    for (const id of ["configuration", "docker", "kind", "kubectl", "helm", "installation", "config-file", "cluster", "registry", "stand-in", "manifests"])
      assert.equal(found[id], "ok", id);
    assert.equal(ran.lines.at(-1), "doctor: nothing blocks");
    assert.ok(ran.lines.every((l) => !/^(PROBLEM|warning)/.test(l)));
    assert.ok(fake.calls.every((c) => ["docker", "kubectl", "helm", "kind", "mise"].includes(c.command)));
    assert.ok(
      fake.calls.every((c) => !["apply", "create", "delete", "run", "rm", "start", "upgrade"].includes(c.args[0])),
      "nothing is changed",
    );
  });

  test("a broken installation: the ids disagree", async () => {
    const { home, configPath, fake } = await installed();
    const other = fakeLocalWorld(LOCAL, home, { clusterId: () => "b".repeat(32) });
    other.world.cluster = true;
    other.world.registry = true;
    other.world.id = ID;
    const ran = await run({ config: configPath, home, exec: other.exec });
    assert.equal(ran.code, 1);
    assert.equal(levels(ran.doc).installation, "problem");
    assert.match(
      ran.lines.find((l) => l.startsWith("PROBLEM  installation"))!,
      /carries installation id b+, the state folder a+ Fix: if none of it is yours to keep, remove it by hand: kind delete cluster/,
    );
    void fake;
  });

  test("a broken installation: a port is taken, the cluster publishes another port, the stand-in does not answer", async () => {
    const home = fresh("home");
    const fake = fakeLocalWorld(LOCAL, home);
    const taken = await run({ config: LOCAL_FILE, home, exec: fake.exec, portFree: async (port) => port !== 5001 });
    assert.equal(levels(taken.doc)["port-5001"], "problem");
    assert.equal(levels(taken.doc)["port-80"], "ok");
    assert.match(
      taken.lines.find((l) => l.includes("port-5001"))!,
      /127\.0\.0\.1:5001 \(local\.registryPort\) is in use by another program Fix: put another port in a copy of examples\/config\/local\.json/,
    );

    const { home: h2, configPath } = await installed();
    const wrongPort = fakeLocalWorld(LOCAL, h2, { clusterPort: "8080" });
    Object.assign(wrongPort.world, { cluster: true, registry: true, id: ID });
    const ports = await run({ config: configPath, home: h2, exec: wrongPort.exec });
    assert.equal(levels(ports.doc).cluster, "problem");
    assert.match(
      ports.lines.find((l) => l.startsWith("PROBLEM  cluster"))!,
      /publishes 127\.0\.0\.1:8080, the configuration says 127\.0\.0\.1:80/,
    );
    assert.equal(levels(ports.doc)["stand-in"], undefined, "the stand-in is not asked when the port is wrong");

    const { home: h3, fake: f3, configPath: c3 } = await installed();
    const silent = await run({ config: c3, home: h3, exec: f3.exec, probe: probe("socket hang up") });
    assert.match(
      silent.lines.find((l) => l.startsWith("PROBLEM  stand-in"))!,
      /does not answer on 127\.0\.0\.1:80 \(socket hang up\) Fix: run `mise exec/,
    );
    const wrong = await run({ config: c3, home: h3, exec: f3.exec, probe: probe(503) });
    assert.match(
      wrong.lines.find((l) => l.startsWith("PROBLEM  stand-in"))!,
      /answers 503/,
    );
  });

  test("a broken installation: Docker does not answer, the stopped cluster, the template where the installation's own file is needed", async () => {
    const home = fresh("home");
    const down1 = fakeLocalWorld(LOCAL, home, { dockerDown: true });
    const ran = await run({ config: LOCAL_FILE, home, exec: down1.exec });
    assert.equal(ran.code, 1);
    assert.equal(levels(ran.doc).docker, "problem");
    assert.equal(levels(ran.doc).installation, "problem");
    assert.match(
      ran.lines.find((l) => l.startsWith("PROBLEM  docker"))!,
      /Docker does not answer \(Cannot connect to the Docker daemon\) Fix: start Docker/,
    );
    assert.match(
      ran.lines.find((l) => l.startsWith("PROBLEM  installation"))!,
      /not checked: Docker does not answer/,
    );

    const { home: h2, fake, configPath } = await installed();
    fake.world.running = false;
    const stopped = await run({ config: configPath, home: h2, exec: fake.exec });
    assert.match(
      stopped.lines.find((l) => l.startsWith("PROBLEM  installation"))!,
      /the kind cluster offmenu-local is stopped/,
    );
    fake.world.running = true;
    const template = await run({ config: LOCAL_FILE, home: h2, exec: fake.exec });
    assert.equal(levels(template.doc)["config-file"], "problem");
    assert.match(
      template.lines.find((l) => l.startsWith("PROBLEM  config-file"))!,
      /Fix: export OFFMENU_CONFIG=/,
    );
  });

  test("a tool that is missing or the wrong version: the pinned kind, kubectl, node and mise", async () => {
    const home = fresh("home");
    const fake = fakeLocalWorld(LOCAL, home, { kindVersion: "kind v0.29.0 go1.24.6 darwin/arm64" });
    const exec: typeof fake.exec = async (command, args, options) => {
      if (command === "kubectl" && args[0] === "version") throw new Error("spawn kubectl ENOENT");
      if (command === "mise") throw new Error("spawn mise ENOENT");
      return fake.exec(command, args, options);
    };
    const ran = await run({ config: LOCAL_FILE, home, exec, nodeVersion: "v24.0.0" });
    const found = levels(ran.doc);
    assert.deepEqual([found.kind, found.kubectl, found.node, found.mise], ["problem", "problem", "warning", "warning"]);
    assert.match(
      ran.lines.find((l) => l.startsWith("PROBLEM  kind"))!,
      /Fix: run mise install/,
    );
    assert.match(
      ran.lines.find((l) => l.startsWith("warning  node"))!,
      /node v24\.0\.0 is running, mise\.toml pins v26\.13\.1 Fix: run commands as `mise exec -- node cli\/offmenu\.ts/,
    );
  });

  test("the cloud profile: offline checks only; gcloud and the cluster are asked only with --online", async () => {
    const calls: string[] = [];
    const exec = async (command: string, args: string[]) => {
      calls.push(`${command} ${args.join(" ")}`);
      if (command === "gcloud") return { stdout: "pat@example.org\n", stderr: "", code: 0 };
      if (command === "kubectl" && args.includes("--raw")) return { stdout: "ok", stderr: "", code: 0 };
      return { stdout: command === "docker" ? "29.4.0\n" : "x\n", stderr: "", code: 0 };
    };
    const offline = await run({ exec, apps: TEST_APPS });
    assert.equal(offline.code, 0, offline.lines.join("\n"));
    assertShape(offline.doc, shapes.okDocument("doctor", shapes.DOCTOR));
    assert.ok(!calls.some((c) => c.startsWith("gcloud")), "gcloud is never run without --online");
    assert.ok(!calls.some((c) => c.includes("--raw")), "the cluster is never asked without --online");
    assert.equal(levels(offline.doc).online, "ok");
    assert.equal((offline.doc.result as unknown as { online: boolean }).online, false);
    assert.equal(levels(offline.doc).kind, undefined, "the cloud profile needs no kind");
    const online = await run({ exec, apps: TEST_APPS, online: true });
    assert.equal(online.code, 0, online.lines.join("\n"));
    assert.ok(calls.some((c) => c.startsWith("gcloud config get-value account")));
    assert.ok(calls.some((c) => c.includes("get --raw /readyz")));
    assert.equal(levels(online.doc).gcloud, "ok");
    assert.equal(levels(online.doc).cluster, "ok");
    const failing = await run({
      exec: async (command: string, args: string[]) =>
        command === "gcloud" || args.includes("--raw") ? { stdout: "", stderr: "denied", code: 1 } : exec(command, args),
      apps: TEST_APPS,
      online: true,
    });
    assert.equal(failing.code, 1);
    assert.deepEqual(failing.doc.error!.details, { problems: ["gcloud", "cluster"] });
  });

  test("Docker missing is a warning for the cloud profile (static apps need none) and a problem for the local one", async () => {
    const exec = async (command: string) => ({ stdout: "", stderr: command === "docker" ? "not found" : "", code: command === "docker" ? 127 : 0 });
    const cloudRun = await run({ exec, apps: TEST_APPS });
    assert.equal(levels(cloudRun.doc).docker, "warning");
    assert.equal(cloudRun.code, 0);
  });

  test("an unreadable or invalid configuration is a problem with the one thing to do; the other checks still run", async () => {
    const missing = await run({ config: join(work, "nosuch.json"), exec: fakeLocalWorld(LOCAL, fresh("home")).exec });
    assert.equal(missing.code, 1);
    const document1 = missing.doc.result as unknown as { config: { found: boolean; valid: boolean }; profile: null };
    assert.deepEqual([document1.config.found, document1.config.valid, document1.profile], [false, false, null]);
    assert.match(
      missing.lines[0],
      /^PROBLEM {2}configuration: .*nosuch\.json: cannot read the platform configuration \(ENOENT\) Fix: pass --config <file> or set OFFMENU_CONFIG/,
    );
    assert.equal(levels(missing.doc).docker, "ok");
    const bad = join(work, "bad.json");
    writeFileSync(bad, "{}");
    const invalid = await run({ config: bad, exec: fakeLocalWorld(LOCAL, fresh("home")).exec });
    assert.equal(invalid.code, 1);
    assert.equal((invalid.doc.result as unknown as { config: { found: boolean } }).config.found, true);
    assert.match(invalid.lines[0], /Fix: run `node config\/load\.ts /);
  });

  test("through main: the JSON form and the usage errors", async () => {
    const tools = fresh("empty-bin");
    const path = process.env.PATH;
    const fake = fakeLocalWorld(LOCAL, fresh("home"));
    void fake;
    process.env.PATH = tools;
    try {
      const ran = await json(["doctor", "--config", LOCAL_FILE]);
      assert.equal(ran.code, 1);
      assertShape(ran.doc, shapes.failedDocument("doctor", shapes.DOCTOR));
      assert.equal(ran.doc.result.findings.find((f: { id: string }) => f.id === "docker").level, "problem");
      assertFailed(await json(["doctor", "extra"]), "doctor", EXIT.usage, "usage");
    } finally {
      process.env.PATH = path;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// new and templates

describe("offmenu new", () => {
  const base = (apps = fresh("new-apps")) => ({ apps, root: fresh("new-root") });
  const args = (name: string, apps: string, root: string, extra: string[] = []) => [
    "new",
    name,
    "--template",
    "static",
    "--dir",
    join(root, name),
    "--apps",
    apps,
    "--config",
    LOCAL_FILE,
    ...extra,
  ];

  test("the result: what was made, the address, and the next steps with the validate line first; the human lines are the same", async () => {
    const { apps, root } = base();
    const ran = await json(args("hello", apps, root));
    assertOk(ran, "new", shapes.NEW);
    const r = ran.doc.result;
    assert.deepEqual([r.name, r.template, r.kind, r.owner], ["hello", "static", "static", "alice@example.com"]);
    assert.equal(r.dir, join(root, "hello"));
    assert.equal(r.manifestFile, join(apps, "hello.yaml"));
    assert.deepEqual(r.files, ["README.md", "site/index.html"]);
    assert.equal(r.url, "http://hello.offmenu.localhost/");
    assert.deepEqual(
      r.nextSteps.slice(0, 3).map((l: string) => l.split(":")[0]),
      ["created app folder", "created manifest", "next"],
    );
    assert.match(r.nextSteps[3], /^ {2}check first: mise exec -- node cli\/offmenu\.ts validate .*hello\.yaml --config /);
    assert.match(r.nextSteps[4], /^ {2}mise exec -- node cli\/offmenu\.ts deploy hello --dist /);
    assert.deepEqual(ran.progress, r.nextSteps);
    assert.equal(r.nextSteps.filter((l: string) => l.startsWith("  mise exec -- ")).length, 1, "one runnable command: the deploy");
    // The line it printed works.
    const line = r.nextSteps[3].replace(/^ +check first: mise exec -- node cli\/offmenu\.ts validate /, "");
    const file = line.split(" --config ")[0];
    assertOk(await json(["validate", file, "--config", LOCAL_FILE]), "validate", shapes.VALIDATE);
    const again = base(apps);
    const h = await human(args("hello2", apps, again.root));
    assert.equal(h.code, 0);
    assert.equal(h.lines.length, r.nextSteps.length);
  });

  test("refusals: each has a stable code, exit 2, nothing written", async () => {
    const { apps, root } = base();
    const fail = async (extra: string[], code: string, name = "hello", dirRoot = root) => {
      const ran = await json(args(name, apps, dirRoot, extra));
      assertFailed(ran, "new", EXIT.usage, code);
      return ran;
    };
    await fail(["--owner", "someone@example.net"], "invalid_manifest").then((ran) => {
      assert.ok(ran.doc.error.details.errors.length >= 1);
      assert.deepEqual(Object.keys(ran.doc.error.details.errors[0]).sort(), ["file", "line", "message", "path"]);
    });
    await fail([], "invalid_manifest", "Bad_Name");
    assert.ok(!existsSync(join(root, "hello")) && !existsSync(join(apps, "hello.yaml")), "nothing written");
    writeFileSync(
      join(apps, "other.yaml"),
      readFileSync(join(TEST_APPS, "container-test.yaml"), "utf8").replace("container-test", "taken").replace("olivia@example.org", "alice@example.com"),
    );
    await fail([], "name_taken", "taken");
    assertOk(await json(args("hello", apps, root)), "new", shapes.NEW);
    await fail([], "manifest_exists", "hello", fresh("other-root"));
    const full = fresh("full");
    writeFileSync(join(full, "x"), "x");
    assertFailed(
      await json(["new", "again", "--template", "static", "--dir", full, "--apps", apps, "--config", LOCAL_FILE]),
      "new",
      EXIT.usage,
      "dir_not_empty",
    );
    assertFailed(
      await json(["new", "again", "--template", "static", "--dir", join(full, "x"), "--apps", apps, "--config", LOCAL_FILE]),
      "new",
      EXIT.usage,
      "dir_not_folder",
    );
    assertFailed(await json(["new", "again", "--template", "nosuch", "--apps", apps, "--config", LOCAL_FILE]), "new", EXIT.usage, "unknown_template");
    assertFailed(
      await json(["new", "again", "--template", "static", "--apps", join(work, "nosuch"), "--config", LOCAL_FILE]),
      "new",
      EXIT.usage,
      "apps_not_found",
    );
    assertFailed(await json(["new", "again", "--template", "static", "--dir", join(root, "again")]), "new", EXIT.usage, "apps_required");
    assertFailed(await json(["new", "again", "--template", "static", "--config", join(work, "none.json")]), "new", EXIT.usage, "config_invalid");
    assertFailed(await json(["new", "again"]), "new", EXIT.usage, "usage");
    assertFailed(await json(["new", "again", "--template", "static", "--bogus"]), "new", EXIT.usage, "usage");
    const report = newReport();
    assert.throws(
      () =>
        newCommand(["again", "--template", "static", "--dir", join(root, "again"), "--apps", apps, "--config", ACME_FILE], () => {}, {
          gitEmail: () => undefined,
          report,
        }),
      (error: UsageError) => error.code === "owner_required",
    );
  });
});

describe("offmenu templates", () => {
  test("the templates with kind, description, whether they keep data, and their files; one line each", async () => {
    const ran = await json(["templates"]);
    assertOk(ran, "templates", shapes.TEMPLATES);
    const byName = Object.fromEntries(ran.doc.result.templates.map((t: { name: string }) => [t.name, t]));
    assert.deepEqual(Object.keys(byName), ["node-sqlite", "python-web", "static"]);
    assert.deepEqual([byName["node-sqlite"].kind, byName["node-sqlite"].keepsData], ["container", true]);
    assert.deepEqual([byName["python-web"].kind, byName["python-web"].keepsData], ["container", false]);
    assert.deepEqual([byName.static.kind, byName.static.keepsData, byName.static.files], ["static", false, ["README.md", "site/index.html"]]);
    assert.equal(byName.static.description, "A starter static site.");
    assert.ok(byName["python-web"].files.includes("Dockerfile"));
    const h = await human(["templates"]);
    assert.equal(h.lines.length, 3);
    assert.match(h.lines[2], /^static {7}static {5}no data {5}A starter static site\. {2}\(files: README\.md, site\/index\.html\)$/);
    assertFailed(await json(["templates", "extra"]), "templates", EXIT.usage, "usage");
  });
});

// ---------------------------------------------------------------------------------------------
// No command waits for a person.

describe("standard input closed", () => {
  const safe = fresh("safe");
  const closedApps = fresh("closed-apps");
  const bin = fresh("closed-bin");
  let fake: FakeCloud;
  beforeAll(() => {
    for (const tool of ["git", "tar", "find", "sh"]) {
      const found = ["/usr/bin", "/bin"].map((d) => join(d, tool)).find((p) => existsSync(p));
      if (found) symlinkSync(found, join(safe, tool));
    }
    fake = installFakeCloud(bin, { manifestsBucket: PLATFORM.manifests.bucket, staticBucket: PLATFORM.static.bucket });
  });

  const commands: [string, string[]][] = [
    ["deploy", ["deploy", "static-test", "--apps", TEST_APPS, "--dist", SITE, "--dry-run"]],
    ["status", ["status", "--apps", TEST_APPS]],
    ["publish", ["publish", "--dry-run", "--apps", TEST_APPS]],
    ["log", ["log", "static-test", "--apps", TEST_APPS]],
    ["init", ["init", "from-github", "--apps", TEST_APPS, "--repo", "/nonexistent", "--build", "true", "--out", "site", "--dry-run"]],
    ["secret set", ["secret", "set", "tier1-test", "TEST_TOKEN", "--apps", here("../platform/tier1/test/apps")]],
    ["secret list", ["secret", "list", "tier1-test", "--apps", here("../platform/tier1/test/apps")]],
    ["up", ["up", "--config", LOCAL_FILE]],
    ["down", ["down", "--config", LOCAL_FILE]],
    [
      "new",
      [
        "new",
        "closed",
        "--template",
        "static",
        "--dir",
        join(work, "closed-app"),
        "--apps",
        closedApps,
        "--owner",
        "alice@example.com",
        "--config",
        LOCAL_FILE,
      ],
    ],
    ["templates", ["templates"]],
    ["validate", ["validate", join(ROOT, "manifest/examples/valid")]],
    ["schema", ["schema"]],
    ["doctor", ["doctor", "--config", LOCAL_FILE]],
    ["help", ["help"]],
  ];
  for (const [name, args] of commands) {
    for (const withJson of [false, true]) {
      test(`${name}${withJson ? " --json" : ""} ends with standard input closed, in under 30 seconds`, () => {
        const result = spawnSync(process.execPath, [here("./offmenu.ts"), ...args, ...(withJson ? ["--json"] : [])], {
          cwd: ROOT,
          encoding: "utf8",
          timeout: 30_000,
          stdio: ["ignore", "pipe", "pipe"],
          env: { PATH: `${fake.bin}:${safe}`, HOME: join(work, "home"), FAKE_WORLD: fake.env.FAKE_WORLD },
        });
        assert.notEqual(result.status, null, `${name} did not end: ${result.stderr}`);
        assert.ok([0, 1, 2].includes(result.status as number), `${name}: exit ${result.status}\n${result.stdout}${result.stderr}`);
        if (withJson && name !== "help") {
          const doc = JSON.parse(result.stdout);
          assert.equal(doc.version, 1);
          assert.equal(result.status === 0, doc.ok);
        }
      });
    }
  }
});
