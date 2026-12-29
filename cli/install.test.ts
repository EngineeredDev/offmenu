// Run: mise exec -- npx vitest run cli/install.test.ts
// `offmenu install` offline. The cloud profile runs the real
// deploy path against the recording fake gcloud, docker and kubectl of cli/testdata/fake-cloud.ts; the local profile's
// installation is stood in (its context and deploy are given to installCommand), as cli/test/local-install.sh runs the
// real one. Nothing leaves the laptop.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import type { PlatformConfig } from "../config/load.ts";
import { checkLogRecord } from "../infra/scripts/deploy-log.ts";
import type { RunOptions, RunResult } from "../infra/scripts/lib.ts";
import { checkRelease } from "../generator/generate.ts";
import { parseYaml } from "../manifest/validate.ts";
import type { Context, Values } from "./offmenu.ts";
import { deploy as realDeploy, main, publishFolder } from "./offmenu.ts";
import type { RecipeImage } from "./lib/deploy.ts";
import { UsageError } from "./lib/deploy.ts";
import { installCommand } from "./lib/install.ts";
import type { InstallDeps } from "./lib/install.ts";
import { document, EXIT, failureOf, newReport } from "./lib/json.ts";
import type { Report } from "./lib/json.ts";
import { installFakeCloud } from "./testdata/fake-cloud.ts";
import type { FakeCloud } from "./testdata/fake-cloud.ts";
import * as shapes from "./testdata/json-shapes.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CLOUD_FILE = here("../generator/platform.json");
const LOCAL_FILE = here("../examples/config/local.json");
const CLOUD = loadConfig({ path: CLOUD_FILE });
const LOCAL = loadConfig({ path: LOCAL_FILE });
const UPSTREAM = "docker.io/traefik/whoami@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44";
const OWNER = "pat.deployer@example.org";

const work = mkdtempSync(join(tmpdir(), "offmenu-install-"));
const saved = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  KUBECONFIG: process.env.KUBECONFIG,
  FAKE_WORLD: process.env.FAKE_WORLD,
  OFFMENU_CONFIG: process.env.OFFMENU_CONFIG,
};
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
  delete process.env.OFFMENU_CONFIG;
});
afterAll(() => {
  Object.assign(process.env, saved);
  for (const key of ["KUBECONFIG", "FAKE_WORLD", "OFFMENU_CONFIG"] as const) if (saved[key] === undefined) delete process.env[key];
  rmSync(work, { recursive: true, force: true });
});

function cloud(): FakeCloud {
  const fake = installFakeCloud(fresh("cloud"), { manifestsBucket: CLOUD.manifests.bucket, staticBucket: CLOUD.static.bucket });
  process.env.PATH = `${fake.bin}:${saved.PATH}`;
  process.env.FAKE_WORLD = fake.env.FAKE_WORLD;
  return fake;
}

/** A folder of recipes for in-process tests: copies of recipes/headers (image.smokeTest: false, the fake docker runs nothing) and of the Atlas fixture. */
function recipes({ smokeTest = false, amdOnly = false } = {}): string {
  const dir = fresh("recipes");
  cpSync(here("../recipes/headers"), join(dir, "headers"), { recursive: true });
  cpSync(here("../recipes/testdata/atlas"), join(dir, "atlas"), { recursive: true });
  const file = join(dir, "headers", "recipe.yaml");
  let text = readFileSync(file, "utf8");
  if (!smokeTest) text = text.replace("  platforms:\n", "  smokeTest: false\n  platforms:\n");
  if (amdOnly) text = text.replace("    - linux/arm64\n", "");
  writeFileSync(file, text);
  return dir;
}

interface Ran {
  code: number | null;
  lines: string[];
  report: Report;
  error?: UsageError | Error;
  /** The --json document of the run, as runJson would print it. */
  doc: ReturnType<typeof document>;
}

async function install(argv: string[], deps: Partial<InstallDeps> = {}): Promise<Ran> {
  const lines: string[] = [];
  const report = newReport();
  const log = (line: string) => {
    if (/^\s*warning: /.test(line)) report.warnings.push(line.trim().replace(/^warning: /, ""));
    lines.push(line);
  };
  const started = Date.now();
  const all: InstallDeps = {
    report,
    gitEmail: () => undefined,
    withContext: async () => {
      throw new Error("withContext was not expected");
    },
    deploy: async () => {
      throw new Error("deploy was not expected");
    },
    publish: async () => {
      throw new Error("publish was not expected");
    },
    ...deps,
  };
  try {
    const code = await installCommand(argv, log, all);
    return { code, lines, report, doc: document("install", code, report, started) };
  } catch (error) {
    const failed = failureOf(error);
    report.failure = failed.failure;
    if (failed.exitCode === EXIT.usage) report.result = {};
    return { code: null, lines, report, error, doc: document("install", failed.exitCode, report, started) };
  }
}
/** The words of the "run the same command again" line a run printed, after `mise exec -- node cli/offmenu.ts install`. */
function repeated(lines: string[]): string[] {
  const line = lines.find((l) => l.trimStart().startsWith("mise exec -- node cli/offmenu.ts install "));
  assert.ok(line, lines.join("\n"));
  const words: string[] = [];
  let word: string | null = null;
  const text = line.trim();
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      word = (word ?? "") + text.slice(i + 1, end);
      i = end;
    } else if (c === "\\") {
      word = (word ?? "") + text[i + 1];
      i += 1;
    } else if (c === " ") {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? "") + c;
  }
  if (word !== null) words.push(word);
  assert.deepEqual(words.slice(0, 6), ["mise", "exec", "--", "node", "cli/offmenu.ts", "install"]);
  return words.slice(6);
}
const codeOf = (ran: Ran) => (ran.error as UsageError | undefined)?.code;
const assertShape = (doc: unknown, spec: shapes.Spec) => assert.deepEqual(shapes.check(doc, spec), [], JSON.stringify(doc, null, 1).slice(0, 3000));

/** The cloud profile's own context and deploy: what cli/offmenu.ts passes. */
const cloudDeps = (): Partial<InstallDeps> => ({
  withContext: async (platform, use) =>
    use({
      platform,
      gcloud: async (args: string[], options: RunOptions = {}) =>
        (await import("../infra/scripts/lib.ts")).gcloudFor(platform)(args, { ...options, inherit: false }),
      cluster: { context: platform.cluster.context, kubeconfig: join(work, "kubeconfig") },
      report: newReport(),
      json: true,
    }),
  deploy: realDeploy,
  publish: publishFolder,
});

/** A stand-in local context: storage answers from `objects`, nothing else is run. */
function localContext(platform: PlatformConfig, objects: Record<string, string> = {}): Context {
  const gcloud = async (args: string[], options: RunOptions = {}): Promise<RunResult> => {
    const url = args.find((a) => a.startsWith("gs://"))?.split("#")[0] ?? "";
    const found = Object.hasOwn(objects, url);
    const answer: RunResult =
      args[1] === "objects" && args[2] === "describe"
        ? found
          ? { stdout: JSON.stringify({ generation: "7" }), stderr: "", code: 0 }
          : { stdout: "", stderr: "ERROR: not found: 404", code: 1 }
        : args[1] === "cat" && found
          ? { stdout: objects[url], stderr: "", code: 0 }
          : { stdout: "", stderr: `unexpected ${args.join(" ")}`, code: 1 };
    if (answer.code !== 0 && !options.allowFailure) throw new Error(answer.stderr);
    return answer;
  };
  return {
    platform,
    gcloud,
    cluster: { context: "kind-offmenu-local", kubeconfig: "/nonexistent" },
    local: { install: {} as never, storageBase: "http://127.0.0.1:1" },
    report: newReport(),
    json: false,
  };
}

/** The local profile's stand-ins: a context, the node's platform, and a deploy that records what it was given. */
function localDeps(objects: Record<string, string> = {}, nodePlatform = "linux/arm64") {
  const calls: { app: string; values: Values; recipe: RecipeImage; apps: string[] }[] = [];
  const published: string[] = [];
  const deps: Partial<InstallDeps> = {
    publish: async (values) => {
      published.push(values.apps);
      return published.length > 1;
    },
    withContext: async (platform, use) => use(localContext(platform, objects)),
    nodePlatform: async () => nodePlatform,
    deploy: async (app, values, ctx, _log, recipe) => {
      calls.push({ app, values, recipe, apps: readdirSync(values.apps).sort() });
      const image = `registry.offmenu.localhost/offmenu/${app}@sha256:${"7".repeat(64)}`;
      ctx.report.result = {
        app,
        profile: "local",
        type: "container",
        kind: "web",
        mode: "image",
        dryRun: values["dry-run"] === true,
        digest: image.split("@")[1],
        image,
        sourceRevision: null,
        sourceDirty: null,
        newRelease: true,
        publish: "uploaded",
        rollout: { waited: true, ok: true, seconds: 1, runningImages: [] },
        url: `http://${app}.offmenu.localhost/`,
        deployedAt: "2026-12-02T10:00:00.000Z",
      };
      return 0;
    },
  };
  return { deps, calls, published };
}

const localApps = () => {
  const apps = fresh("apps");
  for (const name of ["notes", "portal", "site"]) cpSync(here(`../examples/quickstart/apps/${name}.yaml`), join(apps, `${name}.yaml`));
  return apps;
};

// ---------------------------------------------------------------------------------------------

describe("the local profile", () => {
  test("one command writes the manifest and deploys the recipe's image; a second run is already_installed and writes nothing", async () => {
    const apps = localApps();
    const dir = recipes({ smokeTest: true });
    const { deps, calls } = localDeps();
    const first = await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps], { ...deps, recipesDir: dir });
    assert.equal(first.code, 0, first.error?.message);
    const file = join(apps, "headers.yaml");
    const text = readFileSync(file, "utf8");
    assert.equal(text.split("\n")[0], "# offmenu install headers (recipe version 1): offmenu install headers --name headers --owner alice@example.com");
    const manifest = parseYaml(text) as Record<string, any>;
    assert.deepEqual(
      [manifest.name, manifest.owner, manifest.tier, manifest.port, manifest.env],
      ["headers", "alice@example.com", 0, 8080, { WHOAMI_PORT_NUMBER: "8080" }],
    );
    assert.deepEqual(manifest.access, { users: ["alice@example.com"] });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].recipe, {
      recipe: "headers",
      version: 1,
      repository: "docker.io/traefik/whoami",
      digest: UPSTREAM.split("@")[1],
      platforms: ["linux/amd64", "linux/arm64"],
      allowPaths: [],
      sizeLimitBytes: 1024 * 1024 * 1024,
      smokeTest: true,
    });
    assert.equal(calls[0].values.timeout, "300");
    assert.equal(calls[0].values.apps, apps);
    assertShape(first.doc, shapes.okDocument("install", shapes.INSTALL));
    const r = first.doc.result as Record<string, any>;
    assert.deepEqual([r.stage, r.manifestWritten, r.upstream.platform, r.url], ["deployed", true, "linux/arm64", "http://headers.offmenu.localhost/"]);
    assert.match(r.image, /^registry\.offmenu\.localhost\/offmenu\/headers@sha256:/);

    const release = JSON.stringify({
      image: `registry.offmenu.localhost/offmenu/headers@sha256:${"7".repeat(64)}`,
      meta: {
        deployedAt: "2026-12-02T10:00:00.000Z",
        deployer: "local@offmenu.localhost",
        source: { kind: "recipe", recipe: "headers", version: 1, upstream: UPSTREAM, platform: "linux/arm64", tag: "r1-c4717a8d1f01" },
        tool: "offmenu-cli/1",
        previousImage: null,
      },
    });
    const again = localDeps({ [`gs://${LOCAL.manifests.bucket}/releases/headers.json`]: release });
    const second = await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps], { ...again.deps, recipesDir: dir });
    assert.equal(second.code, 0, second.error?.message);
    assert.equal(again.calls.length, 0, "nothing deployed");
    assert.equal(readFileSync(file, "utf8"), text, "the manifest is as it was");
    assert.deepEqual([(second.doc.result as any).stage, (second.doc.result as any).manifestWritten], ["already_installed", false]);
    assert.ok(second.lines.some((l) => l.startsWith("already installed: the release of headers names recipe headers version 1")));
  });

  test("a release of another recipe version or upstream image is no reason to stop: the deploy runs (and decides itself whether the image is new)", async () => {
    const apps = localApps();
    const dir = recipes();
    const first = localDeps();
    assert.equal((await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps], { ...first.deps, recipesDir: dir })).code, 0);
    const old = JSON.stringify({
      image: `registry.offmenu.localhost/offmenu/headers@sha256:${"7".repeat(64)}`,
      meta: {
        deployedAt: "2026-12-02T10:00:00.000Z",
        deployer: "local@offmenu.localhost",
        source: {
          kind: "recipe",
          recipe: "headers",
          version: 0 + 1,
          upstream: UPSTREAM.replace(/c4717a/, "000000"),
          platform: "linux/arm64",
          tag: "r1-000000",
        },
        tool: "offmenu-cli/1",
        previousImage: null,
      },
    });
    const again = localDeps({ [`gs://${LOCAL.manifests.bucket}/releases/headers.json`]: old });
    assert.equal((await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps], { ...again.deps, recipesDir: dir })).code, 0);
    assert.equal(again.calls.length, 1);
  });

  test("tier 1 is refused before anything runs, with one line; so is a cluster platform the recipe does not list", async () => {
    const apps = localApps();
    const dir = recipes();
    const ran = await install(
      [
        "atlas",
        "--name",
        "atlas",
        "--config",
        LOCAL_FILE,
        "--apps",
        apps,
        "--group",
        "team-a",
        "--param",
        "tenantHost=tenant.example.com",
        "--param",
        "bootstrapServerUrl=https://b.example.com",
      ],
      { recipesDir: dir },
    );
    assert.equal(codeOf(ran), "recipe_unsupported");
    assert.match(
      ran.error!.message,
      /\/atlas\/manifest\.yaml: tier: 1 needs Secret Manager; the local profile has none\. Install it in a real installation\.$/,
    );
    assert.ok(!existsSync(join(apps, "atlas.yaml")));

    const amd = recipes({ amdOnly: true });
    const { deps, calls } = localDeps({}, "linux/arm64");
    const arm = await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps], { ...deps, recipesDir: amd });
    assert.equal(codeOf(arm), "recipe_unsupported");
    assert.match(arm.error!.message, /image\.platforms: lists linux\/amd64, and this cluster runs linux\/arm64\. Install does not emulate another platform/);
    assert.ok(!existsSync(join(apps, "headers.yaml")), "nothing written");
    assert.equal(calls.length, 0);
  });

  test("--dry-run writes nothing: the deploy's dry run reads a copy of the folder that holds the manifest, removed afterwards", async () => {
    const apps = localApps();
    const { deps, calls } = localDeps();
    const ran = await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps, "--dry-run"], { ...deps, recipesDir: recipes() });
    assert.equal(ran.code, 0, ran.error?.message);
    assert.ok(!existsSync(join(apps, "headers.yaml")));
    assert.equal(calls[0].values["dry-run"], true);
    assert.notEqual(calls[0].values.apps, apps);
    assert.deepEqual(calls[0].apps, ["headers.yaml", "notes.yaml", "portal.yaml", "site.yaml"]);
    assert.ok(!existsSync(calls[0].values.apps), "the copy is removed");
    assert.equal((ran.doc.result as any).stage, "dry_run");
  });

  test("the folder's file: another app's is name_taken; a changed recipe-owned field is manifest_differs; --upgrade keeps the installer's fields", async () => {
    const apps = localApps();
    const dir = recipes();
    const notes = await install(["headers", "--name", "notes", "--config", LOCAL_FILE, "--apps", apps], { recipesDir: dir });
    assert.equal(codeOf(notes), "name_taken");
    assert.equal(
      notes.error!.message,
      `${join(apps, "notes.yaml")}: name: notes is another app, not one installed from recipe headers. Choose another --name.`,
    );

    const first = localDeps();
    assert.equal((await install(["headers", "--name", "hdrs", "--config", LOCAL_FILE, "--apps", apps], { ...first.deps, recipesDir: dir })).code, 0);
    const file = join(apps, "hdrs.yaml");
    const edited = readFileSync(file, "utf8")
      .replace("resources: small", "resources: medium")
      .replace(/^description: .*$/m, "description: My own words.")
      .replace("    - alice@example.com", "    - alice@example.com\n    - bob@example.com");
    writeFileSync(file, edited);
    const differs = await install(["headers", "--name", "hdrs", "--config", LOCAL_FILE, "--apps", apps], { ...localDeps().deps, recipesDir: dir });
    assert.equal(codeOf(differs), "manifest_differs");
    assert.match(
      differs.error!.message,
      /hdrs\.yaml: resources: differs from what recipe headers version 1 renders with these options\. Run the same command with --upgrade/,
    );
    assert.equal(readFileSync(file, "utf8"), edited, "nothing written");

    const upgrade = localDeps();
    const up = await install(["headers", "--name", "hdrs", "--config", LOCAL_FILE, "--apps", apps, "--upgrade"], { ...upgrade.deps, recipesDir: dir });
    assert.equal(up.code, 0, up.error?.message);
    const after = parseYaml(readFileSync(file, "utf8")) as Record<string, any>;
    assert.equal(after.resources, "small", "the recipe's field is back");
    assert.equal(after.description, "My own words.");
    assert.deepEqual(after.access, { users: ["alice@example.com", "bob@example.com"] });
    assert.equal(upgrade.calls.length, 1);

    // A file another recipe wrote is not this recipe's either.
    writeFileSync(
      join(apps, "other.yaml"),
      readFileSync(file, "utf8")
        .replace("offmenu install headers (recipe", "offmenu install grafana (recipe")
        .replace(/^name: hdrs$/m, "name: other"),
    );
    const other = await install(["headers", "--name", "other", "--config", LOCAL_FILE, "--apps", apps], { recipesDir: dir });
    assert.equal(codeOf(other), "name_taken");
  });

  test("refusals before anything is written: a path or a URL for the recipe, a bad parameter, no --group, a bad name, an option that is not one", async () => {
    const apps = localApps();
    const dir = recipes();
    const cases: [string[], string][] = [
      [["./recipes/headers", "--name", "x1"], "unknown_recipe"],
      [["https://example.com/r", "--name", "x1"], "unknown_recipe"],
      [["../headers", "--name", "x1"], "unknown_recipe"],
      [["testdata", "--name", "x1"], "unknown_recipe"],
      [["headers", "--name", "x1", "--param", "nope=1"], "param_invalid"],
      [["headers", "--name", "x1", "--param", "broken"], "param_invalid"],
      [["headers", "--name", "Bad_Name"], "usage"],
      [["headers", "--name", "whoami"], "invalid_manifest"],
      [["headers", "--name", "x1", "--frobnicate"], "usage"],
      [["headers"], "usage"],
      [["headers", "--name", "x1", "--description", "two\nlines"], "usage"],
    ];
    for (const [argv, code] of cases) {
      const ran = await install([...argv, "--config", LOCAL_FILE, "--apps", apps], { recipesDir: dir });
      assert.equal(codeOf(ran) ?? "usage", code, `${argv.join(" ")}: ${ran.error?.message}`);
      assertShape(ran.doc, shapes.failedDocument("install", null));
    }
    assert.deepEqual(readdirSync(apps).sort(), ["notes.yaml", "portal.yaml", "site.yaml"]);
  });
});

describe("the cloud profile (the real deploy path, fake gcloud, docker and kubectl)", () => {
  test("the first run writes the manifest and stops at the pull request; after the commit the same command deploys; a third run changes nothing", async () => {
    const fake = cloud();
    const apps = fresh("apps");
    cpSync(here("./testdata/apps/container-test.yaml"), join(apps, "container-test.yaml"));
    const dir = recipes();
    const argv = ["headers", "--name", "hdrs", "--apps", apps, "--owner", OWNER];
    const first = await install(argv, { ...cloudDeps(), recipesDir: dir });
    assert.equal(first.code, 0, first.error?.message);
    assertShape(first.doc, shapes.okDocument("install", shapes.INSTALL));
    const r1 = first.doc.result as Record<string, any>;
    assert.deepEqual([r1.stage, r1.manifestWritten, r1.deploy, r1.image, r1.upstream.platform], ["pull_request", true, null, null, "linux/amd64"]);
    assert.ok(r1.nextSteps.some((l: string) => l.includes("open a pull request")));
    const printed = repeated(r1.nextSteps);
    assert.deepEqual(printed, ["headers", "--name", "hdrs", "--owner", OWNER, "--apps", apps, "--allow-uncommitted"]);
    assert.deepEqual(fake.calls(), [], "the first run runs no gcloud, docker or kubectl");
    const text = readFileSync(join(apps, "hdrs.yaml"), "utf8");
    assert.ok(text.startsWith(`# offmenu install headers (recipe version 1): offmenu install headers --name hdrs --owner ${OWNER}\n`));

    fake.edit((w) => {
      w.podDigest = { hdrs: w.pushDigest };
    });
    // The command the first run printed, word for word.
    const second = await install(printed, { ...cloudDeps(), recipesDir: dir });
    assert.equal(second.code, 0, second.error?.message ?? second.lines.join("\n"));
    assertShape(second.doc, shapes.okDocument("install", shapes.INSTALL));
    const r2 = second.doc.result as Record<string, any>;
    const digest = fake.read().pushDigest;
    assert.deepEqual([r2.stage, r2.manifestWritten, r2.image], ["deployed", false, `${CLOUD.registry}/hdrs@${digest}`]);
    assert.deepEqual([r2.deploy.mode, r2.deploy.newRelease, r2.deploy.publish, r2.deploy.rollout.ok], ["image", true, "uploaded", true]);
    const calls = fake.calls();
    const docker = calls.filter((c) => c.startsWith("docker "));
    assert.ok(docker.includes(`docker pull --quiet --platform linux/amd64 ${UPSTREAM}`), docker.join("\n"));
    assert.ok(!docker.some((c) => / pull .*whoami:/.test(c)), "never pulled by tag");
    assert.ok(
      docker.some((c) => c === `docker tag sha256:${"a".repeat(64)} ${CLOUD.registry}/hdrs:r1-c4717a8d1f01`),
      "the pulled image, by its id",
    );
    assert.ok(
      docker.some((c) => c === `docker push ${CLOUD.registry}/hdrs:r1-c4717a8d1f01`),
      "a classic store pushes without --platform",
    );
    assert.equal(docker.filter((c) => / pull /.test(c)).length, 1, "pulled once: what is pushed is what was checked");
    const world = fake.read();
    const record = JSON.parse(world.objects[`gs://${CLOUD.manifests.bucket}/releases/hdrs.json`].content);
    checkRelease("hdrs", record, CLOUD);
    assert.deepEqual(record.meta?.source, {
      kind: "recipe",
      recipe: "headers",
      version: 1,
      upstream: UPSTREAM,
      platform: "linux/amd64",
      tag: "r1-c4717a8d1f01",
    });
    const logKey = Object.keys(world.objects).find((k) => k.startsWith(`gs://${CLOUD.deployLog.bucket}/hdrs/`))!;
    const logged = checkLogRecord(JSON.parse(world.objects[logKey].content));
    assert.deepEqual([logged.source, logged.revision, logged.digest, logged.kind], ["recipe", UPSTREAM.split("sha256:")[1], digest, "container"]);

    const before = fake.calls().length;
    const third = await install([...argv, "--allow-uncommitted"], { ...cloudDeps(), recipesDir: dir });
    assert.equal(third.code, 0, third.error?.message);
    assert.equal((third.doc.result as any).stage, "already_installed");
    const later = fake.calls().slice(before);
    assert.ok(!later.some((c) => c.startsWith("docker ") || / storage (cp|rsync) /.test(c)), later.join("\n"));
    assert.equal(readFileSync(join(apps, "hdrs.yaml"), "utf8"), text);

    // offmenu log and status read the recipe's records as a laptop app's.
    const logged2: string[] = [];
    // (The fake store's creation time is a fixed day, so the record's time is flagged; its source is not.)
    await main(["log", "hdrs", "--apps", apps], (l) => logged2.push(l));
    assert.ok(
      logged2.some((l) => / recipe +you$/.test(l)),
      logged2.join("\n"),
    );
    assert.ok(!logged2.some((l) => /WARNING: source/.test(l)), logged2.join("\n"));
    const status: string[] = [];
    await main(["status", "hdrs", "--apps", apps], (l) => status.push(l));
    assert.ok(
      status.includes("             upstream docker.io/traefik/whoami@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44 (linux/amd64)"),
      status.join("\n"),
    );
    assert.ok(status.some((l) => /; recipe headers version 1, tag r1-c4717a8d1f01$/.test(l)));
  });

  test("the cloud profile needs --apps; a dry run writes nothing", async () => {
    cloud();
    const noApps = await install(["headers", "--name", "hdrs", "--owner", OWNER], { recipesDir: recipes() });
    assert.equal(codeOf(noApps), "apps_required");
    const apps = fresh("apps");
    const dry = await install(["headers", "--name", "hdrs", "--owner", OWNER, "--apps", apps, "--dry-run"], { recipesDir: recipes() });
    assert.equal(dry.code, 0);
    assert.equal((dry.doc.result as any).stage, "dry_run");
    assert.deepEqual(readdirSync(apps), []);
  });

  test("tier 1: no secret entry yet, then the values you provide (names only, nothing generated), then the generated ones: never in an argument, the output or a file", async () => {
    const fake = cloud();
    const apps = fresh("apps");
    const dir = recipes();
    const argv = [
      "atlas",
      "--name",
      "atlas",
      "--apps",
      apps,
      "--owner",
      OWNER,
      "--group",
      "atlas-users",
      "--param",
      "tenantHost=tenant.example.com",
      "--param",
      "bootstrapServerUrl=https://bootstrap.example.com",
    ];
    const first = await install(argv, { recipesDir: dir });
    assert.equal(first.code, 0, first.error?.message);
    assert.ok(first.lines.some((l) => l.includes("after an administrator's Terraform step for its secrets and bucket")));
    assert.ok(first.lines.includes("  secret AWS_ACCESS_KEY_ID: you provide it with offmenu secret set; that run prints the command"));
    const deployed: string[] = [];
    const stand = {
      withContext: async (platform: PlatformConfig, use: (ctx: Context) => Promise<number>) => use({ ...localContext(platform), local: undefined }),
      deploy: async (app: string) => {
        deployed.push(app);
        return 0;
      },
      recipesDir: dir,
    };
    const ids = ["ENCRYPTION_KEY", "SERVER_SESSION_SECRET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"].map((n) => `offmenu-atlas-${n}`);
    const noEntries = await install([...argv, "--allow-uncommitted"], stand);
    assert.equal(codeOf(noEntries), "secrets_not_provisioned");
    assert.match(noEntries.error!.message, /do not exist yet: an administrator's Terraform step comes first/);

    fake.edit((w) => {
      w.secrets = Object.fromEntries(ids.map((id) => [id, []]));
    });
    const person = await install([...argv, "--allow-uncommitted"], stand);
    assert.equal(codeOf(person), "secrets_missing");
    assert.deepEqual((person.error as UsageError).details, { missing: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] });
    assert.ok(
      person.error!.message.includes(
        `  <value> | mise exec -- node cli/offmenu.ts secret set atlas AWS_ACCESS_KEY_ID --apps ${apps}    # The access ID of an HMAC key`,
      ),
    );
    assert.ok(!fake.calls().some((c) => c.includes("versions add")), "nothing generated while a value you provide is missing");
    assert.deepEqual(deployed, []);

    fake.edit((w) => {
      for (const id of ids.slice(2))
        (w.secrets as Record<string, unknown>)[id] = [{ name: `projects/1/secrets/${id}/versions/1`, state: "ENABLED", createTime: "2026-12-01T10:00:00Z" }];
    });
    const bytes = Buffer.from("0123456789abcdef0123456789abcdef");
    const value = bytes.toString("hex");
    const ran = await install([...argv, "--allow-uncommitted"], { ...stand, randomBytes: () => Buffer.from(bytes) });
    assert.equal(ran.code, 0, ran.error?.message);
    assert.deepEqual((ran.doc.result as any).secrets, [
      { name: "ENCRYPTION_KEY", from: "generate", state: "generated" },
      { name: "SERVER_SESSION_SECRET", from: "generate", state: "generated" },
      { name: "AWS_ACCESS_KEY_ID", from: "person", state: "set" },
      { name: "AWS_SECRET_ACCESS_KEY", from: "person", state: "set" },
    ]);
    assert.ok(fake.calls().includes(`gcloud secrets versions add offmenu-atlas-ENCRYPTION_KEY --project=${CLOUD.gcp!.project} --data-file=- --quiet`));
    const everywhere = [
      fake.calls().join("\n"),
      ran.lines.join("\n"),
      JSON.stringify(ran.doc),
      ...readdirSync(apps).map((f) => readFileSync(join(apps, f), "utf8")),
      readFileSync(fake.env.FAKE_WORLD, "utf8"),
    ];
    for (const text of everywhere) assert.ok(!text.includes(value) && !text.includes(bytes.toString("base64")), "the generated value is nowhere");
    assert.deepEqual(deployed, ["atlas"]);
    // The fake gcloud recorded what reached its standard input (length and hash only): the generated value, there alone.
    const hash = createHash("sha256").update(value).digest("hex");
    assert.deepEqual(fake.read().secretInputs, [
      { id: "offmenu-atlas-ENCRYPTION_KEY", bytes: 64, sha256: hash },
      { id: "offmenu-atlas-SERVER_SESSION_SECRET", bytes: 64, sha256: hash },
    ]);

    // A second run never rotates a secret: every one has a version now.
    const again = await install([...argv, "--allow-uncommitted"], { ...stand, randomBytes: () => assert.fail("no value is made") });
    assert.equal(again.code, 0, again.error?.message);
    assert.ok((again.doc.result as any).secrets.every((s: { state: string }) => s.state === "set"));
  });
});

describe("--list and --help <recipe>", () => {
  test("the recipes, one line each; one recipe's parameters, secrets and needs (the Atlas fixture through a test folder)", async () => {
    const dir = recipes();
    const list = await install(["--list", "--config", LOCAL_FILE], { recipesDir: dir });
    assert.equal(list.code, 0);
    assertShape(list.doc, shapes.okDocument("install", shapes.INSTALL_LIST));
    assert.deepEqual(
      (list.doc.result as any).recipes.map((r: { name: string }) => r.name),
      ["atlas", "headers"],
    );
    assert.ok(
      list.lines.some((l) => /^atlas +Atlas: .*tier 1.*, cloud only\)$/.test(l)),
      list.lines.join("\n"),
    );
    const help = await install(["--help", "atlas", "--config", CLOUD_FILE], { recipesDir: dir });
    assert.equal(help.code, 0, help.error?.message);
    assertShape(help.doc, shapes.okDocument("install", shapes.INSTALL_HELP));
    assert.ok(help.lines.includes("  --param tenantHost=<host> (required): The Twingate tenant's host name, which header mode names in its settings."));
    assert.ok(help.lines.includes("  secret ENCRYPTION_KEY: generated by install: Encrypts Atlas's stored tokens; a new database has nothing to decrypt."));
    const usage = await install(["--help"], {});
    assert.equal(codeOf(usage) ?? "usage", "usage");
    const unknown = await install(["--help", "nosuch"], {});
    assert.equal(codeOf(unknown), "unknown_recipe");
  });
});

describe("docker push --platform, where the engine keeps the pulled index", () => {
  test("containerd's image store: --platform on the push (Docker 28 or later, else a clear error); the classic store and a build: a plain push", async () => {
    const { push } = await import("./lib/docker.ts");
    const session = (driver: string, client: string) => {
      const calls: string[][] = [];
      const docker = async (args: string[]): Promise<RunResult> => {
        calls.push(args);
        if (args[0] === "info") return { stdout: driver, stderr: "", code: 0 };
        if (args[0] === "version") return { stdout: `${client}\n`, stderr: "", code: 0 };
        return { stdout: `r1: digest: sha256:${"e".repeat(64)} size: 1\n`, stderr: "", code: 0 };
      };
      return { calls, s: { host: "", env: {}, docker, login: async () => {}, close: () => {} } };
    };
    const containerd = '[["driver-type","io.containerd.snapshotter.v1"]]';
    const a = session(containerd, "29.0.1");
    assert.equal(await push(a.s, "reg/app:r1", { platform: "linux/arm64" }), `sha256:${"e".repeat(64)}`);
    assert.deepEqual(a.calls.at(-1), ["push", "--platform", "linux/arm64", "reg/app:r1"]);
    const old = session(containerd, "27.4.0");
    await assert.rejects(push(old.s, "reg/app:r1", { platform: "linux/arm64" }), /needs a Docker client of version 28 or later/);
    assert.ok(!old.calls.some((c) => c[0] === "push"), "nothing pushed");
    const classic = session('[["Backing Filesystem","extfs"]]', "27.4.0");
    await push(classic.s, "reg/app:r1", { platform: "linux/amd64" });
    assert.deepEqual(classic.calls.at(-1), ["push", "reg/app:r1"]);
    const built = session(containerd, "29.0.1");
    await push(built.s, "reg/app:abc");
    assert.deepEqual(built.calls, [["push", "reg/app:abc"]], "a deploy that built its image asks nothing and pushes as before");
  });
});

describe("hostile input and partial failures", () => {
  test("a link where the manifest goes, dangling or not: refused (manifest_not_file) and nothing written outside the folder, --upgrade too", async () => {
    const apps = localApps();
    const dir = recipes();
    const elsewhere = fresh("elsewhere");
    symlinkSync(join(elsewhere, "planted.txt"), join(apps, "hdr.yaml"));
    const dangling = await install(["headers", "--name", "hdr", "--config", LOCAL_FILE, "--apps", apps], { ...localDeps().deps, recipesDir: dir });
    assert.equal(codeOf(dangling), "manifest_not_file", dangling.error?.message);
    assert.ok(!existsSync(join(elsewhere, "planted.txt")), "nothing created outside the folder");
    rmSync(join(apps, "hdr.yaml"));
    writeFileSync(join(elsewhere, "kept.yaml"), "keep\n");
    symlinkSync(join(elsewhere, "kept.yaml"), join(apps, "hdr.yaml"));
    for (const extra of [[], ["--upgrade"]]) {
      const linked = await install(["headers", "--name", "hdr", "--config", LOCAL_FILE, "--apps", apps, ...extra], { ...localDeps().deps, recipesDir: dir });
      assert.equal(codeOf(linked), "manifest_not_file", linked.error?.message);
      assert.equal(readFileSync(join(elsewhere, "kept.yaml"), "utf8"), "keep\n");
    }
    rmSync(join(apps, "hdr.yaml"));
    mkdirSync(join(apps, "hdr.yaml"));
    assert.equal(codeOf(await install(["headers", "--name", "hdr", "--config", LOCAL_FILE, "--apps", apps], { recipesDir: dir })), "manifest_not_file");
  });

  test("the file already in the folder is validated before anything is read back from it: another name in it is refused, no secret of another app is touched", async () => {
    const fake = cloud();
    const apps = fresh("apps");
    const dir = recipes();
    const argv = [
      "atlas",
      "--name",
      "atlas",
      "--apps",
      apps,
      "--owner",
      OWNER,
      "--group",
      "atlas-users",
      "--param",
      "tenantHost=tenant.example.com",
      "--param",
      "bootstrapServerUrl=https://bootstrap.example.com",
    ];
    assert.equal((await install(argv, { recipesDir: dir })).code, 0);
    fake.edit((w) => {
      w.secrets = Object.fromEntries(
        ["atlas", "victim"].flatMap((app) =>
          ["ENCRYPTION_KEY", "SERVER_SESSION_SECRET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"].map((n) => [`offmenu-${app}-${n}`, []]),
        ),
      );
    });
    const file = join(apps, "atlas.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^name: atlas$/m, "name: victim"));
    const ran = await install([...argv, "--allow-uncommitted"], {
      recipesDir: dir,
      withContext: async (platform, use) => use({ ...localContext(platform), local: undefined }),
      deploy: async () => 0,
    });
    assert.equal(codeOf(ran), "invalid_manifest");
    assert.match(ran.error!.message, /atlas\.yaml: name: the file must be named victim\.yaml \(got atlas\.yaml\)/);
    assert.ok(!fake.calls().some((c) => c.includes("victim")), fake.calls().join("\n"));
  });

  test("the printed next command is the whole command: run word for word after the merge it reaches the next step, with every value", async () => {
    const fake = cloud();
    const apps = fresh("apps");
    const dir = recipes();
    const first = await install(
      [
        "atlas",
        "--name",
        "atlas",
        "--apps",
        apps,
        "--owner",
        OWNER,
        "--description",
        "Atlas, for the team's screenshots",
        "--group",
        "atlas-users",
        "--param",
        "tenantHost=tenant.example.com",
        "--param",
        "bootstrapServerUrl=https://bootstrap.example.com",
        "--param",
        "enrollmentTeamAccountId=7",
      ],
      { recipesDir: dir },
    );
    assert.equal(first.code, 0, first.error?.message);
    const printed = repeated((first.doc.result as Record<string, any>).nextSteps);
    assert.deepEqual(printed, [
      "atlas",
      "--name",
      "atlas",
      "--owner",
      OWNER,
      "--description=Atlas, for the team's screenshots",
      "--group",
      "atlas-users",
      "--param",
      "bootstrapServerUrl=https://bootstrap.example.com",
      "--param",
      "enrollmentTeamAccountId=7",
      "--param",
      "tenantHost=tenant.example.com",
      "--apps",
      apps,
      "--allow-uncommitted",
    ]);
    const again = await install(printed, {
      recipesDir: dir,
      withContext: async (platform, use) => use({ ...localContext(platform), local: undefined }),
      deploy: async () => 0,
    });
    assert.equal(codeOf(again), "secrets_not_provisioned", "past the manifest: the same rendering, so the next step is the secrets");
    void fake;
  });

  test("U+2028 in --description is a refusal (exit 2), never a crash; an installer key such as __proto__ or toString is a refusal too", async () => {
    const apps = localApps();
    for (const argv of [
      ["--description", "a b"],
      ["--description", "a b"],
      ["--param", "__proto__=x"],
      ["--param", "toString=x"],
      ["--param", "constructor=x"],
    ]) {
      const ran = await install(["headers", "--name", "x1", "--config", LOCAL_FILE, "--apps", apps, ...argv], { recipesDir: recipes() });
      assert.equal(ran.doc.error?.code === undefined, false);
      assert.ok(ran.error instanceof UsageError, `${argv.join(" ")}: ${ran.error}`);
      assert.ok(["usage", "param_invalid"].includes(codeOf(ran) ?? "usage"), `${argv.join(" ")}: ${codeOf(ran)}`);
    }
    assert.deepEqual(readdirSync(apps).sort(), ["notes.yaml", "portal.yaml", "site.yaml"]);
  });

  test("already installed and a hand edit of the installer's fields (access): the re-run publishes the folder; with no edit it says the folder is live", async () => {
    const apps = localApps();
    const dir = recipes();
    assert.equal((await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps], { ...localDeps().deps, recipesDir: dir })).code, 0);
    const release = JSON.stringify({
      image: `registry.offmenu.localhost/offmenu/headers@sha256:${"7".repeat(64)}`,
      meta: {
        deployedAt: "2026-12-02T10:00:00.000Z",
        deployer: "local@offmenu.localhost",
        source: { kind: "recipe", recipe: "headers", version: 1, upstream: UPSTREAM, platform: "linux/arm64", tag: "r1-c4717a8d1f01" },
        tool: "offmenu-cli/1",
        previousImage: null,
      },
    });
    const file = join(apps, "headers.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace("    - alice@example.com\n", "    - alice@example.com\n    - bob@example.com\n"));
    const published: string[] = [];
    const deps = (uploads: boolean): Partial<InstallDeps> => ({
      ...localDeps({ [`gs://${LOCAL.manifests.bucket}/releases/headers.json`]: release }).deps,
      publish: async (values) => {
        published.push(values.apps);
        return uploads;
      },
      recipesDir: dir,
    });
    const edited = await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps], deps(true));
    assert.equal(edited.code, 0, edited.error?.message);
    assert.deepEqual([(edited.doc.result as any).stage, (edited.doc.result as any).publish], ["already_installed", "uploaded"]);
    assert.deepEqual(published, [apps]);
    assert.ok(edited.lines.includes("published the manifest folder: it differed from what was published"));
    const same = await install(["headers", "--name", "headers", "--config", LOCAL_FILE, "--apps", apps], deps(false));
    assert.equal((same.doc.result as any).publish, "unchanged");
    assert.ok(same.lines.includes("the published state already matches the manifest folder"));
  });
});

describe("rewrites of an existing manifest", () => {
  test("a --description that starts with - is printed as --description=<text>, and the printed line runs", async () => {
    const fake = cloud();
    const apps = fresh("apps");
    const dir = recipes();
    const first = await install(["headers", "--name", "hdrs", "--apps", apps, "--owner", OWNER, "--description=-x leads with a dash"], { recipesDir: dir });
    assert.equal(first.code, 0, first.error?.message);
    const printed = repeated((first.doc.result as Record<string, any>).nextSteps);
    assert.ok(printed.includes("--description=-x leads with a dash"), printed.join(" "));
    assert.ok(readFileSync(join(apps, "hdrs.yaml"), "utf8").split("\n")[0].includes("'--description=-x leads with a dash'"));
    fake.edit((w) => {
      w.podDigest = { hdrs: w.pushDigest };
    });
    const again = await install(printed, { ...cloudDeps(), recipesDir: dir });
    assert.equal(again.code, 0, again.error?.message);
    assert.equal((again.doc.result as any).stage, "deployed", "the same rendering: the manifest matched and the run deployed");
  });

  test("a hard link where the manifest goes is refused at plan time; a hard link or a FIFO swapped in before the write is refused at write time, and nothing is written", async () => {
    const { writeManifest } = await import("./lib/install.ts");
    const apps = localApps();
    const dir = recipes();
    assert.equal((await install(["headers", "--name", "hdr", "--config", LOCAL_FILE, "--apps", apps], { ...localDeps().deps, recipesDir: dir })).code, 0);
    const file = join(apps, "hdr.yaml");
    const text = readFileSync(file, "utf8");
    const elsewhere = join(fresh("elsewhere"), "other.yaml");
    linkSync(file, elsewhere);
    const planned = await install(["headers", "--name", "hdr", "--config", LOCAL_FILE, "--apps", apps, "--upgrade"], { ...localDeps().deps, recipesDir: dir });
    assert.equal(codeOf(planned), "manifest_not_file");
    assert.match(planned.error!.message, /hdr\.yaml: is a file with another hard link\./);
    // Swapped in between the plan and the write: the open file is checked before anything is written.
    assert.throws(() => writeManifest({ file, label: "hdr.yaml", text: "changed\n", exists: true }), /hdr\.yaml: is a file with another hard link\./);
    assert.equal(readFileSync(elsewhere, "utf8"), text, "the other name's content is untouched");
    rmSync(file);
    rmSync(elsewhere);
    execFileSync("mkfifo", [file]);
    const started = Date.now();
    assert.throws(
      () => writeManifest({ file, label: "hdr.yaml", text: "changed\n", exists: true }),
      /hdr\.yaml: is something other than a regular file \(a FIFO, a socket or a device\)\./,
    );
    assert.ok(Date.now() - started < 2000, "a FIFO is refused at once, not waited on");
    const fifo = await install(["headers", "--name", "hdr", "--config", LOCAL_FILE, "--apps", apps], { recipesDir: dir });
    assert.match(fifo.error!.message, /is something other than a regular file/);
    rmSync(file);
    symlinkSync("/nonexistent/x", file);
    assert.throws(() => writeManifest({ file, label: "hdr.yaml", text: "changed\n", exists: true }), /hdr\.yaml: is a symbolic link\./);
    rmSync(file);
    mkdirSync(file);
    const folder = await install(["headers", "--name", "hdr", "--config", LOCAL_FILE, "--apps", apps], { recipesDir: dir });
    assert.match(folder.error!.message, /hdr\.yaml: is a folder\./);
  });
});
