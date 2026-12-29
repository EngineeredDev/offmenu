// The portal: app #0, deployed through the platform.
//
//   GET /         apps I can open        GET /whoami    who the platform sees
//   GET /mine     apps I own             GET /healthz   "ok" (no data needed)
//   GET /security            tier, access, outbound, owner, sleep, last deploy and visit, refused requests (counts) and reaper warnings
//                            (admins: every app; others: their own)
//   GET /security/<app>      the same for one app, or the answer for an app that does not exist
//   GET /catalog  the recipes            GET /catalog/<recipe>  one recipe: the command and the link
//
// Node 26, no dependencies. Listens on PORT (default 8080). Server-rendered HTML, no script.
// The installation (domain, buckets) is the platform configuration the loader finds: the image
// carries it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { loadConfig } from "../config/load.ts";
import type { PlatformConfig } from "../config/load.ts";
import { siteUrl } from "../generator/records.ts";
import { catalogPage, checkCatalog, recipePage } from "./catalog.ts";
import type { Catalog } from "../recipes/catalog.ts";
import { settings, sources } from "./data.ts";
import type { Sources } from "./data.ts";
import { appsPage, checkIndex, checkSummary, deploysOf, errorPage, minePage, owned, STYLE, visitor, whoamiPage } from "./portal.ts";
import type { Deploys, Index, Visits } from "./portal.ts";
import { checkRefusals } from "./refusals.ts";
import type { RefusalsView } from "./refusals.ts";
import { securityApps, securityAppPage, securityNotFound, securityPage } from "./security.ts";
import { readWarnings, warningsSource } from "./warnings.ts";
import type { WarningsSource } from "./warnings.ts";

// No script at all; the one inline style is allowed by its hash.
const CSP = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
// The recipe page has a GET form that sends the visitor's choices back to the same page: the one place form-action is 'self'.
const FORM_CSP = CSP.replace("form-action 'none'", "form-action 'self'");
/** The recipes in the image (recipes/catalog.json), where the Dockerfile puts them: next to portal/. */
export const CATALOG_FILE = new URL("../recipes/catalog.json", import.meta.url);
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": CSP,
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

const reason = (error: { message?: unknown } | null | undefined) => String(error?.message ?? error).slice(0, 200);

/** What handler() and start() can be given instead of the real sources, clock and log. */
export interface HandlerOptions {
  /** The installation: leaving it out is the platform configuration the loader finds. */
  config?: PlatformConfig;
  /** The recipes: leaving it out is recipes/catalog.json, read once. */
  catalog?: Catalog;
  data?: Sources;
  /** The reaper's warning records for the security pages: leaving it out is warnings/ of the manifests bucket, and none on a laptop (null). */
  warnings?: WarningsSource | null;
  now?: () => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

/** The request handler, with its data sources injected (tests pass fakes). */
export function handler({
  config = loadConfig(),
  catalog = checkCatalog(JSON.parse(readFileSync(CATALOG_FILE, "utf8"))),
  data = sources(settings(config)),
  warnings = config.profile === "local" ? null : warningsSource(settings(config)),
  now = Date.now,
  log = (event, fields) => console.log(JSON.stringify({ event, ...fields })),
}: HandlerOptions = {}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const domain = config.domain;
  const isLocal = config.profile === "local";
  const wording: { local?: string } = isLocal ? { local: siteUrl(config, `<name>.${domain}`, "") } : {};
  // The groups whose members see every app on the security pages. Absent or empty: nobody.
  const adminGroups: string[] = Array.isArray(config.admins?.groups) ? config.admins.groups.filter((g) => typeof g === "string") : [];
  const loadIndex = async () => checkIndex(await data.index(), domain, (app) => siteUrl(config, `${app}.${domain}`));
  return async (req, res) => {
    const send = (status: number, body: string, extra: Record<string, string> = {}) => {
      res.writeHead(status, { ...HEADERS, ...extra });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    const path = new URL(req.url ?? "/", "http://portal").pathname;
    if (path === "/healthz") return send(200, "ok\n", { "content-type": "text/plain; charset=utf-8" });
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(405, errorPage({ title: "Not allowed", message: "The portal only shows pages; it changes nothing.", domain, ...wording }), {
        allow: "GET, HEAD",
      });
    }
    const recipe = /^\/catalog\/([^/]+)$/.exec(path)?.[1];
    const securityApp = /^\/security\/([^/]+)$/.exec(path)?.[1];
    if (
      !["/", "/mine", "/whoami", "/catalog", "/security"].includes(path) &&
      securityApp === undefined &&
      !(recipe !== undefined && /^[a-z][a-z0-9-]{0,29}$/.test(recipe))
    )
      return send(404, errorPage({ title: "Not found", message: "There is no such page here.", domain, ...wording }));

    // Identity: X-User and X-User-Groups only, as Envoy set them. Anything else is ignored.
    const who = visitor(req.headersDistinct);
    if (who.error) {
      log("no-identity", { path, why: who.error });
      return send(
        401,
        errorPage({
          title: "Who are you?",
          message: isLocal
            ? `The portal could not tell who you are, so it shows nothing. Choose a user at ${siteUrl(config, domain, "/.offmenu/identity")}, then open ${siteUrl(config, `portal.${domain}`)}.`
            : `The portal could not tell who you are, so it shows nothing. Open it at https://portal.${domain} through the Twingate Client.`,
          domain,
          ...wording,
        }),
      );
    }
    if (path === "/whoami") return send(200, whoamiPage({ who, domain, ...wording }));
    if (path === "/catalog") return send(200, catalogPage({ who, catalog, config, local: wording.local }));
    if (recipe !== undefined) {
      const entry = catalog.recipes.find((r) => r.name === recipe);
      if (!entry) return send(404, errorPage({ who, title: "No such recipe", message: "The catalog has no recipe with that name.", domain, ...wording }));
      // Only to say "name taken": a failure shows the page without the answer, not an error.
      let taken: Set<string> | null = null;
      try {
        taken = new Set((await loadIndex()).apps.map((a) => a.name));
      } catch (error) {
        log("index-unavailable", { path: "/catalog", why: reason(error) });
      }
      const query = new URL(req.url ?? "/", "http://portal").searchParams;
      return send(200, recipePage({ who, entry, query, config, taken, local: wording.local }), { "content-security-policy": FORM_CSP });
    }

    let index: Index;
    try {
      index = await loadIndex();
    } catch (error) {
      log("index-unavailable", { path, why: reason(error) });
      return send(
        503,
        errorPage({
          who,
          title: "The app list is unavailable",
          message: `The portal cannot read the app list right now (${reason(error)}), so it shows no apps rather than an old or wrong list. Try again in a minute.`,
          domain,
          ...wording,
        }),
        { "retry-after": "30" },
      );
    }
    if (path === "/") return send(200, appsPage({ who, index, now: now(), domain, ...wording }));

    // /security and /security/<app>: deploy, visit, refusal and warning data is read only for the apps securityApps allows (an admin: all;
    // anyone else: their own). The warnings folder is listed only for an admin's list page.
    if (path === "/security" || securityApp !== undefined) {
      const { admin, apps } = securityApps(index, who, adminGroups);
      const shown = securityApp === undefined ? apps : apps.filter((a) => a.name === securityApp);
      // An app that is not the visitor's gets the answer of an app that does not exist: the same status and the same page.
      if (securityApp !== undefined && shown.length !== 1) return send(404, securityNotFound({ who, domain, ...wording }));
      const { deploys, visits, refusals } = await securityData(data, shown, now());
      const found = await readWarnings({
        source: warnings,
        shown: shown.map((a) => a.name),
        indexNames: new Set(index.apps.map((a) => a.name)),
        wantUnmatched: admin && securityApp === undefined,
      });
      if (securityApp !== undefined)
        return send(200, securityAppPage({ who, apps: [shown[0]], deploys, visits, refusals, warnings: found, now: now(), domain, ...wording }));
      return send(200, securityPage({ who, admin, apps: shown, deploys, visits, refusals, warnings: found, now: now(), domain, ...wording }));
    }

    // /mine: deploys and visits are read only for the visitor's own apps.
    const mine = owned(index.apps, who);
    const deploys: Record<string, Deploys> = {};
    await Promise.all(
      mine.map(async (a) => {
        try {
          deploys[a.name] = { ok: true, list: deploysOf(a.name, await data.deploys(a.name)) };
        } catch (error) {
          deploys[a.name] = { ok: false, error: reason(error) };
        }
      }),
    );
    let visits: Visits = { ok: true, summary: { readThrough: new Date(now()).toISOString(), lastVisit: {} } };
    if (mine.length) {
      try {
        const summary = await data.summary();
        visits = summary === null ? { ok: false, error: "no visit data", noData: true } : { ok: true, summary: checkSummary(summary) };
      } catch (error) {
        visits = { ok: false, error: reason(error) };
      }
    }
    return send(200, minePage({ who, index, deploys, visits, now: now(), domain, ...wording }));
  };
}

const SECURITY_READS_AT_ONCE = 8;

/** The deploy listing of each of `apps`, the visit summary and the refusal counts in it, for the security pages. A failure is shown on the page, never thrown. */
async function securityData(
  data: Sources,
  apps: { name: string }[],
  at: number,
): Promise<{ deploys: Record<string, Deploys>; visits: Visits; refusals: RefusalsView }> {
  const deploys: Record<string, Deploys> = {};
  for (let i = 0; i < apps.length; i += SECURITY_READS_AT_ONCE) {
    await Promise.all(
      apps.slice(i, i + SECURITY_READS_AT_ONCE).map(async (a) => {
        try {
          deploys[a.name] = { ok: true, list: deploysOf(a.name, await data.deploys(a.name)) };
        } catch (error) {
          deploys[a.name] = { ok: false, error: reason(error) };
        }
      }),
    );
  }
  let visits: Visits = { ok: true, summary: { readThrough: new Date(at).toISOString(), lastVisit: {} } };
  let refusals: RefusalsView = { state: "not-counted" };
  if (apps.length) {
    try {
      const summary = await data.summary();
      if (summary === null) {
        visits = { ok: false, error: "no visit data", noData: true };
        refusals = { state: "local" };
      } else {
        visits = { ok: true, summary: checkSummary(summary) };
        refusals = checkRefusals(summary);
      }
    } catch (error) {
      visits = { ok: false, error: reason(error) };
      refusals = { state: "unavailable", error: reason(error) };
    }
  }
  return { deploys, visits, refusals };
}

/** `host` is for tests, which bind 127.0.0.1 so a server of another process on the same port number cannot answer; the default is every address. */
export function start({ port = Number(process.env.PORT ?? 8080), host, ...options }: HandlerOptions & { port?: number; host?: string } = {}): Promise<Server> {
  const config = options.config ?? loadConfig();
  const handle = handler({ ...options, config });
  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.log(JSON.stringify({ event: "error", why: reason(error) }));
      if (!res.headersSent) res.writeHead(500, HEADERS);
      res.end(
        errorPage({
          title: "Something went wrong",
          message: "The portal hit an error and shows nothing.",
          domain: config.domain,
          ...(config.profile === "local" ? { local: siteUrl(config, `<name>.${config.domain}`, "") } : {}),
        }),
      );
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  return new Promise((resolve) => (host === undefined ? server.listen(port, () => resolve(server)) : server.listen(port, host, () => resolve(server))));
}

if (process.argv[1]?.endsWith("/server.ts")) {
  const server = await start();
  console.log(JSON.stringify({ event: "listening", port: (server.address() as AddressInfo).port }));
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => server.close(() => process.exit(0)));
}
