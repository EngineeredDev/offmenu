#!/usr/bin/env node
// Base objects in the installation's Twingate tenant: one Remote Network for the operator
// and one group for the platform's first users (twingate.remoteNetwork and twingate.platformGroup
// of the platform configuration).
//
//   node tenant.ts status                 read-only; also the 1.3 acceptance check
//   node tenant.ts plan [user flag]       read-only; prints what apply would create
//   node tenant.ts apply --confirm [user flag]
//
// User flag (optional): --add-user-id <id> or --add-user-email <email>. Adds that one user to the
// group. Without it, membership is not touched.
//
// apply only creates what is missing. It never renames, updates or deletes anything, except that
// with a user flag it adds that user to an existing group (groupUpdate addedUserIds).

import { parseArgs } from "node:util";
import { TENANT_OPTIONS, fail, graphqlUrl, installation, listAll, log, mutate, query, useTenant } from "./lib.ts";
import type { Connection, MutationResult } from "./lib.ts";
import { twingateGroup } from "../../../generator/records.ts";

type RemoteNetwork = { id: string; name: string; location: string; networkType: string; isActive: boolean };
type Group = { id: string; name: string; type: string; isActive: boolean };
type User = { id: string; state: string };
/** One step apply would take. */
type Action = { kind: "remoteNetworkCreate" | "groupCreate" | "groupAddUser"; text: string; groupId?: string; userId?: string };
type Opts = typeof opts;

// Set from the chosen installation (useTenant) before any command runs.
let REMOTE_NETWORK_NAME: string;
export const REMOTE_NETWORK_LOCATION = "GOOGLE_CLOUD";
let GROUP_NAME: string;

const PAGE = "pageInfo { hasNextPage endCursor }";

const Q_REMOTE_NETWORKS = `query RemoteNetworks($after: String) {
  remoteNetworks(first: 100, after: $after) {
    edges { node { id name location networkType isActive } } ${PAGE}
  }
}`;

const Q_GROUPS = `query Groups($after: String) {
  groups(first: 100, after: $after) {
    edges { node { id name type isActive } } ${PAGE}
  }
}`;

const Q_TENANT = "{ eventsSyncOidcProviderUrl }";

const Q_USER_BY_ID = "query User($id: ID!) { user(id: $id) { id state } }";

const Q_USER_BY_EMAIL = `query UserByEmail($email: String!) {
  users(first: 2, filter: { email: { ieq: $email } }) { edges { node { id state } } }
}`;

const Q_GROUP_MEMBER = `query GroupMember($id: ID!, $after: String) {
  group(id: $id) { users(first: 100, after: $after) { edges { node { id } } ${PAGE} } }
}`;

const M_REMOTE_NETWORK_CREATE = `mutation RemoteNetworkCreate($name: String!, $location: RemoteNetworkLocation!) {
  remoteNetworkCreate(name: $name, location: $location, networkType: REGULAR) {
    ok error entity { id name location }
  }
}`;

const M_GROUP_CREATE = `mutation GroupCreate($name: String!, $userIds: [ID]) {
  groupCreate(name: $name, userIds: $userIds) { ok error entity { id name type } }
}`;

const M_GROUP_ADD_USER = `mutation GroupAddUser($id: ID!, $userId: ID!) {
  groupUpdate(id: $id, addedUserIds: [$userId]) { ok error entity { id name } }
}`;

async function readState(): Promise<{ remoteNetworks: RemoteNetwork[]; groups: Group[] }> {
  const [remoteNetworks, groups] = await Promise.all([listAll<RemoteNetwork>(Q_REMOTE_NETWORKS, "remoteNetworks"), listAll<Group>(Q_GROUPS, "groups")]);
  return { remoteNetworks, groups };
}

function single<T extends { name: string }>(list: T[], name: string, kind: string): T | null {
  const matches = list.filter((x) => x.name === name);
  if (matches.length > 1) fail(`${matches.length} ${kind}s are named "${name}"; resolve by hand first`);
  return matches[0] ?? null;
}

async function resolveUser(opts: Opts): Promise<User | null> {
  if (opts["add-user-id"] && opts["add-user-email"]) fail("use --add-user-id or --add-user-email, not both");
  if (opts["add-user-id"]) {
    const { user } = await query<{ user: User | null }>(Q_USER_BY_ID, { id: opts["add-user-id"] });
    if (!user) fail(`no user with id ${opts["add-user-id"]}`);
    return user;
  }
  if (opts["add-user-email"]) {
    // The email is only sent to the tenant; it is never printed. Output shows the user id.
    const { users } = await query<{ users: { edges: { node: User }[] } }>(Q_USER_BY_EMAIL, { email: opts["add-user-email"] });
    if (users.edges.length !== 1) fail(`--add-user-email matched ${users.edges.length} users, expected 1`);
    return users.edges[0].node;
  }
  return null;
}

async function isMember(groupId: string, userId: string): Promise<boolean> {
  let after: string | null = null;
  for (;;) {
    const { group } = await query<{ group: { users: Connection<{ id: string }> } }>(Q_GROUP_MEMBER, { id: groupId, after });
    const conn: Connection<{ id: string }> = group.users;
    if (conn.edges.some((e) => e.node.id === userId)) return true;
    if (!conn.pageInfo.hasNextPage) return false;
    after = conn.pageInfo.endCursor;
  }
}

// Returns the list of actions apply would take, given current state.
async function computePlan(opts: Opts): Promise<Action[]> {
  const state = await readState();
  const rn = single(state.remoteNetworks, REMOTE_NETWORK_NAME, "Remote Network");
  const group = single(state.groups, GROUP_NAME, "group");
  const user = await resolveUser(opts);
  const actions: Action[] = [];

  if (rn) {
    log(`exists   remote network "${REMOTE_NETWORK_NAME}" id=${rn.id} location=${rn.location}`);
    if (rn.location !== REMOTE_NETWORK_LOCATION) log(`note     its location is ${rn.location}, not ${REMOTE_NETWORK_LOCATION}; apply will not change it`);
  } else {
    actions.push({
      kind: "remoteNetworkCreate",
      text: `create   remote network "${REMOTE_NETWORK_NAME}" (location=${REMOTE_NETWORK_LOCATION}, networkType=REGULAR)`,
    });
  }

  if (group) {
    log(`exists   group "${GROUP_NAME}" id=${group.id} type=${group.type}`);
    if (user) {
      if (await isMember(group.id, user.id)) log(`exists   user ${user.id} is already a member of "${GROUP_NAME}"`);
      else
        actions.push({
          kind: "groupAddUser",
          groupId: group.id,
          userId: user.id,
          text: `update   group "${GROUP_NAME}": add user ${user.id} (groupUpdate addedUserIds; nothing removed)`,
        });
    }
  } else {
    const members = user ? `members=[${user.id}]` : "no members";
    actions.push({ kind: "groupCreate", userId: user?.id, text: `create   group "${GROUP_NAME}" (${members}, default security policy)` });
  }
  if (user && user.state !== "ACTIVE") log(`note     user ${user.id} state is ${user.state}`);
  return actions;
}

function printActions(actions: Action[]): void {
  if (actions.length === 0) log("nothing to do: tenant already has everything 1.3 needs");
  for (const a of actions) log(a.text);
}

async function status(): Promise<void> {
  log(`endpoint ${graphqlUrl()}`);
  const tenant = await query<{ error?: string; eventsSyncOidcProviderUrl: string }>(Q_TENANT, {}, { soft: true });
  if (tenant.error) log(`tenant   (could not read eventsSyncOidcProviderUrl: ${tenant.error})`);
  else {
    const host = new URL(tenant.eventsSyncOidcProviderUrl).hostname;
    const expected = new URL(graphqlUrl()).hostname;
    log(`tenant   ${host} (from eventsSyncOidcProviderUrl) ${host === expected ? "matches" : "DOES NOT MATCH"} ${expected}`);
    if (host !== expected) process.exitCode = 1;
  }

  const { remoteNetworks, groups } = await readState();
  log("");
  log(`remote networks (${remoteNetworks.length})`);
  for (const r of remoteNetworks) log(`  ${r.id}  ${r.name}  location=${r.location} type=${r.networkType} active=${r.isActive}`);
  log("");
  log(`groups (${groups.length})`);
  for (const g of groups) log(`  ${g.id}  ${g.name}  type=${g.type} active=${g.isActive}`);
  log("");

  const hasRn = remoteNetworks.some((r) => r.name === REMOTE_NETWORK_NAME);
  const hasGroup = groups.some((g) => g.name === GROUP_NAME);
  log(`check    remote network "${REMOTE_NETWORK_NAME}": ${hasRn ? "present" : "MISSING"}`);
  log(`check    group "${GROUP_NAME}": ${hasGroup ? "present" : "MISSING"}`);
  const pass = hasRn && hasGroup && process.exitCode !== 1;
  log(`acceptance ${pass ? "PASS" : "FAIL"}`);
  if (!pass) process.exitCode = 1;
}

async function plan(opts: Opts): Promise<void> {
  printActions(await computePlan(opts));
}

async function apply(opts: Opts): Promise<void> {
  if (!opts.confirm) fail("apply changes the tenant; re-run with --confirm after reading `plan`");
  const actions = await computePlan(opts);
  printActions(actions);
  for (const a of actions) {
    let result: MutationResult | undefined;
    if (a.kind === "remoteNetworkCreate") {
      ({ remoteNetworkCreate: result } = await mutate<{ remoteNetworkCreate: MutationResult }>(M_REMOTE_NETWORK_CREATE, {
        name: REMOTE_NETWORK_NAME,
        location: REMOTE_NETWORK_LOCATION,
      }));
    } else if (a.kind === "groupCreate") {
      ({ groupCreate: result } = await mutate<{ groupCreate: MutationResult }>(M_GROUP_CREATE, { name: GROUP_NAME, userIds: a.userId ? [a.userId] : [] }));
    } else if (a.kind === "groupAddUser") {
      ({ groupUpdate: result } = await mutate<{ groupUpdate: MutationResult }>(M_GROUP_ADD_USER, { id: a.groupId, userId: a.userId }));
    }
    if (!result?.ok) fail(`${a.kind} failed: ${result?.error ?? "no result"}`);
    log(`done     ${a.kind} id=${result.entity.id}`);
  }
  log("");
  log("run `tenant.ts status` to verify");
}

const USAGE = `usage: node tenant.ts <status | plan | apply --confirm> [--add-user-id <id> | --add-user-email <email>] [--config <file> [--other-tenant]]`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    confirm: { type: "boolean", default: false },
    "add-user-id": { type: "string" },
    "add-user-email": { type: "string" },
    ...TENANT_OPTIONS,
    help: { type: "boolean", short: "h" },
  },
});

const command = positionals[0];
if (opts.help || !command) {
  log(USAGE);
  process.exit(opts.help ? 0 : 1);
}
if (positionals.length > 1) fail(`unexpected arguments: ${positionals.slice(1).join(" ")}\n${USAGE}`);
if (command !== "apply" && opts.confirm) fail("--confirm is only valid with apply");
if (command === "status" && (opts["add-user-id"] || opts["add-user-email"])) fail("status takes no user flag");

useTenant(opts);
REMOTE_NETWORK_NAME = twingateGroup(installation(), "the tenant tools").remoteNetwork;
GROUP_NAME = twingateGroup(installation(), "the tenant tools").platformGroup;

const commands: Record<string, ((opts: Opts) => Promise<void>) | undefined> = { status, plan, apply };
if (!commands[command]) fail(`unknown command "${command}"\n${USAGE}`);
await commands[command](opts);
