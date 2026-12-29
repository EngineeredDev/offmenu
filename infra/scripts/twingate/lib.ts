// Shared helpers for the Twingate scripts.
//
// Secret handling: the API key is read from <repo>/.env into a local variable only. It is never
// put in process.env, argv, a file, or any output. Every message these scripts print goes through
// redact() as a second line of defence.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { DEFAULT_CONFIG, loadConfig, refuseExample, requireCloudProfile } from "../../../config/load.ts";
import type { PlatformConfig } from "../../../config/load.ts";
import { twingateGroup } from "../../../generator/records.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const ENV_FILE = resolve(REPO_ROOT, ".env");
export const KEY_NAME = "TWINGATE_API_KEY";

// The key in <repo>/.env is the default configuration's tenant's. So the installation these scripts act on is the default
// configuration file, never $OFFMENU_CONFIG (which a test run or another tool may leave set), unless
// a script is given `--config <file>`; and a file that names another tenant than the default one is
// refused unless `--other-tenant` is also given. This is the one place that rule lives; every script
// calls useTenant() with its parsed flags before it makes a request.
/** The flags every Twingate script takes, for its parseArgs options. */
export const TENANT_OPTIONS = {
  config: { type: "string" },
  "other-tenant": { type: "boolean", default: false },
} as const;
/** The flags useTenant reads. */
export interface TenantFlags {
  config?: string;
  "other-tenant"?: boolean;
}
const defaultInstallation = (): PlatformConfig => loadConfig({ path: DEFAULT_CONFIG });
let selected: PlatformConfig | null = null;

/** The installation this run acts on: the one useTenant chose, else the default file's. */
export function installation(): PlatformConfig {
  return (selected ??= defaultInstallation());
}

/**
 * Chooses the installation of a run. Without `--config` it is the default file. With it, one line names
 * the tenant URL the API key will go to, and a file whose tenant differs from the default file's is
 * refused unless `--other-tenant` is given. Throws one line; nothing is sent.
 */
export function chooseTenant(flags: TenantFlags, say: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): PlatformConfig {
  const base = defaultInstallation();
  if (!flags.config) {
    refuseExample(base, "the Twingate scripts", "name your own configuration file with --config <file> --other-tenant");
    return (selected = base);
  }
  const file = resolve(flags.config);
  const chosen = loadConfig({ path: file });
  requireCloudProfile(chosen, "the Twingate scripts");
  say(`tenant ${twingateGroup(chosen, "the tenant tools").apiUrl} (from ${file}): the API key will be sent there`);
  if (twingateGroup(chosen, "the tenant tools").apiUrl !== twingateGroup(base, "the tenant tools").apiUrl && !flags["other-tenant"]) {
    throw new Error(
      `refusing: ${file} names another tenant than the default configuration's (${twingateGroup(base, "the tenant tools").apiUrl}); add --other-tenant to send the key to ${twingateGroup(chosen, "the tenant tools").apiUrl}`,
    );
  }
  return (selected = chosen);
}

/** chooseTenant for a script's parsed flags: a refusal ends the run with its line. */
export function useTenant(flags: TenantFlags): PlatformConfig {
  try {
    return chooseTenant(flags, log);
  } catch (error) {
    return fail(error.message);
  }
}

/** The API URL of the chosen tenant: the only host the key is sent to. */
export const graphqlUrl = (): string => twingateGroup(installation(), "the tenant tools").apiUrl;

/** GraphQL variables, sent as JSON. */
export type Variables = Record<string, unknown>;
/** A Relay connection, as listAll() follows it. */
export interface Connection<T> {
  edges: { node: T }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}
/** The payload of a mutation: ok, error, and the entity it made or changed. */
export interface MutationResult<E = { id: string }> {
  ok: boolean;
  error?: string | null;
  entity: E;
}

let apiKey: string | null = null;

export function loadApiKey(): string {
  if (apiKey) return apiKey;
  let text: string;
  try {
    text = readFileSync(ENV_FILE, "utf8");
  } catch (err) {
    fail(`cannot read ${ENV_FILE} (${err.code ?? "error"})`);
  }
  const value = parseEnv(text)[KEY_NAME];
  if (!value) fail(`${KEY_NAME} is missing or empty in ${ENV_FILE}`);
  apiKey = value;
  return apiKey;
}

export function redact(text: unknown): string {
  let out = String(text);
  if (apiKey) out = out.split(apiKey).join("[REDACTED]");
  return out;
}

export function log(text: string = ""): void {
  process.stdout.write(redact(text) + "\n");
}

export function warn(text: string): void {
  process.stderr.write(redact(text) + "\n");
}

export function fail(text: string): never {
  warn(`error: ${text}`);
  process.exit(1);
}

// Uncaught errors are printed by message only, redacted, without the default stack dump.
process.on("uncaughtException", (err) => fail(err?.message ?? String(err)));
process.on("unhandledRejection", (err) => fail((err as { message?: string } | null | undefined)?.message ?? String(err)));

const MUTATION_RE = /(^|[\s}])mutation\b/;

// T: the data the caller expects (with { soft: true }, also { error }). The response is not checked against it.
async function post<T>(document: string, variables: Variables, { soft = false }: { soft?: boolean } = {}): Promise<T> {
  const key = loadApiKey();
  const url = graphqlUrl();
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-KEY": key },
      body: JSON.stringify({ query: document, variables }),
      // A redirect would re-send the custom header to another URL. Refuse instead.
      redirect: "error",
    });
  } catch (err) {
    fail(`request to ${url} failed: ${err.message}${err.cause ? ` (${err.cause.code ?? err.cause.message})` : ""}`);
  }
  const body = await res.text();
  if (!res.ok) fail(`HTTP ${res.status} ${res.statusText} from ${url}: ${body.slice(0, 500)}`);
  let json: { data: T; errors?: { message: string }[] };
  try {
    json = JSON.parse(body);
  } catch {
    fail(`non-JSON response (HTTP ${res.status}): ${body.slice(0, 500)}`);
  }
  if (json.errors?.length) {
    const message = `GraphQL errors: ${json.errors.map((e) => e.message).join("; ")}`;
    if (soft) return { error: message } as T;
    fail(message);
  }
  return json.data;
}

// Read-only entry point: refuses any document that contains a mutation operation.
// With { soft: true }, GraphQL errors come back as { error } instead of exiting.
export async function query<T = unknown>(document: string, variables: Variables = {}, opts: { soft?: boolean } = {}): Promise<T> {
  if (MUTATION_RE.test(document)) fail("query() refuses mutation documents");
  return post<T>(document, variables, opts);
}

// Write entry point. Only tenant.ts apply and service-account.ts create, grant and delete call
// this, each after --confirm.
export async function mutate<T = unknown>(document: string, variables: Variables = {}): Promise<T> {
  if (!MUTATION_RE.test(document)) fail("mutate() expects a mutation document");
  return post<T>(document, variables);
}

// Follows a Relay connection to the end.
export async function listAll<T>(document: string, path: string, variables: Variables = {}): Promise<T[]> {
  const nodes: T[] = [];
  let after: string | null = null;
  for (;;) {
    const data: Record<string, Connection<T>> = await query(document, { ...variables, after });
    const conn = data[path];
    for (const edge of conn.edges) nodes.push(edge.node);
    if (!conn.pageInfo.hasNextPage) return nodes;
    after = conn.pageInfo.endCursor;
  }
}
