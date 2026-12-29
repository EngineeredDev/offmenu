// Run: mise exec -- npx vitest run infra/scripts/github-apps.test.ts
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import type { Manifest } from "../../manifest/manifest-types.ts";
import { normalize } from "../../manifest/validate.ts";
import { githubTfvars, planTfvars, TFVARS } from "./github-apps.ts";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const app = (name: string, source: Manifest["source"], type = "container") =>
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

test("only GitHub-sourced apps, by name; inboxes keep every app that ever had one", () => {
  assert.deepEqual(parse(githubTfvars([app("zeta", { githubRepositoryId: "22" }), app("web", { laptop: true }), app("alpha", { githubRepositoryId: "11" })])), {
    github_apps: { alpha: "11", zeta: "22" },
    github_inboxes: ["alpha", "zeta"],
  });
  // zeta was removed from apps/: its grants go, its inbox (images, requests) stays.
  assert.deepEqual(
    parse(githubTfvars([app("alpha", { githubRepositoryId: "11" })], { github_apps: { alpha: "11", zeta: "22" }, github_inboxes: ["alpha", "zeta"] })),
    {
      github_apps: { alpha: "11" },
      github_inboxes: ["alpha", "zeta"],
    },
  );
  assert.deepEqual(parse(githubTfvars([])), { github_apps: {}, github_inboxes: [] });
  // Static apps upload to the static bucket (static-apps.ts): no inbox, whatever their source.
  assert.deepEqual(parse(githubTfvars([app("site", { githubRepositoryId: "33" }, "static")])), { github_apps: {}, github_inboxes: [] });
  assert.throws(() => githubTfvars([], { github_inboxes: ["../x"] }), /not a list of app names/);
  assert.throws(() => githubTfvars([{ name: "x", type: "container", source: { githubRepositoryId: "0123" } }]), /not a numeric ID/);
});

test("the committed file matches apps/ (run node infra/scripts/github-apps.ts after registering a GitHub app)", () => {
  const { upToDate, content, current } = planTfvars(here("../../apps"));
  assert.ok(upToDate, `${TFVARS} is stale:\nhave ${current}\nwant ${content}`);
});

test("registering the from-github test app adds it; removing it keeps its inbox", () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-github-apps-"));
  try {
    const apps = join(tmp, "apps");
    cpSync(here("../../apps"), apps, { recursive: true });
    // The test app as a container app: static apps get no inbox.
    const yaml = readFileSync(here("../../cli/testdata/apps/from-github.yaml"), "utf8").replace("type: static", "type: container\nport: 8080");
    writeFileSync(join(apps, "from-github.yaml"), yaml);
    const file = join(tmp, "github-apps.auto.tfvars.json");
    writeFileSync(file, githubTfvars([]));
    const added = planTfvars(apps, file);
    assert.equal(added.upToDate, false);
    assert.deepEqual(parse(added.content), { github_apps: { "from-github": "123456789" }, github_inboxes: ["from-github"] });
    writeFileSync(file, added.content);
    rmSync(join(apps, "from-github.yaml"));
    assert.deepEqual(parse(planTfvars(apps, file).content), { github_apps: {}, github_inboxes: ["from-github"] });
    writeFileSync(join(apps, "bad.yaml"), "name: Bad\n");
    assert.throws(() => planTfvars(apps, file), /invalid manifests/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
