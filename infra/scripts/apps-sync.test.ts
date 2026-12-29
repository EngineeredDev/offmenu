// Run: mise exec -- npx vitest run infra/scripts/apps-sync.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll as after, test } from "vitest";
import { fileURLToPath } from "node:url";

import { compareApps, syncApps } from "./apps-sync.ts";

const SCRIPT = fileURLToPath(new URL("./apps-sync.ts", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "offmenu-apps-sync-"));
after(() => rmSync(work, { recursive: true, force: true }));

function folders(name: string) {
  const from = join(work, name, "from");
  const to = join(work, name, "to");
  mkdirSync(from, { recursive: true });
  mkdirSync(to, { recursive: true });
  writeFileSync(join(from, "a.yaml"), "name: a\n");
  writeFileSync(join(from, "b.yaml"), "name: b\n");
  writeFileSync(join(to, "b.yaml"), "name: b-old\n");
  writeFileSync(join(to, "c.yaml"), "name: c\n");
  writeFileSync(join(to, "README.md"), "kept\n");
  return { from, to };
}

test("compares manifests only; --check reads and exits 1 on a difference", () => {
  const { from, to } = folders("check");
  assert.deepEqual(compareApps(from, to), { added: ["a.yaml"], changed: ["b.yaml"], removed: ["c.yaml"] });
  const result = spawnSync(process.execPath, [SCRIPT, "--from", from, "--to", to, "--check"], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /only in --from: a\.yaml[\s\S]*differs: +b\.yaml[\s\S]*only in --to: +c\.yaml/);
  assert.ok(!existsSync(join(to, "a.yaml")) && existsSync(join(to, "c.yaml")), "--check changed nothing");
});

test("without --check it copies and deletes manifests and leaves other files", () => {
  const { from, to } = folders("sync");
  syncApps(from, to);
  assert.deepEqual(compareApps(from, to), { added: [], changed: [], removed: [] });
  assert.equal(readFileSync(join(to, "b.yaml"), "utf8"), "name: b\n");
  assert.ok(!existsSync(join(to, "c.yaml")));
  assert.equal(readFileSync(join(to, "README.md"), "utf8"), "kept\n");
  const result = spawnSync(process.execPath, [SCRIPT, "--from", from, "--to", to, "--check"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("a missing --from folder is an error, not an empty source", () => {
  const { to } = folders("missing");
  assert.throws(() => compareApps(join(work, "nope"), to), /not a folder/);
});
