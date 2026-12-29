// Run: mise exec -- npx vitest run infra/scripts/sqlite-apps.test.ts
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { normalize } from "../../manifest/validate.ts";
import { planSqlite as planTfvars, sqliteTfvars, SQLITE_TFVARS as TFVARS } from "./tfvars.ts";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const app = (name: string, database = "none") =>
  normalize({
    name,
    description: "An app.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { everyone: true },
    database,
  });
const parse = (text: string) => JSON.parse(text);

test("only sqlite apps, sorted; folders keep every app that ever had one", () => {
  assert.deepEqual(parse(sqliteTfvars([app("zeta", "sqlite"), app("web"), app("alpha", "sqlite")])), {
    sqlite_apps: ["alpha", "zeta"],
    sqlite_backup_folders: ["alpha", "zeta"],
  });
  // zeta was removed from apps/: its grant goes, its folder (with its backups) stays.
  assert.deepEqual(parse(sqliteTfvars([app("alpha", "sqlite")], { sqlite_apps: ["alpha", "zeta"], sqlite_backup_folders: ["alpha", "zeta"] })), {
    sqlite_apps: ["alpha"],
    sqlite_backup_folders: ["alpha", "zeta"],
  });
  assert.deepEqual(parse(sqliteTfvars([])), { sqlite_apps: [], sqlite_backup_folders: [] });
  assert.ok(sqliteTfvars([]).endsWith("}\n"));
  assert.throws(() => sqliteTfvars([], { sqlite_backup_folders: ["../x"] }), /not a list of app names/);
  assert.throws(() => sqliteTfvars([], { sqlite_backup_folders: "x" }), /not a list of app names/);
});

test("the committed file matches apps/ (run node infra/scripts/sqlite-apps.ts after adding a sqlite app)", () => {
  const { upToDate, content, current } = planTfvars(here("../../apps"));
  assert.ok(upToDate, `${TFVARS} is stale:\nhave ${current}\nwant ${content}`);
});

test("adding the notes test app adds its folder and grant; removing it keeps the folder", () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-sqlite-apps-"));
  try {
    const apps = join(tmp, "apps");
    cpSync(here("../../apps"), apps, { recursive: true });
    cpSync(here("../../platform/sqlite/test/apps/notes.yaml"), join(apps, "notes.yaml"));
    const file = join(tmp, "sqlite-apps.auto.tfvars.json");
    writeFileSync(file, sqliteTfvars([]));
    const added = planTfvars(apps, file);
    assert.equal(added.upToDate, false);
    assert.deepEqual(parse(added.content), { sqlite_apps: ["notes"], sqlite_backup_folders: ["notes"] });
    writeFileSync(file, added.content);
    rmSync(join(apps, "notes.yaml"));
    assert.deepEqual(parse(planTfvars(apps, file).content), { sqlite_apps: [], sqlite_backup_folders: ["notes"] });
    writeFileSync(join(apps, "bad.yaml"), "name: Bad\n");
    assert.throws(() => planTfvars(apps, file), /invalid manifests/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
