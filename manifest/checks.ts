// The manifest repository's deterministic checks and the change classification:
//
//   auto   Tier 0, only apps/<name>.yaml changed, every check passes, no new group, no newly
//          admitted service account, not the portal, no app removed, the PR author owns every app
//          it touches: merges by itself.
//   human  valid, but a code owner must review it first; `human` lists why.
//   fail   something must be fixed first; `errors` says what.
//
// Pure: classify() takes the two trees as plain data (gitdata.ts reads them from git) and never
// touches the network or the file system (the installation's values arrive as `settings`; without
// them classify() reads the platform configuration once). Every manifest, file name and PR field is untrusted;
// manifests are parsed by validate.ts's strict YAML subset only. Exported to the manifest
// repository as platform/manifest/checks.ts (infra/scripts/manifest-repo-build.ts).
import type { Tree } from "./gitdata.ts";
import type { RuleMessages } from "./services.ts";
import { servicesRules } from "./services.ts";
import type { ManifestSettings } from "./settings.ts";
import { loadSettings } from "./settings.ts";
import type { ManifestError, YamlMapping } from "./validate.ts";
import { crossCheck, formatError, loadManifestText } from "./validate.ts";

/**
 * A manifest as the checks read it, valid or not: any field may be missing or hold any type. The
 * nested fields below are read only through ?. and checked with typeof, Array.isArray or === true.
 */
export type UncheckedManifest = YamlMapping & {
  access?: { everyone?: unknown; groups?: unknown; serviceAccounts?: unknown } | null;
  identity?: { groups?: unknown } | null;
  source?: { githubRepositoryId?: unknown } | null;
  previews?: unknown;
};
/** One changed path between the base and the merged tree. */
export interface Change {
  status: "added" | "modified" | "deleted";
  path: string;
}
/** auto merges by itself, human waits for a code owner, fail must be fixed. */
export type Result = "auto" | "human" | "fail";
type NoteLevel = "fail" | "human" | "warn";
/** One line of the report's check list. skipped: nothing changed, so the check did not run. */
export interface CheckResult {
  id: string;
  title: string;
  status: NoteLevel | "pass" | "skipped";
}
/** classify()'s report. classify() always sets baseCommit and headCommit (null when unknown). */
export interface Report {
  result: Result;
  errors: string[];
  human: string[];
  warnings: string[];
  checks: CheckResult[];
  changed: Change[];
  baseCommit?: string | null;
  headCommit?: string | null;
  /** The branch the change merges into (`manifests.branch`); classify() always sets it. */
  branch?: string;
}
/** The PR author: GitHub user id and login (login is null when only the id is known). */
export interface Author {
  id: number;
  login: string | null;
}
/** One entry of github-users.json. */
export interface GithubUserEntry {
  id: number;
  login: string;
  email: string;
}
/** classify()'s input: gitdata.snapshot() plus the PR author. */
export interface ClassifyInput {
  settings?: ManifestSettings;
  base: Tree;
  merged: Tree | null;
  conflict?: boolean;
  baseCommit?: string | null;
  headCommit?: string | null;
  author?: Author | null;
}

/** Apps whose manifest always needs a code owner: the portal holds a read grant on platform data. */
export const ALWAYS_REVIEWED_APPS = ["portal"];
/** Declared platform access: adding, changing or removing it needs a code owner. */
const platformOf = (manifest: UncheckedManifest | null): string | null =>
  manifest && typeof manifest === "object" && "platform" in manifest ? JSON.stringify(manifest.platform) : null;
export const KNOWN_GROUPS_FILE = "known-groups.json";
export const GITHUB_USERS_FILE = "github-users.json";

// Matches the schema's email definition (schema.json $defs.email) and the owner email domain.
const emailPattern = (ownerEmailDomain: string): RegExp => new RegExp(`^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?@${ownerEmailDomain.replaceAll(".", "\\.")}$`);
const SAFE_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const APP_FILE = /^apps\/([^/]+)\.yaml$/;
const REGULAR = new Set(["100644", "100755"]);

/** The checks, in report order, with their titles; `branch` is the settings' `manifests.branch`. */
export const checksFor = (branch: string): [id: string, title: string][] => [
  ["merge", `The change merges cleanly into ${branch}`],
  ["paths", "Only apps/<name>.yaml files change"],
  ["schema", "Every manifest is valid: schema, one app per file, file name equals app name"],
  ["unique", "No two apps share a name or a host name"],
  ["tier", "Tier rules"],
  ["services", "Backing services: no newly used retired major, Postgres one major at a time, no older Redis or RabbitMQ"],
  ["owner", "The PR author is the owner or co-owner of every app it changes"],
  ["groups", "Every group is known and already used by an app"],
  ["repository", "No GitHub repository is registered for two apps"],
  ["portal", "The portal's manifest and declared platform access are not changed"],
  ["identity", "No app newly receives the visitor's groups"],
  ["serviceAccounts", "No app newly admits a Twingate service account"],
  ["previews", "No app newly turns previews on, moves its previews to another repository, or shares a repository with an app that has previews"],
  ["removal", "No app is removed"],
];

/** Files the checks read as text: manifests and the two config files. */
export const wantText = (path: string): boolean => APP_FILE.test(path) || path === KNOWN_GROUPS_FILE || path === GITHUB_USERS_FILE;

/** For messages: a path or value that cannot break out of a line or a code block. */
export const quote = (value: unknown): string => JSON.stringify(String(value)).replaceAll("`", "\\u0060");

/** [{ status: "added" | "modified" | "deleted", path }] between two trees, sorted by path. */
export function changes(base: Tree, merged: Tree): Change[] {
  const out: Change[] = [];
  for (const path of [...new Set([...base.keys(), ...merged.keys()])].sort()) {
    const before = base.get(path);
    const after = merged.get(path);
    if (!before) out.push({ status: "added", path });
    else if (!after) out.push({ status: "deleted", path });
    else if (before.oid !== after.oid || before.mode !== after.mode) out.push({ status: "modified", path });
  }
  return out;
}

function readJson<T>(tree: Tree, path: string): { value?: T; missing?: true; error?: string } {
  const entry = tree.get(path);
  if (!entry) return { missing: true };
  if (entry.text === undefined) return { error: entry.readError ?? "not a readable file" };
  try {
    return { value: JSON.parse(entry.text) as T };
  } catch (error) {
    return { error: `not valid JSON: ${error.message}` };
  }
}

/** known-groups.json: { "groups": ["name", ...] }. Returns { groups: Set } or { error }. */
export function readKnownGroups(tree: Tree, branch: string): { groups?: Set<string>; error?: string } {
  const { value, missing, error } = readJson<{ groups?: unknown } | null>(tree, KNOWN_GROUPS_FILE);
  if (missing) return { error: `${KNOWN_GROUPS_FILE} is missing on ${branch}` };
  if (error) return { error: `${KNOWN_GROUPS_FILE} on ${branch}: ${error}` };
  if (!Array.isArray(value?.groups) || !value.groups.every((g) => typeof g === "string")) {
    return { error: `${KNOWN_GROUPS_FILE} on ${branch} must be {"groups": ["name", ...]}` };
  }
  return { groups: new Set(value.groups) };
}

/** github-users.json: { "users": [{ "id": 123, "login": "name", "email": "x@<owner email domain>" }] }. */
export function readGithubUsers(
  tree: Tree,
  { branch, ownerEmailDomain }: Pick<ManifestSettings, "branch" | "ownerEmailDomain">,
): { byId?: Map<number, GithubUserEntry>; error?: string } {
  const { value, missing, error } = readJson<{ users?: unknown } | null>(tree, GITHUB_USERS_FILE);
  if (missing) return { error: `${GITHUB_USERS_FILE} is missing on ${branch}` };
  if (error) return { error: `${GITHUB_USERS_FILE} on ${branch}: ${error}` };
  const users = value?.users;
  const email = emailPattern(ownerEmailDomain);
  const ok =
    Array.isArray(users) &&
    users.every((u) => Number.isSafeInteger(u?.id) && u.id > 0 && typeof u.login === "string" && typeof u.email === "string" && email.test(u.email));
  if (!ok)
    return { error: `${GITHUB_USERS_FILE} on ${branch} must be {"users": [{"id": <GitHub user id>, "login": "...", "email": "...@${ownerEmailDomain}"}]}` };
  const ids = users.map((u) => u.id);
  if (new Set(ids).size !== ids.length) return { error: `${GITHUB_USERS_FILE} on ${branch} lists a GitHub user id twice` };
  return { byId: new Map(users.map((u) => [u.id, u])) };
}

/**
 * The README's tier rules, beyond what schema.json enforces (it accepts tiers 0 and 1, secrets and
 * egress at tier 1 only, and rejects llm and mcp outright). They hold for any manifest object,
 * whatever the schema accepts. Returns { errors: [], human: [] } of plain messages.
 */
export function tierRules(manifest: UncheckedManifest): RuleMessages {
  const errors: string[] = [];
  const human: string[] = [];
  const tier = manifest?.tier;
  if (tier !== 0 && tier !== 1 && tier !== 2) {
    errors.push(`tier must be 0, 1 or 2 (got ${quote(tier)}); production and customer data are never allowed on the platform`);
    return { errors, human };
  }
  if (tier !== 0) human.push(`tier ${tier} is never self-serve: only tier 0 merges without a code owner's review`);
  if (manifest.access?.everyone === true && tier !== 0) {
    errors.push(`access.everyone: true is allowed only at tier 0; list groups or users instead`);
  }
  for (const field of ["llm", "mcp", "egress", "secrets"]) {
    if (field in manifest && tier !== 1) errors.push(`${field} is reserved for tier 1 (got tier ${tier}); remove it`);
  }
  return { errors, human };
}

const serviceAccountsOf = (manifest: UncheckedManifest | null): string[] =>
  Array.isArray(manifest?.access?.serviceAccounts) ? manifest.access.serviceAccounts.filter((s) => typeof s === "string") : [];
const groupsOf = (manifest: UncheckedManifest | null): string[] =>
  Array.isArray(manifest?.access?.groups) ? manifest.access.groups.filter((g) => typeof g === "string") : [];
const ownersOf = (manifest: UncheckedManifest | null): string[] => [manifest?.owner, manifest?.coOwner].filter((v) => typeof v === "string");

/** Parses every apps/*.yaml in a tree. Returns Map of path -> { manifest, errors }. */
function loadApps(tree: Tree, settings: ManifestSettings): Map<string, { manifest: UncheckedManifest | null; errors: ManifestError[] }> {
  const out = new Map<string, { manifest: UncheckedManifest | null; errors: ManifestError[] }>();
  for (const [path, entry] of tree) {
    // An unsafe name already fails the paths check; its content is not read, so the name never
    // reaches another message.
    if (!APP_FILE.test(path) || !SAFE_PATH.test(path)) continue;
    if (entry.text === undefined) {
      out.set(path, {
        manifest: null,
        errors: [{ file: path, path: "", message: entry.readError ? `cannot be read: ${entry.readError}` : "must be a regular file" }],
      });
      continue;
    }
    out.set(path, loadManifestText(path, entry.text, { settings }) as { manifest: UncheckedManifest | null; errors: ManifestError[] });
  }
  return out;
}

/**
 * classify({ base, merged, conflict, baseCommit, headCommit, author }) -> report
 *
 * base, merged: Map of path -> { mode, type, oid, size, text? } (gitdata.snapshot); merged is
 *   the tree a squash merge would put on main. author: { id, login } of the PR author (the
 *   GitHub user who opened it), or null when unknown (a local run without --author-id).
 * report: { result, errors, human, warnings, checks: [{ id, title, status }], changed, ... },
 *   every message one line that says what to fix or why a person must look.
 */
export function classify({
  settings = loadSettings(),
  base,
  merged,
  conflict = false,
  baseCommit = null,
  headCommit = null,
  author = null,
}: ClassifyInput): Report {
  const { branch, domain } = settings;
  const titles = checksFor(branch);
  const notes = new Map<string, { level: NoteLevel; message: string }[]>(titles.map(([id]) => [id, []]));
  const note = (id: string, level: NoteLevel, message: string) => notes.get(id)!.push({ level, message });
  const report = (changed: Change[] | null): Report => {
    const all = [...notes.values()].flat();
    const pick = (level: NoteLevel) => all.filter((n) => n.level === level).map((n) => n.message);
    const errors = pick("fail");
    const human = pick("human");
    const checks: CheckResult[] = titles.map(([id, title]) => {
      const levels = notes.get(id)!.map((n) => n.level);
      const status = (["fail", "human", "warn"] as const).find((l) => levels.includes(l)) ?? (changed ? "pass" : "skipped");
      return { id, title, status };
    });
    return {
      result: errors.length ? "fail" : human.length ? "human" : "auto",
      errors,
      human,
      warnings: pick("warn"),
      checks,
      changed: changed ?? [],
      baseCommit,
      headCommit,
      branch,
    };
  };

  if (conflict || !merged) {
    note("merge", "fail", `the change does not merge cleanly into ${branch}: merge ${branch} into your branch (or rebase on it), fix the conflicts and push`);
    return report(null);
  }
  const changed = changes(base, merged);
  if (!changed.length) {
    note("merge", "fail", `the change makes no difference to ${branch}: there is nothing to merge; close the PR`);
    return report(changed);
  }

  // Paths. Outside apps/: a person must look. Inside: only regular <name>.yaml files.
  const changedPaths = new Set(changed.map((c) => c.path));
  for (const { path } of changed) {
    if (!SAFE_PATH.test(path)) {
      note("paths", "fail", `file name ${quote(path)} uses characters other than letters, digits, ".", "_", "-" and "/": rename it`);
      continue;
    }
    if (!path.startsWith("apps/")) {
      note("paths", "human", `changes ${path}, which is outside apps/: changes to the checks, workflows, CODEOWNERS or the lists they read need a code owner`);
    }
  }
  for (const [path, entry] of merged) {
    if (!path.startsWith("apps/") || !SAFE_PATH.test(path)) continue;
    const suffix = changedPaths.has(path) ? "" : ` (not changed by this PR: ${branch} is already wrong here; a code owner must fix ${branch})`;
    if (path.endsWith(".yml") && !path.includes("/", 5)) {
      note("paths", "fail", `${path}: app manifests use the .yaml extension: rename it to ${path.slice(0, -4)}.yaml${suffix}`);
    } else if (!APP_FILE.test(path)) {
      note("paths", "fail", `${path}: apps/ holds only <name>.yaml files, one per app, with no subfolders: move or remove it${suffix}`);
    } else if (entry.type !== "blob" || !REGULAR.has(entry.mode)) {
      note("paths", "fail", `${path}: must be a regular file (not a symbolic link or submodule)${suffix}`);
    }
  }

  // Every manifest on the merged tree must be valid, on its own and together.
  const after = loadApps(merged, settings);
  const before = loadApps(base, settings);
  const loaded: { file: string; manifest: UncheckedManifest }[] = [];
  for (const [path, { manifest, errors }] of [...after].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const suffix = changedPaths.has(path) ? "" : ` (not changed by this PR: ${branch} is already wrong here; a code owner must fix ${branch})`;
    for (const error of errors) note("schema", "fail", `${formatError(error)}${suffix}`);
    if (manifest) loaded.push({ file: path, manifest });
  }
  for (const error of crossCheck(loaded, "apps/")) note("unique", "fail", formatError(error));
  const hosts = new Map<string, string>();
  for (const { file, manifest } of loaded) {
    if (typeof manifest.name !== "string") continue;
    const host = `${manifest.name}.${domain}`.toLowerCase();
    if (hosts.has(host) && hosts.get(host) !== file)
      note("unique", "fail", `${file}: host ${host} is already served by ${hosts.get(host)}: choose another name`);
    else hosts.set(host, file);
  }

  // Groups used on main, from every manifest there that parses.
  const groupsOnMain = new Set([...before.values()].flatMap(({ manifest }) => groupsOf(manifest)));
  const known = readKnownGroups(base, branch);
  if (known.error) note("groups", "warn", `${known.error}; group names cannot be checked against the list`);
  const users = readGithubUsers(base, settings);
  const authorUser = author && users.byId ? users.byId.get(author.id) : undefined;
  const repoIds = new Map<string, string[]>();
  for (const { file, manifest } of loaded) {
    const id = manifest.source?.githubRepositoryId;
    if (typeof id === "string") repoIds.set(id, [...(repoIds.get(id) ?? []), file]);
  }

  for (const { status, path } of changed) {
    if (!APP_FILE.test(path) || !SAFE_PATH.test(path)) continue;
    const name = path.match(APP_FILE)![1];
    const old = before.get(path)?.manifest ?? null;
    const now = after.get(path)?.manifest ?? null;
    const valid = now && after.get(path)!.errors.length === 0;

    if (ALWAYS_REVIEWED_APPS.includes(name) || (ALWAYS_REVIEWED_APPS as unknown[]).includes(now?.name)) {
      note("portal", "human", `${path}: the portal's manifest always needs a code owner: the portal reads platform data for every app`);
    } else if (platformOf(old) !== platformOf(now)) {
      // The schema allows `platform` only for the portal; this holds even if that rule is ever relaxed.
      note("portal", "human", `${path}: changes declared platform access (platform:), which grants read on data about every app: a code owner must review it`);
    }
    if (status === "deleted") {
      note(
        "removal",
        "human",
        `${path}: removes the app ${name}; once published, Flux deletes its objects (an sqlite app keeps its volume). Removing an app needs a code owner`,
      );
    }
    // Leaving tier 1 (or removing a tier 1 app) is as much a tier 1 change as entering it.
    if (typeof old?.tier === "number" && old.tier !== 0 && !(valid && now.tier === old.tier)) {
      note("tier", "human", `${path}: ${name} is tier ${old.tier} on ${branch}: any change to its tier, or its removal, needs a code owner`);
    }
    if (valid) {
      const tier = tierRules(now);
      for (const message of tier.errors) note("tier", "fail", `${path}: ${message}`);
      for (const message of tier.human) note("tier", "human", `${path}: ${message}`);
      // Compared with the app's manifest on main, if any.
      const services = servicesRules(old && before.get(path)?.errors.length === 0 ? old : null, now);
      for (const message of services.errors) note("services", "fail", `${path}: ${message}`);
      for (const message of services.human) note("services", "human", `${path}: ${message}`);
      // A visitor's group names say which teams they belong to. Passing them to an app
      // (identity.groups) is held for a code owner; the opaque user ID alone (identity.id) is not.
      if (now.identity?.groups === true && old?.identity?.groups !== true) {
        note(
          "identity",
          "human",
          `${path}: identity.groups passes every visitor's Twingate group names to ${name} (X-User-Groups): a code owner must review it`,
        );
      }

      // A service account is a credential kept outside the platform (a CI secret), not a
      // person; admitting one, or swapping it for another, is held for a code owner. Removing one is not.
      const oldAccounts = new Set(before.get(path)?.errors.length === 0 ? serviceAccountsOf(old) : []);
      for (const account of serviceAccountsOf(now)) {
        if (!oldAccounts.has(account)) {
          note(
            "serviceAccounts",
            "human",
            `${path}: access.serviceAccounts admits Twingate service account ${quote(account)} to ${name}: a code owner must review it`,
          );
        }
      }

      const oldGroups = new Set(groupsOf(old));
      for (const group of groupsOf(now)) {
        if (known.groups && !known.groups.has(group)) {
          note(
            "groups",
            "warn",
            `${path}: group ${quote(group)} is not in ${KNOWN_GROUPS_FILE}: check the spelling and case against the Twingate admin console`,
          );
        }
        if (!groupsOnMain.has(group) && !oldGroups.has(group)) {
          note(
            "groups",
            "human",
            `${path}: group ${quote(group)} is not used by any app on ${branch} yet: a new group must also be granted on *.${domain}, so a code owner reviews it`,
          );
        }
      }

      const id = now.source?.githubRepositoryId;
      const sharing = typeof id === "string" ? repoIds.get(id)!.filter((f) => f !== path) : [];
      if (sharing.length && old?.source?.githubRepositoryId !== id) {
        note(
          "repository",
          "human",
          `${path}: GitHub repository ${id} is also registered for ${sharing.join(", ")}: a code owner must confirm that one repository deploys both`,
        );
      }

      // Previews add a deployer (a pull request run,
      // or a laptop) and up to five addresses that the app's whole audience can open. Turning them on, or moving
      // them to another repository, is held for a code owner; turning them off only narrows. A repository with
      // previews belongs to one app only: its request grant is per repository.
      const oldValid = old !== null && before.get(path)?.errors.length === 0;
      if (now.previews === true && !(oldValid && old.previews === true)) {
        const who = typeof id === "string" ? `pull requests of repository ${id} (or laptop deploys)` : "laptop deploys";
        note(
          "previews",
          "human",
          `${path}: previews: true lets ${who} run up to 5 copies of ${name} at ${name}-pr-<n>.${domain}, seen by everyone ${name} admits: a code owner must review it. A cloud installation needs the previews Terraform (the preview grants) applied first`,
        );
      } else if (now.previews === true && old?.source?.githubRepositoryId !== id) {
        note(
          "previews",
          "human",
          `${path}: previews: ${name} changes repository to ${typeof id === "string" ? id : "none (laptop)"}; its pull request previews follow the new repository: a code owner must review it`,
        );
      }
      if (typeof id === "string") {
        const holders = repoIds.get(id)!;
        const parents = loaded.filter(({ file, manifest }) => holders.includes(file) && manifest.previews === true);
        for (const parent of parents) {
          const others = holders.filter((f) => f !== parent.file).map((f) => f.match(APP_FILE)?.[1] ?? f);
          if (others.length) {
            note(
              "previews",
              "fail",
              `${path}: previews: ${String(parent.manifest.name)} shares repository ${id} with ${others.join(", ")}; previews need a repository of their own`,
            );
          }
        }
      }
    }

    // Owner: the PR author must be the owner or co-owner before (if the app existed) and after.
    if (!author) {
      note("owner", "human", `${path}: the PR author is not known (local run without --author-id), so ownership was not checked`);
    } else if (users.error) {
      note("owner", "human", `${path}: ${users.error}; a code owner must confirm the PR author owns this app`);
    } else if (!authorUser) {
      note(
        "owner",
        "human",
        `${path}: GitHub account ${quote(author.login ?? "")} (id ${Number(author.id)}) is not in ${GITHUB_USERS_FILE}: a code owner must review, or add the account there in a separate PR`,
      );
    } else {
      const email = authorUser.email;
      if (status !== "added" && !ownersOf(old).includes(email)) {
        note(
          "owner",
          "human",
          `${path}: ${email} (the PR author) is not the owner or co-owner of ${name} on ${branch}: the owner should open the change, or a code owner must review it`,
        );
      } else if (status !== "deleted" && now && !ownersOf(now).includes(email)) {
        note(
          "owner",
          "human",
          `${path}: ${email} (the PR author) would not be the owner or co-owner after this change: set owner or coOwner to ${email}, or a code owner must review it`,
        );
      }
    }
  }
  return report(changed);
}

/** Plain-text rendering for a terminal (and inside the PR comment's code block). */
export function renderText(report: Report): string {
  const lines = [`result: ${report.result}`];
  if (report.baseCommit) lines.push(`${report.branch ?? "base"} ${report.baseCommit.slice(0, 12)}, PR head ${report.headCommit?.slice(0, 12)}`);
  for (const c of report.changed) lines.push(`  ${c.status.padEnd(8)} ${quote(c.path).slice(1, -1)}`);
  lines.push("checks:");
  for (const check of report.checks) lines.push(`  [${check.status}] ${check.id}: ${check.title}`);
  const section = (title: string, items: string[]) => {
    if (!items.length) return;
    lines.push(title);
    for (const item of items) lines.push(`  - ${item}`);
  };
  section("fix these:", report.errors);
  section("a code owner must review because:", report.human);
  section("warnings:", report.warnings);
  return `${lines.join("\n")}\n`;
}
