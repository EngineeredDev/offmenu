// Run: mise exec -- npx vitest run infra/scripts/s3-entry-points.test.ts
// With providers.storage s3 in the cloud profile no tool ever runs `gcloud
// storage`, even when the configuration has a Google provider beside S3 (Artifact Registry and its gcp group), where a
// Cloud Storage bucket of the same name could be anyone's. Each entry point either takes the S3 store route or refuses
// with one line. A recording gcloud on PATH fails the test on any storage argument list; the choke point in gcloudFor
// refuses one before it runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { resolveConfig } from "../../config/load.ts";
import { gcloudFor } from "./lib.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("../..");
const work = mkdtempSync(join(tmpdir(), "offmenu-s3-entry-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

// acme-s3.json with Artifact Registry, so the gcp group is required and present: the configuration the review named.
const raw = JSON.parse(readFileSync(join(ROOT, "examples/config/acme-s3.json"), "utf8"));
const acme = JSON.parse(readFileSync(join(ROOT, "examples/config/acme.json"), "utf8"));
raw.providers.registry = "artifact-registry";
raw.gcp = acme.gcp;
raw.registry = acme.registry;
raw.staticBaseImage = acme.staticBaseImage;
raw.static.image = acme.static.image;
raw.sqlite.litestreamImage = acme.sqlite.litestreamImage;
const CONFIG = join(work, "s3-with-gcp.json");
writeFileSync(CONFIG, JSON.stringify(raw, null, 2));
const config = resolveConfig(raw, CONFIG);
const APPS = join(ROOT, "generator/testdata/acme/apps");
const REFUSED = 'refuses providers.storage "s3"';

test("the configuration is valid: S3 storage beside Artifact Registry and its gcp group", () => {
  assert.equal(config.providers.storage, "s3");
  assert.equal(config.providers.registry, "artifact-registry");
  assert.ok(config.gcp);
});

test("the choke point: gcloudFor never runs a storage list with S3, and still runs any other gcloud list", async () => {
  const bin = join(work, "choke-bin");
  const record = join(work, "choke.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gcloud"), `#!/bin/sh\necho "$*" >>"${record}"\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    await assert.rejects(gcloudFor(config)(["storage", "cp", "a", "gs://b/c"]), /gcloud storage: refused: this installation's storage is s3/);
    assert.ok(!existsSync(record), "nothing was run");
    await gcloudFor(config)(["artifacts", "docker", "images", "list"]);
    assert.match(readFileSync(record, "utf8"), /^artifacts docker images list --project=/);
  } finally {
    process.env.PATH = saved;
  }
});

// [script, args, the refusal line it must print once, or null for an entry point that takes the S3 route: it reaches the
// S3 store, which stops at the missing AWS credentials (nothing leaves this machine)].
const ENTRY_POINTS: [string, string[], string | null][] = [
  ["cli/offmenu.ts", ["status", "--apps", APPS], null],
  ["cli/offmenu.ts", ["log", "wiki", "--apps", APPS], null],
  ["cli/offmenu.ts", ["publish", "--dry-run", "--apps", APPS, "--allow-uncommitted"], null],
  ["cli/offmenu.ts", ["deploy", "wiki", "--dist", "DIST", "--dry-run", "--apps", APPS, "--allow-uncommitted"], null],
  ["infra/scripts/publish.ts", ["--apps", APPS, "--bucket-releases", "--dry-run"], null],
  ["infra/scripts/publish-ci.ts", ["--apps", APPS, "--dry-run"], REFUSED],
  ["infra/scripts/previews-ci.ts", ["--apps", APPS, "--dry-run"], REFUSED],
  ["infra/scripts/ci-releases.ts", ["promote", "--dry-run", "--apps", APPS], REFUSED],
  ["infra/scripts/access-log.ts", ["last"], REFUSED],
  ["infra/scripts/terraform.ts", ["main", "plan"], REFUSED],
  ["reaper/act.ts", ["--apps", APPS], REFUSED],
  ["reaper/act.ts", ["--previews", "--apps", APPS], REFUSED],
  ["reaper/report.ts", ["--apps", APPS], REFUSED],
];

test("every entry point with S3 and a gcp group: no `gcloud storage` argument list, ever; the Cloud Storage-only ones refuse with one line", () => {
  const bin = join(work, "bin");
  const record = join(work, "calls.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(work, "dist"), { recursive: true });
  writeFileSync(join(work, "dist", "index.html"), "<h1>x</h1>\n");
  for (const tool of ["kubectl", "gh", "terraform", "docker"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >>"${record}"\nexit 1\n`, { mode: 0o755 });
  }
  // gcloud answers the account question, so the commands go on to storage; every other call fails.
  writeFileSync(
    join(bin, "gcloud"),
    `#!/bin/sh\necho "gcloud $*" >>"${record}"\ncase "$*" in "config get-value account"*) echo pat.lead@acme.example; exit 0;; esac\nexit 1\n`,
    { mode: 0o755 },
  );
  const results: string[] = [];
  for (const [script, args, refusal] of ENTRY_POINTS) {
    const result = spawnSync(process.execPath, [join(ROOT, script), ...args.map((a) => (a === "DIST" ? join(work, "dist") : a))], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: work,
        OFFMENU_CONFIG: CONFIG,
        OFFMENU_EXAMPLE_CONFIG_OK: "1",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REPOSITORY: "acme-tools/manifests",
      },
    });
    const output = `${result.stdout}${result.stderr}`;
    results.push(`${script} ${args[0]}: exit ${result.status}`);
    if (refusal) {
      assert.notEqual(result.status, 0, `${script} ${args.join(" ")}:\n${output}`);
      assert.equal(output.split("\n").filter((line) => line.includes(refusal)).length, 1, `${script} ${args.join(" ")}:\n${output}`);
    } else {
      // The S3 route itself, not the gcloud choke point's refusal.
      assert.match(output, /the S3 store needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/, `${script} ${args.join(" ")}:\n${output}`);
      assert.doesNotMatch(output, /gcloud storage: refused/, `${script} ${args.join(" ")}:\n${output}`);
    }
  }
  const calls = existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : [];
  assert.deepEqual(
    calls.filter((line) => /^gcloud storage\b/.test(line)),
    [],
    `gcloud storage was run:\n${calls.join("\n")}\n${results.join("\n")}`,
  );
  assert.equal(results.length, ENTRY_POINTS.length);
});

test("requireCloudStorage: one line for a cloud configuration on S3 (the deploy action calls it as it loads its configuration); nothing for gcs or the local profile", async () => {
  const { requireCloudStorage } = await import("../../config/load.ts");
  assert.throws(
    () => requireCloudStorage(config, "the deploy action"),
    /^Error: the deploy action: refuses providers\.storage "s3": it reaches Cloud Storage only/,
  );
  requireCloudStorage({ profile: "cloud", providers: { storage: "gcs" } }, "x");
  requireCloudStorage({ profile: "local", providers: { storage: "s3" } }, "x");
});
