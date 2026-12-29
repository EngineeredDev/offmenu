// Run: mise exec -- npx vitest run manifest/gate.test.ts
// The tier rules, CODEOWNERS, the approval rule, the merge decision, the single comment,
// and whole gate runs against a local "origin" with a fake GitHub API.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll as after, test, vi } from "vitest";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG } from "../config/load.ts";
import { writeTree } from "../infra/scripts/manifest-repo-build.ts";
import type { Report, Result } from "./checks.ts";
import { tierRules } from "./checks.ts";
import type { Approval, GateEvent, GithubApi, PullRequest, Review } from "./gate.ts";
import { approval, BOT_LOGIN, commentBody, decide, gate, MARKER, parseCodeowners, upsertComment } from "./gate.ts";

// These fixtures are the default configuration's (its owner domain and group): whatever OFFMENU_CONFIG
// says, they are checked against today's configuration. configurations.test.ts runs both.
vi.stubEnv("OFFMENU_CONFIG", DEFAULT_CONFIG);

type Refused = Extract<Approval, { approved: false }>;

const REPO = "owner/manifests";
const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`../infra/scripts/fixtures/manifest-repo/${name}`, import.meta.url)), "utf8");
const work = mkdtempSync(join(tmpdir(), "offmenu-gate-"));
after(() => rmSync(work, { recursive: true, force: true }));

// ---- tier rules (beyond the schema, which accepts tiers 0 and 1)

test("tier rules: everyone only at tier 0, llm/mcp/egress/secrets only at tier 1, tiers 1 and 2 never self-serve", () => {
  assert.deepEqual(tierRules({ tier: 0, access: { everyone: true } }), { errors: [], human: [] });
  const t1 = tierRules({ tier: 1, access: { everyone: true }, llm: {} });
  assert.match(t1.errors.join("\n"), /everyone: true is allowed only at tier 0/);
  assert.match(t1.human.join("\n"), /tier 1 is never self-serve/);
  assert.deepEqual(tierRules({ tier: 1, secrets: ["A"], egress: { hosts: ["a.com"] } }), {
    errors: [],
    human: ["tier 1 is never self-serve: only tier 0 merges without a code owner's review"],
  });
  assert.match(tierRules({ tier: 0, mcp: {} }).errors.join("\n"), /mcp is reserved for tier 1/);
  assert.match(tierRules({ tier: 2, egress: [] }).errors.join("\n"), /egress is reserved for tier 1/);
  assert.match(tierRules({ tier: 0, secrets: ["A"] }).errors.join("\n"), /secrets is reserved for tier 1/);
  assert.match(tierRules({ tier: 3 }).errors.join("\n"), /tier must be 0, 1 or 2/);
});

// ---- CODEOWNERS and approvals

const RULES = parseCodeowners("# x\n*  @Owner-A\n/apps/portal.yaml @owner-b\n/.github/ @owner-a @owner-b\n");
const review = (login: string, state: string, commit_id = SHA): Review => ({ user: { login }, state, commit_id });

test("CODEOWNERS: only the subset the gate understands; anything else is an error", () => {
  assert.deepEqual(RULES[0], { pattern: "*", owners: ["owner-a"] });
  for (const bad of ["*.yaml @a", "apps/ @a", "/apps/** @a", "* @org/team", "* a@b.com", "/a/../b @a"]) {
    assert.throws(() => parseCodeowners(bad), /unsupported pattern|must be @<GitHub login>/, bad);
  }
});

test("approval: an owner of every path, on the head commit, not the author, not withdrawn", () => {
  const base = { headSha: SHA, authorLogin: "dev", rules: RULES, paths: ["apps/x.yaml"] };
  assert.equal(approval({ ...base, reviews: [review("owner-a", "APPROVED")] }).approved, true);
  assert.equal(approval({ ...base, reviews: [review("OWNER-A", "APPROVED")] }).approved, true, "logins compare case-insensitively");
  assert.match((approval({ ...base, reviews: [review("owner-a", "APPROVED", OLD)] }) as Refused).why, /approving review of commit aaaaaaaaaaaa/);
  assert.equal(approval({ ...base, reviews: [review("someone", "APPROVED")] }).approved, false, "not a code owner");
  assert.equal(approval({ ...base, reviews: [review("owner-a", "APPROVED"), review("owner-a", "DISMISSED")] }).approved, false);
  assert.equal(approval({ ...base, reviews: [review("owner-a", "APPROVED"), review("owner-a", "COMMENTED")] }).approved, true, "a comment keeps an approval");
  assert.match((approval({ ...base, reviews: [review("owner-a", "CHANGES_REQUESTED")] }) as Refused).why, /requested changes/);
  // The portal needs owner-b; owner-a's approval covers only the other path.
  const portal = { ...base, paths: ["apps/x.yaml", "apps/portal.yaml"] };
  assert.match((approval({ ...portal, reviews: [review("owner-a", "APPROVED")] }) as Refused).why, /\(owner-b\)/);
  assert.equal(approval({ ...portal, reviews: [review("owner-a", "APPROVED"), review("owner-b", "APPROVED")] }).approved, true);
  // The author cannot approve; if the author is the only owner, a person merges by hand.
  const own = approval({ ...base, authorLogin: "owner-a", reviews: [review("owner-a", "APPROVED")] }) as Refused;
  assert.equal(own.approved, false);
  assert.match(own.why, /only code owner.*merges it by hand/);
});

// ---- the decision

const pr = (edit: Partial<PullRequest> = {}): PullRequest => ({
  number: 1,
  state: "open",
  draft: false,
  title: "Add team-notes",
  user: { id: 100000001, login: "dev" },
  base: { ref: "main", repo: { full_name: REPO } },
  head: { sha: SHA, repo: { full_name: REPO } },
  ...edit,
});
const report = (result: Result, paths = ["apps/x.yaml"]): Report => ({
  result,
  errors: [],
  human: [],
  warnings: [],
  checks: [],
  changed: paths.map((path) => ({ status: "added", path })),
});

test("decide: forks fail, closed or other-branch PRs are skipped, drafts wait, auto merges, human waits for approval", () => {
  assert.equal(
    decide({ pr: pr({ head: { sha: SHA, repo: { full_name: "evil/manifests" } } }), repository: REPO, branch: "main", report: report("auto") }).action,
    "fail",
  );
  assert.equal(decide({ pr: pr({ head: { sha: SHA, repo: null } }), repository: REPO, branch: "main", report: report("auto") }).action, "fail");
  assert.equal(decide({ pr: pr({ state: "closed" }), repository: REPO, branch: "main", report: report("auto") }).action, "skip");
  assert.equal(
    decide({ pr: pr({ base: { ref: "dev", repo: { full_name: REPO } } }), repository: REPO, branch: "main", report: report("auto") }).action,
    "skip",
  );
  assert.equal(decide({ pr: pr({ draft: true }), repository: REPO, branch: "main", report: report("auto") }).action, "wait");
  assert.equal(decide({ pr: pr(), repository: REPO, branch: "main", report: report("fail") }).action, "fail");
  assert.equal(decide({ pr: pr(), repository: REPO, branch: "main", report: report("auto") }).action, "merge");
  assert.equal(decide({ pr: pr(), repository: REPO, branch: "main", report: report("human"), rules: RULES }).action, "wait");
  assert.equal(
    decide({ pr: pr(), repository: REPO, branch: "main", report: report("human"), rules: RULES, reviews: [review("owner-a", "APPROVED")] }).action,
    "merge",
  );
  const workflow = decide({
    pr: pr(),
    repository: REPO,
    branch: "main",
    report: report("human", [".github/workflows/x.yml"]),
    rules: RULES,
    reviews: [review("owner-a", "APPROVED")],
  });
  assert.equal(workflow.action, "wait");
  assert.match(workflow.summary, /merges this PR by hand/);
});

test("the comment keeps untrusted text inside its code block", () => {
  const body = commentBody({ report: { ...report("fail"), errors: ["apps/x.yaml: description: ```\n# injected @owner"] }, decision: { summary: "x" } });
  assert.ok(body.startsWith(MARKER));
  assert.equal(body.split("```").length, 3, "exactly one fenced block");
});

test("upsertComment: creates one comment, then edits that one only when its text changed", async () => {
  const comments = [{ id: 7, user: { login: "dev", type: "User" }, body: `${MARKER} spoofed` }];
  const calls: string[] = [];
  const api: GithubApi = async (method, path, body) => {
    calls.push(`${method} ${path.split("?")[0]}`);
    if (method === "GET") return comments;
    if (method === "POST") comments.push({ id: 8, user: { login: BOT_LOGIN, type: "Bot" }, body: body!.body });
    if (method === "PATCH") comments.find((c) => c.id === 8)!.body = body!.body;
    return {};
  };
  await upsertComment(api, REPO, 1, `${MARKER}\none`);
  await upsertComment(api, REPO, 1, `${MARKER}\none`);
  await upsertComment(api, REPO, 1, `${MARKER}\ntwo`);
  assert.deepEqual(
    calls.filter((c) => !c.startsWith("GET")),
    [`POST /repos/${REPO}/issues/1/comments`, `PATCH /repos/${REPO}/issues/comments/8`],
  );
  assert.equal(comments[0].body, `${MARKER} spoofed`, "a user's comment with the marker is never edited");
});

// ---- whole gate runs: a local origin with refs/pull/1/head, a fake API

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

function setup(files: Record<string, string>, prEdit: Partial<PullRequest> = {}) {
  const origin = join(work, `origin-${Math.random().toString(36).slice(2)}`);
  writeTree(origin);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "base");
  git(origin, "checkout", "-q", "-b", "feature");
  for (const [path, text] of Object.entries(files)) writeFileSync(join(origin, path), text);
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "change");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "update-ref", "refs/pull/1/head", head);
  git(origin, "checkout", "-q", "main");
  const main = git(origin, "rev-parse", "HEAD");
  const clone = `${origin}-clone`;
  git(work, "clone", "-q", origin, clone);

  const state: {
    pr: PullRequest;
    reviews: Review[];
    comments: { id: number; user: { login: string; type: string }; body: string }[];
    merges: Record<string, string>[];
    main: string;
  } = { pr: pr({ head: { sha: head, repo: { full_name: REPO } }, ...prEdit }), reviews: [], comments: [], merges: [], main };
  const api: GithubApi = async (method, path, body) => {
    const route = `${method} ${path.split("?")[0]}`;
    if (route === `GET /repos/${REPO}/pulls/1`) return state.pr;
    if (route === `GET /repos/${REPO}/pulls/1/reviews`) return state.reviews;
    if (route === `GET /repos/${REPO}/issues/1/comments`) return state.comments;
    if (route === `POST /repos/${REPO}/issues/1/comments`)
      return state.comments.push({ id: state.comments.length + 1, user: { login: BOT_LOGIN, type: "Bot" }, body: body!.body });
    if (route.startsWith(`PATCH /repos/${REPO}/issues/comments/`)) return (state.comments.find((c) => `${c.id}` === path.split("/").pop())!.body = body!.body);
    if (route === `GET /repos/${REPO}/git/ref/heads/main`) return { object: { sha: state.main } };
    if (route === `PUT /repos/${REPO}/pulls/1/merge`) return state.merges.push(body!);
    throw new Error(`unexpected ${route}`);
  };
  const run = (eventName = "pull_request_target", event: GateEvent = { pull_request: { number: 1 } }) =>
    gate({ eventName, event, repository: REPO, api, repo: clone, log: () => {} });
  return { state, run, head };
}

test("gate: a valid tier 0 PR by its owner merges at the checked head SHA (squash), with one comment", async () => {
  const { state, run, head } = setup({ "apps/team-notes.yaml": fixture("valid-tier0.yaml") });
  assert.deepEqual(await run(), { action: "merge", number: 1, merged: head });
  assert.deepEqual(state.merges, [{ merge_method: "squash", sha: head, commit_title: "Add team-notes (#1)" }]);
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0].body, /Result: auto/);
});

test("gate: a new group waits, then merges after a code owner approves the head commit (not an older one)", async () => {
  const { state, run, head } = setup({ "apps/team-notes.yaml": fixture("new-group.yaml") });
  assert.equal((await run()).action, "wait");
  assert.equal(state.merges.length, 0);
  assert.match(state.comments[0].body, /Result: human[\s\S]*fe-team/);
  state.reviews.push({ user: { login: "example-org" }, state: "APPROVED", commit_id: OLD });
  const relay = { workflow_run: { event: "pull_request_review", pull_requests: [{ number: 1, base: { repo: { name: "manifests" } } }] } };
  assert.equal((await run("workflow_run", relay)).action, "wait", "a review of an older commit does not count");
  state.reviews.push({ user: { login: "example-org" }, state: "APPROVED", commit_id: head });
  assert.equal((await run("workflow_run", relay)).action, "merge");
  assert.equal(state.merges[0].sha, head);
  assert.equal(state.comments.length, 1, "one comment, updated");
});

test("gate: an invalid PR fails with what to fix and never merges, even if approved", async () => {
  const { state, run, head } = setup({ "apps/team-notes.yaml": fixture("invalid.yaml") });
  state.reviews.push({ user: { login: "example-org" }, state: "APPROVED", commit_id: head });
  assert.equal((await run()).action, "fail");
  assert.equal(state.merges.length, 0);
  assert.match(state.comments[0].body, /Result: fail[\s\S]*owner: has the wrong format/);
});

test("gate: refuses a fork; skips a PR whose head moved; re-checks when main moved before the merge", async () => {
  const fork = setup({ "apps/team-notes.yaml": fixture("valid-tier0.yaml") }, { head: { sha: SHA, repo: { full_name: "evil/manifests" } } });
  assert.equal((await fork.run()).action, "fail");
  assert.match(fork.state.comments[0].body, /forks are not accepted/);

  const moved = setup({ "apps/team-notes.yaml": fixture("valid-tier0.yaml") });
  moved.state.pr.head.sha = OLD;
  assert.equal((await moved.run()).action, "skip");
  assert.equal(moved.state.merges.length, 0);

  const racing = setup({ "apps/team-notes.yaml": fixture("valid-tier0.yaml") });
  racing.state.main = OLD;
  assert.equal((await racing.run()).action, "wait");
  assert.equal(racing.state.merges.length, 0);
  assert.match(racing.state.comments[0].body, /main kept moving/);
});

// ---- The services check on a whole change (checks.ts classify, services.ts)

test("services check: adding services is self-serve; a Postgres major step waits for a code owner; two steps or an older Redis fail", async () => {
  const { classify } = await import("./checks.ts");
  const { createHash } = await import("node:crypto");
  const users = JSON.stringify({ users: [{ id: 7, login: "dev", email: "jane.doe@example.org" }] });
  const tree = (files: Record<string, string>) =>
    new Map(
      Object.entries({ "known-groups.json": '{"groups":["offmenu-users"]}', "github-users.json": users, ...files }).map(([path, text]) => [
        path,
        { mode: "100644", type: "blob", oid: createHash("sha1").update(text).digest("hex"), size: text.length, text },
      ]),
    );
  const app = (services: string) =>
    `name: svc\ndescription: A test.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  groups:\n    - offmenu-users\n${services}`;
  const other =
    "name: other\ndescription: Keeps the group known.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  groups:\n    - offmenu-users\n";
  const run = (before: string | null, after: string) => {
    const report = classify({
      base: tree({ "apps/other.yaml": other, ...(before ? { "apps/svc.yaml": app(before) } : {}) }),
      merged: tree({ "apps/other.yaml": other, "apps/svc.yaml": app(after) }),
      author: { id: 7, login: "dev" },
    });
    return { result: report.result, status: report.checks.find((c) => c.id === "services")!.status, text: [...report.errors, ...report.human].join("\n") };
  };
  assert.deepEqual(run(null, "services:\n  postgres: 18\n  redis: 8\n  rabbitmq: 4\n"), { result: "auto", status: "pass", text: "" });
  const up = run("services:\n  postgres: 17\n", "services:\n  postgres: 18\n");
  assert.equal(up.result, "human");
  assert.equal(up.status, "human");
  assert.match(up.text, /upgrade from 17 to 18/);
  assert.equal(run("services:\n  redis: 8\n", "services:\n  redis: 7\n").status, "fail");
  assert.match(run(null, "services:\n  postgres: 16\n").text, /must be one of: 17, 18/, "the schema check names an unknown major");
});

// ---- Identity (schema.json `identity`): the visitor's groups wait for a code owner

test("identity check: passing the visitor's ID is self-serve; newly passing their groups waits for a code owner", async () => {
  const { classify } = await import("./checks.ts");
  const { createHash } = await import("node:crypto");
  const users = JSON.stringify({ users: [{ id: 7, login: "dev", email: "jane.doe@example.org" }] });
  const tree = (files: Record<string, string>) =>
    new Map(
      Object.entries({ "known-groups.json": '{"groups":["offmenu-users"]}', "github-users.json": users, ...files }).map(([path, text]) => [
        path,
        { mode: "100644", type: "blob", oid: createHash("sha1").update(text).digest("hex"), size: text.length, text },
      ]),
    );
  const app = (identity: string) =>
    `name: idt\ndescription: A test.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  groups:\n    - offmenu-users\n${identity}`;
  const other =
    "name: other\ndescription: Keeps the group known.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  groups:\n    - offmenu-users\n";
  const run = (before: string | null, after: string) => {
    const report = classify({
      base: tree({ "apps/other.yaml": other, ...(before !== null ? { "apps/idt.yaml": app(before) } : {}) }),
      merged: tree({ "apps/other.yaml": other, "apps/idt.yaml": app(after) }),
      author: { id: 7, login: "dev" },
    });
    return { result: report.result, status: report.checks.find((c) => c.id === "identity")!.status, text: report.human.join("\n") };
  };
  assert.deepEqual(run(null, "identity:\n  id: true\n"), { result: "auto", status: "pass", text: "" });
  const groups = run(null, "identity:\n  id: true\n  groups: true\n");
  assert.deepEqual([groups.result, groups.status], ["human", "human"]);
  assert.match(groups.text, /identity\.groups passes every visitor's Twingate group names to idt/);
  assert.equal(run("identity:\n  id: true\n", "identity:\n  id: true\n  groups: true\n").result, "human");
  // Already granted on main, or taken away: nothing new is shared.
  assert.equal(run("identity:\n  groups: true\n", "identity:\n  groups: true\n  id: true\n").result, "auto");
  assert.equal(run("identity:\n  groups: true\n", "").result, "auto");
});

// ---- Access.serviceAccounts: admitting a service account waits for a code owner

test("serviceAccounts check: a newly admitted or swapped service account waits for a code owner; removing one does not", async () => {
  const { classify } = await import("./checks.ts");
  const { createHash } = await import("node:crypto");
  const users = JSON.stringify({ users: [{ id: 7, login: "dev", email: "jane.doe@example.org" }] });
  const tree = (files: Record<string, string>) =>
    new Map(
      Object.entries({ "known-groups.json": '{"groups":["offmenu-users"]}', "github-users.json": users, ...files }).map(([path, text]) => [
        path,
        { mode: "100644", type: "blob", oid: createHash("sha1").update(text).digest("hex"), size: text.length, text },
      ]),
    );
  const a = "U2VydmljZUFjY291bnQ6MTIz";
  const b = "U2VydmljZUFjY291bnQ6NDU2";
  const list = (...ids: string[]) => (ids.length ? `  serviceAccounts:\n${ids.map((id) => `    - ${id}\n`).join("")}` : "");
  const app = (extra: string, description = "A test.") =>
    `name: sac\ndescription: ${description}\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  groups:\n    - offmenu-users\n${extra}`;
  const run = (before: string | null, after: string) => {
    const report = classify({
      base: tree(before !== null ? { "apps/sac.yaml": app(before) } : {}),
      // Every PR changes the description too, so "unchanged accounts" is still a change to merge.
      merged: tree({ "apps/sac.yaml": app(after, "A changed test.") }),
      author: { id: 7, login: "dev" },
    });
    return { result: report.result, status: report.checks.find((c) => c.id === "serviceAccounts")!.status, text: report.human.join("\n") };
  };
  assert.deepEqual(run("", ""), { result: "auto", status: "pass", text: "" });
  const added = run("", list(a));
  assert.deepEqual([added.result, added.status], ["human", "human"]);
  assert.match(added.text, /access\.serviceAccounts admits Twingate service account "U2VydmljZUFjY291bnQ6MTIz" to sac: a code owner must review it/);
  assert.equal(run(list(a), list(b)).status, "human", "a swap is a new account");
  assert.equal(run(list(a), list(a, b)).status, "human");
  assert.deepEqual(run(list(a), list(a)), { result: "auto", status: "pass", text: "" });
  assert.deepEqual(run(list(a, b), list(a)), { result: "auto", status: "pass", text: "" });
  assert.deepEqual(run(list(a), ""), { result: "auto", status: "pass", text: "" });
  // A manifest that was invalid on main vouches for nothing.
  assert.equal(run(`${list(a)}bogus: 1\n`, list(a)).status, "human");
});

// ---- Previews

test("previews check: turning previews on waits for a code owner, off is self-serve, a new repository waits, a shared repository fails", async () => {
  const { classify } = await import("./checks.ts");
  const { createHash } = await import("node:crypto");
  const users = JSON.stringify({ users: [{ id: 7, login: "dev", email: "jane.doe@example.org" }] });
  const tree = (files: Record<string, string>) =>
    new Map(
      Object.entries({ "known-groups.json": '{"groups":["offmenu-users"]}', "github-users.json": users, ...files }).map(([path, text]) => [
        path,
        { mode: "100644", type: "blob", oid: createHash("sha1").update(text).digest("hex"), size: text.length, text },
      ]),
    );
  const app = (name: string, { source = "  laptop: true", previews = false, description = "A test." } = {}) =>
    `name: ${name}\ndescription: ${description}\nowner: jane.doe@example.org\ntier: 0\nsource:\n${source}\ntype: static\naccess:\n  groups:\n    - offmenu-users\n${previews ? "previews: true\n" : ""}`;
  const repo = (id: string) => `  githubRepositoryId: "${id}"`;
  const run = (before: Record<string, string>, after: Record<string, string>) => {
    const report = classify({ base: tree(before), merged: tree(after), author: { id: 7, login: "dev" } });
    return {
      result: report.result,
      status: report.checks.find((c) => c.id === "previews")!.status,
      text: [...report.errors, ...report.human].filter((m) => m.includes("previews")).join("\n"),
    };
  };
  // Nothing about previews: the check passes and the change merges by itself.
  assert.deepEqual(run({ "apps/site.yaml": app("site") }, { "apps/site.yaml": app("site", { description: "Changed." }) }), {
    result: "auto",
    status: "pass",
    text: "",
  });
  // On, for an existing app and for a new one: held.
  const on = run({ "apps/site.yaml": app("site") }, { "apps/site.yaml": app("site", { previews: true }) });
  assert.deepEqual([on.result, on.status], ["human", "human"]);
  assert.match(
    on.text,
    /apps\/site\.yaml: previews: true lets laptop deploys run up to 5 copies of site at site-pr-<n>\.offmenu\.int, seen by everyone site admits: a code owner must review it/,
  );
  const fresh = run({}, { "apps/site.yaml": app("site", { source: repo("123"), previews: true }) });
  assert.equal(fresh.status, "human");
  assert.match(fresh.text, /lets pull requests of repository 123 \(or laptop deploys\) run up to 5 copies/);
  // Off: self-serve, no note.
  assert.deepEqual(run({ "apps/site.yaml": app("site", { previews: true }) }, { "apps/site.yaml": app("site") }), {
    result: "auto",
    status: "pass",
    text: "",
  });
  // Kept on with another change: no note.
  assert.equal(
    run({ "apps/site.yaml": app("site", { previews: true }) }, { "apps/site.yaml": app("site", { previews: true, description: "Changed." }) }).status,
    "pass",
  );
  // Kept on, repository changed: held.
  const moved = run(
    { "apps/site.yaml": app("site", { source: repo("123"), previews: true }) },
    { "apps/site.yaml": app("site", { source: repo("456"), previews: true }) },
  );
  assert.equal(moved.status, "human");
  assert.match(moved.text, /previews: site changes repository to 456; its pull request previews follow the new repository: a code owner must review it/);
  // A repository shared with another app fails, whichever manifest the change touches.
  const parentShares = run(
    { "apps/other.yaml": app("other", { source: repo("123") }) },
    { "apps/other.yaml": app("other", { source: repo("123") }), "apps/site.yaml": app("site", { source: repo("123"), previews: true }) },
  );
  assert.deepEqual([parentShares.result, parentShares.status], ["fail", "fail"]);
  assert.match(parentShares.text, /previews: site shares repository 123 with other; previews need a repository of their own/);
  const otherJoins = run(
    { "apps/site.yaml": app("site", { source: repo("123"), previews: true }) },
    { "apps/site.yaml": app("site", { source: repo("123"), previews: true }), "apps/other.yaml": app("other", { source: repo("123") }) },
  );
  assert.deepEqual([otherJoins.result, otherJoins.status], ["fail", "fail"]);
  assert.match(otherJoins.text, /apps\/other\.yaml: previews: site shares repository 123 with other/);
  // A manifest that was invalid on main vouches for nothing: turning previews on through it is still held.
  const invalidBefore = run({ "apps/site.yaml": `${app("site", { previews: true })}bogus: 1\n` }, { "apps/site.yaml": app("site", { previews: true }) });
  assert.equal(invalidBefore.status, "human");
  // The schema refuses the shapes previews cannot have; the gate reports them as schema failures.
  const tier1 = classify({
    base: tree({}),
    merged: tree({
      "apps/t1.yaml":
        "name: t1\ndescription: A test.\nowner: jane.doe@example.org\ntier: 1\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  groups:\n    - offmenu-users\npreviews: true\n",
    }),
    author: { id: 7, login: "dev" },
  });
  assert.equal(tier1.result, "fail");
  assert.match(tier1.errors.join("\n"), /tier: must be 0 \(got 1\)\. An app with previews is tier 0/);
});
