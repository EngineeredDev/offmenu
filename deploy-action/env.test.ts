// Run: mise exec -- npx vitest run deploy-action/env.test.ts
// The deploy action never depends on $OFFMENU_CONFIG: an app repository's workflow can set that variable,
// and the provider, the project and every gcloud call must stay the action's own (its copy of
// generator/platform.json). The plan step runs in a child process with the variable set to another
// installation, to a file that does not exist, and unset; and the modules the action imports load with it
// set to a file that does not exist.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { DEFAULT_CONFIG, loadConfig } from "../config/load.ts";
import { closure } from "../infra/scripts/deploy-action-build.ts";
import { actionSettings } from "./src/inputs.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ACME = fileURLToPath(new URL("../examples/config/acme.json", import.meta.url));
const TODAY = loadConfig({ path: DEFAULT_CONFIG });
const RUN = {
  INPUT_APP: "manuals",
  INPUT_STATIC_DIR: "dist",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REPOSITORY_ID: "900000000003",
  OFFMENU_EXAMPLE_CONFIG_OK: "1",
  GITHUB_RUN_ID: "2",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_ACTOR_ID: "3",
  GITHUB_SHA: "a".repeat(40),
  GITHUB_REF: "refs/heads/main",
};

function plan(extra: Record<string, string>) {
  const result = spawnSync(process.execPath, [`${ROOT}deploy-action/src/ci-deploy.ts`, "plan"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...RUN, ...extra },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
const outputs = (text: string) => Object.fromEntries([...text.matchAll(/^output (\w+)=(.*)$/gm)].map(([, name, value]) => [name, value]));

test("the plan step names the action's own provider and project, whatever $OFFMENU_CONFIG says", () => {
  const own = actionSettings(TODAY);
  for (const variable of [{} as Record<string, string>, { OFFMENU_CONFIG: ACME }, { OFFMENU_CONFIG: "/nonexistent/offmenu.json" }, { OFFMENU_CONFIG: "" }]) {
    const run = plan(variable);
    assert.equal(run.status, 0, `${JSON.stringify(variable)}: ${run.err}`);
    assert.deepEqual(outputs(run.out), { provider: own.provider, project: own.project, type: "static" }, JSON.stringify(variable));
  }
  assert.equal(own.project, "not-a-google-project");
});

test("the modules the action imports load with $OFFMENU_CONFIG set to a file that does not exist", () => {
  const modules = closure(["deploy-action/src/ci-deploy.ts", "deploy-action/src/inputs.ts"], ROOT).filter(
    (f) => f.endsWith(".ts") && !f.endsWith("ci-deploy.ts"),
  );
  assert.ok(modules.includes("infra/scripts/lib.ts") && modules.includes("infra/scripts/ci-releases.ts"));
  const script = modules.map((file) => `await import(${JSON.stringify(`file://${ROOT}${file}`)});`).join("\n") + "\nconsole.log('loaded');";
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", OFFMENU_CONFIG: "/nonexistent/offmenu.json" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loaded");
});

test("the action's gcloud calls carry the project of its own platform.json: it builds its runner from it", () => {
  const source = readFileSync(`${ROOT}deploy-action/src/ci-deploy.ts`, "utf8");
  assert.match(source, /import \{ gcloudFor \} from "\.\.\/\.\.\/infra\/scripts\/lib\.ts";/);
  assert.match(source, /const gcloud = gcloudFor\(platform\);/);
  assert.doesNotMatch(source, /\bCI\.(project|bucket|providerName|pool|projectNumber)\b/);
  assert.doesNotMatch(source, /import \{[^}]*\bgcloud\b[^}]*\} from/);
});
