// Mirroring a folder of generated files into a bucket prefix over any ObjectStore:
// what the publishers do, provider-neutral. planSync compares by MD5,
// leaving excluded paths out of both sides (as `gcloud storage rsync --exclude` does); syncOrder is the publishers'
// order (infra/scripts/publish-plan.ts publishOrder): the files `first` names are written before the rest and deleted
// after the rest; runSync writes a new file create-only and a changed one at the revision listed, then deletes, each
// at the revision listed, so a publish racing another one fails instead of mixing the two.
//
// node: modules and this folder only.
import { createHash } from "node:crypto";

import type { Listed, ObjectStore, Revision } from "./types.ts";

/** What differs between the local files and the listed objects, by path relative to the prefix (each list sorted). */
export interface SyncPlan {
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: number;
}

const md5Hex = (content: string | Buffer) => createHash("md5").update(content).digest("hex");

/**
 * An exclude pattern as gcloud applies it (infra/scripts/storage-local.ts): Python's re.match on the path relative to
 * the synced folder, anchored at the start only.
 */
const excluded = (patterns: string[]) => {
  const tests = patterns.map((p) => new RegExp(`^(?:${p})`));
  return (path: string) => tests.some((t) => t.test(path));
};

/** Compares `local` (path -> content) with `remote` (listed under `<prefix>/`, with md5). Excluded paths are on neither side. */
export function planSync(
  local: Map<string, string | Buffer>,
  remote: Listed<"md5">[],
  { prefix, exclude = [] }: { prefix: string; exclude?: string[] },
): SyncPlan {
  const skip = excluded(exclude);
  const listed = new Map<string, string | undefined>();
  for (const object of remote) {
    if (!object.key.startsWith(`${prefix}/`)) continue;
    const path = object.key.slice(prefix.length + 1);
    if (!skip(path)) listed.set(path, object.md5);
  }
  const added: string[] = [];
  const changed: string[] = [];
  let unchanged = 0;
  for (const [path, content] of local) {
    if (skip(path)) continue;
    if (!listed.has(path)) added.push(path);
    else if (listed.get(path) !== md5Hex(content)) changed.push(path);
    else unchanged += 1;
  }
  const removed = [...listed.keys()].filter((path) => !local.has(path));
  for (const list of [added, changed, removed]) list.sort();
  return { added, changed, removed, unchanged };
}

/** The order of writes and deletes: the paths `first` names are written first and deleted last; otherwise the plan's order. */
export function syncOrder(
  plan: Pick<SyncPlan, "added" | "changed" | "removed">,
  first: (path: string) => boolean = () => false,
): { writes: string[]; deletes: string[] } {
  const writes = [...plan.added, ...plan.changed];
  return {
    writes: [...writes.filter(first), ...writes.filter((p) => !first(p))],
    deletes: [...plan.removed.filter((p) => !first(p)), ...plan.removed.filter(first)],
  };
}

/**
 * Applies a plan in syncOrder: an added file create-only, a changed file at the revision `revisions` gives for it,
 * then each removed file deleted at its revision. Stops at the first failure (running again completes it).
 */
export async function runSync(
  store: ObjectStore,
  bucket: string,
  prefix: string,
  local: Map<string, string | Buffer>,
  plan: SyncPlan,
  {
    revisions,
    first,
    contentType = "text/plain; charset=utf-8",
    cacheControl = "no-store",
  }: { revisions: Map<string, Revision>; first?: (path: string) => boolean; contentType?: string; cacheControl?: string },
): Promise<void> {
  const { writes, deletes } = syncOrder(plan, first);
  const revisionOf = (path: string): Revision => {
    const revision = revisions.get(path);
    if (!revision) throw new TypeError(`no listed revision for ${prefix}/${path}`);
    return revision;
  };
  for (const path of writes) {
    const condition = plan.added.includes(path) ? { ifAbsent: true as const } : { ifRevision: revisionOf(path) };
    await store.put(bucket, `${prefix}/${path}`, Buffer.from(local.get(path)!), { ...condition, contentType, cacheControl });
  }
  for (const path of deletes) await store.delete(bucket, `${prefix}/${path}`, { ifRevision: revisionOf(path) });
}
