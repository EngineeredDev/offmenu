#!/usr/bin/env node
// One Twingate service account in the installation's tenant for a CI job (a headless Client),
// its key, and its grant on the wildcard resource *.<domain> (twingate.wildcardResourceRef and
// domain of the platform configuration).
//
//   node service-account.ts status --name <name>                                  read-only
//   node service-account.ts create --name <name> --key-file <path> [--expires-days N] --confirm
//   node service-account.ts grant  --name <name> --resource-id <id> --confirm
//   node service-account.ts delete --name <name> --confirm
//
// create makes the account with no resources and one key. The key (the JSON the headless Client
// reads) goes only into --key-file: a new file under the configuration's cluster.stateDir, mode 0600,
// created exclusively (never overwritten). It is never printed, logged or passed as an argument.
// grant adds exactly one resource, and only the wildcard.
// delete revokes every active key, then deletes the account (Twingate refuses to delete one with
// an active key); the local key file is the caller's to remove.
//
// The token a service account presents carries the account's ID in user.groups (
// generator SERVICE_ACCOUNT_CLAIM); an app admits it with access.serviceAccounts: [<that ID>].
// The account's NAME is in user.groups too, beside group names: create and status refuse a name
// that equals a group's (compared without case, as Atlas's entry-group check does).

import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, writeSync } from "node:fs";
import type { Stats } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { DEFAULT_CONFIG, expandHome, loadConfig } from "../../../config/load.ts";
import type { PlatformConfig } from "../../../config/load.ts";
import type { Connection, MutationResult } from "./lib.ts";
import { twingateGroup } from "../../../generator/records.ts";

// Today's installation (the default file, never $OFFMENU_CONFIG: lib.ts says why). A run given
// `--config` uses that file's wildcard and key folder instead (wildcardOf, keyDirOf).
const DEFAULT = loadConfig({ path: DEFAULT_CONFIG });
const wildcardOf = (config: PlatformConfig) => ({ name: twingateGroup(config, "the tenant tools").wildcardResourceRef.name, address: `*.${config.domain}` });
const keyDirOf = (config: PlatformConfig) => expandHome(config.cluster.stateDir);

/** A service account key, as the tenant lists it. */
export type Key = { id: string; name: string; status: string; expiresAt?: string | null };
/** A service account with its resources and keys. */
export type Account = { id: string; name: string; resources: { id: string; name: string }[]; keys: Key[] };
/** One step of delete. */
export type DeleteStep = { kind: "keyRevoke" | "accountDelete"; id: string; text: string };
/** An account as Q_ACCOUNTS returns it: resources and keys as connections. */
type ListedAccount = { id: string; name: string; resources: Pick<Connection<{ id: string; name: string }>, "edges">; keys: Pick<Connection<Key>, "edges"> };

export const NAME_RE = /^offmenu-ci-[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
export const WILDCARD = wildcardOf(DEFAULT);
export const KEY_DIR = keyDirOf(DEFAULT);
const DEFAULT_EXPIRES_DAYS = 90;

/** Problems with a service account name, or []. */
export function nameProblems(name: unknown, groupNames: unknown[] = []): string[] {
  const out: string[] = [];
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    out.push(`--name must match ${NAME_RE} (offmenu-ci-<purpose>, lowercase), so it cannot be read as a person or a group`);
  }
  const clash = groupNames.find((g) => typeof g === "string" && g.toLowerCase() === String(name).toLowerCase());
  if (clash) out.push(`a group named "${clash}" exists: a service account's name sits in the token's user.groups and would pass for that group`);
  return out;
}

/** The key file's absolute path if it is acceptable, else throws. dir is KEY_DIR (a parameter for tests). */
export function keyFilePath(path: unknown, dir: string = KEY_DIR): string {
  if (typeof path !== "string" || !path) throw new Error("--key-file is required");
  const abs = resolve(path);
  const rel = relative(dir, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/")) {
    throw new Error(`--key-file must be a file directly in ${dir}`);
  }
  if (!/^[A-Za-z0-9._-]+\.json$/.test(rel)) throw new Error("--key-file must be a plain <name>.json");
  let st: Stats;
  try {
    st = lstatSync(dir);
  } catch {
    throw new Error(`${dir} does not exist`);
  }
  if (!st.isDirectory() || (st.mode & 0o077) !== 0) throw new Error(`${dir} must be a directory only you can read (mode 0700)`);
  return abs;
}

/** Writes text to a new file, mode 0600, refusing to follow a link or replace anything. Returns bytes written. */
export function writeSecretFile(abs: string, text: string): number {
  const fd = openSync(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const st = fstatSync(fd);
    if ((st.mode & 0o777) !== 0o600) throw new Error(`${abs} was created with mode ${(st.mode & 0o777).toString(8)}, not 600`);
    return writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/** What delete does for one account: the keys to revoke (active only), then the account. */
export function deletePlan(account: Pick<Account, "id" | "name" | "keys">): DeleteStep[] {
  const keys = account.keys.filter((k) => k.status === "ACTIVE");
  return [
    ...keys.map((k): DeleteStep => ({ kind: "keyRevoke", id: k.id, text: `revoke   key ${k.id} (${k.name})` })),
    { kind: "accountDelete", id: account.id, text: `delete   service account "${account.name}" ${account.id}` },
  ];
}

const PAGE = "pageInfo { hasNextPage endCursor }";

const Q_GROUPS = `query Groups($after: String) {
  groups(first: 100, after: $after) { edges { node { id name } } ${PAGE} }
}`;

const Q_ACCOUNTS = `query ServiceAccounts($after: String) {
  serviceAccounts(first: 100, after: $after) {
    edges { node {
      id name
      resources(first: 50) { edges { node { id name } } }
      keys(first: 50) { edges { node { id name status expiresAt } } }
    } } ${PAGE}
  }
}`;

const Q_RESOURCE = `query Resource($id: ID!) {
  resource(id: $id) { id name address { value } }
}`;

const M_CREATE = `mutation ServiceAccountCreate($name: String!) {
  serviceAccountCreate(name: $name) { ok error entity { id name } }
}`;

const M_KEY_CREATE = `mutation ServiceAccountKeyCreate($id: ID!, $name: String, $days: Int!) {
  serviceAccountKeyCreate(serviceAccountId: $id, name: $name, expirationTime: $days) {
    ok error entity { id name status expiresAt } token
  }
}`;

const M_GRANT = `mutation ServiceAccountGrant($id: ID!, $resourceId: ID!) {
  serviceAccountUpdate(id: $id, addedResourceIds: [$resourceId]) { ok error entity { id } }
}`;

const M_KEY_REVOKE = `mutation ServiceAccountKeyRevoke($id: ID!) {
  serviceAccountKeyRevoke(id: $id) { ok error }
}`;

const M_DELETE = `mutation ServiceAccountDelete($id: ID!) {
  serviceAccountDelete(id: $id) { ok error }
}`;

async function main(): Promise<void> {
  // fail() comes from a dynamic import, so TypeScript does not see that it ends the run: each `!`
  // below marks a value that a fail() check before it guarantees.
  const { TENANT_OPTIONS, fail, graphqlUrl, installation, listAll, log, mutate, query, useTenant }: typeof import("./lib.ts") = await import("./lib.ts");
  // The chosen installation, read when a command runs (after useTenant below).
  const wildcard = () => wildcardOf(installation());

  const nodes = <T>(conn: { edges: { node: T }[] }): T[] => conn.edges.map((e) => e.node);
  const readAccount = async (name: string | undefined): Promise<Account | null> => {
    const all = await listAll<ListedAccount>(Q_ACCOUNTS, "serviceAccounts");
    const matches = all.filter((a) => a.name === name);
    if (matches.length > 1) fail(`${matches.length} service accounts are named "${name}"; resolve by hand first`);
    const a = matches[0];
    return a ? { id: a.id, name: a.name, resources: nodes(a.resources), keys: nodes(a.keys) } : null;
  };
  const groupNames = async () => (await listAll<{ id: string; name: string }>(Q_GROUPS, "groups")).map((g) => g.name);
  const checkName = async (name: unknown) => {
    const problems = nameProblems(name, await groupNames());
    if (problems.length) fail(problems.join("; "));
  };
  const show = (a: Account) => {
    log(`account  "${a.name}" id=${a.id}`);
    log(`         admit it in a manifest with access.serviceAccounts: [${a.id}]`);
    log(`resources (${a.resources.length})`);
    for (const r of a.resources) log(`  ${r.id}  ${r.name}`);
    log(`keys (${a.keys.length})`);
    for (const k of a.keys) log(`  ${k.id}  ${k.name}  status=${k.status} expiresAt=${k.expiresAt ?? "never"}`);
  };
  const must = <R extends { ok: boolean; error?: string | null }>(result: R | null | undefined, what: string): R => {
    if (!result?.ok) fail(`${what} failed: ${result?.error ?? "no result"}`);
    return result!;
  };

  const commands: Record<string, ((opts: Opts) => Promise<void>) | undefined> = {
    async status(opts) {
      log(`endpoint ${graphqlUrl()}`);
      await checkName(opts.name);
      const a = await readAccount(opts.name);
      if (!a) {
        log(`absent   service account "${opts.name}"`);
        process.exitCode = 1;
        return;
      }
      show(a);
    },

    async create(opts) {
      if (!opts.confirm) fail("create changes the tenant; re-run with --confirm");
      const days = Number(opts["expires-days"] ?? DEFAULT_EXPIRES_DAYS);
      if (!Number.isInteger(days) || days < 1 || days > 365) fail("--expires-days must be 1 to 365 (Twingate allows 0 = never; this script does not)");
      let abs: string | undefined;
      try {
        abs = keyFilePath(opts["key-file"], keyDirOf(installation()));
        lstatSync(abs);
        fail(`${abs} already exists; this script never replaces a key file`);
      } catch (error) {
        if (error.code !== "ENOENT") fail(error.message);
      }
      await checkName(opts.name);
      if (await readAccount(opts.name)) fail(`service account "${opts.name}" already exists; use status, or delete it first`);

      const { serviceAccountCreate: created } = await mutate<{ serviceAccountCreate: MutationResult<{ id: string; name: string }> | null }>(M_CREATE, {
        name: opts.name,
      });
      const account = must(created, "serviceAccountCreate").entity;
      log(`created  service account "${account.name}" id=${account.id} (no resources yet)`);

      const keyName = `${opts.name}-${new Date().toISOString().slice(0, 10)}`;
      const { serviceAccountKeyCreate: key } = await mutate<{ serviceAccountKeyCreate: (MutationResult<Key> & { token?: string | null }) | null }>(
        M_KEY_CREATE,
        { id: account.id, name: keyName, days },
      );
      if (!key?.ok || typeof key.token !== "string" || !key.token) {
        fail(
          `serviceAccountKeyCreate failed: ${key?.error ?? "no token returned"}; the account exists without a key: run delete --name ${opts.name} --confirm, or create a key in the Admin Console`,
        );
      }
      const bytes = writeSecretFile(abs!, key!.token!);
      log(`created  key ${key!.entity.id} "${key!.entity.name}" status=${key!.entity.status} expiresAt=${key!.entity.expiresAt}`);
      log(`wrote    ${abs} (${bytes} bytes, mode 0600); the key is not shown`);
      log(`next     grant --name ${opts.name} --resource-id <${wildcard().name} id> --confirm`);
    },

    async grant(opts) {
      if (!opts.confirm) fail("grant changes the tenant; re-run with --confirm");
      if (!opts["resource-id"])
        fail(
          `--resource-id is required (kubectl -n ${twingateGroup(installation(), "the tenant tools").wildcardResourceRef.namespace} get twingateresource ${wildcard().name} -o jsonpath={.status.twingate_resource_create.twingate_id})`,
        );
      await checkName(opts.name);
      const a = await readAccount(opts.name);
      if (!a) fail(`service account "${opts.name}" does not exist`);
      const { resource: node } = await query<{ resource: { id: string; name: string; address?: { value: string } | null } | null }>(Q_RESOURCE, {
        id: opts["resource-id"],
      });
      if (!node || node.name !== wildcard().name || node.address?.value !== wildcard().address) {
        fail(
          `resource ${opts["resource-id"]} is ${node ? `"${node.name}" at ${node.address?.value}` : "not found"}; only ${wildcard().name} (${wildcard().address}) may be granted`,
        );
      }
      if (a!.resources.some((r) => r.id === node!.id)) {
        log(`exists   "${a!.name}" already has ${node!.name}`);
        return;
      }
      must(
        (await mutate<{ serviceAccountUpdate: MutationResult | null }>(M_GRANT, { id: a!.id, resourceId: node!.id })).serviceAccountUpdate,
        "serviceAccountUpdate",
      );
      log(`granted  ${node!.name} (${node!.address!.value}) ${node!.id} to "${a!.name}"`);
    },

    async delete(opts) {
      if (!opts.confirm) fail("delete changes the tenant; re-run with --confirm");
      if (!NAME_RE.test(opts.name ?? "")) fail(nameProblems(opts.name)[0]);
      const a = await readAccount(opts.name);
      if (!a) {
        log(`absent   service account "${opts.name}": nothing to do`);
        return;
      }
      for (const step of deletePlan(a)) {
        log(step.text);
        if (step.kind === "keyRevoke")
          must(
            (await mutate<{ serviceAccountKeyRevoke: Omit<MutationResult, "entity"> | null }>(M_KEY_REVOKE, { id: step.id })).serviceAccountKeyRevoke,
            "serviceAccountKeyRevoke",
          );
        else
          must(
            (await mutate<{ serviceAccountDelete: Omit<MutationResult, "entity"> | null }>(M_DELETE, { id: step.id })).serviceAccountDelete,
            "serviceAccountDelete",
          );
      }
      log("done; remove the local key file yourself (rm -P <file>) and any copy in a CI secret");
    },
  };

  type Opts = typeof opts;
  const USAGE =
    "usage: node service-account.ts <status | create | grant | delete> --name offmenu-ci-<purpose> [--key-file <file>] [--expires-days N] [--resource-id <id>] [--confirm] [--config <file> [--other-tenant]]";
  const { values: opts, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: "string" },
      "key-file": { type: "string" },
      "expires-days": { type: "string" },
      "resource-id": { type: "string" },
      ...TENANT_OPTIONS,
      confirm: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (opts.help || !command) {
    log(USAGE);
    process.exit(opts.help ? 0 : 1);
  }
  if (positionals.length > 1) fail(`unexpected arguments\n${USAGE}`);
  if (!commands[command]) fail(`unknown command "${command}"\n${USAGE}`);
  if (!opts.name) fail(`--name is required\n${USAGE}`);
  if (command === "status" && opts.confirm) fail("status takes no --confirm");
  if (command !== "create" && (opts["key-file"] || opts["expires-days"])) fail("--key-file and --expires-days are for create only");
  if (command !== "grant" && opts["resource-id"]) fail("--resource-id is for grant only");
  useTenant(opts);
  await commands[command]!(opts);
}

const isMain = () => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) await main();
