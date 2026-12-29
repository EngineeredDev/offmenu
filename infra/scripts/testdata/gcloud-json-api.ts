// A fake of `gcloud storage` for tests:
// a
// function that runs the `gcloud storage` argument lists the callers issue against a Cloud Storage JSON API (an
// in-memory one in the tests), with no Authorization header, and refuses any list it does not know. So the gcloud
// route of the gcs provider (storage-gcloud.ts gcloudStore) and its callers are tested end to end without gcloud.
//
//   storage cat <url>[#<generation>]...        objects.get, alt=media
//   storage cp <file> <url> [flags]            objects.insert, media upload
//   storage rm <url> [--if-generation-match=]  objects.delete
//   storage objects list <url> --format=json(<fields>)     url ends in /*, /** or names one object
//   storage objects describe <url> --format=json(<fields>)
//   storage rsync <dir> <url> --recursive --delete-unmatched-destination-objects --checksums-only [--exclude=<regex>]
//
// --exclude as gcloud runs it (Google Cloud SDK 587.0.0, surface/storage/rsync.py and
// command_lib/storage/tasks/get_sorted_list_file_task.py, regex_util.Patterns): the source and the destination are
// each listed with the patterns, every pattern is tried with Python's re.match (anchored at the start only) on the path
// relative to the synced folder, and a listed path that matches is left out of that side's list. So an excluded
// destination object is never copied over and never deleted by --delete-unmatched-destination-objects. A comma
// separates patterns (gcloud's ArgList). Here only patterns of letters, digits and . _ - / | \ $ * are taken, for
// which JavaScript's and Python's regular expressions agree.
//
// stdout, stderr and the exit code are what gcloud's callers read: JSON of gcloud's field names for a listing,
// "matched no objects" or "not found: 404" for a missing object or bucket, "412" for a failed precondition. Like
// fake-gcs-server, a JSON API may ignore `ifGenerationMatch` on DELETE, so a delete with that flag first reads the
// object's generation and refuses (412) when it is not the one given.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import type { Gcloud, RunOptions, RunResult } from "../lib.ts";
import { failureText, listAll } from "../../../providers/storage/gcs.ts";
import type { FetchLike, StorageObject } from "../../../providers/storage/gcs.ts";

/** The part of the options of jsonApiGcloud. */
export interface JsonApiOptions {
  /** The JSON API's base URL: a port-forward's `http://127.0.0.1:<port>` from the laptop, `storage.endpoint` in the cluster. */
  base: string;
  fetchImpl?: FetchLike;
  /** Milliseconds each request may take. */
  timeout?: number;
}

const GENERATION = /^[0-9]{1,20}$/;
const GS = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,220})\/(.+)$/;

/** gcloud's name for each field the callers ask for, and what to read from the JSON API's. */
const FIELDS: Record<string, (item: StorageObject) => unknown> = {
  name: (i) => i.name,
  generation: (i) => i.generation,
  md5_hash: (i) => i.md5Hash,
  creation_time: (i) => i.timeCreated,
  update_time: (i) => i.updated,
  size: (i) => (i.size === undefined ? undefined : Number(i.size)),
};
/** Fields of a live-only listing that gcloud leaves out when the object is current: the emulator keeps no old versions. */
const ABSENT = new Set(["noncurrent_time", "time_deleted", "soft_delete_time"]);
const API_FIELDS = "name,generation,md5Hash,timeCreated,updated,size";

class Refused extends Error {
  declare code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

const gsUrl = (text: string): { bucket: string; name: string; generation?: string } => {
  const match = GS.exec(text);
  if (!match) throw new Refused(`ERROR: not a gs:// object URL: ${text}`);
  const [name, generation] = match[2].split("#");
  if (generation !== undefined && !GENERATION.test(generation)) throw new Refused(`ERROR: bad generation in ${text}`);
  // `..` or `.` would make the request address the bucket or a parent; an empty segment is not an object name.
  if (name.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))
    throw new Refused(`ERROR: not an object name (an empty, . or .. path segment): ${text}`);
  return { bucket: match[1], name, generation };
};

const formatFields = (flags: string[]): string[] => {
  const given = flags.filter((f) => f.startsWith("--format="));
  if (given.length !== 1) throw new Refused("ERROR: the local storage route needs exactly one --format=json(<fields>)");
  const match = /^--format=json\(([a-z0-9_,]+)\)$/.exec(given[0]);
  const fields = match?.[1].split(",") ?? [];
  const unknown = fields.filter((f) => !Object.hasOwn(FIELDS, f) && !ABSENT.has(f));
  if (!match || unknown.length) throw new Refused(`ERROR: the local storage route does not know the field(s): ${unknown.join(",") || given[0]}`);
  return fields;
};

const pick = (item: StorageObject, fields: string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const value = Object.hasOwn(FIELDS, field) ? FIELDS[field](item) : undefined;
    if (value !== undefined) out[field] = field === "generation" ? String(value) : value;
  }
  return out;
};

/** Flags `--name=value` of an argument list, each name once and from `allowed`; anything else throws. */
function flagsOf(args: string[], allowed: string[]): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (const arg of args) {
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name, ...rest] = arg.split("=");
    if (!allowed.includes(name) || flags.has(name)) throw new Refused(`ERROR: the local storage route does not support ${name}`);
    flags.set(name, rest.length ? rest.join("=") : "true");
  }
  return { positional, flags };
}

/**
 * gcloud's --exclude for rsync, as the header says: undefined when not given, else one anchored-at-the-start pattern per
 * comma-separated item. Throws (Refused) on a pattern outside the characters both regular expression flavours agree on.
 */
function excludePatterns(value: string | undefined): RegExp[] | undefined {
  if (value === undefined) return undefined;
  const items = value.split(",");
  if (!items.every((item) => /^[A-Za-z0-9._\-/|\\$*]+$/.test(item)))
    throw new Refused("ERROR: the local storage route takes --exclude patterns of letters, digits and . _ - / | \\ $ * only");
  return items.map((item) => new RegExp(`^(?:${item})`));
}

/**
 * The `gcloud storage` subset above, over the JSON API at `base`, with no credentials. Same shape as
 * gcloud(): resolves { stdout, stderr, code }, and rejects on a non-zero code unless `allowFailure`.
 */
export function jsonApiGcloud({ base, fetchImpl = fetch as unknown as FetchLike, timeout = 60_000 }: JsonApiOptions): Gcloud {
  const api = (bucket: string) => `${base}/storage/v1/b/${encodeURIComponent(bucket)}`;
  const object = (bucket: string, name: string) => `${api(bucket)}/o/${encodeURIComponent(name)}`;
  async function call(url: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}) {
    return fetchImpl(url, { headers: {}, ...init, signal: AbortSignal.timeout(timeout) } as Parameters<FetchLike>[1]);
  }
  /** The error a failed call becomes, in the words callers match. */
  async function failure(command: string, response: { status: number; text(): Promise<string> }, url: { bucket: string; name?: string }): Promise<Refused> {
    const where = url.name === undefined ? `gs://${url.bucket}` : `gs://${url.bucket}/${url.name}`;
    if (response.status === 404)
      return new Refused(
        url.name === undefined
          ? `ERROR: (gcloud.storage.${command}) ${where} not found: 404.`
          : `ERROR: (gcloud.storage.${command}) The following URLs matched no objects or files:\n-${where}\n(not found: 404)`,
      );
    if (response.status === 412) return new Refused(`ERROR: (gcloud.storage.${command}) HTTPError 412: Precondition Failed (${where})`);
    return new Refused(`ERROR: (gcloud.storage.${command}) HTTPError ${response.status}: ${String(await failureText(response)).slice(0, 300)} (${where})`);
  }

  /** objects.list of a prefix, every page; a missing bucket is a 404 naming it. */
  async function listPrefix(command: string, bucket: string, prefix: string): Promise<StorageObject[]> {
    return listAll(
      async (_what, url) => {
        const response = await call(url);
        if (!response.ok) throw await failure(command, response, { bucket });
        return response;
      },
      base,
      bucket,
      prefix,
      API_FIELDS,
    );
  }

  async function cat(args: string[]): Promise<string> {
    const { positional } = flagsOf(args, []);
    if (!positional.length) throw new Refused("ERROR: storage cat needs a URL");
    let out = "";
    for (const text of positional) {
      const url = gsUrl(text);
      const query = new URLSearchParams({ alt: "media", ...(url.generation ? { generation: url.generation } : {}) });
      const response = await call(`${object(url.bucket, url.name)}?${query}`);
      if (!response.ok) throw await failure("cat", response, url);
      out += Buffer.from(await response.arrayBuffer()).toString("utf8");
    }
    return out;
  }

  async function currentGeneration(bucket: string, name: string): Promise<string | null> {
    const response = await call(`${object(bucket, name)}?${new URLSearchParams({ fields: "generation" })}`);
    if (response.status === 404) return null;
    if (!response.ok) throw await failure("objects.describe", response, { bucket, name });
    return String(((await response.json()) as { generation?: unknown }).generation);
  }

  async function upload(bucket: string, name: string, bytes: Buffer, contentType: string, ifGenerationMatch?: string): Promise<string> {
    const query = new URLSearchParams({ uploadType: "media", name, ...(ifGenerationMatch === undefined ? {} : { ifGenerationMatch }) });
    const response = await call(`${base}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`, {
      method: "POST",
      headers: { "content-type": contentType },
      body: bytes,
    });
    if (!response.ok) throw await failure("cp", response, { bucket, name });
    return String(((await response.json().catch(() => ({}))) as { generation?: unknown }).generation ?? "");
  }

  async function cp(args: string[]): Promise<{ stdout: string; stderr: string }> {
    const { positional, flags } = flagsOf(args, ["--content-type", "--cache-control", "--if-generation-match", "--print-created-message"]);
    if (positional.length !== 2) throw new Refused("ERROR: storage cp takes one local file and one gs:// URL");
    const url = gsUrl(positional[1]);
    if (url.generation !== undefined) throw new Refused("ERROR: storage cp does not write to a generation");
    const match = flags.get("--if-generation-match");
    if (match !== undefined && !GENERATION.test(match)) throw new Refused(`ERROR: bad --if-generation-match ${match}`);
    // --cache-control is accepted and not stored: the emulator serves no caches.
    const generation = await upload(url.bucket, url.name, readFileSync(positional[0]), flags.get("--content-type") ?? "application/octet-stream", match);
    // gcloud prints the line on stderr, with the generation written.
    return { stdout: "", stderr: flags.has("--print-created-message") ? `Created: gs://${url.bucket}/${url.name}#${generation}\n` : "" };
  }

  async function rm(args: string[]): Promise<string> {
    const { positional, flags } = flagsOf(args, ["--if-generation-match"]);
    if (positional.length !== 1) throw new Refused("ERROR: storage rm takes one gs:// URL");
    const url = gsUrl(positional[0]);
    if (url.generation !== undefined) throw new Refused("ERROR: storage rm does not delete a generation");
    const match = flags.get("--if-generation-match");
    let query = "";
    if (match !== undefined) {
      if (!GENERATION.test(match)) throw new Refused(`ERROR: bad --if-generation-match ${match}`);
      // The emulator ignores the precondition on DELETE, so check it here first: check-then-delete, not atomic (a write
      // between the two calls is accepted locally). The flag is sent as well, so an emulator that honours it makes it atomic.
      const have = await currentGeneration(url.bucket, url.name);
      if (have === null) throw await failure("rm", { status: 404, text: async () => "" }, url);
      if (have !== match) throw new Refused(`ERROR: (gcloud.storage.rm) HTTPError 412: Precondition Failed (generation is ${have}, not ${match})`);
      query = `?${new URLSearchParams({ ifGenerationMatch: match })}`;
    }
    const response = await call(`${object(url.bucket, url.name)}${query}`, { method: "DELETE" });
    if (!response.ok) throw await failure("rm", response, url);
    return "";
  }

  async function list(args: string[]): Promise<string> {
    const { positional, flags } = flagsOf(args, ["--format"]);
    const fields = formatFields([...flags].map(([k, v]) => `${k}=${v}`));
    if (positional.length !== 1) throw new Refused("ERROR: storage objects list takes one gs:// URL");
    const match = GS.exec(positional[0]);
    if (!match) throw new Refused(`ERROR: not a gs:// URL: ${positional[0]}`);
    const [, bucket, rest] = match;
    const recursive = rest.endsWith("/**");
    const flat = !recursive && rest.endsWith("/*");
    if (rest.includes("*") && !recursive && !flat) throw new Refused(`ERROR: the local storage route lists a prefix/* or prefix/** or one object, not ${rest}`);
    if (!recursive && !flat) {
      const items = (await listPrefix("objects.list", bucket, rest)).filter((i) => i.name === rest);
      if (!items.length) throw new Refused(`ERROR: (gcloud.storage.objects.list) The following URLs matched no objects or files:\n-gs://${bucket}/${rest}`);
      return JSON.stringify(items.map((i) => pick(i, fields)));
    }
    const prefix = rest.slice(0, recursive ? -2 : -1);
    const items = (await listPrefix("objects.list", bucket, prefix)).filter((i) => recursive || !i.name.slice(prefix.length).includes("/"));
    return JSON.stringify(items.map((i) => pick(i, fields)));
  }

  async function describe(args: string[]): Promise<string> {
    const { positional, flags } = flagsOf(args, ["--format"]);
    const fields = formatFields([...flags].map(([k, v]) => `${k}=${v}`));
    if (positional.length !== 1) throw new Refused("ERROR: storage objects describe takes one gs:// URL");
    const url = gsUrl(positional[0]);
    const response = await call(`${object(url.bucket, url.name)}?${new URLSearchParams({ fields: API_FIELDS })}`);
    if (!response.ok) throw await failure("objects.describe", response, url);
    return JSON.stringify(pick((await response.json()) as StorageObject, fields));
  }

  /** The files under `dir` as { relative path: md5 (base64) } and their bytes, in path order. */
  const walk = (dir: string): Map<string, Buffer> => {
    const files = new Map<string, Buffer>();
    const visit = (at: string) => {
      for (const entry of readdirSync(at, { withFileTypes: true })) {
        const path = join(at, entry.name);
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile()) files.set(relative(dir, path).split("\\").join("/"), readFileSync(path));
      }
    };
    visit(dir);
    return new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  };

  async function rsync(args: string[]): Promise<string> {
    const { positional, flags } = flagsOf(args, ["--recursive", "--delete-unmatched-destination-objects", "--checksums-only", "--exclude"]);
    const excluded = excludePatterns(flags.get("--exclude"));
    if (positional.length !== 2 || flags.size !== 3 + (excluded ? 1 : 0)) {
      throw new Refused(
        "ERROR: the local storage route runs only: storage rsync <dir> <url> --recursive --delete-unmatched-destination-objects --checksums-only [--exclude=<regex>]",
      );
    }
    const url = gsUrl(positional[1].replace(/\/+$/, ""));
    if (url.generation !== undefined) throw new Refused("ERROR: storage rsync does not write to a generation");
    const prefix = `${url.name}/`;
    const kept = (relativePath: string) => !excluded || !excluded.some((pattern) => pattern.test(relativePath));
    const remote = new Map((await listPrefix("rsync", url.bucket, prefix)).filter((i) => kept(i.name.slice(prefix.length))).map((i) => [i.name, i.md5Hash]));
    const local = new Map([...walk(positional[0])].filter(([path]) => kept(path)));
    let changed = 0;
    for (const [path, bytes] of local) {
      const name = `${prefix}${path}`;
      if (remote.get(name) === createHash("md5").update(bytes).digest("base64")) continue;
      await upload(url.bucket, name, bytes, "application/octet-stream");
      changed += 1;
    }
    let removed = 0;
    for (const name of remote.keys()) {
      if (local.has(name.slice(prefix.length))) continue;
      const response = await call(object(url.bucket, name), { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw await failure("rsync", response, { bucket: url.bucket, name });
      removed += 1;
    }
    return `rsync: ${changed} uploaded, ${removed} removed, ${local.size - changed} unchanged`;
  }

  return async (args: string[], options: RunOptions = {}): Promise<RunResult> => {
    let result: RunResult;
    try {
      if (args[0] !== "storage")
        throw new Refused(`ERROR: the local profile has no gcloud: only 'storage' commands run, against the emulator (not '${args[0]}')`);
      const [, a, b, ...rest] = args;
      let stdout: string;
      let printed = "";
      if (a === "cat") stdout = await cat(args.slice(2));
      else if (a === "cp") ({ stdout, stderr: printed } = await cp(args.slice(2)));
      else if (a === "rm") stdout = await rm(args.slice(2));
      else if (a === "rsync") stdout = await rsync(args.slice(2));
      else if (a === "objects" && b === "list") stdout = await list(rest);
      else if (a === "objects" && b === "describe") stdout = await describe(rest);
      else throw new Refused(`ERROR: the local storage route does not support: ${args.join(" ")}`);
      // rsync reports on stderr, as gcloud does, and cp its "Created:" line; every other command writes only stdout.
      result = a === "rsync" ? { stdout: "", stderr: `${stdout}\n`, code: 0 } : { stdout, stderr: printed, code: 0 };
    } catch (error) {
      if (error instanceof Refused) result = { stdout: "", stderr: `${error.message}\n`, code: error.code };
      else if (error?.name === "TimeoutError" || error?.name === "AbortError")
        result = { stdout: "", stderr: `ERROR: the emulator at ${base} did not answer in time\n`, code: 1 };
      else if (error instanceof TypeError && /fetch failed/.test(error.message))
        result = {
          stdout: "",
          stderr: `ERROR: the emulator at ${base} could not be reached: ${(error.cause as { code?: string } | undefined)?.code ?? error.message}\n`,
          code: 1,
        };
      else result = { stdout: "", stderr: `ERROR: ${error?.message ?? error}\n`, code: 1 };
    }
    if (result.code !== 0 && !options.allowFailure) throw new Error(`gcloud failed (${result.code}): ${result.stderr.trim()}`);
    return result;
  };
}

