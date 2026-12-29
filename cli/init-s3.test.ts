// Run: mise exec -- npx vitest run cli/init-s3.test.ts
// `offmenu init` writes a workflow whose sign-in and uploads are Google's. With providers.storage s3
// it refuses with one line and writes nothing, until the AWS sign-in action is pinned by commit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");
const repo = mkdtempSync(join(tmpdir(), "offmenu-init-s3-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));

test("offmenu init with providers.storage s3: one line, exit 2, no workflow written", () => {
  const run = spawnSync(
    process.execPath,
    [
      here("./offmenu.ts"),
      "init",
      "handbook",
      "--repo",
      repo,
      "--build",
      "true",
      "--out",
      "site",
      "--config",
      join(ROOT, "examples/config/acme-s3.json"),
      "--apps",
      join(ROOT, "generator/testdata/acme/apps"),
    ],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env, OFFMENU_CONFIG: "" } },
  );
  assert.equal(run.status, 2, run.stderr);
  const lines = run.stderr.trim().split("\n");
  assert.equal(lines.length, 1, run.stderr);
  assert.match(lines[0], /offmenu init: the deploy workflow for providers\.storage s3 is not written yet/);
  assert.ok(!existsSync(join(repo, ".github")), "nothing written");
});
