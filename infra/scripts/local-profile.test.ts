// Run: mise exec -- npx vitest run infra/scripts/local-profile.test.ts
// The tools that
// write to a real bucket or export to a real repository refuse a local configuration with one line,
// before they call gcloud, a storage client or write a file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { DEFAULT_CONFIG, EXAMPLE_OK_ENV, cloudProfileRefusal, loadConfig, requireCloudProfile, requireCloudStorage } from "../../config/load.ts";
import { LOCAL_APPS, LOCAL_CONFIG, LOCAL_TEMPLATE } from "../../generator/testdata/local/outputs.ts";
import { buildTree } from "./deploy-action-build.ts";
import { buildContent } from "./manifest-repo-build.ts";
import { publish } from "./publish.ts";
import { publishFromMain } from "./publish-ci.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const REFUSAL = (tool: string) => cloudProfileRefusal(tool, "local");
const ROOT_PLATFORM = here("../../generator/platform.json");
const untouchable = new Proxy(
  {},
  {
    get(_, key) {
      throw new Error(`touched: ${String(key)}`);
    },
  },
);

test("requireCloudProfile passes a cloud configuration and refuses a local one with one line", () => {
  requireCloudProfile({ profile: "cloud" }, "tool");
  assert.throws(() => requireCloudProfile(LOCAL_TEMPLATE, "tool"), { message: REFUSAL("tool") });
});

test('the example is refused, a copy of it too, until the line "example": true is gone; the shipped default carries that line', () => {
  const example = loadConfig({ path: DEFAULT_CONFIG });
  assert.equal(example.example, true);
  const own = { ...example, example: undefined };
  const saved = process.env[EXAMPLE_OK_ENV];
  delete process.env[EXAMPLE_OK_ENV];
  try {
    for (const guard of [requireCloudProfile, requireCloudStorage]) {
      assert.throws(() => guard(example, "tool"), { message: /^tool: refuses the example configuration, [^\n]+ --config, [^\n]+ OFFMENU_CONFIG$/ });
      guard(own, "tool");
    }
  } finally {
    process.env[EXAMPLE_OK_ENV] = saved;
  }
});

test("the portal's settings keep the example mark, so its Google token exchange refuses the example before it fetches", async () => {
  const { settings, tokenSource } = await import("../../portal/data.ts");
  const saved = process.env[EXAMPLE_OK_ENV];
  delete process.env[EXAMPLE_OK_ENV];
  let fetched = false;
  try {
    const token = tokenSource(settings(loadConfig({ path: DEFAULT_CONFIG })), {
      fetchImpl: (async () => {
        fetched = true;
        throw new Error("fetched");
      }) as never,
    });
    await assert.rejects(token(), { message: /^the portal's Google token exchange: refuses the example configuration, / });
    assert.equal(fetched, false);
  } finally {
    process.env[EXAMPLE_OK_ENV] = saved;
  }
});

test("publish() with a local configuration takes no gcloud and only a loopback port-forward; the cloud profile takes no storageBase", async () => {
  const calls: string[][] = [];
  const common = {
    apps: LOCAL_APPS,
    releases: {},
    config: LOCAL_CONFIG,
    dryRun: true,
    log: () => {},
    sqliteGrants: [],
    staticGrants: [],
    platformGrants: [],
    tier1Grants: {},
  };
  const gcloud = (async (args: string[]) => {
    calls.push(args);
    throw new Error("gcloud called");
  }) as never;
  // A gcloud runner is refused, with or without an address.
  await assert.rejects(publish({ ...common, gcloud }), /publishes only through the local storage route, not through a gcloud runner/);
  await assert.rejects(publish({ ...common, gcloud, storageBase: "http://127.0.0.1:1" }), /not through a gcloud runner/);
  // No address, or one that is not a loopback port-forward, is refused: no way to a real bucket.
  await assert.rejects(publish({ ...common }), /only through a port-forward to its S3 server/);
  for (const base of [
    "https://storage.googleapis.com",
    "http://127.0.0.1",
    "http://localhost:4443",
    "http://10.0.0.1:4443",
    "http://127.0.0.1:80/x",
    "http://127.0.0.1:80@evil.example",
  ]) {
    await assert.rejects(publish({ ...common, storageBase: base }), /only through a port-forward to its S3 server/, base);
  }
  assert.deepEqual(calls, []);
  // The cloud profile refuses an address it has no use for, before any call.
  await assert.rejects(
    publish({ ...common, config: loadConfig({ path: ROOT_PLATFORM }), gcloud, storageBase: "http://127.0.0.1:1" }),
    /storageBase is for the local profile/,
  );
  assert.deepEqual(calls, []);
});

test("publish-ci.ts refuses the local template before it reads the manifests or the bucket", async () => {
  await assert.rejects(
    publishFromMain({ apps: LOCAL_APPS, config: LOCAL_TEMPLATE, granted: {} as never, client: untouchable as never, dryRun: true, log: () => {} }),
    { message: REFUSAL("publish-ci") },
  );
});

test("manifest-repo-build.ts refuses to build the manifest repository for the local template", () => {
  assert.throws(() => buildContent(undefined, LOCAL_APPS, Buffer.from("{}"), LOCAL_CONFIG), { message: REFUSAL("manifest-repo-build") });
});

test("deploy-action-build.ts refuses a tree whose generator/platform.json is a local configuration, and writes nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "offmenu-action-root-"));
  const out = mkdtempSync(join(tmpdir(), "offmenu-action-out-"));
  try {
    mkdirSync(join(root, "generator"));
    copyFileSync(LOCAL_CONFIG, join(root, "generator/platform.json"));
    await assert.rejects(buildTree(out, root), { message: REFUSAL("deploy-action-build") });
    assert.deepEqual(readdirSync(out), []);
    // The same builder accepts today's configuration in the same place (it then fails on the missing sources, not on the profile).
    copyFileSync(here("../../generator/platform.json"), join(root, "generator/platform.json"));
    await assert.rejects(buildTree(out, root), (error: Error) => !error.message.includes("refuses a configuration"));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Every entry point that reaches Google Cloud, GitHub, a Twingate tenant or a cluster, run as a program
// with the local template (by --config where it takes one, and by $OFFMENU_CONFIG), and with a gcloud and
// a kubectl on PATH that only record that they were called: each prints one refusal line, exits non-zero,
// and calls neither.

const ROOT = here("../..");
/** [program, arguments, the line it must print once: the cloud profile's refusal unless said]. */
const ENTRY_POINTS: [string, string[], string?][] = [
  // These four work on the local profile; with no installation (no state folder under this HOME)
  // they stop at once with the line that says to run offmenu up, before any tool is called. init and secret
  // still refuse the profile, each with the reason.
  [
    "cli/offmenu.ts",
    ["deploy", "site", "--dist", "DIST", "--dry-run", "--config", LOCAL_CONFIG, "--apps", LOCAL_APPS, "--allow-uncommitted"],
    "there is no local installation",
  ],
  ["cli/offmenu.ts", ["status", "--config", LOCAL_CONFIG], "there is no local installation"],
  ["cli/offmenu.ts", ["log", "notes", "--config", LOCAL_CONFIG], "there is no local installation"],
  ["cli/offmenu.ts", ["publish", "--dry-run", "--config", LOCAL_CONFIG, "--apps", LOCAL_APPS], "there is no local installation"],
  ["cli/offmenu.ts", ["init", "site", "--dry-run", "--config", LOCAL_CONFIG], "offmenu init: refuses the local profile: it writes a GitHub workflow"],
  // The local default is kubernetes, so secret works on the installation and stops without one.
  ["cli/offmenu.ts", ["secret", "list", "notes", "--config", LOCAL_CONFIG], "there is no local installation"],
  ["cli/offmenu.ts", ["status"], "there is no local installation"],
  ["infra/scripts/publish.ts", ["--apps", LOCAL_APPS, "--releases", "DIST", "--config", LOCAL_CONFIG, "--dry-run"]],
  ["infra/scripts/publish-ci.ts", ["--apps", LOCAL_APPS, "--dry-run"]],
  ["infra/scripts/manifest-repo-build.ts", ["--list", "--apps", LOCAL_APPS]],
  ["infra/scripts/ci-releases.ts", ["promote", "--dry-run", "--apps", LOCAL_APPS]],
  ["infra/scripts/access-log.ts", ["last"]],
  ["infra/scripts/terraform.ts", ["main", "plan"]],
  ["infra/scripts/sqlite-apps.ts", ["--check", "--apps", LOCAL_APPS]],
  ["infra/scripts/github-apps.ts", ["--check", "--apps", LOCAL_APPS]],
  ["infra/scripts/twingate/k8s-secret.ts", ["--context", "kind-offmenu-local", "--config", LOCAL_CONFIG, "--dry-run"]],
  ["infra/scripts/twingate/service-account.ts", ["status", "--name", "offmenu-ci-test", "--config", LOCAL_CONFIG]],
  ["reaper/act.ts", ["--apps", LOCAL_APPS]],
  ["reaper/report.ts", ["--apps", LOCAL_APPS]],
  ["platform/services/act.ts", ["--apps", LOCAL_APPS, "--backups", "notes", "--config", LOCAL_CONFIG]],
  ["manifest/gate.ts", []],
  ["infra/scripts/kubeconfig.sh", []],
];

test("every entry point that reaches a cloud, a tenant or a cluster refuses the local template with one line and calls neither gcloud nor kubectl", () => {
  const work = mkdtempSync(join(tmpdir(), "offmenu-local-entry-"));
  try {
    const bin = join(work, "bin");
    const calls = join(work, "calls.log");
    mkdirSync(bin);
    mkdirSync(join(work, "dist"));
    for (const tool of ["gcloud", "kubectl", "gh", "terraform"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >>"${calls}"\nexit 1\n`, { mode: 0o755 });
    }
    const results: string[] = [];
    for (const [script, args, expected = 'refuses a configuration with profile "local"'] of ENTRY_POINTS) {
      const file = join(ROOT, script);
      const command = script.endsWith(".sh") ? "/bin/bash" : process.execPath;
      const result = spawnSync(command, [file, ...args.map((a) => (a === "DIST" ? join(work, "dist") : a))], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: work,
          NODE: process.execPath,
          OFFMENU_CONFIG: LOCAL_CONFIG,
          GITHUB_TOKEN: "not-a-token",
          GITHUB_REPOSITORY: "local/none",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: join(work, "event.json"),
          TWINGATE_API_KEY: "not-a-key",
        },
      });
      const output = `${result.stdout}${result.stderr}`;
      const refusals = output.split("\n").filter((line) => line.includes(expected));
      results.push(`${script} ${args[0] ?? ""}: exit ${result.status}, ${refusals.length} refusal line(s)`);
      assert.notEqual(result.status, 0, `${script} ${args.join(" ")}:\n${output}`);
      assert.equal(refusals.length, 1, `${script} ${args.join(" ")}:\n${output}`);
    }
    assert.equal(readdirSync(work).includes("calls.log") ? readFileSync(calls, "utf8") : "", "", "gcloud, kubectl, gh or terraform was called");
    assert.equal(results.length, ENTRY_POINTS.length);
    // Control: the same harness with today's configuration does reach the fake gcloud.
    const control = spawnSync(process.execPath, [join(ROOT, "infra/scripts/access-log.ts"), "last"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: work, OFFMENU_EXAMPLE_CONFIG_OK: "1" },
    });
    assert.notEqual(control.status, 0);
    assert.match(
      readFileSync(calls, "utf8"),
      /^gcloud storage cat gs:\/\/offmenu-access-log-not-a-google-project\/state\/summary\.json --project=not-a-google-project --quiet$/m,
    );
    console.log(results.join("\n"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// The same with no configuration chosen: the tools find the example, which names a project that may be a stranger's.
const EXAMPLE_REFUSAL = "refuses the example configuration, which names no real installation";
const CLOUD_ENTRY_POINTS: [string, string[]][] = [
  ["cli/offmenu.ts", ["deploy", "site", "--dist", "DIST", "--dry-run", "--apps", LOCAL_APPS, "--allow-uncommitted"]],
  ["cli/offmenu.ts", ["status"]],
  ["cli/offmenu.ts", ["log", "notes"]],
  ["cli/offmenu.ts", ["publish", "--dry-run", "--apps", LOCAL_APPS]],
  ["cli/offmenu.ts", ["init", "site", "--dry-run"]],
  ["cli/offmenu.ts", ["secret", "list", "notes"]],
  ["cli/offmenu.ts", ["status", "--config", DEFAULT_CONFIG]],
  ["cli/offmenu.ts", ["status", "--config", here("../../examples/config/acme.json")]],
  ["cli/offmenu.ts", ["doctor", "--online"]],
  ["platform/flux/migration/per-app/migrate.ts", ["check"]],
  ["platform/tier1/test/cross-app.ts", ["--context", "offmenu", "--secret", "offmenu-notes-TOKEN", "--allowed", "notes/secrets"]],
  ["infra/scripts/publish.ts", ["--apps", LOCAL_APPS, "--releases", "DIST", "--dry-run"]],
  ["infra/scripts/publish-ci.ts", ["--apps", LOCAL_APPS, "--dry-run"]],
  ["infra/scripts/previews-ci.ts", []],
  ["infra/scripts/manifest-repo-build.ts", ["--list", "--apps", LOCAL_APPS]],
  ["infra/scripts/ci-releases.ts", ["promote", "--dry-run", "--apps", LOCAL_APPS]],
  ["infra/scripts/access-log.ts", ["last"]],
  ["infra/scripts/terraform.ts", ["main", "plan"]],
  ["infra/scripts/static-apps.ts", ["--check", "--apps", LOCAL_APPS]],
  ["infra/scripts/sqlite-apps.ts", ["--check", "--apps", LOCAL_APPS]],
  ["infra/scripts/github-apps.ts", ["--check", "--apps", LOCAL_APPS]],
  ["infra/scripts/twingate/tenant.ts", ["status"]],
  ["infra/scripts/twingate/k8s-secret.ts", ["--context", "offmenu", "--dry-run"]],
  ["infra/scripts/twingate/service-account.ts", ["status", "--name", "offmenu-ci-test"]],
  ["reaper/act.ts", ["--apps", LOCAL_APPS]],
  ["reaper/report.ts", ["--apps", LOCAL_APPS]],
  ["platform/services/act.ts", ["--apps", LOCAL_APPS, "--backups", "notes"]],
  ["manifest/gate.ts", []],
  ["infra/scripts/kubeconfig.sh", []],
];

test("with no configuration chosen, every entry point that reaches a cloud, a tenant or a cluster refuses the example with one line and calls no tool", () => {
  const work = mkdtempSync(join(tmpdir(), "offmenu-example-entry-"));
  try {
    const bin = join(work, "bin");
    const calls = join(work, "calls.log");
    mkdirSync(bin);
    mkdirSync(join(work, "dist"));
    for (const tool of ["gcloud", "kubectl", "gh", "terraform"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >>"${calls}"\nexit 1\n`, { mode: 0o755 });
    }
    for (const [script, args] of CLOUD_ENTRY_POINTS) {
      const command = script.endsWith(".sh") ? "/bin/bash" : process.execPath;
      const result = spawnSync(command, [join(ROOT, script), ...args.map((a) => (a === "DIST" ? join(work, "dist") : a))], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: work,
          NODE: process.execPath,
          GITHUB_TOKEN: "not-a-token",
          GITHUB_REPOSITORY: "local/none",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: join(work, "event.json"),
        },
      });
      const output = `${result.stdout}${result.stderr}`;
      assert.notEqual(result.status, 0, `${script} ${args.join(" ")}:\n${output}`);
      assert.equal(output.split(EXAMPLE_REFUSAL).length - 1, 1, `${script} ${args.join(" ")}:\n${output}`);
    }
    // doctor also asks kubectl for its own version, which contacts nothing.
    const called = existsSync(calls) ? readFileSync(calls, "utf8").replaceAll("kubectl version --client\n", "") : "";
    assert.equal(called, "", "gcloud, kubectl, gh or terraform was called");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("the portal's Google token exchange and gcloudFor refuse a local configuration before reading or running anything", async () => {
  const { settings, tokenSource } = await import("../../portal/data.ts");
  const { gcloudFor } = await import("./lib.ts");
  let fetched = false;
  const token = tokenSource(settings(LOCAL_TEMPLATE), {
    fetchImpl: (async () => {
      fetched = true;
      throw new Error("fetched");
    }) as never,
  });
  await assert.rejects(token(), { message: REFUSAL("the portal's Google token exchange") });
  assert.equal(fetched, false);
  assert.throws(() => gcloudFor(LOCAL_TEMPLATE), { message: REFUSAL("gcloud") });
});

test("the cloud profile never acts on a kind cluster's context; the local profile acts only on its own", async () => {
  const { contextAllowed } = await import("./lib.ts");
  const { loadConfig } = await import("../../config/load.ts");
  const { realKubectl } = await import("../../reaper/cluster.ts");
  const { parseCommand } = await import("../../cli/offmenu.ts");
  const today = loadConfig({ path: here("../../generator/platform.json") });
  for (const context of ["offmenu", "gke_not-a-google-project_us-central1-a_offmenu"])
    assert.equal(contextAllowed(context, today.cluster, "cloud"), true, context);
  for (const context of ["kind-offmenu-local", "kind-offmenu-admission-local", "kind-offmenu"]) {
    assert.equal(contextAllowed(context, today.cluster, "cloud"), false, context);
    assert.equal(contextAllowed(context, today.cluster), false, `${context}, profile left out`);
    assert.throws(() => realKubectl(context, { config: today }), new RegExp(`refusing kube context ${context}: .*, and not be a kind cluster's$`));
    assert.throws(() => parseCommand(["status", "--kube-context", context]), {
      message: `--kube-context ${context}: a kind cluster's context; the cloud profile never acts on one`,
    });
  }
  assert.equal(contextAllowed("kind-offmenu-local", LOCAL_TEMPLATE.cluster, "local"), true);
  assert.equal(contextAllowed("offmenu", LOCAL_TEMPLATE.cluster, "local"), false);
});
