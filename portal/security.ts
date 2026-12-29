// The portal's security pages: /security and
// /security/<app>. Pure, as portal.ts is: server.ts reads the data and calls these. Read-only.
//
// Who sees what is decided here from the verified visitor only (portal.ts `visitor`: X-User and
// X-User-Groups as Envoy set them) and the configuration's `admins.groups`:
//   - an admin (one of the visitor's groups is in `admins.groups`) sees every app;
//   - an owner (or co-owner, the same exact comparison as /mine) sees only their own apps;
//   - anyone else sees nothing, and an app that is not theirs is answered exactly as an app that does not exist.
// No page names a visitor. Everything from a record is escaped (portal.ts `html`).
import { accessText, errorPage, html, owned, page, when } from "./portal.ts";
import type { Deploys, Index, IndexApp, Visitor, Visits, Who } from "./portal.ts";
import { refusedCounts } from "./refusals.ts";
import type { RefusalsView } from "./refusals.ts";
import type { Warning, WarningStage, WarningsView } from "./warnings.ts";

/** True when one of the visitor's groups is an admin group. An empty list of admin groups means nobody. */
export function isAdmin(who: Who, adminGroups: readonly string[]): boolean {
  return adminGroups.length > 0 && who.groups.some((group) => typeof group === "string" && adminGroups.includes(group));
}

/**
 * The apps the visitor may see on the security pages, and whether they are an admin. This is the only
 * place that decides: server.ts reads deploy and visit data for exactly these apps and no others.
 */
export function securityApps(index: Index, who: Who, adminGroups: readonly string[]): { admin: boolean; apps: IndexApp[] } {
  const admin = isAdmin(who, adminGroups);
  return { admin, apps: admin ? index.apps : owned(index.apps, who) };
}

/** The answer for an app the visitor may not see and for an app that does not exist: one page, byte for byte. */
export function securityNotFound({ who, domain, local }: { who: Visitor; domain: string; local?: string }): string {
  return errorPage({ who, title: "Not found", message: "There is no such page here.", domain, local });
}

const REASONS = {
  refused: {
    cloud:
      "Envoy's refusals are in the access log's per-visitor records. Those records name every visitor, so the portal may not read them. It shows the count per app that the collector writes into the summary; until the collector's next image writes it, nothing is counted.",
    local: "A laptop installation runs no access-log collector, so no refusal is counted.",
  },
  dns: {
    cloud: "The DNS forwarder's log is in the cluster's logs. The portal has no access to them. An operator reads them with platform/egress/lookups.sh.",
    local: "A laptop installation runs no DNS forwarder, so no lookup is blocked or counted.",
  },
  warnings: {
    cloud:
      "The platform team has not switched on the portal's read access to the reaper's warnings, so the portal cannot show them. When it is switched on, they appear here within a minute.",
    local: "A laptop installation runs no reaper, so there are no warnings.",
  },
};
const NOT_AVAILABLE = "not available in this installation (see the note below)";
const NOT_INDEXED = "not in the app index yet (the publisher has not written it)";

/** The notes at the end of the page: always the DNS one, and the other two while their rows are not available. */
function notes(local: boolean, refusals: RefusalsView, warnings: WarningsView): string {
  const which = local ? "local" : "cloud";
  const items = [`<li><strong>Blocked DNS lookups:</strong> ${html(REASONS.dns[which])}</li>`];
  if (local || refusals.state !== "ok") items.unshift(`<li><strong>Refused requests:</strong> ${html(REASONS.refused[which])}</li>`);
  if (local || warnings.state === "no-grant") items.splice(1, 0, `<li><strong>Reaper warnings:</strong> ${html(REASONS.warnings[which])}</li>`);
  return `<h2>What these pages cannot show, and why</h2><ul>${items.join("")}</ul>`;
}

const own = <T>(record: Record<string, T>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

function tierText(app: IndexApp): string {
  if (app.tier === undefined) return `<span class="note">${html(NOT_INDEXED)}</span>`;
  return app.tier === 0 ? "0: internal, non-sensitive data" : "1: holds a credential to an internal system";
}

function outboundText(app: IndexApp): string {
  if (app.tier === undefined) return `<span class="note">${html(NOT_INDEXED)}</span>`;
  if (app.tier === 0)
    return "any public HTTPS host (the baseline); the platform blocks other apps, private ranges, the metadata server and, where its DNS forwarder is on, known tunnel names";
  const hosts = app.egressHosts ?? [];
  return hosts.length ? `only these hosts, on port 443: ${hosts.map((h) => `<code>${html(h)}</code>`).join(", ")}` : "no outbound host is listed";
}

function sleepText(app: IndexApp, now: number): string {
  if (app.kind !== "web") return "not applicable (a worker has no route)";
  return app.asleepSince ? `asleep since ${when(app.asleepSince, now)} (a visit since may have woken it)` : "no sleep record";
}

function deployText(deploys: Deploys | undefined, now: number): string {
  if (!deploys) return `<span class="note">unavailable</span>`;
  if (!deploys.ok) return `<span class="note">unavailable: ${html(deploys.error)}</span>`;
  const newest = deploys.list[0];
  return newest ? `${when(newest.time, now)}, <code>sha256:${html(newest.digest)}…</code>` : "none in the deploy log";
}

function lastVisitOf(app: IndexApp, visits: Visits): string | undefined {
  return visits.ok ? own(visits.summary.lastVisit, app.name) : undefined;
}

function visitText(app: IndexApp, visits: Visits, now: number): string {
  if (app.kind !== "web") return "not visited (worker)";
  if (!visits.ok) return visits.noData ? `<span class="note">no visit data</span>` : `<span class="note">unavailable: ${html(visits.error)}</span>`;
  const last = lastVisitOf(app, visits);
  const fresh = now - Date.parse(visits.summary.readThrough) < 30 * 60_000;
  const age = fresh
    ? ""
    : ` <span class="note">(the visit log was last read ${when(visits.summary.readThrough, now)}; newer visits are not counted yet)</span>`;
  return `${last ? when(last, now) : "none recorded"}${age}`;
}

function refusedText(app: IndexApp, refusals: RefusalsView, visits: Visits, now: number): string {
  if (app.kind !== "web") return "not applicable (a worker has no route)";
  switch (refusals.state) {
    case "local":
      return NOT_AVAILABLE;
    case "unavailable":
      return `<span class="note">unavailable: ${html(refusals.error)}</span>`;
    case "not-counted":
      return `<span class="note">not counted yet: the collector's next image writes it</span>`;
    case "malformed":
      return `<span class="note">unavailable: the counts in the visit summary are not in the expected shape</span>`;
    case "ok": {
      const { today, week } = refusedCounts(refusals, app.name, now);
      const read = visits.ok ? `; the log was last read ${when(visits.summary.readThrough, now)}` : "";
      const since = refusals.since ? `counted since ${when(refusals.since, now)}` : "counted over a window of at most 14 days";
      return `today ${today}, last 7 days ${week} (Envoy's 401 and 403 answers on its route; ${since}${read})`;
    }
  }
}

const KIND: Record<WarningStage, string> = {
  sleep: "idle: it will be put to sleep",
  renewal: "worker: its renewal runs out",
  expired: "worker: its renewal ran out, it will be archived",
  delete: "final notice: it will be deleted",
};

/** A warning is superseded when the app was visited or deployed after the reaper wrote it. */
function superseded(w: Warning, app: IndexApp | undefined, visits: Visits, deploys: Deploys | undefined): boolean {
  const written = Date.parse(w.writtenAt);
  const visit = app && lastVisitOf(app, visits);
  const deploy = deploys?.ok ? deploys.list[0]?.time : null;
  return (visit ? Date.parse(visit) > written : false) || (deploy ? Date.parse(deploy) > written : false);
}

function warningItem(w: Warning, late: boolean, now: number): string {
  return (
    `<li>${html(KIND[w.stage])}${w.reason === "test" ? " (a test record)" : ""}; written ${when(w.writtenAt, now)}; takes effect ${when(w.effectiveOn, now)}` +
    `${late ? ` <span class="note">(superseded: the app was visited or deployed after this)</span>` : ""}` +
    `${w.text ? `<br>${html(w.text)}` : ` <span class="muted">(the record's own text is not shown)</span>`}</li>`
  );
}

function warningsText(app: IndexApp, view: WarningsView, visits: Visits, deploys: Deploys | undefined, now: number): string {
  switch (view.state) {
    case "local":
      return NOT_AVAILABLE;
    case "no-grant":
      return "not available in this installation (the platform team has not switched on the portal's read access to the warnings; see the note below)";
    case "ok": {
      const found = view.byApp.get(app.name);
      if (!found) return `<span class="note">unavailable</span>`;
      if (!found.ok) return `<span class="note">unavailable: ${html(found.error)}</span>`;
      if (!found.list.length) return "none";
      const late = found.list.map((w) => superseded(w, app, visits, deploys));
      const current = late.filter((x) => !x).length;
      return `${current} current<ul>${found.list.map((w, i) => warningItem(w, late[i], now)).join("")}</ul>`;
    }
  }
}

interface SecurityInput {
  who: Visitor;
  admin: boolean;
  /** Only the apps securityApps returned (or one of them). */
  apps: IndexApp[];
  deploys: Record<string, Deploys>;
  visits: Visits;
  refusals: RefusalsView;
  warnings: WarningsView;
  now?: number;
  domain: string;
  local?: string;
}

function appDetails(app: IndexApp, input: Pick<SecurityInput, "deploys" | "visits" | "refusals" | "warnings">, now: number): string {
  const deploys = own(input.deploys, app.name);
  return (
    `<dl>` +
    `<dt>Owner</dt><dd>${html(app.owner)}</dd>` +
    (app.coOwner ? `<dt>Co-owner</dt><dd>${html(app.coOwner)}</dd>` : "") +
    `<dt>Kind</dt><dd>${html(app.type)} ${html(app.kind)}</dd>` +
    `<dt>Data tier</dt><dd>${tierText(app)}</dd>` +
    `<dt>Who can open it</dt><dd>${accessText(app)}</dd>` +
    `<dt>Outbound</dt><dd>${outboundText(app)}</dd>` +
    `<dt>Sleep</dt><dd>${sleepText(app, now)}</dd>` +
    `<dt>Last deploy</dt><dd>${deployText(deploys, now)}</dd>` +
    `<dt>Last visit</dt><dd>${visitText(app, input.visits, now)}</dd>` +
    `<dt>Refused requests</dt><dd>${refusedText(app, input.refusals, input.visits, now)}</dd>` +
    `<dt>Blocked DNS lookups</dt><dd>${NOT_AVAILABLE}</dd>` +
    `<dt>Reaper warnings</dt><dd>${warningsText(app, input.warnings, input.visits, deploys, now)}</dd>` +
    `</dl>`
  );
}

const PRIVACY = "The pages show counts and times only. They never show who opened an app, who was refused, or who deployed.";

/** Warnings that belong to no app of the index (an archived app's final notice): admins only. */
function unmatchedText(view: WarningsView, now: number): string {
  if (view.state !== "ok" || view.unmatched.state === "not-wanted") return "";
  const heading = "<h2>Warnings for apps that are not in the app index</h2>";
  if (view.unmatched.state === "unavailable")
    return `${heading}<p class="note">unavailable: ${html(view.unmatched.error)}. The warnings of the apps above are not affected.</p>`;
  const { items, cut } = view.unmatched;
  if (!items.length && !cut) return "";
  const list = items
    .map(
      ({ name, result }) =>
        `<li><code>${html(name)}</code>: ${result.ok ? result.list.map((w) => warningItem(w, false, now)).join("") || "none" : `<span class="note">unavailable: ${html(result.error)}</span>`}</li>`,
    )
    .join("");
  return `${heading}<ul>${list}</ul>${cut ? `<p class="note">The list is cut: there are more such records than this page shows.</p>` : ""}`;
}

/** "/security": every app for an admin, the visitor's own apps for anyone else. */
export function securityPage(input: SecurityInput): string {
  const { who, admin, apps, now = Date.now(), domain, local } = input;
  const items = apps
    .map((a) => `<li><h2><a href="/security/${html(a.name)}">${html(a.name)}</a></h2><p>${html(a.description)}</p>` + appDetails(a, input, now) + `</li>`)
    .join("");
  const count = `${apps.length === 1 ? "1 app" : `${apps.length} apps`}`;
  const none = admin ? "There is no app on the platform." : "You own no app on the platform.";
  const body =
    `<p>${admin ? `You are an admin: ${count}, every app on the platform.` : `${count} where you are the owner or co-owner.`} ${html(PRIVACY)}</p>` +
    (apps.length ? `<ul class="apps">${items}</ul>` : `<p>${none}</p>`) +
    (admin ? unmatchedText(input.warnings, now) : "") +
    notes(local !== undefined, input.refusals, input.warnings);
  return page({ title: admin ? "Security: every app" : "Security: my apps", path: null, who, body, domain, local });
}

/** "/security/<app>": one app the visitor may see, with its five newest deploys. */
export function securityAppPage(input: Omit<SecurityInput, "admin"> & { apps: [IndexApp] }): string {
  const { who, apps, deploys, now = Date.now(), domain, local } = input;
  const [app] = apps;
  const list = own(deploys, app.name);
  const recent =
    list?.ok && list.list.length
      ? `<h2>Recent deploys</h2><ol>${list.list.map((d) => `<li>${when(d.time, now)}, <code>sha256:${html(d.digest)}…</code></li>`).join("")}</ol>`
      : "";
  const body =
    `<p>${html(app.description)}</p>` +
    appDetails(app, input, now) +
    recent +
    `<p>${html(PRIVACY)}</p>` +
    notes(local !== undefined, input.refusals, input.warnings) +
    `<p><a href="/security">All apps you may see here</a></p>`;
  return page({ title: `Security: ${app.name}`, path: null, who, body, domain, local });
}
