// Run: mise exec -- npx vitest run manifest/configurations.test.ts
// The validator, the checks and the gate take the owner email domain, the app
// domain, the branch and the repository from the platform configuration. Every test here runs
// against both of today's configuration (generator/platform.json) and the made-up one
// (examples/config/acme.json); the examples in examples/ belong to today's, the ones in
// examples/acme/ to the acme configuration.
//
//   mise exec -- npx vitest run manifest/                                           the configuration is today's
//   OFFMENU_CONFIG=examples/config/acme.json mise exec -- npx vitest run manifest/  the one the environment names is acme's
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll as after, test } from "vitest";

import { DEFAULT_CONFIG, loadConfig } from "../config/load.ts";
import { buildContent } from "../infra/scripts/manifest-repo-build.ts";
import { classify, readGithubUsers } from "./checks.ts";
import type { Report } from "./checks.ts";
import { approval, checkRepository, decide, gate, parseCodeowners, BOT_LOGIN } from "./gate.ts";
import type { GateEvent, GithubApi, PullRequest, Review } from "./gate.ts";
import type { Tree, TreeEntry } from "./gitdata.ts";
import { loadSettings, settingsFrom } from "./settings.ts";
import type { ManifestSettings } from "./settings.ts";
import { formatError, validateAll, validateManifest } from "./validate.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ACME_CONFIG = here("../examples/config/acme.json");
const work = mkdtempSync(join(tmpdir(), "offmenu-configurations-"));
after(() => rmSync(work, { recursive: true, force: true }));

const CONFIGS = {
  today: { path: DEFAULT_CONFIG, valid: here("./examples/valid"), owner: "jane.doe@example.org", other: "pat.lead@acme.example" },
  acme: { path: ACME_CONFIG, valid: here("./examples/acme/valid"), owner: "pat.lead@acme.example", other: "jane.doe@example.org" },
};
const names = Object.keys(CONFIGS) as (keyof typeof CONFIGS)[];
const configOf = (name: keyof typeof CONFIGS) => loadConfig({ path: CONFIGS[name].path });
const settingsOf = (name: keyof typeof CONFIGS) => settingsFrom(configOf(name));

const base = (owner: string, edit = {}) => ({
  name: "demo",
  description: "A demo app.",
  owner,
  tier: 0,
  source: { laptop: true },
  type: "container",
  port: 8080,
  access: { groups: ["Some Group"] },
  ...edit,
});
const lines = (manifest: unknown, settings: ManifestSettings) => validateManifest(manifest, { file: "apps/demo.yaml", settings }).map(formatError);
const tier1 = (owner: string, hosts: string[]) => base(owner, { tier: 1, access: { users: [owner] }, egress: { hosts } });

// ---- the validator

test("each configuration accepts its own examples", () => {
  for (const name of names) {
    const { apps, errors } = validateAll(CONFIGS[name].valid, { settings: settingsOf(name) });
    assert.deepEqual(errors.map(formatError), [], name);
    assert.ok(apps.length >= 2, name);
  }
});

test("an @acme.example owner passes with the acme configuration and fails with today's, one line each", () => {
  const manifest = base("pat.lead@acme.example", { coOwner: "sam.dev@acme.example", access: { users: ["sam.dev@acme.example"] } });
  assert.deepEqual(lines(manifest, settingsOf("acme")), []);
  assert.deepEqual(lines(manifest, settingsOf("today")), [
    'apps/demo.yaml: owner: has the wrong format (got "pat.lead@acme.example"). An email address in lowercase, ending in @example.org.',
    'apps/demo.yaml: access.users[0]: has the wrong format (got "sam.dev@acme.example"). An email address in lowercase, ending in @example.org.',
    'apps/demo.yaml: coOwner: has the wrong format (got "sam.dev@acme.example"). An email address in lowercase, ending in @example.org.',
  ]);
});

test("an @example.org owner fails with the acme configuration and passes with today's", () => {
  const manifest = base("jane.doe@example.org");
  assert.deepEqual(lines(manifest, settingsOf("today")), []);
  assert.deepEqual(lines(manifest, settingsOf("acme")), [
    'apps/demo.yaml: owner: has the wrong format (got "jane.doe@example.org"). An email address in lowercase, ending in @acme.example.',
  ]);
});

test("the examples of one configuration fail with the other, naming the owner address that is wrong", () => {
  const acmeOnToday = validateAll(CONFIGS.acme.valid, { settings: settingsOf("today") }).errors.map(formatError);
  assert.ok(acmeOnToday.length >= 4);
  assert.ok(
    acmeOnToday.every((line) => /: (owner|coOwner|access\.users\[\d\]): has the wrong format \(got "[a-z.]+@acme\.example"\)\. .*@example\.org\.$/.test(line)),
    acmeOnToday.join("\n"),
  );
  const todayOnAcme = validateAll(CONFIGS.today.valid, { settings: settingsOf("acme") }).errors.map(formatError);
  assert.ok(todayOnAcme.length >= 4);
  assert.ok(
    todayOnAcme.every((line) => /: (owner|coOwner|access\.users\[\d\]): has the wrong format \(got "[a-z.]+@example\.org"\)\. .*@acme\.example\.$/.test(line)),
    todayOnAcme.join("\n"),
  );
});

test("owner, coOwner and access.users: only an exact, lower-case address in the configured domain, with one line per mistake", () => {
  for (const name of names) {
    const { owner } = CONFIGS[name];
    const domain = configOf(name).manifests.ownerEmailDomain;
    const settings = settingsOf(name);
    assert.deepEqual(lines(base(owner, { coOwner: `john.roe@${domain}`, access: { users: [`pat@${domain}`] } }), settings), [], name);
    for (const bad of [
      `pat@${domain}.evil.io`,
      `pat@evil${domain}`,
      `pat@sub.${domain}`,
      `Pat@${domain}`,
      `pat@${domain.replace(/\.[a-z]+$/, ".co")}`,
      "pat@example.net",
      `pat@${domain}@${domain}`,
      domain,
    ]) {
      for (const field of ["owner", "coOwner", "access.users[0]"]) {
        const manifest = field === "owner" ? base(bad) : field === "coOwner" ? base(owner, { coOwner: bad }) : base(owner, { access: { users: [bad] } });
        const found = lines(manifest, settings);
        assert.equal(found.length, 1, `${name} ${field} ${bad}: ${found.join("\n")}`);
        assert.ok(found[0].startsWith(`apps/demo.yaml: ${field}: has the wrong format (got ${JSON.stringify(bad)}). `), found[0]);
        assert.ok(found[0].endsWith(`ending in @${domain}.`), found[0]);
      }
    }
  }
});

test("with today's configuration the lines that quote schema.json are the ones it gave before the schema held no installation value", () => {
  const settings = settingsOf("today");
  assert.deepEqual(lines(base("jane.doe@example.net"), settings), [
    'apps/demo.yaml: owner: has the wrong format (got "jane.doe@example.net"). An email address in lowercase, ending in @example.org.',
  ]);
  assert.deepEqual(lines(base("jane.doe@example.org", { kind: "x" }), settings), [
    'apps/demo.yaml: kind: must be one of: web, worker (got "x"). web: served at https://<name>.offmenu.int and needs access. worker: no route, no port, no access.',
  ]);
  assert.deepEqual(lines(tier1("jane.doe@example.org", ["app.offmenu.int", "offmenu.int", "x.local", "api.github.com"]), settings), [
    "apps/demo.yaml: egress.hosts[0]: Cluster, metadata and platform names (.local, .internal, .localhost, .svc, offmenu.int) are never reachable through the proxy.",
    "apps/demo.yaml: egress.hosts[1]: Cluster, metadata and platform names (.local, .internal, .localhost, .svc, offmenu.int) are never reachable through the proxy.",
    "apps/demo.yaml: egress.hosts[2]: Cluster, metadata and platform names (.local, .internal, .localhost, .svc, offmenu.int) are never reachable through the proxy.",
  ]);
});

test("schema.json is the same file for every installation: it names none, and the messages fill in the configured domain", () => {
  const text = readFileSync(here("./schema.json"), "utf8");
  for (const name of names) {
    const config = configOf(name);
    for (const value of [
      config.domain,
      config.manifests.ownerEmailDomain,
      config.twingate!.platformGroup,
      config.gcp!.projectNumber,
      config.manifests.repository,
    ]) {
      assert.ok(!text.includes(value), `schema.json contains ${value}`);
    }
  }
  assert.ok(!/@twingate|twingate\.com|offmenu\.int/.test(text));
  assert.deepEqual(lines(base(CONFIGS.acme.owner, { kind: "x" }), settingsOf("acme")), [
    'apps/demo.yaml: kind: must be one of: web, worker (got "x"). web: served at https://<name>.apps.acme.internal and needs access. worker: no route, no port, no access.',
  ]);
});

test("egress hosts: the app domain and everything under it are refused, whichever domain the configuration names", () => {
  const today = settingsOf("today");
  const acme = settingsOf("acme");
  const message = (domain: string) =>
    `Cluster, metadata and platform names (.local, .internal, .localhost, .svc, ${domain}) are never reachable through the proxy.`;
  // offmenu.int is a platform name for the default configuration, and a public-looking name for acme's.
  assert.deepEqual(lines(tier1(CONFIGS.today.owner, ["a.offmenu.int", "offmenu.int", "x.offmenu.int.evil.com", "xoffmenu.int"]), today), [
    `apps/demo.yaml: egress.hosts[0]: ${message("offmenu.int")}`,
    `apps/demo.yaml: egress.hosts[1]: ${message("offmenu.int")}`,
  ]);
  assert.deepEqual(lines(tier1(CONFIGS.acme.owner, ["a.offmenu.int", "offmenu.int"]), acme), []);
  // acme's domain also ends in .internal, which the schema refuses already: one line, not two.
  assert.deepEqual(lines(tier1(CONFIGS.acme.owner, ["a.apps.acme.internal", "apps.acme.internal", "a.apps.acme.com"]), acme), [
    `apps/demo.yaml: egress.hosts[0]: ${message("apps.acme.internal")}`,
    `apps/demo.yaml: egress.hosts[1]: ${message("apps.acme.internal")}`,
  ]);
  const custom = { ...acme, domain: "tools.acme.example" };
  assert.deepEqual(lines(tier1(CONFIGS.acme.owner, ["a.tools.acme.example", "tools.acme.example", "tools2.acme.example"]), custom), [
    `apps/demo.yaml: egress.hosts[0]: ${message("tools.acme.example")}`,
    `apps/demo.yaml: egress.hosts[1]: ${message("tools.acme.example")}`,
  ]);
});

test("the acme invalid example gets exactly its one error with the acme configuration", () => {
  const result = validateAll(here("./examples/acme/invalid"), { settings: settingsOf("acme") });
  assert.deepEqual(
    result.errors.map((e) => `${e.file.split("/").pop()}: ${e.path}: ${e.message}`),
    ['owner-not-acme.yaml: owner: has the wrong format (got "jane.doe@example.org"). An email address in lowercase, ending in @acme.example.'],
  );
  assert.equal(
    validateAll(here("./examples/acme/invalid"), { settings: settingsOf("today") }).errors.length,
    0,
    "an address of today's domain passes with today's configuration",
  );
});

// ---- the command line and the default: which configuration is read

const cli = (args: string[], env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [here("./validate.ts"), ...args], {
    encoding: "utf8",
    env: { ...process.env, OFFMENU_CONFIG: "", ...env },
  });
  return { status: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
};

test("validate.ts reads --config, else OFFMENU_CONFIG, else today's file", () => {
  const acmeValid = CONFIGS.acme.valid;
  assert.deepEqual(cli(["--config", ACME_CONFIG, acmeValid]), { status: 0, out: "2 manifest(s) valid.", err: "" });
  assert.deepEqual(cli([acmeValid], { OFFMENU_CONFIG: ACME_CONFIG }), { status: 0, out: "2 manifest(s) valid.", err: "" });
  const today = cli([acmeValid]);
  assert.equal(today.status, 1);
  assert.match(
    today.err,
    /acme-wiki\.yaml: owner: has the wrong format \(got "pat\.lead@acme\.example"\)\. An email address in lowercase, ending in @example\.org\.\n/,
  );
  assert.match(today.err, /\n4 error\(s\)\.$/);
  assert.equal(cli(["--config", DEFAULT_CONFIG, acmeValid], { OFFMENU_CONFIG: ACME_CONFIG }).status, 1, "--config beats the environment");
  assert.equal(cli([CONFIGS.today.valid]).status, 0);
  assert.equal(cli([CONFIGS.today.valid], { OFFMENU_CONFIG: ACME_CONFIG }).status, 1);
  const missing = cli(["--config", join(work, "none.json"), acmeValid]);
  assert.equal(missing.status, 2);
  assert.match(missing.err, /none\.json: cannot read the platform configuration/);
  assert.equal(cli([]).status, 2);
});

test("without settings a function reads the configuration the environment names (today's when it names none)", () => {
  const selected = process.env.OFFMENU_CONFIG ? "acme" : "today";
  const other = selected === "acme" ? "today" : "acme";
  assert.deepEqual(loadSettings(), settingsOf(selected));
  assert.deepEqual(validateManifest(base(CONFIGS[selected].owner)), []);
  assert.equal(validateManifest(base(CONFIGS[other].owner)).length, 1);
  assert.equal(validateAll(CONFIGS[selected].valid).errors.length, 0);
  assert.notEqual(validateAll(CONFIGS[other].valid).errors.length, 0);
});

// ---- the checks

const blob = (text: string): TreeEntry => ({ mode: "100644", type: "blob", oid: createHash("sha1").update(text).digest("hex"), size: text.length, text });
const treeOf = (files: Record<string, string>): Tree => new Map(Object.entries(files).map(([path, text]) => [path, blob(text)]));
const ACME_USERS = JSON.stringify({
  users: [
    { id: 4000001, login: "acme-platform-lead", email: "pat.lead@acme.example" },
    { id: 4000002, login: "acme-dev", email: "sam.dev@acme.example" },
  ],
});
const acmeFile = (name: string) => readFileSync(here(`./examples/acme/valid/${name}.yaml`), "utf8");
const acmeTree = (extra: Record<string, string> = {}, users = ACME_USERS) =>
  treeOf({
    "known-groups.json": '{"groups":["Tools Users"]}',
    "github-users.json": users,
    "apps/acme-wiki.yaml": acmeFile("acme-wiki"),
    "apps/acme-board.yaml": acmeFile("acme-board"),
    ...extra,
  });
const SAM = { id: 4000002, login: "acme-dev" };

test("classify with the acme configuration: the owner changes their own app and it merges by itself", () => {
  const edited = acmeFile("acme-board").replace("A task board", "A busier task board");
  const report = classify({ settings: settingsOf("acme"), base: acmeTree(), merged: acmeTree({ "apps/acme-board.yaml": edited }), author: SAM });
  assert.equal(report.result, "auto", JSON.stringify(report, null, 2));
  assert.equal(report.branch, "main");
});

test("classify with today's configuration refuses the acme tree: the addresses, and the users file, are not today's domain", () => {
  const edited = acmeFile("acme-board").replace("A task board", "A busier task board");
  const report = classify({ settings: settingsOf("today"), base: acmeTree(), merged: acmeTree({ "apps/acme-board.yaml": edited }), author: SAM });
  assert.equal(report.result, "fail");
  assert.ok(
    report.errors.includes(
      'apps/acme-board.yaml: owner: has the wrong format (got "sam.dev@acme.example"). An email address in lowercase, ending in @example.org.',
    ),
    report.errors.join("\n"),
  );
  assert.ok(
    report.human.some((line) =>
      line.includes('github-users.json on main must be {"users": [{"id": <GitHub user id>, "login": "...", "email": "...@example.org"}]}'),
    ),
    report.human.join("\n"),
  );
});

test("classify with the acme configuration refuses a new app owned by an @example.org address", () => {
  const added = acmeFile("acme-wiki").replace("name: acme-wiki", "name: acme-new").replace("pat.lead@acme.example", "jane.doe@example.org");
  const report = classify({ settings: settingsOf("acme"), base: acmeTree(), merged: acmeTree({ "apps/acme-new.yaml": added }), author: SAM });
  assert.equal(report.result, "fail");
  assert.deepEqual(report.errors, [
    'apps/acme-new.yaml: owner: has the wrong format (got "jane.doe@example.org"). An email address in lowercase, ending in @acme.example.',
  ]);
});

test("host uniqueness and the new-group message use the configured domain", () => {
  const added = acmeFile("acme-wiki").replace("name: acme-wiki", "name: Acme-Wiki");
  const clash = classify({ settings: settingsOf("acme"), base: acmeTree(), merged: acmeTree({ "apps/acme-wiki2.yaml": added }), author: SAM });
  assert.equal(clash.result, "fail");
  const group = acmeFile("acme-wiki").replace("name: acme-wiki", "name: acme-two").replace("Tools Users", "Brand New");
  const report = classify({ settings: settingsOf("acme"), base: acmeTree(), merged: acmeTree({ "apps/acme-two.yaml": group }), author: SAM });
  assert.ok(
    report.human.some((line) => line.includes("must also be granted on *.apps.acme.internal")),
    report.human.join("\n"),
  );
  assert.ok(!report.human.join("\n").includes("offmenu.int"));
});

test("the users file: the error line names the configured domain and branch", () => {
  const settings = settingsOf("acme");
  const tree = treeOf({ "github-users.json": '{"users":[{"id":1,"login":"x","email":"x@example.org"}]}' });
  assert.deepEqual(readGithubUsers(tree, settings), {
    error: 'github-users.json on main must be {"users": [{"id": <GitHub user id>, "login": "...", "email": "...@acme.example"}]}',
  });
  assert.equal(readGithubUsers(tree, { ...settings, ownerEmailDomain: "example.org" }).error, undefined);
  assert.deepEqual(readGithubUsers(treeOf({}), { ...settings, branch: "trunk" }), { error: "github-users.json is missing on trunk" });
});

// ---- the gate

const REPO = "acme-tools/manifests";
const pr = (edit: Partial<PullRequest> = {}): PullRequest => ({
  number: 1,
  state: "open",
  title: "x",
  user: { id: 4000002, login: "acme-dev" },
  base: { ref: "trunk", repo: { full_name: REPO } },
  head: { sha: "a".repeat(40), repo: { full_name: REPO } },
  ...edit,
});
const report = (result: Report["result"], paths: string[]): Report => ({
  result,
  errors: [],
  human: [],
  warnings: [],
  checks: [],
  changed: paths.map((path) => ({ status: "added", path })),
});

test("decide: the branch is the configured one", () => {
  assert.equal(decide({ pr: pr(), repository: REPO, branch: "trunk", report: report("auto", ["apps/x.yaml"]) }).action, "merge");
  const main = decide({ pr: pr(), repository: REPO, branch: "main", report: report("auto", ["apps/x.yaml"]) });
  assert.deepEqual({ action: main.action, summary: main.summary }, { action: "skip", summary: "the PR does not target main" });
});

test("checkRepository: the gate runs only in the configured repository, comparing without case", () => {
  const settings = settingsOf("acme");
  assert.doesNotThrow(() => checkRepository("acme-tools/manifests", settings));
  assert.doesNotThrow(() => checkRepository("Acme-Tools/Manifests", settings));
  assert.throws(
    () => checkRepository("example-org/offmenu-manifests", settings),
    /^Error: this gate is set up for acme-tools\/manifests \(manifests.repository in the platform configuration\) but runs in example-org\/offmenu-manifests$/,
  );
});

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

/** acme's configuration file, with the branch another name when asked. */
function acmeConfigFile(branchName: string): string {
  if (branchName === "main") return ACME_CONFIG;
  const config = JSON.parse(readFileSync(ACME_CONFIG, "utf8"));
  config.manifests.branch = branchName;
  const file = join(work, `acme-${branchName}.json`);
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
}

/** Writes the manifest repository exported for acme (on the branch named) into a new folder, as a git repository on that branch. */
function writeAcmeExport(branchName: string): string {
  const exported = buildContent(undefined, CONFIGS.acme.valid, undefined, acmeConfigFile(branchName));
  const origin = join(work, `origin-${Math.random().toString(36).slice(2)}`);
  for (const [path, bytes] of exported) {
    mkdirSync(dirname(join(origin, path)), { recursive: true });
    writeFileSync(join(origin, path), bytes);
  }
  git(work, "init", "-q", "-b", branchName, origin);
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "base");
  return origin;
}

/**
 * The exported repository with a PR that adds `files`. The gate is the exported tree's own
 * platform/manifest/gate.ts, given no settings: it reads the tree's own platform/generator/platform.json.
 */
async function acmeOrigin(branchName: string, files: Record<string, string>) {
  const origin = writeAcmeExport(branchName);
  const exportedGate: { gate: typeof gate } = await import(pathToFileURL(join(origin, "platform/manifest/gate.ts")).href);
  git(origin, "checkout", "-q", "-b", "feature");
  for (const [path, text] of Object.entries(files)) writeFileSync(join(origin, path), text);
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "change");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "update-ref", "refs/pull/1/head", head);
  git(origin, "checkout", "-q", branchName);
  const clone = `${origin}-clone`;
  git(work, "clone", "-q", origin, clone);
  const state = {
    pr: pr({ base: { ref: branchName, repo: { full_name: REPO } }, head: { sha: head, repo: { full_name: REPO } } }),
    reviews: [] as Review[],
    comments: [] as { id: number; user: { login: string; type: string }; body: string }[],
    merges: [] as Record<string, string>[],
    main: git(origin, "rev-parse", "HEAD"),
  };
  const calls: string[] = [];
  const api: GithubApi = async (method, path, body) => {
    const route = `${method} ${path.split("?")[0]}`;
    calls.push(route);
    if (route === `GET /repos/${REPO}/pulls/1`) return state.pr;
    if (route === `GET /repos/${REPO}/pulls/1/reviews`) return state.reviews;
    if (route === `GET /repos/${REPO}/issues/1/comments`) return state.comments;
    if (route === `POST /repos/${REPO}/issues/1/comments`) return state.comments.push({ id: 1, user: { login: BOT_LOGIN, type: "Bot" }, body: body!.body });
    if (route === `GET /repos/${REPO}/git/ref/heads/${branchName}`) return { object: { sha: state.main } };
    if (route === `PUT /repos/${REPO}/pulls/1/merge`) return state.merges.push(body!);
    throw new Error(`unexpected ${route}`);
  };
  // The exported gate reads the tree's own configuration: OFFMENU_CONFIG, which names another file in the
  // acme run of this suite, must not reach it.
  const run = async () => {
    const named = process.env.OFFMENU_CONFIG;
    process.env.OFFMENU_CONFIG = "";
    try {
      return await exportedGate.gate({
        eventName: "pull_request_target",
        event: { pull_request: { number: 1 } } as GateEvent,
        repository: REPO,
        api,
        repo: clone,
        log: () => {},
      });
    } finally {
      if (named === undefined) delete process.env.OFFMENU_CONFIG;
      else process.env.OFFMENU_CONFIG = named;
    }
  };
  return { state, run, head, calls, origin };
}

test("the exported repository for acme has its own groups, users and code owners; nothing of the default configuration outside the README", () => {
  const exported = buildContent(undefined, CONFIGS.acme.valid, undefined, ACME_CONFIG);
  const text = (path: string) => exported.get(path)!.toString("utf8");
  assert.deepEqual(JSON.parse(text("known-groups.json")), { groups: ["Tools Users"] });
  assert.deepEqual(JSON.parse(text("github-users.json")), JSON.parse(ACME_USERS));
  assert.ok(text(".github/CODEOWNERS").includes("*                   @acme-platform-lead @acme-security\n"));
  assert.match(
    text(".github/workflows/manifest-publish.yml"),
    /workload_identity_provider: projects\/123456789012\/locations\/global\/workloadIdentityPools\/offmenu-acme-github\/providers\/manifests\n/,
  );
  assert.match(text(".github/workflows/reaper-report.yml"), /no run can act before 2030-01-01\)/);
  const mine = /not-a-google-project|210987654321|olivia|offmenu-users|offmenu-github|900000000001|twingate\.com|offmenu\.int|2027-01-25/;
  assert.deepEqual(
    exported.get("platform/generator/platform.json"),
    readFileSync(ACME_CONFIG),
    "the exported code reads the configuration the tree was built for",
  );
  // Not looked at: README.md, apps/ (the acme examples were passed), BUILD.json (hashes), and the
  // exported code with its own tests (platform/generator, infra, reaper, granted.json),
  // except the configuration itself. manifest/ and config/ are looked at.
  const owned = (path: string) => path.startsWith("platform/") && !/^platform\/(manifest|config)\//.test(path) && path !== "platform/generator/platform.json";
  for (const [path, bytes] of exported) {
    if (path === "README.md" || path.startsWith("apps/") || path === "BUILD.json" || owned(path)) continue;
    const text = bytes.toString("utf8");
    assert.ok(!mine.test(text), `${path} names the default configuration`);
  }
});

test("gate with the acme configuration on a branch called trunk: an owner's change merges; an @example.org owner fails", async () => {
  const edited = acmeFile("acme-board").replace("A task board", "A busier task board");
  const ok = await acmeOrigin("trunk", { "apps/acme-board.yaml": edited });
  assert.deepEqual(await ok.run(), { action: "merge", number: 1, merged: ok.head });
  assert.deepEqual(ok.state.merges, [{ merge_method: "squash", sha: ok.head, commit_title: "x (#1)" }]);
  assert.ok(ok.calls.includes(`GET /repos/${REPO}/git/ref/heads/trunk`));

  const wrongOwner = await acmeOrigin("trunk", { "apps/acme-board.yaml": edited.replace("sam.dev@acme.example", "sam@example.org") });
  assert.equal((await wrongOwner.run()).action, "fail");
  assert.equal(wrongOwner.state.merges.length, 0);
  assert.match(
    wrongOwner.state.comments[0].body,
    /owner: has the wrong format \(got "sam@example\.org"\)\. An email address in lowercase, ending in @acme\.example\./,
  );

  const aimedAtMain = await acmeOrigin("trunk", { "apps/acme-board.yaml": edited });
  aimedAtMain.state.pr.base.ref = "main";
  assert.equal((await aimedAtMain.run()).action, "skip");
});

test("the exported tree's own checks and gate read the tree's configuration: no --config, no settings, nothing of today's", async () => {
  const origin = await acmeOrigin("trunk", { "apps/acme-board.yaml": acmeFile("acme-board").replace("A task board", "A busier task board") });
  const checks = spawnSync(
    process.execPath,
    ["platform/manifest/run-checks.ts", "--base", "trunk", "--head", "feature", "--json", "--author-id", "4000002", "--author-login", "acme-dev"],
    { cwd: origin.origin, encoding: "utf8", env: { ...process.env, OFFMENU_CONFIG: "" } },
  );
  assert.equal(checks.status, 0, checks.stderr);
  const result = JSON.parse(checks.stdout);
  assert.equal(result.result, "auto");
  assert.equal(result.branch, "trunk");
  // The gate's own entry point, with an event that names no PR (so it asks GitHub nothing): it checks
  // the repository against manifests.repository of the tree's configuration.
  const event = join(work, "event.json");
  writeFileSync(event, "{}");
  const gateRun = (repository: string) =>
    spawnSync(process.execPath, ["platform/manifest/gate.ts"], {
      cwd: origin.origin,
      encoding: "utf8",
      env: {
        ...process.env,
        OFFMENU_CONFIG: "",
        GITHUB_TOKEN: "x",
        GITHUB_REPOSITORY: repository,
        GITHUB_EVENT_NAME: "pull_request_target",
        GITHUB_EVENT_PATH: event,
      },
    });
  const right = gateRun("acme-tools/manifests");
  assert.equal(right.status, 0, right.stderr);
  assert.match(right.stdout, /no pull request to evaluate/);
  const wrong = gateRun("example-org/offmenu-manifests");
  assert.equal(wrong.status, 1);
  assert.match(
    wrong.stderr,
    /^this gate is set up for acme-tools\/manifests \(manifests\.repository in the platform configuration\) but runs in example-org\/offmenu-manifests/,
  );
});

test("the code owners of the acme export approve what needs a code owner, and only they", () => {
  const exported = buildContent(undefined, CONFIGS.acme.valid, undefined, ACME_CONFIG);
  const rules = parseCodeowners(exported.get(".github/CODEOWNERS")!.toString("utf8"));
  const review = (login: string, state: string): Review => ({ user: { login }, state, commit_id: "a".repeat(40) });
  const input = { headSha: "a".repeat(40), authorLogin: "acme-dev", rules, paths: ["apps/acme-board.yaml", "apps/portal.yaml", ".github/workflows/x.yml"] };
  assert.equal(approval({ ...input, reviews: [review("acme-security", "APPROVED")] }).approved, true);
  assert.equal(approval({ ...input, reviews: [review("acme-platform-lead", "APPROVED")] }).approved, true);
  assert.equal(approval({ ...input, reviews: [review("example-org", "APPROVED")] }).approved, false);
});
