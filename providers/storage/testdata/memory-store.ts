// An ObjectStore kept in a Map, with no request at all, for the exhaustive slot claim
// interleavings (hundreds of thousands of runs). It keeps the contract: create-only and revision-matched writes and
// deletes, a read at a revision or RevisionGone, strong listing, the server's clock for creation times and serverTime.
// providers/storage/contract.test.ts runs the same contract cases against it as against the three fakes.
import { createHash } from "node:crypto";

import { BucketMissing, PreconditionFailed, RevisionGone, StoreError, asRevision } from "../types.ts";
import type { Listed, ListOptions, ObjectField, ObjectStore, Precondition, PutOptions, Revision } from "../types.ts";

interface Kept {
  body: Buffer;
  revision: Revision;
  created: string;
}

export function memoryStore(buckets: string[], { now = () => new Date() }: { now?: () => Date } = {}) {
  const data = new Map<string, Map<string, Kept>>(buckets.map((b) => [b, new Map()]));
  let counter = 0;
  const bucketOf = (bucket: string) => {
    const objects = data.get(bucket);
    if (!objects) throw new BucketMissing(`list ${bucket}: no such bucket`, "", 404);
    return objects;
  };
  const check = (options: Precondition) => {
    const revision = Object.hasOwn(options, "ifRevision");
    if (options.ifAbsent !== undefined && options.ifAbsent !== true) throw new TypeError("ifAbsent must be true");
    if (options.ifAbsent && revision) throw new TypeError("a precondition is ifAbsent or ifRevision, not both");
    if (revision) asRevision(options.ifRevision);
  };
  const listed = <F extends ObjectField>(key: string, o: Kept, fields: readonly F[]): Listed<F> => {
    const all = { revision: () => o.revision, md5: () => createHash("md5").update(o.body).digest("hex"), created: () => o.created, updated: () => o.created, size: () => o.body.length };
    return Object.fromEntries([["key", key], ...fields.map((f) => [f, all[f]()])]) as Listed<F>;
  };
  const FIELDS: readonly ObjectField[] = ["revision", "md5", "created", "updated", "size"];
  const store: ObjectStore = {
    guarantees: { revisionPattern: /^[0-9]{1,20}$/ },
    url: (bucket, key) => `mem://${bucket}/${key}`,
    async serverTime() {
      return now().toISOString();
    },
    async list<F extends ObjectField = ObjectField>(bucket: string, prefix: string, options: ListOptions<F>): Promise<Listed<F>[]> {
      const fields = (options.fields ?? FIELDS) as readonly F[];
      return [...bucketOf(bucket)]
        .filter(([k]) => k.startsWith(prefix) && (options.recursive || !k.slice(prefix.length).includes("/")))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, o]) => listed(k, o, fields));
    },
    async get(bucket, key, { revision }: { revision?: Revision } = {}) {
      const o = bucketOf(bucket).get(key);
      if (revision === undefined) return o ? { body: o.body, revision: o.revision } : null;
      if (!o || o.revision !== revision) throw new RevisionGone(`read ${key}#${revision}: gone`, "", 404);
      return { body: o.body, revision: o.revision };
    },
    async head<F extends ObjectField = ObjectField>(bucket: string, key: string, options: { fields?: readonly F[] } = {}): Promise<Listed<F> | null> {
      const o = bucketOf(bucket).get(key);
      return o ? listed(key, o, (options.fields ?? FIELDS) as readonly F[]) : null;
    },
    async put(bucket, key, body, options: PutOptions & Precondition = {}) {
      check(options);
      const objects = bucketOf(bucket);
      const o = objects.get(key);
      if (options.ifAbsent && o) throw new PreconditionFailed(`write ${key}: exists`, "", 412);
      if (options.ifRevision !== undefined && o?.revision !== options.ifRevision) throw new PreconditionFailed(`write ${key}: changed`, "", 412);
      const revision = asRevision(String((counter += 1)));
      objects.set(key, { body: Buffer.from(body), revision, created: now().toISOString() });
      return revision;
    },
    async delete(bucket, key, options: Precondition = {}) {
      check(options);
      const objects = bucketOf(bucket);
      const o = objects.get(key);
      if (options.ifRevision !== undefined) {
        if (!o) throw new StoreError(`delete ${key}: 404`, "", 404);
        if (o.revision !== options.ifRevision) throw new PreconditionFailed(`delete ${key}: changed`, "", 412);
      }
      if (!o) return "absent";
      objects.delete(key);
      return "deleted";
    },
  };
  return { store, data };
}
