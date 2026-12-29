// The merge gate of the manifest repository: runs the
// checks on a PR, keeps one comment on it up to date, and merges it with the workflow's token when
// the result is auto, or when it is human and a code owner approved the exact head commit.
// Exported to the manifest repository as platform/manifest/gate.ts and run only by
// .github/workflows/manifest-checks.yml, from main (never from the PR).
//
// It is the only part that talks to GitHub. The decision is decide(), a pure function; main()
// does the I/O. Without branch protection this is advice GitHub does not enforce: anyone with
// write access can still merge by hand or push to main. Under real branch protection the same
// checks become a required status and this gate's merge step can go.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import type { Report } from "./checks.ts";
import { quote, renderText } from "./checks.ts";
import { GitError, listTree, readBlob, resolveCommit } from "./gitdata.ts";
import { runChecks } from "./run-checks.ts";
import type { ManifestSettings } from "./settings.ts";
import { loadConfig, requireCloudProfile } from "../config/load.ts";
import { loadSettings, validatorSettings } from "./settings.ts";

/** One CODEOWNERS line: a pattern and the lower-cased logins that own what it matches. */
export interface CodeownersRule {
  pattern: string;
  owners: string[];
}
/** The fields of a GitHub REST pull request that the gate reads. */
export interface PullRequest {
  number?: number;
  state: string;
  draft?: boolean;
  title: string;
  user: { id: number; login: string };
  base: { ref: string; repo: { full_name: string } | null };
  head: { sha: string; repo: { full_name: string } | null };
}
/** The fields of a GitHub REST pull request review that the gate reads. */
export interface Review {
  user?: { login?: string } | null;
  state: string;
  commit_id?: string;
}
/** The fields of a GitHub REST issue comment that the gate reads. */
export interface IssueComment {
  id: number;
  user?: { login?: string; type?: string } | null;
  body?: string;
}
/** approval()'s verdict: approved by `by`, or not approved and `why`. */
export type Approval = { approved: true; by: string[] } | { approved: false; why: string; authorOnly?: true };
/** What the gate does with a PR. */
export type Action = "skip" | "fail" | "wait" | "merge";
export interface Decision {
  action: Action;
  summary: string;
}
/**
 * A minimal GitHub REST client: method, path (with query), optional JSON body. Resolves to the
 * parsed response body, unchecked (null for an empty body).
 */
export type GithubApi = (method: string, path: string, body?: Record<string, string>) => Promise<unknown>;
/** The part of fetch() githubApi() uses. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string | undefined },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
/** The fields of a GitHub Actions event payload (pull_request_target or workflow_run) that the gate reads. */
export interface GateEvent {
  pull_request?: { number?: number };
  workflow_run?: {
    event?: string;
    pull_requests?: { number: number; base?: { repo?: { name?: string } } }[];
    head_repository?: { full_name?: string } | null;
    head_branch?: unknown;
  };
}
/** Runs git with an argument list and returns its stdout; throws on failure. */
export type GitRun = (args: string[]) => string;
/** fetchRefs(): fetches the branch and the PR head, returns their commit ids. */
export type FetchRefs = (args: { repo: string; number: number; branch: string }) => { base: string; head: string };
/** gate()'s outcome: the action taken, the PR number, and the merged head commit. */
export interface GateResult {
  action: Action;
  number?: number;
  merged?: string;
}

export const MARKER = "<!-- offmenu-manifest-checks -->";
export const BOT_LOGIN = "github-actions[bot]";
export const CODEOWNERS_PATH = ".github/CODEOWNERS";
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

// ---------------------------------------------------------------------------------------------
// CODEOWNERS, the subset this repository uses. Anything else is an error, so a pattern the gate
// does not understand can never widen who may approve.

/** [{ pattern, owners: [login] }] in file order. Supports `*`, `/dir/` and `/exact/path`. */
export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) return;
    const [pattern, ...owners] = line.split(/\s+/);
    if (!(pattern === "*" || /^\/[A-Za-z0-9._/-]+$/.test(pattern)) || pattern.includes("*", 1) || pattern.includes("..")) {
      throw new Error(`${CODEOWNERS_PATH} line ${i + 1}: unsupported pattern ${quote(pattern)} (the gate understands *, /folder/ and /exact/path)`);
    }
    const logins = owners.map((owner) => {
      if (!owner.startsWith("@") || !LOGIN.test(owner.slice(1))) {
        throw new Error(`${CODEOWNERS_PATH} line ${i + 1}: owner ${quote(owner)} must be @<GitHub login> (teams and emails are not supported)`);
      }
      return owner.slice(1).toLowerCase();
    });
    rules.push({ pattern, owners: logins });
  });
  return rules;
}

const matches = (pattern: string, path: string): boolean =>
  pattern === "*" || (pattern.endsWith("/") ? `/${path}`.startsWith(pattern) : `/${path}` === pattern);

/** The owners of one path: the last matching rule wins, as on GitHub. */
export function ownersFor(rules: CodeownersRule[], path: string): string[] {
  let owners: string[] = [];
  for (const rule of rules) if (matches(rule.pattern, path)) owners = rule.owners;
  return owners;
}

/**
 * Whether code owners approved this exact commit. Every changed path needs an approval from one of
 * its owners who is not the PR author, given on headSha and not withdrawn since (a later
 * "changes requested" or a dismissal by the same person). A changes-requested review on headSha
 * by any owner blocks.
 */
export function approval({
  reviews,
  headSha,
  authorLogin,
  rules,
  paths,
}: {
  reviews: Review[];
  headSha: string;
  authorLogin: string;
  rules: CodeownersRule[];
  paths: string[];
}): Approval {
  const latest = new Map<string, Review>();
  for (const review of reviews) {
    const login = review.user?.login?.toLowerCase();
    if (!login || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    latest.set(login, review);
  }
  const author = authorLogin.toLowerCase();
  const allOwners = new Set(paths.flatMap((p) => ownersFor(rules, p)));
  for (const login of allOwners) {
    const review = latest.get(login);
    if (review?.state === "CHANGES_REQUESTED") return { approved: false, why: `${login} requested changes` };
  }
  const by = new Set<string>();
  const missing: string[] = [];
  const authorOnly: string[] = [];
  for (const path of paths) {
    const owners = ownersFor(rules, path).filter((o) => o !== author);
    const ok = owners.find((o) => latest.get(o)?.state === "APPROVED" && latest.get(o)?.commit_id === headSha);
    if (ok) by.add(ok);
    else if (!owners.length) authorOnly.push(path);
    else missing.push(path);
  }
  if (authorOnly.length) {
    return {
      approved: false,
      authorOnly: true,
      why: `the PR author is the only code owner of ${authorOnly.join(", ")}; GitHub does not allow approving your own PR, so a code owner merges it by hand`,
    };
  }
  if (missing.length) {
    const who = [...new Set(missing.flatMap((p) => ownersFor(rules, p)).filter((o) => o !== author))].sort();
    return { approved: false, why: `waiting for an approving review of commit ${headSha.slice(0, 12)} from a code owner (${who.join(", ")})` };
  }
  return { approved: true, by: [...by].sort() };
}

// ---------------------------------------------------------------------------------------------
// The decision.

/** Refuses a PR before anything of it is fetched: closed, not into `branch`, or from a fork. */
export function precheck(pr: PullRequest, repository: string, branch: string): Decision | null {
  if (pr.state !== "open") return { action: "skip", summary: "the PR is closed" };
  if (pr.base?.ref !== branch || pr.base?.repo?.full_name !== repository) return { action: "skip", summary: `the PR does not target ${branch}` };
  if (pr.head?.repo?.full_name !== repository) {
    return { action: "fail", summary: "PRs from forks are not accepted: push your branch to this repository and open the PR from it" };
  }
  return null;
}

/**
 * decide({ pr, repository, branch, report, reviews, rules }) -> { action, summary }
 * action: "skip" (closed, not into `branch`), "fail", "wait", "merge".
 * pr: the REST pull request object. report: checks.classify() for pr.head.sha, or null when the
 * PR was refused before the checks ran.
 */
export function decide({
  pr,
  repository,
  branch,
  report,
  reviews = [],
  rules = [],
}: {
  pr: PullRequest;
  repository: string;
  branch: string;
  report: Pick<Report, "result" | "changed"> | null;
  reviews?: Review[];
  rules?: CodeownersRule[];
}): Decision {
  const refused = precheck(pr, repository, branch);
  if (refused) return refused;
  if (!report) return { action: "fail", summary: "the checks did not run" };
  if (report.result === "fail") return { action: "fail", summary: "the checks failed: fix the errors below and push; the checks run again" };
  if (pr.draft) return { action: "wait", summary: "the PR is a draft: mark it ready for review to merge it" };
  if (report.result === "auto") return { action: "merge", summary: "tier 0 change, every check passed: merging" };
  const paths = report.changed.map((c) => c.path);
  const verdict = approval({ reviews, headSha: pr.head.sha, authorLogin: pr.user?.login ?? "", rules, paths });
  if (!verdict.approved) return { action: "wait", summary: `a code owner must review this PR: ${verdict.why}` };
  if (paths.some((p) => p.startsWith(".github/workflows/"))) {
    return {
      action: "wait",
      summary: `approved by ${verdict.by.join(", ")}, but GitHub does not let the workflow's token change workflow files: a code owner merges this PR by hand`,
    };
  }
  return { action: "merge", summary: `approved by ${verdict.by.join(", ")} on commit ${pr.head.sha.slice(0, 12)}: merging` };
}

const LABEL: Record<Report["result"], string> = { auto: "auto: merges by itself", human: "human: needs a code owner's review", fail: "fail: fix the errors" };

/** The one comment the gate keeps on a PR. Untrusted text only ever appears inside the code block. */
export function commentBody({ report, decision }: { report: Report | null; decision: Pick<Decision, "summary"> }): string {
  const lines = [MARKER, "### Manifest checks", ""];
  if (report) lines.push(`**Result: ${LABEL[report.result]}**`, "");
  lines.push(decision.summary.replaceAll("`", "'"), "");
  if (report) {
    const text = renderText(report).replaceAll("`", "'");
    lines.push("```text", text.length > 60000 ? `${text.slice(0, 60000)}\n(cut)` : text.trimEnd(), "```", "");
  }
  lines.push('What each check means and what merges by itself: README.md, section "Checks".');
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------
// I/O.

/** A minimal GitHub REST client. Throws { status, message } on an HTTP error. */
export function githubApi({ token, fetchImpl = fetch, base = "https://api.github.com" }: { token: string; fetchImpl?: FetchLike; base?: string }): GithubApi {
  return async (method, path, body) => {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    const data: unknown = text ? JSON.parse(text) : null;
    if (!response.ok) {
      const error: Error & { status?: number } = new Error(
        `GitHub ${method} ${path.split("?")[0]}: ${response.status} ${(data as { message?: unknown } | null)?.message ?? ""}`.trim(),
      );
      error.status = response.status;
      throw error;
    }
    return data;
  };
}

async function all<T>(api: GithubApi, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const items = (await api("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`)) as T[];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

/** Creates the gate's comment, or updates it when its text changed. Never a second comment. */
export async function upsertComment(api: GithubApi, repository: string, number: number, body: string): Promise<unknown> {
  const comments = await all<IssueComment>(api, `/repos/${repository}/issues/${number}/comments`);
  const mine = comments.find((c) => c.user?.login === BOT_LOGIN && c.user?.type === "Bot" && c.body?.startsWith(MARKER));
  if (!mine) return api("POST", `/repos/${repository}/issues/${number}/comments`, { body });
  if (mine.body !== body) return api("PATCH", `/repos/${repository}/issues/comments/${mine.id}`, { body });
  return mine;
}

/** The PR number an event is about, or null. Only numbers and same-repository branches are used. */
export async function prNumberFor({
  eventName,
  event,
  api,
  repository,
}: {
  eventName: string;
  event: GateEvent;
  api: GithubApi;
  repository: string;
}): Promise<number | null> {
  if (eventName === "pull_request_target") return event.pull_request?.number ?? null;
  if (eventName === "workflow_run") {
    const run = event.workflow_run;
    if (run?.event !== "pull_request_review") return null;
    const listed = (run.pull_requests ?? []).find((p) => p.base?.repo?.name === repository.split("/")[1]);
    if (listed) return listed.number;
    if (run.head_repository?.full_name !== repository || typeof run.head_branch !== "string") return null;
    const owner = repository.split("/")[0];
    const query = new URLSearchParams({ state: "open", head: `${owner}:${run.head_branch}` });
    const open = (await api("GET", `/repos/${repository}/pulls?${query}`)) as { number?: number }[];
    return open[0]?.number ?? null;
  }
  return null;
}

function defaultGit(args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (result.status !== 0) throw new GitError(`git ${args[0]} failed: ${(result.stderr ?? "").trim().slice(0, 500)}`);
  return result.stdout;
}

/** Fetches the branch and the PR head into the local repository; returns { base, head } commit ids. */
export function fetchRefs({ repo, number, branch, gitRun = defaultGit }: { repo: string; number: number; branch: string; gitRun?: GitRun }): {
  base: string;
  head: string;
} {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`bad PR number ${number}`);
  gitRun([
    "-C",
    repo,
    "fetch",
    "--no-tags",
    "--quiet",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    `+refs/pull/${number}/head:refs/offmenu/pr-head`,
  ]);
  return { base: resolveCommit(repo, `refs/remotes/origin/${branch}`), head: resolveCommit(repo, "refs/offmenu/pr-head") };
}

/** CODEOWNERS as it is on the branch, read from git. */
export function codeownersAt(repo: string, commit: string, branch: string): CodeownersRule[] {
  const tree = listTree(repo, resolveCommit(repo, commit));
  const entry = tree.get(CODEOWNERS_PATH);
  if (!entry) throw new Error(`${CODEOWNERS_PATH} is missing on ${branch}`);
  return parseCodeowners(readBlob(repo, entry));
}

/**
 * One gate run. Returns { action, number, merged }. Exit code: 1 for "fail", else 0.
 * Retries when main moves between the check and the merge, so the merged tree is the checked one.
 */
export async function gate({
  eventName,
  event,
  repository,
  api,
  repo = ".",
  log = console.log,
  fetch: fetchFn = fetchRefs,
  settings = loadSettings(),
}: {
  eventName: string;
  event: GateEvent;
  repository: string;
  api: GithubApi;
  repo?: string;
  log?: (message: string) => void;
  fetch?: FetchRefs;
  settings?: ManifestSettings;
}): Promise<GateResult> {
  const { branch } = settings;
  const number = await prNumberFor({ eventName, event, api, repository });
  if (!number) {
    log("no pull request to evaluate");
    return { action: "skip" };
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const pr = (await api("GET", `/repos/${repository}/pulls/${number}`)) as PullRequest;
    const refused = precheck(pr, repository, branch);
    if (refused) {
      log(`#${number}: ${refused.summary}`);
      if (refused.action === "fail") await upsertComment(api, repository, number, commentBody({ report: null, decision: refused }));
      return { action: refused.action, number };
    }
    const { base, head } = fetchFn({ repo, number, branch });
    if (head !== pr.head.sha) {
      log(`#${number}: the PR moved while it was being checked (${head.slice(0, 12)} != ${pr.head.sha.slice(0, 12)}); its next run decides`);
      return { action: "skip", number };
    }
    const report = runChecks({ repo, base, head, author: { id: pr.user.id, login: pr.user.login }, settings });
    const reviews = report.result === "human" ? await all<Review>(api, `/repos/${repository}/pulls/${number}/reviews`) : [];
    const rules = report.result === "human" ? codeownersAt(repo, base, branch) : [];
    const decision = decide({ pr, repository, branch, report, reviews, rules });
    log(`#${number}: ${report.result}, ${decision.action}: ${decision.summary}`);
    if (decision.action === "merge") {
      const main = (await api("GET", `/repos/${repository}/git/ref/heads/${branch}`)) as { object?: { sha?: string } };
      if (main.object?.sha !== base) {
        log(`#${number}: ${branch} moved to ${main.object?.sha?.slice(0, 12)} after the check; checking again`);
        continue;
      }
      await upsertComment(api, repository, number, commentBody({ report, decision }));
      try {
        await api("PUT", `/repos/${repository}/pulls/${number}/merge`, {
          merge_method: "squash",
          sha: head,
          commit_title: `${pr.title} (#${number})`.slice(0, 250),
        });
      } catch (error) {
        if (error.status === 409) {
          log(`#${number}: the PR head moved before the merge; its next run decides`);
          return { action: "skip", number };
        }
        const failed = { action: "fail", summary: `the checks passed but GitHub refused the merge (${error.message}): a code owner merges by hand` };
        await upsertComment(api, repository, number, commentBody({ report, decision: failed }));
        return { action: "fail", number };
      }
      return { action: "merge", number, merged: head };
    }
    await upsertComment(api, repository, number, commentBody({ report, decision }));
    return { action: decision.action, number };
  }
  const decision: Decision = { action: "wait", summary: `${branch} kept moving while this PR was being checked: push again or re-run the workflow` };
  await upsertComment(api, repository, number, commentBody({ report: null, decision }));
  return { action: "wait", number };
}

/**
 * The gate merges only in the repository the configuration names (`manifests.repository`). GitHub
 * ignores case in repository names, so the two are compared without it. Throws one line otherwise.
 */
export function checkRepository(running: string, { repository }: Pick<ManifestSettings, "repository">): void {
  if (running.toLowerCase() !== repository.toLowerCase()) {
    throw new Error(`this gate is set up for ${repository} (manifests.repository in the platform configuration) but runs in ${running}`);
  }
}

const isMain = () => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  try {
    const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH } = process.env;
    if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !GITHUB_EVENT_NAME || !GITHUB_EVENT_PATH) {
      throw new Error("run from GitHub Actions: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_NAME and GITHUB_EVENT_PATH must be set");
    }
    const config = loadConfig();
    requireCloudProfile(config, "the merge gate");
    const settings = validatorSettings(config);
    checkRepository(GITHUB_REPOSITORY, settings);
    const result = await gate({
      eventName: GITHUB_EVENT_NAME,
      event: JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")) as GateEvent,
      repository: GITHUB_REPOSITORY,
      api: githubApi({ token: GITHUB_TOKEN }),
      settings,
    });
    process.exitCode = result.action === "fail" ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
