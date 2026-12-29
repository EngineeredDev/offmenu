// The two preview workflows `offmenu init` writes,
// parsed back from their text (not matched as text), and their scripts run in bash against a fake curl and the event
// files GitHub would give them. actionlint runs on both files when it is installed (skipped otherwise).
//   mise exec -- npx vitest run cli/preview-workflow.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { previewStepWords } from "../generator/records.ts";
import { checkPreviewRequest, requestObjectName } from "../reaper/previews.ts";
import { previewProvider } from "./offmenu.ts";
import { PREVIEW_ACTIONS, PREVIEW_ARTIFACT, PREVIEW_CALLER_PATH, PREVIEW_TRUSTED_PATH, previewWorkflowFiles, previewWorkflows } from "./lib/static.ts";
import type { PreviewWorkflowOptions } from "./lib/static.ts";

// any: parsed workflow documents, reached into by key.
type Json = any;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const work = mkdtempSync(join(tmpdir(), "offmenu-preview-workflow-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const OPTIONS: PreviewWorkflowOptions = {
  app: "site",
  domain: "example.com",
  branch: "main",
  repository: "example-org/site",
  bucket: "offmenu-manifests-example",
  provider: "projects/123456/locations/global/workloadIdentityPools/offmenu-github-previews/providers/previews",
  build: "npm ci && npm run build",
  out: "dist",
  stepMinutes: 60,
  stepWords: "about an hour",
};
const FILES = previewWorkflowFiles(OPTIONS);

/**
 * The YAML of cli/lib/static.ts workflowYaml read back: block mappings and lists, `- key: value` list items, plain,
 * double-quoted (JSON) and `|` scalars, `{}` and `[]`, comments. Anything else throws.
 */
function parseWorkflow(text: string): Json {
  const raw = text.split("\n");
  const lines: { indent: number; text: string; n: number }[] = [];
  raw.forEach((line, n) => lines.push({ indent: line.length - line.trimStart().length, text: line.trim(), n }));
  let i = 0;
  const skip = () => {
    while (i < lines.length && (lines[i].text === "" || lines[i].text.startsWith("#"))) i += 1;
  };
  const scalar = (s: string): Json => {
    if (s.startsWith('"')) return JSON.parse(s);
    const plain = s.replace(/ #.*$/, "");
    if (plain === "{}") return {};
    if (plain === "[]") return [];
    if (plain === "true" || plain === "false") return plain === "true";
    if (/^-?[0-9]+$/.test(plain)) return Number(plain);
    if (!/^[A-Za-z_./][A-Za-z0-9_./@-]*$/.test(plain)) throw new Error(`line ${lines[i - 1]?.n}: not a plain scalar: ${plain}`);
    return plain;
  };
  const literal = (indent: number): string => {
    const body: string[] = [];
    let inner = -1;
    while (i < lines.length && (lines[i].text === "" || lines[i].indent > indent)) {
      if (lines[i].text !== "" && inner < 0) inner = lines[i].indent;
      body.push(lines[i].text === "" ? "" : raw[lines[i].n].slice(inner));
      i += 1;
    }
    while (body.length && body[body.length - 1] === "") body.pop();
    return `${body.join("\n")}\n`;
  };
  function block(indent: number): Json {
    skip();
    return lines[i].text.startsWith("- ") ? list(indent) : map(indent);
  }
  function map(indent: number): Json {
    const out: Json = {};
    for (skip(); i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith("- "); skip()) {
      const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?: (.*))?$/.exec(lines[i].text);
      if (!m) throw new Error(`line ${lines[i].n}: not key: value`);
      if (Object.hasOwn(out, m[1])) throw new Error(`line ${lines[i].n}: duplicate key ${m[1]}`);
      i += 1;
      if (m[2] === "|") out[m[1]] = literal(indent);
      else if (m[2] === undefined) {
        skip();
        out[m[1]] = block(lines[i].indent);
      } else out[m[1]] = scalar(m[2]);
    }
    if (i < lines.length && lines[i].indent > indent) throw new Error(`line ${lines[i].n}: unexpected indentation`);
    return out;
  }
  function list(indent: number): Json {
    const out: Json[] = [];
    for (skip(); i < lines.length && lines[i].indent === indent && lines[i].text.startsWith("- "); skip()) {
      const rest = lines[i].text.slice(2);
      if (/^[A-Za-z_][A-Za-z0-9_-]*:( |$)/.test(rest)) {
        lines[i] = { indent: indent + 2, text: rest, n: lines[i].n };
        out.push(map(indent + 2));
      } else {
        i += 1;
        out.push(scalar(rest));
      }
    }
    return out;
  }
  const doc = map(0);
  skip();
  if (i < lines.length) throw new Error(`line ${lines[i].n}: left over`);
  return doc;
}

const caller = parseWorkflow(FILES.caller);
const trusted = parseWorkflow(FILES.trusted);
const steps = (job: string): Json[] => trusted.jobs[job].steps;
const allUses = [caller, trusted].flatMap((doc) =>
  Object.values(doc.jobs as Record<string, Json>).flatMap((job) => [job.uses, ...(job.steps ?? []).map((s: Json) => s.uses)].filter(Boolean)),
);

test("the text parses back to exactly the data previewWorkflows builds", () => {
  const data = previewWorkflows(OPTIONS);
  assert.deepEqual(caller, data.caller);
  assert.deepEqual(trusted, data.trusted);
});

test("every uses: is a full commit; download-artifact is at a commit of 4.1.3 or later (GHSA-cxww-7g56-2vh6)", () => {
  // Commits checked by hand, with the version beside each: a new pin is added here with its version.
  const DOWNLOAD_ARTIFACT_ALLOWED: Record<string, string> = { fa0a91b85d4f404e444e00e005971372dc801d16: "4.1.8" };
  for (const uses of allUses.filter((u: string) => !u.startsWith(`${OPTIONS.repository}/`))) assert.match(uses, /^[a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40}$/, uses);
  const download = allUses.filter((u: string) => u.startsWith("actions/download-artifact@"));
  assert.equal(download.length, 1);
  const version = DOWNLOAD_ARTIFACT_ALLOWED[download[0].split("@")[1]];
  assert.ok(version, `${download[0]} is not an allowed commit`);
  const [major, minor, patch] = version.split(".").map(Number);
  assert.ok(major > 4 || (major === 4 && (minor > 1 || (minor === 1 && patch >= 3))), version);
  assert.equal(download[0], PREVIEW_ACTIONS.downloadArtifact);
});

test("the caller: the four activity types into the deploy branch, no permissions of its own, the trusted file by its full path on the branch", () => {
  assert.deepEqual(caller.on, { pull_request: { types: ["opened", "synchronize", "reopened", "closed"], branches: ["main"] } });
  assert.deepEqual(caller.permissions, {});
  assert.deepEqual(Object.keys(caller.jobs), ["preview"]);
  // actions: read for the upload job's artifact list (permissions are only narrowed by a called workflow).
  assert.deepEqual(caller.jobs.preview.permissions, { actions: "read", contents: "read", "id-token": "write", "pull-requests": "write" });
  assert.equal(caller.jobs.preview.uses, `example-org/site/${PREVIEW_TRUSTED_PATH}@main`);
  assert.ok(!caller.jobs.preview.uses.startsWith("./"), "a ./ call runs the pull request's own copy");
  assert.equal(caller.jobs.preview.with, undefined);
  assert.equal(caller.jobs.preview.secrets, undefined);
});

test("permissions: decide reads pull requests only; build reads contents with no identity token; only upload holds one, and actions: read", () => {
  assert.deepEqual(trusted.on, { workflow_call: {} }, "no inputs, no secrets");
  assert.deepEqual(trusted.permissions, {});
  assert.deepEqual(trusted.jobs.decide.permissions, { "pull-requests": "read" });
  assert.deepEqual(trusted.jobs.build.permissions, { contents: "read" });
  assert.deepEqual(trusted.jobs.upload.permissions, { actions: "read", "id-token": "write", "pull-requests": "write" });
  for (const [name, job] of Object.entries(trusted.jobs as Record<string, Json>))
    if (name !== "upload") assert.equal(job.permissions["id-token"], undefined, name);
});

test("build: checks out github.sha without credentials, runs the build, hands over one artifact; nothing reads its outputs", () => {
  const [checkout, build, pack, upload] = steps("build");
  assert.equal(checkout.uses, PREVIEW_ACTIONS.checkout);
  assert.deepEqual(checkout.with, { ref: "${{ github.sha }}", "persist-credentials": false });
  assert.equal(build.run, "npm ci && npm run build\n");
  assert.equal(pack.run, 'tar -czf "$RUNNER_TEMP/site.tar.gz" -C "dist" .\n');
  assert.equal(upload.uses, PREVIEW_ACTIONS.uploadArtifact);
  assert.deepEqual(upload.with, {
    name: PREVIEW_ARTIFACT,
    path: "${{ runner.temp }}/site.tar.gz",
    "retention-days": 1,
    "if-no-files-found": "error",
    "compression-level": 0,
  });
  assert.equal(trusted.jobs.build.outputs, undefined);
  assert.equal(trusted.jobs.build.if, "needs.decide.outputs.action == 'deploy'");
  assert.ok(!JSON.stringify(trusted).includes("needs.build.outputs"));
});

test("upload: needs decide and build only, runs for a close while build is skipped, no checkout, cache or setup action", () => {
  const upload = trusted.jobs.upload;
  assert.deepEqual(upload.needs, ["decide", "build"]);
  assert.equal(
    upload.if,
    "${{ !cancelled() && (needs.decide.outputs.action == 'close' || (needs.decide.outputs.action == 'deploy' && needs.build.result == 'success')) }}",
  );
  for (const step of upload.steps) if (step.uses) assert.match(step.uses, /^(actions\/download-artifact|google-github-actions\/auth)@/, step.uses);
  // Review S3: no concurrency group. Its name would be guessable, and a pull request's own workflow could take the same
  // group with cancel-in-progress and cancel another pull request's close upload. The step orders requests by the
  // server's creation time instead.
  assert.equal(upload.concurrency, undefined);
  for (const job of Object.values(trusted.jobs as Record<string, Json>)) assert.equal(job.concurrency, undefined);
});

test("no run: script of decide or upload holds ${{ }}; env takes only the token, the number, the head SHA, decide's outputs and the access token", () => {
  const allowed = new Set([
    "${{ github.token }}",
    "${{ github.event.number }}",
    "${{ github.event.pull_request.head.sha }}",
    "${{ needs.decide.outputs.action }}",
    "${{ needs.decide.outputs.event }}",
    "${{ needs.decide.outputs.number }}",
    "${{ steps.auth.outputs.auth_token }}",
  ]);
  for (const job of ["decide", "upload"]) {
    for (const step of steps(job)) {
      if (step.run) assert.ok(!step.run.includes("${{"), `${job}: ${step.name ?? step.id}`);
      for (const value of Object.values(step.env ?? {})) assert.ok(allowed.has(value as string), `${job}: ${value}`);
    }
  }
  for (const value of Object.values(steps("decide")[0].env)) assert.ok(!String(value).includes("needs."), "decide reads no job outputs");
  assert.deepEqual(Object.keys(trusted.jobs.decide.outputs), ["action", "event", "number"]);
});

test("the download names offmenu-site into a folder outside the workspace, after a step that refuses anything but exactly that one artifact", () => {
  const list = steps("upload");
  const at = list.findIndex((s: Json) => s.uses === PREVIEW_ACTIONS.downloadArtifact);
  assert.deepEqual(list[at].with, { name: PREVIEW_ARTIFACT, path: `\${{ runner.temp }}/${PREVIEW_ARTIFACT}` });
  assert.ok(!list[at].with.path.includes("github.workspace"));
  const check = list[at - 1];
  assert.match(check.run, /actions\/runs\/\$GITHUB_RUN_ID\/artifacts/);
  assert.match(check.run, /\.total_count == 1 and \(\.artifacts \| length\) == 1 and \.artifacts\[0\]\.name == "offmenu-site"/);
  assert.match(list[at + 1].run, /exactly one regular file, site\.tar\.gz/);
  // The sign-in comes after every check of the artifact, with no credentials file.
  const auth = list.findIndex((s: Json) => s.uses === PREVIEW_ACTIONS.auth);
  assert.ok(auth > at + 1);
  assert.deepEqual(list[auth].with, { workload_identity_provider: OPTIONS.provider, create_credentials_file: false, export_environment_variables: false });
});

// ---------------------------------------------------------------------------------------------
// The scripts, run.

test("upload, the artifact's content: one regular file named site.tar.gz, or the job stops", () => {
  const list = steps("upload");
  const { run } = list[list.findIndex((s: Json) => s.uses === PREVIEW_ACTIONS.downloadArtifact) + 1];
  const refusal = /the artifact must hold exactly one regular file, site\.tar\.gz/;
  const check = (fill: (dir: string) => void) => {
    const temp = mkdtempSync(join(work, "artifact-"));
    const dir = join(temp, PREVIEW_ARTIFACT);
    mkdirSync(dir);
    fill(dir);
    return spawnSync("bash", ["-c", run], { encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: temp } });
  };
  const site = (dir: string) => writeFileSync(join(dir, "site.tar.gz"), "x");
  const refused: Record<string, (dir: string) => void> = {
    empty: () => {},
    "another name": (dir) => writeFileSync(join(dir, "other.tar.gz"), "x"),
    "a second file": (dir) => {
      site(dir);
      writeFileSync(join(dir, "extra"), "x");
    },
    "a link": (dir) => symlinkSync("/etc/hosts", join(dir, "site.tar.gz")),
    "a folder": (dir) => mkdirSync(join(dir, "site.tar.gz")),
  };
  for (const [name, fill] of Object.entries(refused)) {
    const result = check(fill);
    assert.equal(result.status, 1, name);
    assert.match(result.stdout, refusal, name);
  }
  // The size check after it uses GNU stat, which macOS does not have: there only the refusal's absence says it passed.
  const accepted = check(site);
  assert.doesNotMatch(accepted.stdout, refusal);
  if (process.platform === "linux") assert.equal(accepted.status, 0, accepted.stderr);
});

const bin = join(work, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "curl"),
  `#!/bin/bash
# A stand-in for curl: the pulls API answers $FAKE_PULL (or fails when it is empty); uploads are copied to $FAKE_OUT.
printf '%s\\n' "$*" >> "$FAKE_OUT/calls"
url="\${@: -1}"
data=""; prev=""
for a in "$@"; do [ "$prev" = --data-binary ] && data="\${a#@}"; prev="$a"; done
case "$url" in
  */pulls/*) [ -n "$FAKE_PULL" ] || exit 22; printf '%s' "$FAKE_PULL" ;;
  */artifacts*) printf '%s' "$FAKE_ARTIFACTS" ;;
  */comments*) [ -n "$data" ] && cat "$data" > /dev/null; printf '[]' ;;
  *storage.googleapis.com*) name="\${url##*name=}"; cp "$data" "$FAKE_OUT/$(printf '%s' "$name" | tr '%' '_')"; printf '200' ;;
  *) exit 22 ;;
esac
`,
);
writeFileSync(join(bin, "sha256sum"), '#!/bin/bash\nshasum -a 256 "$@"\n');
for (const f of ["curl", "sha256sum"]) chmodSync(join(bin, f), 0o755);
const haveJq = spawnSync("jq", ["--version"]).status === 0;

/** Runs one step's script as GitHub would: bash -e, the step's env, an event file, a fake curl. */
function runStep(script: string, { env, event, pull, artifacts }: { env: Record<string, string>; event: Json; pull?: Json; artifacts?: Json }) {
  const dir = mkdtempSync(join(work, "run-"));
  writeFileSync(join(dir, "event.json"), JSON.stringify(event));
  writeFileSync(join(dir, "output"), "");
  const result = spawnSync("bash", ["-e", "-c", script], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: join(dir, "event.json"),
      GITHUB_OUTPUT: join(dir, "output"),
      GITHUB_API_URL: "https://api.github.example",
      GITHUB_REPOSITORY: "example-org/site",
      GITHUB_REPOSITORY_ID: "123456789",
      GITHUB_RUN_ID: "1234567890",
      GITHUB_RUN_ATTEMPT: "1",
      RUNNER_TEMP: dir,
      FAKE_OUT: dir,
      FAKE_PULL: pull === undefined ? "" : JSON.stringify(pull),
      FAKE_ARTIFACTS: JSON.stringify(artifacts ?? {}),
      ...env,
    },
  });
  const outputs = Object.fromEntries(
    readFileSync(join(dir, "output"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(/=(.*)/s).slice(0, 2)),
  );
  return { ...result, outputs, dir };
}

const HEAD = "d".repeat(40);
const event = (action: string, edit: Json = {}) => ({
  action,
  number: 7,
  repository: { id: 123456789 },
  pull_request: { base: { ref: "main" }, head: { sha: HEAD, repo: { id: 123456789 } }, user: { type: "User", id: 4567890 }, ...edit },
});
const decide = (action: string, pull: Json, edit: Json = {}) =>
  runStep(steps("decide")[0].run, { env: { GH_TOKEN: "t", NUMBER: "7", HEAD_SHA: HEAD }, event: event(action, edit), pull }).outputs;

test(
  "decide, close: a close request whoever closed it, but none while the pulls API says the pull request is open (a re-run or replay)",
  { skip: !haveJq },
  () => {
    assert.deepEqual(decide("closed", { state: "closed", head: { sha: HEAD } }), { action: "close", event: "closed", number: "7" });
    // Item 1 of the reviews: a re-run of the close run after the pull request was reopened.
    assert.deepEqual(decide("closed", { state: "open", head: { sha: HEAD } }), { action: "none", event: "closed", number: "7" });
    // The API failing never loses a close: a close only narrows.
    assert.equal(decide("closed", undefined).action, "close");
    // No fork or author check on a close: the payload of a merged or forked pull request may lack them.
    assert.equal(decide("closed", { state: "closed" }, { head: {}, user: {} }).action, "close");
  },
);

test("decide, deploy: only the same repository, a person, into the deploy branch, open now at the event's head", { skip: !haveJq }, () => {
  const open = { state: "open", head: { sha: HEAD } };
  assert.deepEqual(decide("synchronize", open), { action: "deploy", event: "synchronize", number: "7" });
  assert.equal(decide("opened", open).action, "deploy");
  assert.equal(decide("reopened", open).action, "deploy");
  assert.equal(decide("synchronize", open, { head: { sha: HEAD, repo: { id: 999 } } }).action, "none", "a fork");
  assert.equal(decide("synchronize", open, { head: { sha: HEAD, repo: null } }).action, "none", "a deleted fork");
  assert.equal(decide("synchronize", open, { user: { type: "Bot", id: 1 } }).action, "none", "a bot");
  assert.equal(decide("synchronize", open, { base: { ref: "dev" } }).action, "none", "another base branch");
  assert.equal(decide("synchronize", { state: "open", head: { sha: "e".repeat(40) } }).action, "none", "a re-run of an old head");
  assert.equal(decide("synchronize", { state: "closed", head: { sha: HEAD } }).action, "none", "a re-run after the close");
  assert.equal(decide("synchronize", undefined).action, "none", "the API failing");
  for (const other of ["labeled", "edited", "assigned"]) assert.equal(decide(other, open).action, "none", other);
});

test("upload, request: the request the step reads, from the event and the run; the site first; a close names no site", { skip: !haveJq }, () => {
  const request = steps("upload").find((s: Json) => s.name === "Request").run;
  const withSite = `mkdir -p "$RUNNER_TEMP/${PREVIEW_ARTIFACT}" && printf site > "$RUNNER_TEMP/${PREVIEW_ARTIFACT}/site.tar.gz"\n${request}`;
  const deployEnv = { GH_TOKEN: "t", TOKEN: "x", ACTION: "deploy", EVENT: "synchronize", NUMBER: "7" };
  const run = runStep(withSite, { env: deployEnv, event: event("synchronize"), pull: { state: "open", head: { sha: HEAD } } });
  assert.equal(run.status, 0, run.stderr);
  const calls = readFileSync(join(run.dir, "calls"), "utf8").trim().split("\n");
  assert.equal(calls.length, 3);
  assert.match(calls[0], /ifGenerationMatch=0&name=preview-requests%2Fsite%2F7%2F[0-9a-f]{64}\.tar\.gz$/);
  assert.match(calls[1], /\/pulls\/7$/, "the pull request is checked again just before the request");
  assert.match(calls[2], /ifGenerationMatch=0&name=preview-requests%2Fsite%2F7%2F1234567890-1-deploy\.json$/);
  // Review S2: a pull request closed (or moved to another head) while the build ran, or an API failure: no deploy request.
  for (const [pull, status] of [
    [{ state: "closed", head: { sha: HEAD } }, 0],
    [{ state: "open", head: { sha: "e".repeat(40) } }, 0],
    [undefined, 1],
  ] as [Json, number][]) {
    const late = runStep(withSite, { env: deployEnv, event: event("synchronize"), pull });
    assert.equal(late.status, status, `${JSON.stringify(pull)}: ${late.stdout}${late.stderr}`);
    assert.ok(!readFileSync(join(late.dir, "calls"), "utf8").includes("-deploy.json"), JSON.stringify(pull));
  }
  const body: Json = JSON.parse(readFileSync(join(run.dir, "preview-requests_2Fsite_2F7_2F1234567890-1-deploy.json"), "utf8"));
  const name = requestObjectName("preview-requests/site/7/1234567890-1-deploy.json")!;
  checkPreviewRequest(body, name as never);
  assert.equal(body.action, "deploy");
  assert.deepEqual([body.event, body.headRepositoryId, body.sha, body.authorId], ["synchronize", "123456789", HEAD, "4567890"]);
  const close = runStep(request, { env: { TOKEN: "x", ACTION: "close", EVENT: "closed", NUMBER: "7" }, event: {} });
  assert.equal(close.status, 0, close.stderr);
  checkPreviewRequest(
    JSON.parse(readFileSync(join(close.dir, "preview-requests_2Fsite_2F7_2F1234567890-1-close.json"), "utf8")),
    requestObjectName("preview-requests/site/7/1234567890-1-close.json") as never,
  );
  // A decision that is not one of the four, or a bad number, writes nothing.
  for (const env of [
    { ACTION: "deploy", EVENT: "labeled", NUMBER: "7" },
    { ACTION: "close", EVENT: "closed", NUMBER: "07" },
  ]) {
    const refused = runStep(request, { env: { TOKEN: "x", ...env }, event: event("synchronize") });
    assert.notEqual(refused.status, 0);
    assert.ok(!existsSync(join(refused.dir, "calls")));
  }
  // An event value that is not a number or hex stops the deploy before any upload.
  const hostile = runStep(withSite, {
    env: { GH_TOKEN: "t", TOKEN: "x", ACTION: "deploy", EVENT: "opened", NUMBER: "7" },
    event: event("opened", { head: { sha: '"; touch /tmp/x; "', repo: { id: 123456789 } } }),
  });
  assert.notEqual(hostile.status, 0);
  assert.ok(!existsSync(join(hostile.dir, "calls")));
});

test("upload, the artifact list: exactly one artifact named offmenu-site, or the job stops", { skip: !haveJq }, () => {
  const check = steps("upload")[0].run;
  const ok = runStep(check, { env: { GH_TOKEN: "t" }, event: {}, artifacts: { total_count: 1, artifacts: [{ name: PREVIEW_ARTIFACT }] } });
  assert.equal(ok.status, 0, ok.stderr);
  for (const artifacts of [
    { total_count: 2, artifacts: [{ name: PREVIEW_ARTIFACT }, { name: "other" }] },
    { total_count: 1, artifacts: [{ name: "other" }] },
    { total_count: 0, artifacts: [] },
  ])
    assert.notEqual(runStep(check, { env: { GH_TOKEN: "t" }, event: {}, artifacts }).status, 0, JSON.stringify(artifacts));
});

const actionlint = spawnSync("actionlint", ["-version"], { encoding: "utf8" });
test("both files pass actionlint", { skip: actionlint.status !== 0 }, () => {
  const dir = join(work, "lint", ".github", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "offmenu-preview-pr.yml"), FILES.caller);
  writeFileSync(join(dir, "offmenu-preview.yml"), FILES.trusted);
  const run = spawnSync("actionlint", ["-no-color", join(dir, "offmenu-preview-pr.yml"), join(dir, "offmenu-preview.yml")], {
    encoding: "utf8",
    cwd: join(work, "lint"),
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
});

test("offmenu init writes both preview workflows for a parent with previews: true, and needs --github-repository", () => {
  const apps = join(work, "apps");
  mkdirSync(apps);
  writeFileSync(
    join(apps, "site.yaml"),
    'name: site\ndescription: A preview parent.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  githubRepositoryId: "123456789"\ntype: static\naccess:\n  everyone: true\npreviews: true\n',
  );
  const repo = join(work, "repo");
  mkdirSync(repo);
  const cli = (...args: string[]) => spawnSync(process.execPath, [here("./offmenu.ts"), ...args], { encoding: "utf8" });
  // Today's configuration has no previews group (the grants are not applied): init writes no preview workflow.
  const early = cli("init", "site", "--apps", apps, "--repo", repo, "--build", "true", "--out", "site", "--github-repository", "example-org/site", "--json");
  assert.equal(early.status, 2);
  assert.equal(JSON.parse(early.stdout).error.code, "previews_not_prepared");
  assert.ok(!existsSync(join(repo, PREVIEW_TRUSTED_PATH)));
  // After the apply: the configuration with the previews group.
  const applied = join(work, "applied.json");
  writeFileSync(applied, JSON.stringify({ ...JSON.parse(readFileSync(here("../generator/platform.json"), "utf8")), previews: { stepMinutes: 60 } }));
  const config = loadConfig({ path: applied });
  const missing = cli("init", "site", "--apps", apps, "--repo", repo, "--build", "true", "--out", "site", "--config", applied);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /needs --github-repository/);
  const written = cli(
    "init",
    "site",
    "--apps",
    apps,
    "--repo",
    repo,
    "--build",
    "true",
    "--out",
    "site",
    "--github-repository",
    "example-org/site",
    "--config",
    applied,
  );
  assert.equal(written.status, 0, written.stderr);
  const minutes = config.previews!.stepMinutes;
  const expected = previewWorkflowFiles({
    app: "site",
    domain: config.domain,
    branch: config.github.deployBranch,
    repository: "example-org/site",
    bucket: config.manifests.bucket,
    provider: previewProvider(config),
    build: "true",
    out: "site",
    stepMinutes: minutes,
    stepWords: previewStepWords(minutes),
  });
  assert.equal(readFileSync(join(repo, PREVIEW_CALLER_PATH), "utf8"), expected.caller);
  assert.equal(readFileSync(join(repo, PREVIEW_TRUSTED_PATH), "utf8"), expected.trusted);
  assert.match(expected.trusted, /live within about an hour/);
  assert.match(previewProvider(config), /\/workloadIdentityPools\/offmenu-github-previews\/providers\/previews$/);
});
