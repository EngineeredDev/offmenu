// Run: mise exec -- npx vitest run infra/scripts/static-apps.test.ts
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import type { Manifest } from "../../manifest/manifest-types.ts";
import { normalize } from "../../manifest/validate.ts";
import { planStatic as planTfvars, staticTfvars, STATIC_TFVARS as TFVARS } from "./tfvars.ts";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const app = (name: string, { type = "static", source = { laptop: true } }: { type?: string; source?: Manifest["source"] } = {}) =>
  normalize({
    name,
    description: "An app.",
    owner: "jane.doe@example.org",
    tier: 0,
    source,
    type,
    ...(type === "container" ? { port: 8080 } : {}),
    access: { everyone: true },
  });
const parse = (text: string) => JSON.parse(text);

test("only static apps, sorted; folders keep every app that ever had one; GitHub ones by repository ID", () => {
  assert.deepEqual(
    parse(
      staticTfvars([
        app("zeta", { source: { githubRepositoryId: "22" } }),
        app("backend", { type: "container", source: { githubRepositoryId: "9" } }),
        app("alpha"),
      ]),
    ),
    { static_apps: ["alpha", "zeta"], static_folders: ["alpha", "zeta"], static_github_apps: { zeta: "22" } },
  );
  // zeta was removed: its grants go, its folder (releases and release log) stays.
  assert.deepEqual(parse(staticTfvars([app("alpha")], { static_folders: ["alpha", "zeta"] })), {
    static_apps: ["alpha"],
    static_folders: ["alpha", "zeta"],
    static_github_apps: {},
  });
  assert.deepEqual(parse(staticTfvars([])), { static_apps: [], static_folders: [], static_github_apps: {} });
  assert.ok(staticTfvars([]).endsWith("}\n"));
  assert.throws(() => staticTfvars([], { static_folders: ["../x"] }), /not a list of app names/);
  assert.throws(() => staticTfvars([{ name: "x", type: "static", source: { githubRepositoryId: "0123" } }]), /not a numeric ID/);
});

test("the committed file matches apps/ (run node infra/scripts/static-apps.ts after registering a static app)", () => {
  const { upToDate, content, current } = planTfvars(here("../../apps"));
  assert.ok(upToDate, `${TFVARS} is stale:\nhave ${current}\nwant ${content}`);
  // Today: manuals from a laptop, static-test from github.com/example-org/offmenu-static-test-app.
  // throwaway-gone was removed after the acceptance; its folder stays (folders are never deleted).
  assert.deepEqual(parse(current!), {
    static_apps: ["manuals", "static-test"],
    static_folders: ["manuals", "static-test", "throwaway-gone"],
    static_github_apps: { "static-test": "900000000003" },
  });
});

test("registering a GitHub static app adds its folder and repository; removing it keeps the folder", () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-static-apps-"));
  try {
    const apps = join(tmp, "apps");
    cpSync(here("../../apps"), apps, { recursive: true });
    cpSync(here("../../cli/testdata/apps/from-github.yaml"), join(apps, "from-github.yaml"));
    const file = join(tmp, "static-apps.auto.tfvars.json");
    writeFileSync(file, readFileSync(TFVARS));
    const added = planTfvars(apps, file);
    assert.equal(added.upToDate, false);
    assert.deepEqual(parse(added.content).static_github_apps, { "from-github": "123456789", "static-test": "900000000003" });
    writeFileSync(file, added.content);
    rmSync(join(apps, "from-github.yaml"));
    const removed = parse(planTfvars(apps, file).content);
    assert.deepEqual(removed.static_folders, ["from-github", "manuals", "static-test", "throwaway-gone"]);
    assert.deepEqual(removed.static_apps, ["manuals", "static-test"]);
    assert.deepEqual(removed.static_github_apps, { "static-test": "900000000003" });
    writeFileSync(join(apps, "bad.yaml"), "name: Bad\n");
    assert.throws(() => planTfvars(apps, file), /invalid manifests/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
