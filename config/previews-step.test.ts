// The preview step's interval, previews.stepMinutes, its
// derived schedule previews.stepCron, and the manifest repository's publish workflow that runs it.
//   mise exec -- npx vitest run config/previews-step.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { PREVIEW_STEP_MINUTES, previewStepCron, previewStepWords } from "../generator/records.ts";
import { renderRepoFile } from "../manifest/repo-render.ts";
import { loadConfig, parseConfig } from "./load.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = JSON.parse(readFileSync(here("../generator/platform.json"), "utf8"));
const LOCAL = JSON.parse(readFileSync(here("../examples/config/local.json"), "utf8"));
const TEMPLATE = readFileSync(here("../manifest/repo/workflows/manifest-publish.yml"), "utf8");
const work = mkdtempSync(join(tmpdir(), "offmenu-previews-step-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const rejection = (config: unknown): string => {
  try {
    parseConfig(JSON.stringify(config), "test.json");
  } catch (error) {
    return (error as Error).message;
  }
  return "(accepted)";
};
const withMinutes = (minutes: unknown) => {
  const config = structuredClone(TODAY);
  config.previews = { stepMinutes: minutes };
  return config;
};

test("the schedule of every allowed interval, and its words", () => {
  const crons = PREVIEW_STEP_MINUTES.map((m) => [m, previewStepCron(m), previewStepWords(m)]);
  assert.deepEqual(crons, [
    [5, "*/5 * * * *", "about 5 minutes"],
    [10, "*/10 * * * *", "about 10 minutes"],
    [15, "*/15 * * * *", "about 15 minutes"],
    [20, "*/20 * * * *", "about 20 minutes"],
    [30, "*/30 * * * *", "about 30 minutes"],
    [60, "0 */1 * * *", "about an hour"],
    [120, "0 */2 * * *", "about 2 hours"],
    [180, "0 */3 * * *", "about 3 hours"],
    [240, "0 */4 * * *", "about 4 hours"],
    [360, "0 */6 * * *", "about 6 hours"],
    [720, "0 */12 * * *", "about 12 hours"],
    [1440, "0 0 * * *", "about a day"],
  ]);
  for (const bad of [0, 1, 4, 7, 45, 90, 2880]) assert.throws(() => previewStepCron(bad), /is not one of/);
});

test("previews: optional in the cloud profile (present once the preview grants are applied), refused in the local one; stepMinutes one of the allowed values; stepCron derived", () => {
  for (const minutes of PREVIEW_STEP_MINUTES) assert.equal(parseConfig(JSON.stringify(withMinutes(minutes)), "x").previews!.stepCron, previewStepCron(minutes));
  for (const bad of [45, 0, 2880, "60", 60.5])
    assert.match(rejection(withMinutes(bad)), /^test\.json: previews\.stepMinutes: must be one of 5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720, 1440/);
  const none = structuredClone(TODAY);
  delete none.previews;
  assert.equal(rejection(none), "(accepted)");
  assert.equal(loadConfig().previews, undefined, "today's configuration: the grants are not applied yet");
  const stated = withMinutes(60);
  stated.previews.stepCron = "*/5 * * * *";
  assert.equal(rejection(stated), 'test.json: previews.stepCron: must be "0 */1 * * *" (derived from previews.stepMinutes)');
  assert.equal(
    rejection({ ...LOCAL, previews: { stepMinutes: 60 } }),
    "test.json: previews: only the cloud profile has this group (the local profile has no manifest repository)",
  );
  assert.equal(loadConfig({ path: here("../examples/config/local.json") }).previews, undefined);
  assert.equal(loadConfig({ path: here("../examples/config/acme.json") }).previews!.stepMinutes, 15);
});

test("the publish workflow: the schedule from the configuration; the job previews on schedule and by hand; publish after it, whatever its result", () => {
  for (const minutes of PREVIEW_STEP_MINUTES) {
    const text = renderRepoFile("manifest-publish.yml", TEMPLATE, parseConfig(JSON.stringify(withMinutes(minutes)), "x"));
    assert.ok(text.includes(`  schedule:\n    - cron: "${previewStepCron(minutes)}"\n`), String(minutes));
  }
  // Without the previews group (today's configuration): no schedule, no job previews, publish as before (review S1).
  const today = renderRepoFile("manifest-publish.yml", TEMPLATE, loadConfig());
  assert.ok(!/schedule|previews/.test(today), today);
  assert.match(
    today,
    /\n  publish:\n    if: github\.ref == 'refs\/heads\/main' && \(github\.event_name != 'workflow_run' \|\| github\.event\.workflow_run\.conclusion == 'success'\)\n/,
  );
  const text = renderRepoFile("manifest-publish.yml", TEMPLATE, parseConfig(JSON.stringify(withMinutes(60)), "x"));
  const previews = text.slice(text.indexOf("\n  previews:\n"), text.indexOf("\n  publish:\n"));
  const publish = text.slice(text.indexOf("\n  publish:\n"));
  assert.match(
    previews,
    /\n    if: github\.ref == 'refs\/heads\/main' && \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\)\n/,
  );
  assert.match(previews, /\n    timeout-minutes: 10\n/);
  assert.match(previews, /run: node platform\/infra\/scripts\/previews-ci\.ts --apps apps\n/);
  assert.match(previews, /providers\/manifests\n/);
  // A failed, cancelled-by-timeout or skipped previews job never stops the publish: needs plus a status function.
  assert.match(publish, /\n    needs: \[previews\]\n/);
  assert.match(publish, /\n    if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main' && /);
  assert.ok(!/fetch-depth/.test(previews), "the step needs no history");
});

const actionlint = spawnSync("actionlint", ["-version"], { encoding: "utf8" });
test("the rendered publish workflow passes actionlint", { skip: actionlint.status !== 0 }, () => {
  const dir = join(work, ".github", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest-publish.yml"), renderRepoFile("manifest-publish.yml", TEMPLATE, parseConfig(JSON.stringify(withMinutes(60)), "x")));
  const run = spawnSync("actionlint", ["-no-color", "-ignore", 'workflow "manifest checks"', join(dir, "manifest-publish.yml")], {
    encoding: "utf8",
    cwd: work,
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
});
