// The portal's pure half: who the visitor is, which apps they may
// open and own, and the HTML. No I/O: server.ts reads the data (data.ts) and calls these.
//
// Trust: the visitor's identity comes only from X-User and X-User-Groups, which Envoy sets from the
// verified Twingate token after removing any copy the client sent (platform/envoy/gateway.yaml,
// the portal's SecurityPolicy). Every other request header, the query string and the body are
// ignored. Every value from the index, the summary and the deploy log is untrusted: it is checked
// for shape and escaped on output. The apps' domain is the platform configuration's `domain`,
// passed in by server.ts: nothing here reads a file.
import type { ListItem } from "./data.ts";

const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const EMAIL = /^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?@[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/;
const GROUP = /^[A-Za-z0-9]([A-Za-z0-9 ._-]*[A-Za-z0-9])?$/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)+$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

// ---------------------------------------------------------------------------------------------
// Escaping. Every dynamic value goes through html(); attributes are always double-quoted.

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const html = (value: unknown): string => String(value).replace(/[&<>"']/g, (c) => ENTITIES[c]);

// ---------------------------------------------------------------------------------------------
// The visitor.

/** A visitor Envoy vouched for: the username exactly as sent and the groups from the token. */
export interface Visitor {
  username: string;
  groups: string[];
  groupsNote: string | null;
  error?: undefined;
}

/** Why the identity headers could not be used. */
export interface NoVisitor {
  error: "no X-User header" | "X-User arrived more than once" | "X-User is not an email address" | "X-User-Groups arrived more than once";
  username?: undefined;
  groups?: undefined;
  groupsNote?: undefined;
}

/** What the open and own rules read of a visitor. */
export type Who = Pick<Visitor, "username" | "groups">;

/**
 * The visitor as Envoy describes them, or { error } when the identity headers are missing or
 * malformed. `headers` is Node's req.headersDistinct (every value an array), so a header sent
 * twice is seen as two values and refused rather than merged.
 */
export function visitor(headers: NodeJS.Dict<string[]>): Visitor | NoVisitor {
  const users = headers["x-user"] ?? [];
  if (users.length !== 1) return { error: users.length ? "X-User arrived more than once" : "no X-User header" };
  // Kept exactly as sent: Envoy matches access.users against it exactly, and so does the portal.
  const username = users[0];
  if (username.length > 254 || !EMAIL.test(username.toLowerCase())) return { error: "X-User is not an email address" };
  const raw = headers["x-user-groups"] ?? [];
  if (raw.length > 1) return { error: "X-User-Groups arrived more than once" };
  // No header: the token listed no group that grants *.<domain> (or none was passed).
  if (!raw.length) return { username, groups: [], groupsNote: null };
  const groups = decodeGroups(raw[0]);
  if (!groups) return { username, groups: [], groupsNote: "the groups header could not be read, so no group is assumed" };
  return { username, groups, groupsNote: null };
}

/** Envoy's form of an array claim: base64 of its JSON. Returns sorted distinct names, or null. */
export function decodeGroups(value: unknown): string[] | null {
  if (typeof value !== "string" || value.length > 16384 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value.trim())) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value.trim(), "base64").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > 200 || !parsed.every((g) => typeof g === "string" && g.length <= 64 && GROUP.test(g))) return null;
  return [...new Set(parsed)].sort();
}

// ---------------------------------------------------------------------------------------------
// The data, checked. Anything out of shape makes the whole source unusable (fail closed).

const isText = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL.test(value);
const isEmail = (value: unknown) => typeof value === "string" && value.length <= 254 && EMAIL.test(value);
const isTime = (value: unknown): value is string => typeof value === "string" && ISO.test(value) && !Number.isNaN(Date.parse(value));

/** Who may open a web app, as its manifest's access block says. */
export interface Access {
  everyone: boolean;
  groups: string[];
  users: string[];
}

interface IndexAppBase {
  name: string;
  description: string;
  owner: string;
  coOwner: string | null;
  type: "static" | "container";
  asleepSince: string | null;
  /** The data tier and the tier 1 outbound allowlist: in the index once the publisher writes them; absent before. */
  tier?: 0 | 1;
  egressHosts?: string[];
}

export interface WebApp extends IndexAppBase {
  kind: "web";
  url: string;
  access: Access;
}

export interface WorkerApp extends IndexAppBase {
  kind: "worker";
  url: null;
  access: null;
}

/** One app of portal/apps.json, as checkIndex admits it. */
export type IndexApp = WebApp | WorkerApp;

/** The checked index: its apps sorted by name. */
export interface Index {
  apps: IndexApp[];
}

/**
 * Checks the app index (publish-plan.ts portalIndex). Returns { apps } or throws. `urlOf` is the URL an
 * app must have: the cloud profile's `https://<app>.<domain>/` unless the caller passes the helper of its
 * configuration (generator/records.ts siteUrl; the local profile's is `http://<app>.<domain>[:port]/`).
 */
export function checkIndex(index: unknown, domain: string, urlOf?: (app: string) => string): Index;
// any: each field is read right after the check that guards it; TypeScript cannot narrow an
// unknown object to its fields without `in` checks, which the code does not make.
export function checkIndex(index: any, domain: string, urlOf: (app: string) => string = (app) => `https://${app}.${domain}/`): Index {
  const fail = (message: string) => {
    throw new Error(`the app index is not valid: ${message}`);
  };
  if (!index || typeof index !== "object" || index.v !== 1 || !Array.isArray(index.apps)) fail("expected {v: 1, apps: [...]}");
  if (index.apps.length > 2000) fail("too many apps");
  const names = new Set();
  for (const [i, a] of index.apps.entries()) {
    const at = `apps[${i}]`;
    if (!a || typeof a !== "object") fail(`${at} is not an object`);
    if (typeof a.name !== "string" || a.name.length > 20 || !APP.test(a.name)) fail(`${at}.name`);
    if (names.has(a.name)) fail(`${a.name} twice`);
    names.add(a.name);
    if (!isText(a.description, 200)) fail(`${a.name}.description`);
    if (!isEmail(a.owner)) fail(`${a.name}.owner`);
    if (a.coOwner !== null && !isEmail(a.coOwner)) fail(`${a.name}.coOwner`);
    if (!["static", "container"].includes(a.type)) fail(`${a.name}.type`);
    if (!["web", "worker"].includes(a.kind)) fail(`${a.name}.kind`);
    if (a.kind === "web") {
      if (a.url !== urlOf(a.name)) fail(`${a.name}.url`);
      const x = a.access;
      if (!x || typeof x !== "object" || typeof x.everyone !== "boolean" || !Array.isArray(x.groups) || !Array.isArray(x.users)) fail(`${a.name}.access`);
      if (x.groups.length > 20 || !x.groups.every((g: unknown) => typeof g === "string" && g.length <= 64 && GROUP.test(g))) fail(`${a.name}.access.groups`);
      if (x.users.length > 50 || !x.users.every(isEmail)) fail(`${a.name}.access.users`);
      if (x.everyone && (x.groups.length || x.users.length)) fail(`${a.name}.access`);
      if (!x.everyone && !x.groups.length && !x.users.length) fail(`${a.name}.access is empty`);
    } else if (a.url !== null || a.access !== null) {
      fail(`${a.name}: a worker has no url or access`);
    }
    if (a.asleepSince !== null && !isTime(a.asleepSince)) fail(`${a.name}.asleepSince`);
    if (a.tier !== undefined && a.tier !== 0 && a.tier !== 1) fail(`${a.name}.tier`);
    if (
      a.egressHosts !== undefined &&
      !(Array.isArray(a.egressHosts) && a.egressHosts.length <= 20 && a.egressHosts.every((h: unknown) => typeof h === "string" && HOST.test(h)))
    )
      fail(`${a.name}.egressHosts`);
  }
  return { apps: [...index.apps].sort((a, b) => (a.name < b.name ? -1 : 1)) };
}

/** The visit summary as the portal uses it: the heartbeat and a last-visit time per app. */
export interface Summary {
  readThrough: string;
  lastVisit: Record<string, string>;
}

/** The access log summary: only readThrough and lastVisit are used. Throws when out of shape. */
export function checkSummary(summary: unknown): Summary;
// any: as in checkIndex.
export function checkSummary(summary: any): Summary {
  if (!summary || typeof summary !== "object" || summary.v !== 1) throw new Error("the visit summary is not valid: expected v 1");
  if (!isTime(summary.readThrough)) throw new Error("the visit summary is not valid: readThrough");
  const lastVisit: Record<string, string> = {};
  if (!summary.lastVisit || typeof summary.lastVisit !== "object" || Array.isArray(summary.lastVisit))
    throw new Error("the visit summary is not valid: lastVisit");
  for (const [app, time] of Object.entries(summary.lastVisit)) {
    if (APP.test(app) && isTime(time)) lastVisit[app] = time;
  }
  return { readThrough: summary.readThrough, lastVisit };
}

/** One deploy on /mine: the storage service's creation time (or null) and 12 hex digits of the digest. */
export interface Deploy {
  time: string | null;
  digest: string;
}

// Deploy log object names (infra/scripts/deploy-log.ts logObjectName): <app>/<YYYYMMDDTHHMMSSZ>-<12 hex>.json.
const DEPLOY_NAME = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/(\d{8}T\d{6}Z)-([0-9a-f]{12})\.json$/;

/**
 * The newest deploys of `app` from a listing [{ name, timeCreated }]: the storage service's
 * creation time and the digest's first 12 hex digits, newest first. Objects that are not deploy
 * records of this app are ignored.
 */
export function deploysOf(app: string, listing: Iterable<ListItem>, limit = 5): Deploy[] {
  const out: Deploy[] = [];
  for (const o of listing) {
    const m = DEPLOY_NAME.exec(o?.name ?? "");
    if (!m || m[1] !== app) continue;
    const created = typeof o.timeCreated === "string" && !Number.isNaN(Date.parse(o.timeCreated)) ? new Date(o.timeCreated).toISOString() : null;
    out.push({ time: created, digest: m[3] });
  }
  return out.sort((a, b) => ((b.time ?? "") < (a.time ?? "") ? -1 : 1)).slice(0, limit);
}

// ---------------------------------------------------------------------------------------------
// Who may open and who owns what. The same rules as the app's SecurityPolicy (generator
// securityPolicy): everyone, or a group in user.groups, or the username listed.

/** Why `who` may open `app`, or null. */
export function openReason(app: IndexApp, who: Who): string | null {
  if (app.kind !== "web") return null;
  if (app.access.everyone) return "everyone";
  const group = app.access.groups.find((g) => who.groups.includes(g));
  if (group) return `group ${group}`;
  if (app.access.users.includes(who.username)) return "you are listed";
  return null;
}

export const canOpen = (apps: IndexApp[], who: Who): IndexApp[] => apps.filter((a) => openReason(a, who) !== null);
export const owned = (apps: IndexApp[], who: Who): IndexApp[] => apps.filter((a) => a.owner === who.username || a.coOwner === who.username);

// ---------------------------------------------------------------------------------------------
// HTML.

export const STYLE = `
:root { color-scheme: light dark; --fg: #1d1d1f; --bg: #fff; --muted: #5f6368; --line: #d9dce1; --accent: #0b57d0; --warn: #8a5100; }
@media (prefers-color-scheme: dark) { :root { --fg: #e8eaed; --bg: #16181c; --muted: #a8adb4; --line: #3a3f46; --accent: #8ab4f8; --warn: #f2b45a; } }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
header, main, footer { max-width: 52rem; margin: 0 auto; padding: 0 1rem; }
header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: baseline; padding-top: 1rem; border-bottom: 1px solid var(--line); }
header strong { margin-right: auto; }
nav a { margin-left: 1rem; color: var(--accent); }
nav a[aria-current="page"] { font-weight: 600; text-decoration: none; }
h1 { font-size: 1.5rem; margin: 1.5rem 0 .5rem; }
h2 { font-size: 1.15rem; margin: 0 0 .25rem; }
a { color: var(--accent); }
ul.apps { list-style: none; padding: 0; }
ul.apps > li { border-bottom: 1px solid var(--line); padding: .9rem 0; }
.muted, footer { color: var(--muted); font-size: .9rem; }
.note { color: var(--warn); }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .2rem 1rem; margin: .5rem 0 0; }
dt { color: var(--muted); }
dd { margin: 0; overflow-wrap: anywhere; }
code { font-size: .9em; }
pre { overflow-x: auto; padding: .6rem .8rem; border: 1px solid var(--line); border-radius: 4px; font-size: .85em; white-space: pre-wrap; overflow-wrap: anywhere; }
input, select { font: inherit; max-width: 100%; width: 24rem; }
h3 { font-size: 1rem; margin: 1rem 0 .25rem; }
footer { padding: 2rem 1rem; }
`;

const PAGES = [
  ["/", "Apps I can open"],
  ["/mine", "Apps I own"],
  ["/catalog", "Catalog"],
  ["/whoami", "Who am I"],
];

export function page({
  title,
  path,
  who,
  body,
  domain,
  local,
}: {
  title: string;
  path: string | null;
  who: Visitor | null;
  body: string;
  domain: string;
  local?: string;
}): string {
  const nav = PAGES.map(([href, label]) => `<a href="${href}"${href === path ? ' aria-current="page"' : ""}>${html(label)}</a>`).join("");
  const signedIn = who?.username ? `<p>Signed in as <strong>${html(who.username)}</strong>${local ? "" : " through Twingate"}.</p>` : "";
  const where = local ? html(local) : `https://&lt;name&gt;.${html(domain)}`;
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${html(title)} · offmenu</title><style>${STYLE}</style></head><body>` +
    `<header><strong>offmenu portal</strong><nav aria-label="Portal">${nav}</nav></header>` +
    `<main id="main"><h1>${html(title)}</h1>${body}</main>` +
    `<footer>${signedIn}<p>Every app is at <code>${where}</code> and opens only for the people its manifest names.</p></footer>` +
    `</body></html>`
  );
}

export const when = (iso: string | null, now: number) => {
  if (!iso) return "unknown";
  const days = Math.floor((now - Date.parse(iso)) / 86_400_000);
  const ago = days < 0 ? "" : days === 0 ? " (today)" : days === 1 ? " (1 day ago)" : ` (${days} days ago)`;
  return `<time datetime="${html(iso)}">${html(iso.slice(0, 16).replace("T", " "))} UTC</time>${ago}`;
};

function sleepNote(app: IndexApp, now: number) {
  return app.asleepSince ? `<p class="note">Asleep since ${when(app.asleepSince, now)}: opening it wakes it in under a minute; its data is kept.</p>` : "";
}

/** "/": the apps the visitor may open. */
export function appsPage({
  who,
  index,
  now = Date.now(),
  domain,
  local,
}: {
  who: Visitor;
  index: Index;
  now?: number;
  domain: string;
  local?: string;
}): string {
  const mine = canOpen(index.apps, who);
  const items = mine
    .map(
      (a) =>
        `<li><h2><a href="${html(a.url)}">${html(a.name)}</a></h2><p>${html(a.description)}</p>` +
        `<p class="muted">You can open it: ${html(openReason(a, who))}.</p>${sleepNote(a, now)}</li>`,
    )
    .join("");
  const body =
    `<p>${mine.length === 1 ? "1 app" : `${mine.length} apps`} you can open, of ${index.apps.filter((a) => a.kind === "web").length} on the platform.</p>` +
    (mine.length
      ? `<ul class="apps">${items}</ul>`
      : `<p>No app lets you in yet. An app's owner can add one of your groups (see <a href="/whoami">Who am I</a>) or your address to its manifest.</p>`);
  return page({ title: "Apps I can open", path: "/", who, body, domain, local });
}

export function accessText(app: IndexApp) {
  if (app.kind !== "web") return "no route (worker)";
  if (app.access.everyone) return "everyone who can reach the platform";
  const parts = [];
  if (app.access.groups.length) parts.push(`groups ${app.access.groups.map((g) => `<code>${html(g)}</code>`).join(", ")}`);
  if (app.access.users.length) parts.push(`${app.access.users.length === 1 ? "1 person" : `${app.access.users.length} people`} by address`);
  return parts.join("; ");
}

/** One app's deploy listing on /mine, or why it could not be read. */
export type Deploys = { ok: true; list: Deploy[] } | { ok: false; error: string };

/** The visit summary on /mine, or why it could not be read. */
export type Visits = { ok: true; summary: Summary } | { ok: false; error: string; noData?: boolean };

/**
 * "/mine": the apps the visitor owns or co-owns, with their deploys and last visit. `deploys` is
 * { <app>: { ok, list } | { ok: false, error } } and `visits` { ok, summary } | { ok: false, error },
 * both read only for the visitor's own apps (server.ts).
 */
export function minePage({
  who,
  index,
  deploys,
  visits,
  now = Date.now(),
  domain,
  local,
}: {
  who: Visitor;
  index: Index;
  deploys: Record<string, Deploys>;
  visits: Visits;
  now?: number;
  domain: string;
  local?: string;
}): string {
  const apps = owned(index.apps, who);
  const visitText = (a: IndexApp) => {
    if (a.kind !== "web") return "not visited (worker)";
    if (!visits.ok) return visits.noData ? `<span class="note">no visit data</span>` : `<span class="note">unavailable: ${html(visits.error)}</span>`;
    const last = Object.hasOwn(visits.summary.lastVisit, a.name) ? visits.summary.lastVisit[a.name] : undefined;
    const fresh = now - Date.parse(visits.summary.readThrough) < 30 * 60_000;
    const age = fresh
      ? ""
      : ` <span class="note">(the visit log was last read ${when(visits.summary.readThrough, now)}; newer visits are not counted yet)</span>`;
    return `${last ? when(last, now) : "none recorded"}${age}`;
  };
  const deployText = (a: IndexApp) => {
    const d = deploys[a.name];
    if (!d.ok) return `<span class="note">unavailable: ${html(d.error)}</span>`;
    if (!d.list.length) return "none in the deploy log";
    return `<ol>${d.list.map((x) => `<li>${when(x.time, now)}, <code>sha256:${html(x.digest)}…</code></li>`).join("")}</ol>`;
  };
  const items = apps
    .map(
      (a) =>
        `<li><h2>${a.kind === "web" ? `<a href="${html(a.url)}">${html(a.name)}</a>` : html(a.name)}</h2><p>${html(a.description)}</p>` +
        `${sleepNote(a, now)}<dl>` +
        `<dt>You are</dt><dd>${a.owner === who.username ? "owner" : "co-owner"}</dd>` +
        `<dt>Kind</dt><dd>${html(a.type)} ${html(a.kind)}</dd>` +
        `<dt>Who can open it</dt><dd>${accessText(a)}</dd>` +
        `<dt>Last visit</dt><dd>${visitText(a)}</dd>` +
        `<dt>Recent deploys</dt><dd>${deployText(a)}</dd>` +
        `</dl></li>`,
    )
    .join("");
  const body =
    `<p>${apps.length === 1 ? "1 app" : `${apps.length} apps`} where you are the owner or co-owner. ` +
    `Visits show only the last time someone opened the app, never who. Deploys show when and which build, never who deployed.</p>` +
    (apps.length ? `<ul class="apps">${items}</ul>` : "<p>You own no app on the platform.</p>") +
    `<p class="muted"><a href="/security">Security view</a>: tier, outbound hosts and sleep state.</p>`;
  return page({ title: "Apps I own", path: "/mine", who, body, domain, local });
}

/** "/whoami": what the platform sees of the visitor. */
export function whoamiPage({ who, domain, local }: { who: Visitor; domain: string; local?: string }): string {
  const groups = who.groups.length ? `<ul>${who.groups.map((g) => `<li><code>${html(g)}</code></li>`).join("")}</ul>` : "<p>None.</p>";
  const body =
    `<dl><dt>Username</dt><dd>${html(who.username)}</dd></dl>` +
    `<h2>Your groups</h2>${groups}` +
    (who.groupsNote ? `<p class="note">${html(who.groupsNote)}.</p>` : "") +
    (local
      ? `<p class="muted">These are the groups you chose on the identity page. Use these names, exactly as written, in an app's <code>access.groups</code>.</p>`
      : `<p class="muted">These are the groups in your Twingate token for <code>*.${html(domain)}</code>: only groups that grant you the platform appear, ` +
        `which are the groups apps use. Other groups you belong to are not listed. Use these names, exactly as written, in an app's <code>access.groups</code>.</p>`);
  return page({ title: "Who am I", path: "/whoami", who, body, domain, local });
}

/** An error page that shows no data. */
export function errorPage({
  title,
  message,
  who = null,
  domain,
  local,
}: {
  title: string;
  message: string;
  who?: Visitor | null;
  domain: string;
  local?: string;
}): string {
  return page({ title, path: null, who, body: `<p>${html(message)}</p>`, domain, local });
}
