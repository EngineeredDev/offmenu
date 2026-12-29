// Reads the manifest repository's trees from git objects, never from a working tree: the PR's
// files are data, nothing from them is checked out, imported or run. Every git call gets an
// argument list (no shell), and every ref or object name is checked before it reaches git.
// Exported to the manifest repository as platform/manifest/gitdata.ts (infra/scripts/manifest-repo-build.ts).
import { spawnSync } from "node:child_process";

// Larger than any file the checks read (manifests are at most 16 KiB, the config files are small).
export const MAX_READ_BYTES = 64 * 1024;
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// A ref or revision as a person types it: no option-like start, no revision syntax beyond ~ and ^.
const REV = /^(?!-)[A-Za-z0-9._/@{}~^-]{1,200}$/;

export class GitError extends Error {}

/**
 * One entry of a tree, as git ls-tree -l lists it: mode ("100644"), type ("blob", "tree",
 * "commit"), object id, and size (null when git prints "-"). snapshot() adds `text`, or
 * `readError`, to the files the checks read.
 */
export interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  size: number | null;
  text?: string;
  readError?: string;
}
/** A whole tree: path -> entry. */
export type Tree = Map<string, TreeEntry>;
/** mergedTree(): the merged tree's id; with `conflict`, the merge did not apply cleanly. */
export interface MergeResult {
  tree: string;
  conflict?: boolean;
}
/** snapshot(): the two commits, and the base and merged trees (merged is null on a conflict). */
export interface Snapshot {
  baseCommit: string;
  headCommit: string;
  conflict: boolean;
  base: Tree;
  merged: Tree | null;
}

function git(repo: string, args: string[], { allowCodes = [0] }: { allowCodes?: (number | null)[] } = {}) {
  const result = spawnSync("git", ["-C", repo, "-c", "core.quotePath=false", ...args], {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (result.error) throw new GitError(`git ${args[0]}: ${result.error.message}`);
  if (!allowCodes.includes(result.status)) {
    throw new GitError(`git ${args[0]} failed (${result.status}): ${result.stderr.toString("utf8").trim().slice(0, 500)}`);
  }
  return result;
}

/** The commit a revision names. */
export function resolveCommit(repo: string, rev: string): string {
  if (typeof rev !== "string" || !REV.test(rev)) throw new GitError(`not a revision: ${JSON.stringify(rev)}`);
  const out = git(repo, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`])
    .stdout.toString("utf8")
    .trim();
  if (!OID.test(out)) throw new GitError(`git rev-parse returned ${JSON.stringify(out)}`);
  return out;
}

/**
 * The tree a squash merge of `head` into `base` would produce (git merge-tree --write-tree, the
 * same three-way merge GitHub runs). Returns { tree } or { conflict: true }.
 */
export function mergedTree(repo: string, base: string, head: string): MergeResult {
  for (const oid of [base, head]) if (!OID.test(oid)) throw new GitError(`not a commit id: ${oid}`);
  const result = git(repo, ["merge-tree", "--write-tree", "--no-messages", base, head], { allowCodes: [0, 1] });
  const tree = result.stdout.toString("utf8").split("\n")[0].trim();
  if (result.status === 1) return { conflict: true, tree };
  if (!OID.test(tree)) throw new GitError(`git merge-tree returned ${JSON.stringify(tree)}`);
  return { tree };
}

/**
 * Every entry of a tree, recursively: Map of path -> { mode, type, oid, size }. Paths are the raw
 * bytes git stores, decoded as UTF-8 (a name that is not valid UTF-8 comes out with U+FFFD and
 * fails the path check).
 */
export function listTree(repo: string, treeish: string): Tree {
  if (!OID.test(treeish)) throw new GitError(`not an object id: ${treeish}`);
  const out = git(repo, ["ls-tree", "-r", "-l", "-z", "--full-tree", treeish]).stdout.toString("utf8");
  const entries: Tree = new Map();
  for (const record of out.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const [mode, type, oid, size] = record.slice(0, tab).split(/ +/);
    entries.set(record.slice(tab + 1), { mode, type, oid, size: size === "-" ? null : Number(size) });
  }
  return entries;
}

/** A blob's content as UTF-8 text. Refuses anything larger than `limit` bytes without reading it. */
export function readBlob(repo: string, entry: TreeEntry, limit = MAX_READ_BYTES): string {
  if (entry.type !== "blob" || !OID.test(entry.oid)) throw new GitError(`not a blob: ${entry.oid}`);
  if (entry.size! > limit) throw new GitError(`larger than ${limit} bytes`);
  return git(repo, ["cat-file", "blob", entry.oid]).stdout.toString("utf8");
}

/**
 * Everything the checks need from git, as plain data: the base tree and the merged tree as
 * Maps of path -> entry, with `text` filled in for the files the checks read.
 */
export function snapshot(repo: string, { base, head, wantText }: { base: string; head: string; wantText: (path: string) => boolean }): Snapshot {
  const baseCommit = resolveCommit(repo, base);
  const headCommit = resolveCommit(repo, head);
  const baseTree = git(repo, ["rev-parse", "--verify", `${baseCommit}^{tree}`])
    .stdout.toString("utf8")
    .trim();
  const merged = mergedTree(repo, baseCommit, headCommit);
  const read = (tree: string): Tree => {
    const files = listTree(repo, tree);
    for (const [path, entry] of files) {
      if (!wantText(path) || entry.type !== "blob") continue;
      try {
        entry.text = readBlob(repo, entry);
      } catch (error) {
        entry.readError = error.message;
      }
    }
    return files;
  };
  return {
    baseCommit,
    headCommit,
    conflict: merged.conflict === true,
    base: read(baseTree),
    merged: merged.conflict ? null : read(merged.tree),
  };
}
