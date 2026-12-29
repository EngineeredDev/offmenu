// The object storage contract.
// No imports: every program that reaches a bucket loads this file, and the CI publisher, the reaper's
// report, the portal and the access-log collector each carry it in their export tree or image.
//
// Three stores implement ObjectStore: for Cloud Storage, jsonApiStore (providers/storage/gcs.ts) over the JSON API with
// a bearer token and gcloudStore (infra/scripts/storage-gcloud.ts) over `gcloud storage`; for S3, s3Store
// (providers/storage/s3.ts), which no configuration selects yet.

/** One version of one stored object: the generation in Cloud Storage, the ETag in S3. Opaque: never compared, never ordered. */
export type Revision = string & { readonly __revision: unique symbol };

/** A revision as the store gave it (a listing, a record that stores one). Throws unless it is a non-empty string. */
export const asRevision = (value: unknown): Revision => {
  if (typeof value !== "string" || value === "") throw new TypeError(`not a revision: ${String(value)}`);
  return value as Revision;
};

/** One object of a listing or a head. */
export interface StoredObject {
  key: string;
  revision: Revision;
  /** Hex MD5 of the content; absent when the store does not give it. */
  md5?: string;
  /** When the store wrote the object, in the store's own RFC 3339 text (gcloud prints `+0000`; the JSON API prints `Z` with milliseconds). */
  created: string;
  updated?: string;
  size?: number;
}

/** The metadata a caller reads from a listing or a head, beside the key. */
export type ObjectField = "revision" | "md5" | "created" | "updated" | "size";

/** What list and head return when the caller names `fields`: the key and those fields. */
export type Listed<F extends ObjectField = ObjectField> = Pick<StoredObject, "key"> & Pick<StoredObject, F>;

export interface ListOptions<F extends ObjectField = ObjectField> {
  /** false lists one level: no "/" after the prefix. */
  recursive: boolean;
  /**
   * The fields the caller reads, in its order. A store may return more. Both Cloud Storage stores ask for exactly
   * these, so each caller's requests stay what they were before the store existed. Absent: every field.
   */
  fields?: readonly F[];
}

/** What the store promises beyond the operations. No order between revisions: neither store documents one. */
export interface StoreGuarantees {
  /** The pattern a revision stored inside a record must match. */
  revisionPattern: RegExp;
}

/** A write or delete condition: only if absent, only at this revision, or none. */
export type Precondition =
  | { ifAbsent: true; ifRevision?: undefined }
  | { ifRevision: Revision; ifAbsent?: undefined }
  | { ifAbsent?: undefined; ifRevision?: undefined };

export interface PutOptions {
  /** Absent: the store's own choice (gcloud guesses it from the key's file name). */
  contentType?: string;
  cacheControl?: string;
  /**
   * A conditional write answers the revision it wrote. The JSON API and S3 always do; the gcloud route only when this is
   * set (it adds --print-created-message), so every other call keeps its argument list.
   */
  answerRevision?: boolean;
}

/**
 * A store call that failed. `detail` is what the store said (gcloud's stderr, the JSON API's error message); `status`
 * the HTTP status when there was one. The message never holds a credential.
 */
export class StoreError extends Error {
  declare detail: string;
  declare status: number | undefined;
  constructor(message: string, detail: string, status?: number) {
    super(message);
    this.detail = detail;
    this.status = status;
  }
}

/** The object exists (ifAbsent) or changed (ifRevision): a refusal, never a success. The caller reads again. */
export class PreconditionFailed extends StoreError {}

/** A get with a revision that is no longer readable. */
export class RevisionGone extends StoreError {}

/** A listing of a bucket that does not exist. */
export class BucketMissing extends StoreError {}

export interface ObjectStore {
  readonly guarantees: StoreGuarantees;
  /**
   * The server's current time (ISO), for ages measured against `created`; never the local clock. The JSON API and S3
   * read the Date header of a request to the bucket. gcloud shows no headers: it writes a small create-only object
   * under `scratch` (a new name each call), reads its creation time and deletes it.
   */
  serverTime(bucket: string, scratch: string): Promise<string>;
  /** The address of an object for messages and records: gs://b/k or s3://b/k. */
  url(bucket: string, key: string): string;
  /** Live objects under `prefix`, every page. An absent prefix is []; an absent bucket throws BucketMissing. */
  list<F extends ObjectField = ObjectField>(bucket: string, prefix: string, options: ListOptions<F>): Promise<Listed<F>[]>;
  /**
   * null when absent. With a revision: that revision, or RevisionGone; never another one. `revision` of the result is
   * absent when the store cannot tell it without a second call (gcloud prints only the content).
   */
  get(bucket: string, key: string, options?: { revision?: Revision }): Promise<{ body: Buffer; revision?: Revision } | null>;
  /** One object's metadata, or null when absent. */
  head<F extends ObjectField = ObjectField>(bucket: string, key: string, options?: { fields?: readonly F[] }): Promise<Listed<F> | null>;
  /** The new revision, or null when the store does not report it (gcloud without `answerRevision`). Throws PreconditionFailed. */
  put(bucket: string, key: string, body: Buffer, options?: PutOptions & Precondition): Promise<Revision | null>;
  /** "absent" when there was nothing to delete (unconditional only; with a precondition an absent object throws). */
  delete(bucket: string, key: string, options?: Precondition): Promise<"deleted" | "absent">;
}
