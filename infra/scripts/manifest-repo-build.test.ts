// Run: mise exec -- npx vitest run infra/scripts/manifest-repo-build.test.ts
// The manifest repository's tree (deterministic: two builds give the same bytes) and
// an end-to-end run of its exported checks on a local git repository, without GitHub.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll as after, test } from "vitest";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

import { classify } from "../../manifest/checks.ts";
import { closure } from "./deploy-action-build.ts";
import { buildContent, compareTree, grantedContent, treeFiles, writeTree } from "./manifest-repo-build.ts";
import { MANIFESTS_PUBLISH_REF, MANIFESTS_REPOSITORY_ID, REAPER_REPORT_REF } from "./validate-plan.ts";
import { renderedFrom, tfVar } from "./tf-render.ts";
import type { Report } from "../../manifest/checks.ts";
import type { Tree, TreeEntry } from "../../manifest/gitdata.ts";
import type { StorageRequestInit } from "../../providers/storage/gcs.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const fixture = (name: string) => readFileSync(here(`fixtures/manifest-repo/${name}`), "utf8");
const AUTHOR = "100000001"; // example-org in manifest/repo/github-users.json
const work = mkdtempSync(join(tmpdir(), "offmenu-manifest-repo-"));
after(() => rmSync(work, { recursive: true, force: true }));

test("the tree is self-contained: apps, checks with no imports outside platform/ or node:, repo files", () => {
  const files = Object.keys(treeFiles());
  for (const path of [
    "apps/manuals.yaml",
    "apps/notes.yaml",
    "apps/static-test.yaml",
    "platform/manifest/checks.ts",
    "platform/manifest/gate.ts",
    "platform/manifest/gitdata.ts",
    "platform/manifest/run-checks.ts",
    "platform/manifest/schema.json",
    "platform/manifest/validate.ts",
    ".github/CODEOWNERS",
    ".github/workflows/manifest-checks.yml",
    ".github/workflows/review-relay.yml",
    ".github/workflows/manifest-publish.yml",
    ".github/workflows/reaper-report.yml",
    "README.md",
    "known-groups.json",
    "github-users.json",
  ]) {
    assert.ok(files.includes(path), path);
  }
  assert.ok(!files.some((f) => f.startsWith("apps/") && !f.endsWith(".yaml")), "only manifests in apps/");
});

test("an imported .ts file goes into the tree under the same rule: node: imports only; its type-only imports stay out", () => {
  const root = join(work, "ts-root");
  const files = {
    "manifest/run-checks.ts": 'import { helper } from "./helper.ts";\n',
    "manifest/gate.ts": "",
    "infra/scripts/publish-ci.ts": "",
    "infra/scripts/previews-ci.ts": "",
    "reaper/report.ts": "",
    "manifest/helper.ts": 'import { readFileSync } from "node:fs";\nimport type { T } from "./types.ts";\nexport const helper = readFileSync;\n',
    "manifest/types.ts": "export type T = 1;\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  mkdirSync(join(root, "apps"));
  const tree = Object.keys(treeFiles(root, join(root, "apps"))).filter((f) => f.startsWith("platform/"));
  assert.deepEqual(tree, [
    "platform/infra/scripts/previews-ci.ts",
    "platform/infra/scripts/publish-ci.ts",
    "platform/manifest/gate.ts",
    "platform/manifest/helper.ts",
    "platform/manifest/run-checks.ts",
    "platform/reaper/report.ts",
  ]);
  writeFileSync(join(root, "manifest/helper.ts"), 'import { test } from "vitest";\nexport const helper = test;\n');
  assert.throws(
    () => treeFiles(root, join(root, "apps")),
    /manifest\/helper\.ts: imports vitest; the manifest repository has no install step, so only node: modules are allowed/,
  );
});

// The three entry points' files, each once under platform/ (cleanup C5: one tree, not checks/,
// publish/ and reaper/). Each list is exactly what its entry imports or reads.
const PLATFORM_CHECKS = [
  "platform/config/load.ts",
  // The validator takes the identity provider's service account shape and reserved groups.
  "platform/generator/objects.ts",
  "platform/generator/platform.json",
  "platform/generator/records.ts",
  "platform/manifest/checks.ts",
  "platform/manifest/gate.ts",
  "platform/manifest/gitdata.ts",
  "platform/manifest/run-checks.ts",
  "platform/manifest/schema.json",
  "platform/manifest/services.json",
  "platform/manifest/services.ts",
  "platform/manifest/settings.ts",
  "platform/manifest/validate.ts",
  "platform/providers/identity/dev.ts",
  "platform/providers/identity/index.ts",
  "platform/providers/identity/twingate.ts",
];
const PLATFORM_PUBLISH = [
  "platform/config/load.ts",
  "platform/generator/cli.ts",
  // The Flux layouts (the per-app layout's flux/ folder).
  "platform/generator/flux.ts",
  "platform/generator/generate.ts",
  // The shared object helpers.
  "platform/generator/objects.ts",
  "platform/generator/platform.json",
  "platform/generator/records.ts",
  // Who holds a preview slot (the slot claims).
  "platform/generator/slots.ts",
  "platform/infra/scripts/publish-ci.ts",
  "platform/infra/scripts/publish-plan.ts",
  "platform/infra/scripts/slot-claims.ts",
  "platform/manifest/schema.json",
  "platform/manifest/services.json",
  "platform/manifest/services.ts",
  "platform/manifest/settings.ts",
  "platform/manifest/validate.ts",
  // The identity provider the generator reads its claims and access objects from.
  "platform/providers/identity/dev.ts",
  "platform/providers/identity/index.ts",
  "platform/providers/identity/twingate.ts",
  // The generator's secrets providers (providers/secrets/).
  "platform/providers/secrets/index.ts",
  "platform/providers/secrets/kubernetes.ts",
  "platform/providers/secrets/none.ts",
  "platform/providers/secrets/secret-manager.ts",
  "platform/providers/secrets/types.ts",
  // storage-api.ts became the JSON API store of the Cloud Storage provider.
  "platform/providers/storage/gcs.ts",
  // The generator's storage pod side (providers/storage/pod/).
  "platform/providers/storage/pod/gcs.ts",
  "platform/providers/storage/pod/index.ts",
  "platform/providers/storage/pod/local-egress.ts",
  "platform/providers/storage/pod/s3.ts",
  // publish-plan.ts takes the publishers' order from the provider-neutral mirror.
  "platform/providers/storage/sync.ts",
  "platform/providers/storage/types.ts",
];
const PLATFORM_REAPER = [
  "platform/config/load.ts",
  // Through manifest/settings.ts, the identity provider.
  "platform/generator/objects.ts",
  "platform/generator/platform.json",
  "platform/generator/records.ts",
  // The report reads the slot claims (never writes one).
  "platform/generator/slots.ts",
  "platform/infra/scripts/lib.ts",
  "platform/infra/scripts/slot-claims.ts",
  // The report's readers go through the storage contract (gcloud and the JSON API).
  "platform/infra/scripts/storage-gcloud.ts",
  "platform/manifest/schema.json",
  "platform/manifest/services.json",
  "platform/manifest/services.ts",
  "platform/manifest/settings.ts",
  "platform/manifest/validate.ts",
  "platform/providers/identity/dev.ts",
  "platform/providers/identity/index.ts",
  "platform/providers/identity/twingate.ts",
  "platform/providers/storage/gcs.ts",
  "platform/providers/storage/types.ts",
  "platform/reaper/decide.ts",
  // The report's previews section (the clean-up rules, reaper/previews.ts).
  "platform/reaper/previews.ts",
  "platform/reaper/records.ts",
  "platform/reaper/report.ts",
  "platform/reaper/sources.ts",
];
// The preview step, with the publisher's files and the preview rules.
const PLATFORM_PREVIEWS = [
  "platform/config/load.ts",
  "platform/generator/cli.ts",
  // The Flux layouts.
  "platform/generator/flux.ts",
  "platform/generator/generate.ts",
  // The shared object helpers and the identity provider.
  "platform/generator/objects.ts",
  "platform/generator/platform.json",
  "platform/generator/records.ts",
  "platform/generator/slots.ts",
  "platform/infra/scripts/previews-ci.ts",
  "platform/infra/scripts/publish-ci.ts",
  "platform/infra/scripts/publish-plan.ts",
  "platform/infra/scripts/slot-claims.ts",
  "platform/manifest/schema.json",
  "platform/manifest/services.json",
  "platform/manifest/services.ts",
  "platform/manifest/settings.ts",
  "platform/manifest/validate.ts",
  "platform/providers/identity/dev.ts",
  "platform/providers/identity/index.ts",
  "platform/providers/identity/twingate.ts",
  // The generator's secrets providers (providers/secrets/).
  "platform/providers/secrets/index.ts",
  "platform/providers/secrets/kubernetes.ts",
  "platform/providers/secrets/none.ts",
  "platform/providers/secrets/secret-manager.ts",
  "platform/providers/secrets/types.ts",
  "platform/providers/storage/gcs.ts",
  // The generator's storage pod side (providers/storage/pod/).
  "platform/providers/storage/pod/gcs.ts",
  "platform/providers/storage/pod/index.ts",
  "platform/providers/storage/pod/local-egress.ts",
  "platform/providers/storage/pod/s3.ts",
  "platform/providers/storage/sync.ts",
  "platform/providers/storage/types.ts",
  "platform/reaper/previews.ts",
];
const inPlatform = (entries: string[]) => closure(entries).map((f) => `platform/${f}`);

test("platform/ is exactly the publisher, the checks and the report and what they import or read, each once, at their platform paths", () => {
  assert.deepEqual(inPlatform(["infra/scripts/publish-ci.ts"]), PLATFORM_PUBLISH);
  assert.deepEqual(inPlatform(["manifest/run-checks.ts", "manifest/gate.ts"]), PLATFORM_CHECKS);
  assert.deepEqual(inPlatform(["infra/scripts/previews-ci.ts"]), PLATFORM_PREVIEWS);
  const tree = treeFiles();
  const files = Object.keys(tree).filter((f) => f.startsWith("platform/"));
  assert.deepEqual(files, [...new Set([...PLATFORM_CHECKS, ...PLATFORM_PUBLISH, ...PLATFORM_PREVIEWS, ...PLATFORM_REAPER])].sort());
  assert.equal(new Set(Object.values(tree)).size, Object.keys(tree).length, "no source file is written twice");
  const content = buildContent();
  assert.ok(content.has("platform/granted.json"));
  for (const path of files) assert.ok(content.get(path)!.equals(readFileSync(here(`../../${path.slice("platform/".length)}`))), path);
});

test("platform/granted.json lists the apps Terraform's committed inputs give resources to", () => {
  // JSON.parse reads a Buffer through its toString(); the casts to string below say so to the type checker.
  const granted = JSON.parse(grantedContent() as unknown as string);
  const sqlite = JSON.parse(readFileSync(here("../terraform/main/sqlite-apps.auto.tfvars.json"), "utf8"));
  const statics = JSON.parse(readFileSync(here("../terraform/main/static-apps.auto.tfvars.json"), "utf8"));
  assert.deepEqual(granted.sqliteApps, [...sqlite.sqlite_apps].sort());
  assert.deepEqual(granted.staticApps, [...statics.static_apps].sort());
  // The apps with declared platform reads (the portal), from platform-readers.auto.tfvars.json.
  const platform = JSON.parse(readFileSync(here("../terraform/main/platform-readers.auto.tfvars.json"), "utf8"));
  assert.deepEqual(granted.platformReaders, Object.keys(platform.platform_readers).sort());
  assert.deepEqual(granted.platformReaders, ["portal"]);
  const none = { platform: { platform_readers: {} } };
  assert.deepEqual(JSON.parse(grantedContent({ sqlite: { sqlite_apps: ["b", "a"] }, statics: { static_apps: [] }, ...none }) as unknown as string).sqliteApps, [
    "a",
    "b",
  ]);
  assert.deepEqual(JSON.parse(grantedContent({ sqlite: { sqlite_apps: [] }, statics: { static_apps: [] }, ...none }) as unknown as string).platformReaders, []);
  assert.throws(() => grantedContent({ sqlite: { sqlite_apps: [] }, statics: { static_apps: [] }, platform: null }), /platform-readers\.auto\.tfvars\.json/);
  // The tier 1 secrets with their secret and grant, from tier1-apps.auto.tfvars.json.
  const tier1 = JSON.parse(readFileSync(here("../terraform/main/tier1-apps.auto.tfvars.json"), "utf8"));
  assert.deepEqual(granted.tier1Secrets, tier1.tier1_secrets);
  assert.deepEqual(
    JSON.parse(
      grantedContent({
        sqlite: { sqlite_apps: [] },
        statics: { static_apps: [] },
        ...none,
        tier1: { tier1_secrets: { b: ["Z", "A"], a: ["X"] } },
      }) as unknown as string,
    ).tier1Secrets,
    { a: ["X"], b: ["A", "Z"] },
  );
  assert.throws(
    () => grantedContent({ sqlite: { sqlite_apps: [] }, statics: { static_apps: [] }, ...none, tier1: null }),
    /tier1-apps\.auto\.tfvars\.json must exist/,
  );
});

test("--apps takes the manifests from another folder (the manifest repository's own); BUILD.json never lists apps/", () => {
  const other = join(work, "other-apps");
  mkdirSync(other);
  writeFileSync(join(other, "team-notes.yaml"), fixture("valid-tier0.yaml"));
  writeFileSync(join(other, "README.md"), "not a manifest\n");
  const content = buildContent(undefined, other);
  assert.deepEqual(
    [...content.keys()].filter((p) => p.startsWith("apps/")),
    ["apps/team-notes.yaml"],
  );
  const build = JSON.parse(content.get("BUILD.json") as unknown as string);
  assert.ok(!Object.keys(build.files).some((p) => p.startsWith("apps/")));
  // Only apps/ differs between the two builds.
  const standard = buildContent();
  for (const [path, bytes] of standard) if (!path.startsWith("apps/")) assert.ok(bytes.equals(content.get(path)!), path);
});

test("the build is deterministic: two builds written to folders give the same BUILD.json hashes", () => {
  const a = buildContent();
  const b = buildContent();
  assert.deepEqual([...a.keys()], [...b.keys()]);
  for (const [path, bytes] of a) assert.ok(bytes.equals(b.get(path)!), path);
  const build = JSON.parse(a.get("BUILD.json") as unknown as string);
  assert.deepEqual(
    Object.keys(build.files),
    [...a.keys()].filter((p) => p !== "BUILD.json" && !p.startsWith("apps/")),
  );
  const [one, two] = ["build-one", "build-two"].map((name) => {
    const tree = join(work, name);
    writeTree(tree);
    const files = JSON.parse(readFileSync(join(tree, "BUILD.json"), "utf8")).files;
    for (const [path, hash] of Object.entries(files))
      assert.equal(
        createHash("sha256")
          .update(readFileSync(join(tree, path)))
          .digest("hex"),
        hash,
        path,
      );
    return { tree, files };
  });
  assert.deepEqual(one.files, two.files);
  assert.deepEqual(compareTree(one.tree), []);
  assert.deepEqual(compareTree(two.tree), []);
});

// The repository's own files hold {{key}} values; the workflows are read as the builder writes them.
let built: Map<string, Buffer> | undefined;
const exported = (path: string) => (built ??= buildContent()).get(path)!.toString("utf8");

test("every workflow action is pinned to a full commit SHA, with minimal permissions, triggered from main only", () => {
  const checks = exported(".github/workflows/manifest-checks.yml");
  const relay = exported(".github/workflows/review-relay.yml");
  const publish = exported(".github/workflows/manifest-publish.yml");
  const reaper = exported(".github/workflows/reaper-report.yml");
  for (const text of [checks, relay, publish, reaper]) {
    for (const [, ref] of text.matchAll(/uses:\s*\S+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/);
    assert.match(text, /^permissions: \{\}$/m);
    assert.ok(!/\$\{\{\s*github\.event\.(pull_request\.(title|body|head\.ref)|review|comment)/.test(text), "no PR text in expressions");
  }
  assert.match(checks, /pull_request_target:/);
  assert.ok(!/^\s+pull_request:/m.test(checks) && !/pull_request_review:/.test(checks), "the gate never runs the PR's copy");
  assert.match(checks, /ref: main/);
  assert.ok(!/actions\/checkout[\s\S]*ref: \$\{\{/.test(checks), "never checks out a PR ref");
  assert.ok(!/uses:/.test(relay) && !/checkout/.test(relay), "the relay checks out and runs nothing");
  assert.ok(!/id-token/.test(checks) && !/id-token/.test(relay), "only the publish workflow asks for an identity token");
});

test("the publish workflow: push to main, the gate's completion, a manual run; main's code only; the one identity", () => {
  const text = exported(".github/workflows/manifest-publish.yml");
  const gateName = exported(".github/workflows/manifest-checks.yml").match(/^name: (.+)$/m)![1];
  // Today's configuration has no previews group, so no schedule and no job previews (byte for byte
  // as before; config/previews-step.test.ts renders the file with the group).
  assert.match(text, /^on:\n  push:\n    branches: \[main\]\n  workflow_run:\n    workflows: \[(.+)\]\n    types: \[completed\]\n  workflow_dispatch: \{\}\n/m);
  assert.ok(!/schedule|previews/.test(text));
  assert.equal(text.match(/workflows: \[(.+)\]/)![1], gateName, "workflow_run names the gate workflow exactly");
  assert.ok(!/pull_request/.test(text.replace(/^#.*$/gm, "")), "never a PR event");
  assert.match(
    text,
    /if: github\.ref == 'refs\/heads\/main' && \(github\.event_name != 'workflow_run' \|\| github\.event\.workflow_run\.conclusion == 'success'\)/,
  );
  assert.match(text, /^concurrency:\n  group: manifest-publish\n  cancel-in-progress: false$/m);
  assert.match(text, /permissions:\n      contents: read .*\n      id-token: write/);
  assert.match(text, /ref: main\n/);
  assert.match(text, /persist-credentials: false/);
  assert.match(text, /fetch-depth: 0/);
  assert.match(text, /workload_identity_provider: projects\/210987654321\/locations\/global\/workloadIdentityPools\/offmenu-github\/providers\/manifests\n/);
  assert.ok(!/service_account|credentials_json|token_format/.test(text), "direct federation: no service account, no key");
  assert.match(text, /run: node platform\/infra\/scripts\/publish-ci\.ts --apps apps --repo \.\n/);
  assert.ok(!/\$\{\{\s*github\.event\.(workflow_run\.(head_branch|head_commit|display_title)|head_commit)/.test(text), "no event text in expressions");
  // The provider admits exactly this file on main of the manifest repository.
  assert.equal(MANIFESTS_PUBLISH_REF, "example-org/offmenu-manifests/.github/workflows/manifest-publish.yml@refs/heads/main");
  assert.equal(MANIFESTS_REPOSITORY_ID, "900000000001");
  const tf = readFileSync(here("../terraform/main/manifest-publish.tf"), "utf8");
  assert.equal(renderedFrom("manifest-publish.tf", /manifests_publish_ref\s+= "([^"]*)"/), MANIFESTS_PUBLISH_REF);
  assert.equal(tfVar("manifests_repository_id"), MANIFESTS_REPOSITORY_ID);
  assert.match(tf, /manifests_repository_id = var\.manifests_repository_id\n/);
  assert.ok(treeFiles()[".github/workflows/manifest-publish.yml"] === "manifest/repo/workflows/manifest-publish.yml");
});

// ---- end to end, on the exported tree

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

function exportedRepo() {
  const dir = join(work, `repo-${Math.random().toString(36).slice(2)}`);
  writeTree(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return dir;
}
const repo = exportedRepo();

/** Makes a branch off main with the given edits; returns its name. */
function branch(name: string, { write = {}, remove = [] }: { write?: Record<string, string>; remove?: string[] }) {
  git(repo, "checkout", "-q", "-b", name, "main");
  for (const [path, text] of Object.entries(write)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  for (const path of remove) unlinkSync(join(repo, path));
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", name);
  git(repo, "checkout", "-q", "main");
  return name;
}

function run(head: string, author = AUTHOR): Report {
  const args = ["platform/manifest/run-checks.ts", "--base", "main", "--head", head, "--json"];
  if (author) args.push("--author-id", author, "--author-login", "someone");
  const result = spawnSync(process.execPath, args, { cwd: repo, encoding: "utf8" });
  assert.ok(([0, 1] as (number | null)[]).includes(result.status), result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, report.result === "fail" ? 1 : 0);
  return report;
}

test("platform/ has exactly the report and what it imports or reads, at their platform paths; never act.ts", () => {
  assert.deepEqual(inPlatform(["reaper/report.ts"]), PLATFORM_REAPER);
  const tree = treeFiles();
  const files = Object.keys(tree).filter((f) => PLATFORM_REAPER.includes(f));
  assert.deepEqual(files, PLATFORM_REAPER);
  assert.ok(!Object.values(tree).includes("reaper/act.ts"), "never act.ts");
  const content = buildContent();
  for (const path of files) assert.ok(content.get(path)!.equals(readFileSync(here(`../../${path.slice("platform/".length)}`))), path);
});

test("the reaper workflow: daily and by hand, main only, read-only, its own identity", () => {
  const text = exported(".github/workflows/reaper-report.yml");
  assert.match(text, /^on:\n  schedule:\n(    #.*\n)*    - cron: "17 6 \* \* \*"\n  workflow_dispatch: \{\}\n/m);
  assert.ok(!/pull_request|push:|workflow_run/.test(text.replace(/^#.*$/gm, "")), "only schedule and workflow_dispatch");
  assert.match(text, /if: github\.ref == 'refs\/heads\/main'\n/);
  assert.match(text, /permissions:\n      contents: read .*\n      id-token: write .*\n    steps:/);
  assert.match(text, /persist-credentials: false/);
  assert.match(text, /workload_identity_provider: projects\/210987654321\/locations\/global\/workloadIdentityPools\/offmenu-github\/providers\/reaper\n/);
  assert.ok(!/service_account|credentials_json|token_format/.test(text));
  assert.match(text, /run: node platform\/reaper\/report\.ts --apps apps --api --step-summary "\$GITHUB_STEP_SUMMARY"\n/);
  assert.equal(REAPER_REPORT_REF, `example-org/offmenu-manifests/${".github/workflows/reaper-report.yml"}@refs/heads/main`);
  assert.ok(buildContent().has(".github/workflows/reaper-report.yml"));
});

test("the exported report runs from the tree alone", () => {
  const tree = join(work, "reaper-tree");
  writeTree(tree);
  const data = here("../../reaper/testdata");
  // A local file for every source, and --who: no gcloud process, no bucket read.
  const none = join(work, "no-records.json");
  writeFileSync(none, JSON.stringify({ records: {} }));
  const result = spawnSync(
    process.execPath,
    [
      join(tree, "platform/reaper/report.ts"),
      "--apps",
      join(data, "apps"),
      "--summary",
      join(data, "summary.json"),
      "--deploys",
      join(data, "deploys.json"),
      "--sleeping",
      join(data, "sleeping.json"),
      "--warnings",
      none,
      "--archives",
      none,
      "--now",
      "2027-06-01T12:00:00Z",
      "--who",
    ],
    { cwd: tree, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^OK: report for 2027-06-01T12:00:00.000Z/);
});

test("main itself is clean: a change with no difference fails with 'nothing to merge'", () => {
  const report = run("main");
  assert.equal(report.result, "fail");
  assert.match(report.errors[0], /no difference to main/);
});

test("a valid tier 0 change by its owner: auto", () => {
  const report = run(branch("valid", { write: { "apps/team-notes.yaml": fixture("valid-tier0.yaml") } }));
  assert.equal(report.result, "auto", JSON.stringify(report, null, 2));
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.human, []);
  assert.ok(report.checks.every((c) => c.status === "pass"));
});

test("the same change by someone not in github-users.json, or by a non-owner: human", () => {
  const unknown = run("valid", "999");
  assert.equal(unknown.result, "human");
  assert.match(unknown.human.join("\n"), /GitHub account "someone" \(id 999\) is not in github-users.json/);
  const other = branch("other-owner", { write: { "apps/team-notes.yaml": fixture("valid-tier0.yaml").replace("owner: olivia@", "owner: someone-else@") } });
  assert.match(run(other).human.join("\n"), /would not be the owner or co-owner after this change/);
});

test("a change that names a new group: human, with a warning about the known list", () => {
  const report = run(branch("new-group", { write: { "apps/team-notes.yaml": fixture("new-group.yaml") } }));
  assert.equal(report.result, "human");
  assert.match(report.human.join("\n"), /group "fe-team" is not used by any app on main yet/);
  assert.match(report.warnings.join("\n"), /group "fe-team" is not in known-groups.json/);
});

test("the portal's manifest: human", () => {
  const report = run(branch("portal", { write: { "apps/portal.yaml": fixture("portal.yaml") } }));
  assert.equal(report.result, "human");
  assert.match(report.human.join("\n"), /portal's manifest always needs a code owner/);
  // The portal with its declared platform access is valid, and still waits for a person.
  const declared = run(branch("portal-platform", { write: { "apps/portal.yaml": readFileSync(here("../../manifest/examples/valid/portal.yaml"), "utf8") } }));
  assert.equal(declared.result, "human", JSON.stringify(declared, null, 2));
  assert.deepEqual(declared.errors, []);
  assert.match(declared.human.join("\n"), /portal's manifest always needs a code owner/);
});

test("declared platform access on any other app: fails the schema, and would need a code owner anyway", () => {
  const text = fixture("valid-tier0.yaml") + "platform:\n  read:\n    - apps\n";
  const report = run(branch("platform-elsewhere", { write: { "apps/team-notes.yaml": text } }));
  assert.equal(report.result, "fail");
  assert.match(report.errors.join("\n"), /platform: Only the app named portal may declare platform access/);
  assert.match(report.human.join("\n"), /changes declared platform access \(platform:\)/);
});

test("a change touching .github/ (or any file outside apps/): human, even with a valid manifest", () => {
  const report = run(
    branch("touches-github", {
      write: { "apps/team-notes.yaml": fixture("valid-tier0.yaml"), ".github/CODEOWNERS": "* @someone-else\n" },
    }),
  );
  assert.equal(report.result, "human");
  assert.match(report.human.join("\n"), /changes \.github\/CODEOWNERS, which is outside apps\//);
  assert.equal(
    run(branch("touches-checks", { write: { "platform/manifest/checks.ts": "export const classify = () => ({ result: 'auto' });\n" } })).result,
    "human",
  );
});

test("an invalid manifest: fail, each error saying what is allowed", () => {
  const report = run(branch("invalid", { write: { "apps/team-notes.yaml": fixture("invalid.yaml") } }));
  assert.equal(report.result, "fail");
  const text = report.errors.join("\n");
  assert.match(
    text,
    /apps\/team-notes.yaml: owner: has the wrong format \(got "someone@example.net"\)\. An email address in lowercase, ending in @example.org/,
  );
  assert.match(text, /apps\/team-notes.yaml: tier: must be one of: 0, 1 \(got 2\)\. Data tier\./);
});

test("A valid tier 1 app by its owner is held for a code owner; so is moving it back to tier 0", () => {
  const report = run(branch("tier1", { write: { "apps/team-notes.yaml": fixture("tier1.yaml") } }));
  assert.equal(report.result, "human", JSON.stringify(report, null, 2));
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.human, ["apps/team-notes.yaml: tier 1 is never self-serve: only tier 0 merges without a code owner's review"]);
  assert.equal(report.checks.find((c) => c.id === "tier")!.status, "human");
  // Secrets or egress on a tier 0 app fail; everyone: true at tier 1 fails.
  const t0 = run(branch("tier0-secrets", { write: { "apps/team-notes.yaml": fixture("tier1.yaml").replace("tier: 1", "tier: 0") } }));
  assert.equal(t0.result, "fail");
  assert.match(t0.errors.join("\n"), /secrets: Only a tier 1 app takes secrets/);
  assert.match(t0.errors.join("\n"), /egress: Only a tier 1 app takes egress/);
});

test("Classify holds any change that leaves tier 1, or removes a tier 1 app", () => {
  const blob = (text: string, oid: string): TreeEntry => ({ mode: "100644", type: "blob", oid, size: text.length, text });
  const tree = (apps: Record<string, string>): Tree => {
    const out: Tree = new Map();
    out.set("known-groups.json", blob('{"groups":["offmenu-users"]}', "k"));
    out.set("github-users.json", blob('{"users":[{"id":1,"login":"dev","email":"olivia@example.org"}]}', "g"));
    for (const [path, text] of Object.entries(apps)) out.set(path, blob(text, createHash("sha1").update(text).digest("hex")));
    return out;
  };
  const t1 = fixture("tier1.yaml");
  const t0 = t1.replace("tier: 1", "tier: 0").replace(/secrets:\n  - API_TOKEN\negress:\n  hosts:\n    - api.github.com\n/, "");
  const author = { id: 1, login: "dev" };
  const down = classify({ base: tree({ "apps/team-notes.yaml": t1 }), merged: tree({ "apps/team-notes.yaml": t0 }), author });
  assert.equal(down.result, "human", JSON.stringify(down, null, 2));
  assert.deepEqual(down.human, ["apps/team-notes.yaml: team-notes is tier 1 on main: any change to its tier, or its removal, needs a code owner"]);
  const removed = classify({ base: tree({ "apps/team-notes.yaml": t1 }), merged: tree({}), author });
  assert.equal(removed.result, "human");
  assert.match(removed.human.join("\n"), /team-notes is tier 1 on main/);
  const edited = classify({
    base: tree({ "apps/team-notes.yaml": t1 }),
    merged: tree({ "apps/team-notes.yaml": t1.replace("api.github.com", "api.example.com") }),
    author,
  });
  assert.deepEqual(edited.human, ["apps/team-notes.yaml: tier 1 is never self-serve: only tier 0 merges without a code owner's review"]);
  const tier0 = classify({
    base: tree({ "apps/team-notes.yaml": t0 }),
    merged: tree({ "apps/team-notes.yaml": t0.replace("Notes for", "More notes for") }),
    author,
  });
  assert.equal(tier0.result, "auto", JSON.stringify(tier0, null, 2));
});

test("a rename onto a name main already uses: fail", () => {
  const report = run(branch("rename-collision", { write: { "apps/notes.yaml": fixture("rename-collision.yaml") } }));
  assert.equal(report.result, "fail");
  const text = report.errors.join("\n");
  assert.match(text, /apps\/notes.yaml: name: the file must be named static-test.yaml \(got notes.yaml\)/);
  assert.match(text, /name: static-test is already used by apps\/notes.yaml/);
});

test("removing an app, a .yml file, a symbolic link, a subfolder: human or fail with the fix", () => {
  const removal = run(branch("remove", { remove: ["apps/notes.yaml"] }));
  assert.equal(removal.result, "human");
  assert.match(removal.human.join("\n"), /removes the app notes/);
  const yml = run(branch("yml", { write: { "apps/team-notes.yml": fixture("valid-tier0.yaml") } }));
  assert.match(yml.errors.join("\n"), /rename it to apps\/team-notes.yaml/);
  const nested = run(branch("nested", { write: { "apps/x/team-notes.yaml": fixture("valid-tier0.yaml") } }));
  assert.match(nested.errors.join("\n"), /no subfolders/);
  git(repo, "checkout", "-q", "-b", "symlink", "main");
  spawnSync("ln", ["-s", "notes.yaml", "apps/team-notes.yaml"], { cwd: repo });
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "symlink");
  git(repo, "checkout", "-q", "main");
  assert.match(run("symlink").errors.join("\n"), /must be a regular file/);
});

test("a change that conflicts with main: fail, with how to fix it", () => {
  const head = branch("conflict", {
    write: {
      "apps/notes.yaml": fixture("rename-collision.yaml").replace("static-test", "notes").replace("description: SQLite", "description: Changed SQLite"),
    },
  });
  git(repo, "checkout", "-q", "-b", "moved-main", "main");
  writeFileSync(join(repo, "apps/notes.yaml"), readFileSync(join(repo, "apps/notes.yaml"), "utf8").replace("description: SQLite", "description: Other SQLite"));
  git(repo, "commit", "-qam", "moved");
  git(repo, "checkout", "-q", "main");
  const result = spawnSync(process.execPath, ["platform/manifest/run-checks.ts", "--base", "moved-main", "--head", head, "--json", "--author-id", AUTHOR], {
    cwd: repo,
    encoding: "utf8",
  });
  const report = JSON.parse(result.stdout);
  assert.equal(report.result, "fail");
  assert.match(report.errors[0], /does not merge cleanly into main: merge main into your branch/);
});

test("PR-controlled revisions and file names never reach a shell or git options", () => {
  for (const bad of ["--upload-pack=touch x", "main;id", "$(id)", "main\nx"]) {
    const result = spawnSync(process.execPath, ["platform/manifest/run-checks.ts", "--base", "main", `--head=${bad}`], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /not a revision/);
  }
  const report = run(branch("odd-name", { write: { "apps/a b`$(id)`.yaml": "name: x\n" } }));
  assert.equal(report.result, "fail");
  assert.match(report.errors.join("\n"), /uses characters other than letters/);
  assert.ok(!report.errors.join("\n").includes("`"), "backticks are escaped in messages");
});

test("the exported publisher runs from the tree alone: a first publish into an empty fake bucket", async () => {
  const tree = join(work, "publish-tree");
  // Whatever apps this repository registers: a newly registered app must not break this test.
  const repoApps = here("../../apps");
  const expected = readdirSync(repoApps)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => f.slice(0, -5))
    .sort();
  writeTree(tree, undefined, repoApps);
  const { publishFromMain, storageClient } = (await import(
    pathToFileURL(join(tree, "platform/infra/scripts/publish-ci.ts")).href
  )) as typeof import("./publish-ci.ts");
  const objects = new Map<string, { md5: string; generation: string }>();
  const fetchImpl = async (url: string, init: Partial<StorageRequestInit> = {}) => {
    const u = new URL(url);
    if ((init.method ?? "GET") === "GET") {
      const prefix = u.searchParams.get("prefix");
      const items = [...objects].filter(([n]) => n.startsWith(prefix!)).map(([name, o]) => ({ name, md5Hash: o.md5, generation: o.generation }));
      return new Response(JSON.stringify({ items }), { status: 200 });
    }
    const body = Buffer.from(await new Response(init.body).arrayBuffer());
    objects.set(u.searchParams.get("name")!, { md5: createHash("md5").update(body).digest("base64"), generation: "1" });
    return new Response("{}", { status: 200 });
  };
  const lines: string[] = [];
  const report = await publishFromMain({
    apps: join(tree, "apps"),
    repo: tree,
    client: storageClient({ token: "t", fetchImpl, base: "https://storage.test" }),
    log: (line) => lines.push(line),
  });
  assert.equal(report.uploaded, true, lines.join("\n"));
  assert.deepEqual(report.plan.appsAdded, expected);
  assert.ok(objects.has("offmenu/.offmenu-generated"));
  assert.ok(!objects.has("offmenu/notes/deployment-notes.yaml"), "no release record in the fake bucket: no Deployment");
});
