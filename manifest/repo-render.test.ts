// Run: mise exec -- npx vitest run manifest/repo-render.test.ts
// The manifest repository's own files hold {{key}} values; with today's configuration the
// export writes the bytes it wrote before they were values.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { DEFAULT_CONFIG, loadConfig } from "../config/load.ts";
import { renderRepoFile } from "./repo-render.ts";

const today = loadConfig({ path: DEFAULT_CONFIG });
const template = (path: string) => readFileSync(fileURLToPath(new URL(`./repo/${path}`, import.meta.url)), "utf8");
const render = (path: string) => renderRepoFile(path, template(path), today);

test("today's configuration gives the files the manifest repository has", () => {
  assert.equal(render("known-groups.json"), '{\n  "groups": [\n    "offmenu-users"\n  ]\n}\n');
  assert.equal(render("github-users.json"), '{\n  "users": [\n    { "id": 100000001, "login": "example-org", "email": "olivia@example.org" }\n  ]\n}\n');
  assert.match(
    render("CODEOWNERS"),
    /\n\*                   @example-org\n\/apps\/portal\.yaml   @example-org\n\/\.github\/           @example-org\n\/platform\/          @example-org\n$/,
  );
  const publish = render("workflows/manifest-publish.yml");
  assert.match(publish, /\n    branches: \[main\]\n/);
  assert.match(publish, /\n    if: github\.ref == 'refs\/heads\/main' && /);
  assert.match(publish, /\n          ref: main\n/);
  assert.match(
    publish,
    /\n          workload_identity_provider: projects\/210987654321\/locations\/global\/workloadIdentityPools\/offmenu-github\/providers\/manifests\n/,
  );
  const reaper = render("workflows/reaper-report.yml");
  assert.match(reaper, /providers\/reaper\n/);
  assert.match(reaper, /no run can act before 2027-01-25\)\. Red, with an\n/);
  assert.match(render("workflows/manifest-checks.yml"), /\n    branches: \[main\]\n/);
});

test("a rendered file keeps the expressions GitHub Actions reads, and has no value left", () => {
  for (const path of [
    "workflows/manifest-checks.yml",
    "workflows/manifest-publish.yml",
    "workflows/reaper-report.yml",
    "workflows/review-relay.yml",
    "CODEOWNERS",
    "known-groups.json",
    "github-users.json",
    "README.md",
  ]) {
    const text = render(path);
    assert.ok(!/(?<!\$)\{\{[A-Za-z]/.test(text), path);
  }
  assert.match(render("workflows/manifest-checks.yml"), /\$\{\{ github\.event\.pull_request\.number \|\| github\.event\.workflow_run\.head_branch \}\}/);
});

test("a key the configuration does not have, or that is not one value, is an error naming the file and the key", () => {
  assert.throws(
    () => renderRepoFile("a.yml", "x: {{no.such.key}}", today),
    /^Error: a\.yml: \{\{no\.such\.key\}\} is not a value of the platform configuration$/,
  );
  assert.throws(() => renderRepoFile("a.yml", "x: {{gcp.labels}}", today), /\{\{gcp\.labels\}\} is not a value/);
  assert.throws(() => renderRepoFile("a.yml", "x: {{constructor}}", today), /\{\{constructor\}\} is not a value/);
  assert.equal(renderRepoFile("a.yml", "x: ${{ github.token }} {{gcp.project}}", today), "x: ${{ github.token }} not-a-google-project");
});

test("a {{ that is not {{key}} is refused, naming the file; GitHub's ${{ is not", () => {
  for (const text of ["x: {{ gcp.project }}", "x: {{gcp.project}", "x: {{ }}", "x: {{gcp project}}"]) {
    assert.throws(
      () => renderRepoFile("a.yml", text, today),
      /^Error: a\.yml: a "\{\{" is left that is not \{\{key\}\}: write a value as \{\{key\}\}, with no spaces$/,
      text,
    );
  }
  assert.equal(renderRepoFile("a.yml", "x: ${{ github.token }}", today), "x: ${{ github.token }}");
});

test("Lines between {{?previews}} and {{/previews}} only with the previews group, {{!previews}} only without; markers never written", () => {
  const text = "a\n{{?previews}}\nb {{previews.stepMinutes}}\n{{/previews}}\n{{!previews}}\nc\n{{/previews}}\nd\n";
  assert.equal(renderRepoFile("x.yml", text, today), "a\nc\nd\n");
  assert.equal(renderRepoFile("x.yml", text, { ...today, previews: { stepMinutes: 30, stepCron: "*/30 * * * *" } }), "a\nb 30\nd\n");
  assert.throws(() => renderRepoFile("x.yml", "{{?local}}\nx\n{{/local}}\n", today), /names no optional group/);
  assert.equal(today.previews, undefined, "today's configuration has no previews group");
});
