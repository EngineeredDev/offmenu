// Run: mise exec -- npx vitest run portal/security.test.ts
// The security pages on fixture data. Who sees which app, that an app that is not
// the visitor's is answered exactly as an app that does not exist, that no visitor is named, that the admin
// check fails closed, that text from a record is escaped, and that nothing here writes or reads more than the
// portal may read today. Fixtures use example names only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { test, onTestFinished } from "vitest";
import { fileURLToPath } from "node:url";

import { inventoryHits, OUTPUT_ROWS } from "../config/assumptions.ts";
import { loadConfig } from "../config/load.ts";
import { LOCAL_TEMPLATE } from "../generator/testdata/local/outputs.ts";
import type { ListItem, Sources } from "./data.ts";
import { checkIndex } from "./portal.ts";
import { isAdmin, securityApps } from "./security.ts";
import { start } from "./server.ts";
import { acmePortalFixtures } from "./testdata/acme.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../generator/platform.json") });
const CONFIG = { ...TODAY, admins: { groups: ["offmenu-admins"] } };
const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const b64 = (groups: unknown) => Buffer.from(JSON.stringify(groups)).toString("base64");

const web = (name: string, owner: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `The ${name} app.`,
  owner,
  coOwner: null,
  type: "container",
  kind: "web",
  url: `https://${name}.offmenu.int/`,
  access: { everyone: true, groups: [], users: [] },
  asleepSince: null,
  tier: 0,
  egressHosts: [],
  ...extra,
});

const INDEX = {
  v: 1,
  apps: [
    web("alpha", "alice@example.com"),
    web("bravo", "alice@example.com", {
      coOwner: "carol@example.com",
      tier: 1,
      egressHosts: ["api.example.com", "files.example.com"],
      access: { everyone: false, groups: ["team-a"], users: [] },
    }),
    web("secret-ops", "bob@example.com", {
      tier: 1,
      egressHosts: ["internal.example.com"],
      access: { everyone: false, groups: [], users: ["listed-visitor@example.com"] },
      asleepSince: "2026-11-20T08:00:00.000Z",
    }),
    // An index written before the publisher added tier and egressHosts.
    { ...web("legacy", "bob@example.com"), tier: undefined, egressHosts: undefined },
    { ...web("worker-x", "carol@example.com"), kind: "worker", url: null, access: null },
    web("hostile", "dana@example.com", { description: '<script>alert(1)</script> & "quotes" <img src=x onerror=alert(2)>' }),
  ],
};
const NAMES = INDEX.apps.map((a) => a.name);
// The summary also holds fields the portal must never show (a made-up visitor and a pod name).
const SUMMARY = {
  v: 1,
  readThrough: "2026-12-03T11:55:00.000Z",
  lastVisit: { alpha: "2026-12-03T09:30:00.000Z", bravo: "2026-12-01T10:00:00.000Z", "secret-ops": "2026-11-19T10:00:00.000Z" },
  lastUser: "spy@example.com",
  cursors: { "pod-uid": { pod: "envoy-offmenu-x" } },
};
// The listing items also carry a deployer: the real storage list returns only name and creation time, and no page may show a deployer.
const deployList = (app: string): ListItem[] =>
  [
    { name: `${app}/20261201T100000Z-aaaaaaaaaaaa.json`, timeCreated: "2026-12-01T10:00:01.000Z", deployer: "deployer@example.com" },
    { name: `${app}/20261202T100000Z-bbbbbbbbbbbb.json`, timeCreated: "2026-12-02T10:00:01.000Z", deployer: "deployer@example.com" },
  ] as unknown as ListItem[];

const ADMIN = { "x-user": "root@example.com", "x-user-groups": b64(["offmenu-admins", "team-z"]) };
const ALICE = { "x-user": "alice@example.com", "x-user-groups": b64(["team-a"]) };
const BOB = { "x-user": "bob@example.com", "x-user-groups": b64(["team-b"]) };
const CAROL = { "x-user": "carol@example.com", "x-user-groups": b64(["team-a"]) };
const ERIN = { "x-user": "erin@example.com", "x-user-groups": b64(["team-e"]) };

async function portal({
  config = CONFIG,
  index = async (): Promise<unknown> => structuredClone(INDEX),
  summary = async (): Promise<unknown> => structuredClone(SUMMARY),
  deploys = async (app: string) => deployList(app),
}: { config?: typeof CONFIG; index?: () => Promise<unknown>; summary?: () => Promise<unknown>; deploys?: Sources["deploys"] } = {}) {
  // No warning records: the reaper's warnings are tested in security-data.test.ts.
  const warnings = { names: async () => ({ names: [] as string[], cut: false }), record: async (): Promise<unknown> => ({}) };
  const calls: string[] = [];
  const data: Sources = {
    index: async () => (calls.push("index"), index()),
    summary: async () => (calls.push("summary"), summary()),
    deploys: async (app) => (calls.push(`deploys:${app}`), deploys(app)),
  };
  const server = await start({
    port: 0,
    host: "127.0.0.1",
    config,
    data,
    warnings: config.profile === "local" ? null : warnings,
    now: () => NOW,
    log: () => {},
  });
  onTestFinished((() => server.close()) as () => void);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
    const res = await fetch(`${base}${path}`, { headers, ...init });
    const sent = Object.fromEntries([...res.headers].filter(([k]) => k !== "date"));
    return { status: res.status, headers: sent, body: await res.text() };
  };
  return { get, calls, base };
}

const listed = (body: string) => [...body.matchAll(/<h2><a href="\/security\/([a-z0-9-]+)">/g)].map((m) => m[1]);

// ---- who sees what ----------------------------------------------------------------------------

test("an admin sees every app, with the fields of the task, and the data of every app is read", async () => {
  const { get, calls } = await portal();
  const res = await get("/security", ADMIN);
  assert.equal(res.status, 200);
  assert.deepEqual(listed(res.body), [...NAMES].sort());
  assert.match(res.body, /You are an admin: 6 apps, every app on the platform\./);
  assert.match(res.body, /<title>Security: every app · offmenu<\/title>/);
  assert.deepEqual(calls.filter((c) => c.startsWith("deploys:")).sort(), NAMES.map((n) => `deploys:${n}`).sort());
  // bravo: tier 1, its two outbound hosts, its group, both owners, its newest deploy and its last visit.
  const bravo = res.body.split("<li><h2>").find((s) => s.includes('href="/security/bravo"'))!;
  assert.match(bravo, /<dt>Data tier<\/dt><dd>1: holds a credential/);
  assert.match(bravo, /only these hosts, on port 443: <code>api\.example\.com<\/code>, <code>files\.example\.com<\/code>/);
  assert.match(bravo, /<dt>Owner<\/dt><dd>alice@example\.com<\/dd><dt>Co-owner<\/dt><dd>carol@example\.com<\/dd>/);
  assert.match(bravo, /groups <code>team-a<\/code>/);
  assert.match(
    bravo,
    /<dt>Last deploy<\/dt><dd><time datetime="2026-12-02T10:00:01\.000Z">2026-12-02 10:00 UTC<\/time> \(1 day ago\), <code>sha256:bbbbbbbbbbbb…<\/code>/,
  );
  assert.match(bravo, /<dt>Last visit<\/dt><dd><time datetime="2026-12-01T10:00:00\.000Z">/);
  // secret-ops: asleep, and its one listed visitor is a count, never an address.
  const ops = res.body.split("<li><h2>").find((s) => s.includes('href="/security/secret-ops"'))!;
  assert.match(ops, /asleep since <time datetime="2026-11-20T08:00:00\.000Z">/);
  assert.match(ops, /1 person by address/);
  // alpha: tier 0 says the baseline; the worker has no sleep state and no visit.
  assert.match(res.body, /<dt>Data tier<\/dt><dd>0: internal, non-sensitive data/);
  assert.match(res.body, /any public HTTPS host \(the baseline\)/);
  assert.match(res.body, /not applicable \(a worker has no route\)/);
  assert.match(res.body, /not visited \(worker\)/);
});

test("an owner sees only their own apps, and only those apps' data is read; a co-owner sees the app too", async () => {
  const a = await portal();
  const alice = await a.get("/security", ALICE);
  assert.equal(alice.status, 200);
  assert.deepEqual(listed(alice.body), ["alpha", "bravo"]);
  assert.match(alice.body, /<title>Security: my apps · offmenu<\/title>/);
  assert.match(alice.body, /2 apps where you are the owner or co-owner\./);
  assert.deepEqual(a.calls.filter((c) => c.startsWith("deploys:")).sort(), ["deploys:alpha", "deploys:bravo"]);
  for (const other of ["secret-ops", "legacy", "worker-x", "hostile", "internal.example.com", "bob@example.com", "dana@example.com", "root@example.com"]) {
    assert.ok(!alice.body.includes(other), `alice's page shows nothing of ${other}`);
  }
  const b = await portal();
  const carol = await b.get("/security", CAROL);
  assert.deepEqual(listed(carol.body), ["bravo", "worker-x"]);
  assert.deepEqual(b.calls.filter((c) => c.startsWith("deploys:")).sort(), ["deploys:bravo", "deploys:worker-x"]);
  const one = await b.get("/security/bravo", CAROL);
  assert.equal(one.status, 200);
  assert.match(one.body, /<h2>Recent deploys<\/h2><ol><li>[\s\S]*bbbbbbbbbbbb[\s\S]*aaaaaaaaaaaa/);
  // Someone who owns nothing: no app, and no data read but the index.
  const c = await portal();
  const erin = await c.get("/security", ERIN);
  assert.match(erin.body, /You own no app on the platform\./);
  assert.deepEqual(listed(erin.body), []);
  assert.deepEqual(c.calls, ["index"]);
});

test("a visitor who is not the owner cannot see another owner's app by list, by direct address or by any other path, and is answered as for an app that does not exist", async () => {
  const { get, calls } = await portal();
  const hidden = "secret-ops";
  // By direct address: the same status, headers and page as an app that does not exist.
  const direct = await get(`/security/${hidden}`, ERIN);
  const missing = await get("/security/no-such-app", ERIN);
  assert.equal(direct.status, 404);
  assert.deepEqual(direct, missing);
  assert.ok(!direct.body.includes(hidden) && !direct.body.includes("no-such-app"), "the page echoes no name");
  // An owner of other apps gets the same for it, and so does an admin for an app that does not exist.
  assert.deepEqual(await get(`/security/${hidden}`, ALICE), await get("/security/no-such-app", ALICE));
  assert.equal((await get("/security/no-such-app", ADMIN)).status, 404);
  // A name that is not even an app name is the same answer.
  for (const odd of ["/security/Secret-Ops", "/security/secret-ops%20", "/security/%73ecret-ops", "/security/..%2Fmine"]) {
    assert.deepEqual(await get(odd, ERIN), missing, odd);
  }
  // Nothing about the hidden app was read for them.
  assert.ok(!calls.includes(`deploys:${hidden}`));
  // By every page and path the portal has, the hidden app is not named for a visitor who may neither own nor open it.
  const paths = [
    "/",
    "/mine",
    "/whoami",
    "/catalog",
    "/catalog/headers",
    "/security",
    "/security.json",
    "/security/",
    "/api/security",
    `/security/${hidden}/deploys`,
    `/security/${hidden}.json`,
    "/healthz",
  ];
  for (const path of paths) {
    const res = await get(path, ERIN);
    for (const secret of [hidden, "internal.example.com", "bob@example.com", "listed-visitor@example.com"])
      assert.ok(!res.body.includes(secret), `${path} shows ${secret}`);
  }
  assert.ok(!calls.includes(`deploys:${hidden}`));
  // HEAD gives the same status and no page.
  assert.equal((await get(`/security/${hidden}`, ERIN, { method: "HEAD" })).status, 404);
});

test("for every visitor who may not see it, an app that is not theirs and an app that does not exist have one status", async () => {
  const { get } = await portal();
  const statuses = new Set<number>();
  for (const who of [ERIN, ALICE, CAROL]) {
    statuses.add((await get("/security/secret-ops", who)).status);
    statuses.add((await get("/security/zzz", who)).status);
  }
  assert.deepEqual([...statuses], [404]);
});

test("the admin check fails closed: no group, an empty or malformed groups header, and an empty admins.groups all mean not admin", async () => {
  const group = "offmenu-admins";
  const cases: [string, Record<string, string>][] = [
    ["no groups header", { "x-user": "erin@example.com" }],
    ["an empty list", { "x-user": "erin@example.com", "x-user-groups": b64([]) }],
    ["an empty header", { "x-user": "erin@example.com", "x-user-groups": "" }],
    ["not base64", { "x-user": "erin@example.com", "x-user-groups": group }],
    ["base64 of text, not JSON", { "x-user": "erin@example.com", "x-user-groups": Buffer.from(group).toString("base64") }],
    ["JSON that is not a list", { "x-user": "erin@example.com", "x-user-groups": b64({ groups: [group] }) }],
    ["a list with a number", { "x-user": "erin@example.com", "x-user-groups": b64([group, 1]) }],
    ["a list with a bad name", { "x-user": "erin@example.com", "x-user-groups": b64([group, "<b>"]) }],
    ["a group name that differs in case", { "x-user": "erin@example.com", "x-user-groups": b64(["Offmenu-Admins"]) }],
    ["a group name with a space added", { "x-user": "erin@example.com", "x-user-groups": b64([`${group} `]) }],
    ["a longer name that contains the group", { "x-user": "erin@example.com", "x-user-groups": b64([`${group}-not`]) }],
  ];
  for (const [what, headers] of cases) {
    const { get } = await portal();
    const res = await get("/security", headers);
    assert.equal(res.status, 200, what);
    assert.deepEqual(listed(res.body), [], what);
    assert.match(res.body, /You own no app on the platform\./, what);
  }
  // The right group but an empty admins.groups, and a configuration with no admins key at all: nobody is an admin.
  for (const config of [{ ...TODAY, admins: { groups: [] } }, TODAY] as (typeof CONFIG)[]) {
    const { get } = await portal({ config });
    const res = await get("/security", ADMIN);
    assert.deepEqual(listed(res.body), [], "no admin groups");
    assert.match(res.body, /You own no app on the platform\./);
    assert.equal((await get("/security/alpha", ADMIN)).status, 404);
  }
  // isAdmin on its own.
  assert.equal(isAdmin({ username: "x@example.com", groups: [group] }, []), false);
  assert.equal(isAdmin({ username: "x@example.com", groups: [] }, [group]), false);
  assert.equal(isAdmin({ username: "x@example.com", groups: [group] }, [group]), true);
  // An owner who is in no admin group keeps their own apps and gains no other.
  const checked = checkIndex(INDEX, "offmenu.int");
  assert.deepEqual(
    securityApps(checked, { username: "alice@example.com", groups: [] }, [group]).apps.map((a) => a.name),
    ["alpha", "bravo"],
  );
  assert.deepEqual(securityApps(checked, { username: "ALICE@example.com", groups: [] }, [group]).apps, [], "the owner is compared exactly");
});

test("a visitor's own copy of an identity header cannot make an admin: the portal reads only X-User and X-User-Groups, one value each, and nothing else", async () => {
  const { get, calls, base } = await portal();
  // Lookalike headers, the query string and a cookie carry no identity.
  const res = await get("/security?groups=offmenu-admins&user=root@example.com", {
    ...ERIN,
    "x-forwarded-groups": b64(["offmenu-admins"]),
    "x-user-group": b64(["offmenu-admins"]),
    "x-groups": b64(["offmenu-admins"]),
    "x-admin": "true",
    "x-forwarded-user": "root@example.com",
    cookie: "groups=offmenu-admins",
  });
  assert.deepEqual(listed(res.body), []);
  assert.equal((await get("/security/alpha?admin=1", { ...ERIN, "x-forwarded-groups": b64(["offmenu-admins"]) })).status, 404);
  assert.equal(
    (await get("/security", { x_user_groups: b64(["offmenu-admins"]), "x-user": "erin@example.com" })).body.includes("every app on the platform"),
    false,
  );
  // X-User-Groups twice (a client copy that slipped past Envoy beside Envoy's): refused, not merged.
  const port = new URL(base).port;
  const twice = await new Promise<number>((resolve, reject) => {
    const socket = connect(Number(port), "127.0.0.1", () =>
      socket.end(
        `GET /security HTTP/1.1\r\nHost: portal.offmenu.int\r\nX-User: erin@example.com\r\nX-User-Groups: ${b64(["offmenu-admins"])}\r\nX-User-Groups: ${b64(["team-e"])}\r\nConnection: close\r\n\r\n`,
      ),
    );
    let text = "";
    socket.on("data", (c) => (text += c));
    socket.on("end", () => resolve(Number(text.split(" ")[1])));
    socket.on("error", reject);
  });
  assert.equal(twice, 401);
  // No identity at all: 401, and nothing is read.
  const before = calls.length;
  assert.equal((await get("/security")).status, 401);
  assert.equal((await get("/security/alpha")).status, 401);
  assert.equal((await get("/security", { "x-user-groups": b64(["offmenu-admins"]) })).status, 401);
  assert.equal(calls.length - before, 0);
});

// ---- counts and times only (D6) ---------------------------------------------------------------

test("no page names a visitor: not a listed user, a last visitor, a deployer or a pod; a visitor's own name is only in the footer", async () => {
  const { get } = await portal();
  const pages = [await get("/security", ADMIN), await get("/security", ALICE), await get("/security", CAROL)];
  for (const name of NAMES) pages.push(await get(`/security/${name}`, ADMIN));
  for (const page of pages) {
    for (const forbidden of ["listed-visitor@example.com", "spy@example.com", "envoy-offmenu-x", "pod-uid", "deployer", "deployer@example.com"]) {
      assert.ok(!page.body.includes(forbidden), `a page shows ${forbidden}`);
    }
  }
  assert.match(pages[0].body, /1 person by address/);
  const erin = await get("/security", ERIN);
  assert.equal(erin.body.split("erin@example.com").length, 2, "her own address appears once, in the footer");
  for (const body of [erin.body, pages[1].body]) assert.match(body, /never show who opened an app, who was refused, or who deployed/);
  // The page's code reads no field of the summary but readThrough and lastVisit: it takes checkSummary's result.
  const source = readFileSync(here("security.ts"), "utf8");
  assert.ok(!/lastUser|cursors|\.users\b/.test(source));
});

test("what the portal cannot read is said to be not available, with the reason, on the list and on each app", async () => {
  const { get } = await portal();
  const list = (await get("/security", ADMIN)).body;
  // The DNS lookups are never available. The refusal counts need the collector's next image (this summary has none), and the warnings need the grant (the fake source lists nothing).
  assert.equal(list.match(/<dt>Blocked DNS lookups<\/dt><dd>not available in this installation/g)!.length, 6);
  assert.match(list, /Blocked DNS lookups:<\/strong> The DNS forwarder&#39;s log is in the cluster&#39;s logs/);
  assert.match(list, /Refused requests:<\/strong> Envoy&#39;s refusals are in the access log&#39;s per-visitor records/);
  assert.equal(
    list.match(/<dt>Refused requests<\/dt><dd><span class="note">not counted yet: the collector's next image writes it/g)!.length,
    5,
    "the worker has no route",
  );
  const one = (await get("/security/alpha", ADMIN)).body;
  assert.match(one, /<dt>Blocked DNS lookups<\/dt><dd>not available in this installation/);
  // A figure is never invented: no count of refused requests or lookups is shown.
  assert.ok(!/\d+ (refused|blocked)/i.test(list));
});

test("an app in an index written before tier and egressHosts existed says so, and an old summary is said to be old", async () => {
  const { get } = await portal({ summary: async () => ({ ...SUMMARY, readThrough: "2026-12-03T09:00:00.000Z" }) });
  const body = (await get("/security", BOB)).body;
  assert.deepEqual(listed(body), ["legacy", "secret-ops"]);
  const legacy = body.split("<li><h2>").find((s) => s.includes('href="/security/legacy"'))!;
  assert.match(legacy, /<dt>Data tier<\/dt><dd><span class="note">not in the app index yet/);
  assert.match(legacy, /<dt>Outbound<\/dt><dd><span class="note">not in the app index yet/);
  assert.match(body, /the visit log was last read/);
});

// ---- text from records is data ------------------------------------------------------------------

test("hostile text from a record is escaped on every security page", async () => {
  const evil = "<img src=x onerror=alert(3)>\"'&";
  const { get } = await portal({
    deploys: async () => {
      throw new Error(`list failed ${evil}`);
    },
    summary: async () => {
      throw new Error(`summary failed ${evil}`);
    },
  });
  for (const path of ["/security", "/security/hostile"]) {
    const res = await get(path, ADMIN);
    assert.equal(res.status, 200);
    for (const raw of ["<script>alert(1)", "<img src=x", "onerror=alert(2)>", evil]) assert.ok(!res.body.includes(raw), `${path} holds ${raw}`);
    assert.match(res.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;quotes&quot; &lt;img src=x onerror=alert\(2\)&gt;/);
    assert.match(res.body, /unavailable: list failed &lt;img src=x onerror=alert\(3\)&gt;&quot;&#39;&amp;/);
    assert.match(res.body, /unavailable: summary failed &lt;img/);
  }
  // Every link and heading on the page is built from a checked name; a hostile value in the index is refused whole.
  const bad = (edit: (a: Record<string, unknown>) => void) => {
    const copy = structuredClone(INDEX) as { apps: Record<string, unknown>[] };
    edit(copy.apps[0]);
    return () => checkIndex(copy, "offmenu.int");
  };
  assert.throws(
    bad((a) => (a.egressHosts = ['evil.example.com"><script>'])),
    /alpha\.egressHosts/,
  );
  assert.throws(
    bad((a) => (a.egressHosts = ["UPPER.example.com"])),
    /alpha\.egressHosts/,
  );
  assert.throws(
    bad((a) => (a.egressHosts = Array(21).fill("a.example.com"))),
    /alpha\.egressHosts/,
  );
  assert.throws(
    bad((a) => (a.egressHosts = "api.example.com")),
    /alpha\.egressHosts/,
  );
  assert.throws(
    bad((a) => (a.tier = 2)),
    /alpha\.tier/,
  );
  assert.throws(
    bad((a) => (a.tier = "1")),
    /alpha\.tier/,
  );
  assert.throws(
    bad((a) => (a.name = "<b>")),
    /name/,
  );
  // The security headers of the other pages are on these pages too.
  const res = await get("/security", ADMIN);
  assert.match(res.headers["content-security-policy"], /default-src 'none'.*form-action 'none'; frame-ancestors 'none'/);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["x-frame-options"], "DENY");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["referrer-policy"], "no-referrer");
});

// ---- read-only, nothing wider ----------------------------------------------------------------

test("the pages change nothing and read only the three sources the portal already reads", async () => {
  const { get, calls } = await portal();
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await get("/security", ADMIN, { method, body: "x=1" });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, "GET, HEAD");
    assert.equal((await get("/security/alpha", ADMIN, { method })).status, 405);
  }
  assert.deepEqual(calls, [], "a refused method reads nothing");
  await get("/security", ADMIN);
  await get("/security/alpha", ADMIN);
  assert.ok(
    calls.every((c) => c === "index" || c === "summary" || /^deploys:[a-z-]+$/.test(c)),
    calls.join(" "),
  );
  const source = readFileSync(here("security.ts"), "utf8");
  assert.ok(!/\bfetch\(|node:https?\b|node:net\b|node:tls|node:dns|node:fs|node:child_process|process\.env/.test(source.replace(/import type[^\n]*\n/g, "")));
  assert.deepEqual([...source.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]).sort(), [
    "./portal.ts",
    "./portal.ts",
    "./refusals.ts",
    "./refusals.ts",
    "./warnings.ts",
  ]);
});

test("the index or the summary failing: no index means no page for anyone; no summary leaves the page with its visit field unavailable", async () => {
  const down = await portal({
    index: async () => {
      throw new Error("index down");
    },
  });
  for (const who of [ADMIN, ALICE, ERIN]) {
    const res = await down.get("/security", who);
    assert.equal(res.status, 503);
    assert.ok(NAMES.every((n) => !res.body.includes(n)));
    assert.equal((await down.get("/security/alpha", who)).status, 503);
  }
  const noSummary = await portal({
    summary: async () => {
      throw new Error("summary down");
    },
  });
  const res = await noSummary.get("/security", ALICE);
  assert.equal(res.status, 200);
  assert.match(res.body, /Last visit<\/dt><dd><span class="note">unavailable: summary down/);
  const malformed = await portal({ summary: async () => ({ v: 1, readThrough: "yesterday", lastVisit: {} }) });
  assert.match((await malformed.get("/security", ALICE)).body, /unavailable: the visit summary is not valid/);
  const invalidIndex = await portal({ index: async () => ({ ...INDEX, apps: [{ ...INDEX.apps[0], tier: 7 }] }) });
  assert.equal((await invalidIndex.get("/security", ADMIN)).status, 503);
});

test("a long list is read a few at a time, and one app's failure shows on that app only", async () => {
  const apps = Array.from({ length: 30 }, (_, i) => web(`app-${i}`, "root@example.com"));
  let running = 0;
  let peak = 0;
  const { get } = await portal({
    index: async () => ({ v: 1, apps }),
    deploys: async (app) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      if (app === "app-3") throw new Error("one failed");
      return deployList(app);
    },
  });
  const res = await get("/security", ADMIN);
  assert.equal(listed(res.body).length, 30);
  assert.ok(peak <= 8, `at most 8 listings at once, saw ${peak}`);
  assert.equal(res.body.match(/unavailable: one failed/g)!.length, 1);
});

// ---- the laptop installation ---------------------------------------------------------------------

test("in the local profile the pages name no Twingate and no https address, and say a laptop has no collector, forwarder or reaper", async () => {
  const config = { ...LOCAL_TEMPLATE, admins: { groups: ["offmenu-admins"] } };
  const index = { v: 1, apps: INDEX.apps.map((a) => (a.url ? { ...a, url: `http://${a.name}.offmenu.localhost/` } : a)) };
  const { get } = await portal({ config: config as typeof CONFIG, index: async () => index });
  for (const path of ["/security", "/security/alpha"]) {
    const res = await get(path, ADMIN);
    assert.equal(res.status, 200, path);
    assert.ok(!res.body.includes("Twingate"), path);
    assert.ok(!res.body.includes("https://"), path);
    assert.match(res.body, /A laptop installation runs no access-log collector/);
    assert.match(res.body, /A laptop installation runs no DNS forwarder/);
    assert.match(res.body, /A laptop installation runs no reaper/);
    assert.ok(!res.body.includes("manifests bucket"));
  }
});

// ---- a second installation -----------------------------------------------------------------------

test("on a second installation the security pages name its domain and nothing of today's", async () => {
  const acme = { ...loadConfig({ path: here("../examples/config/acme.json") }), admins: { groups: ["acme-admins"] } };
  const { index, summary, alice } = acmePortalFixtures(acme);
  const { get } = await portal({ config: acme as typeof CONFIG, index: async () => index, summary: async () => summary });
  const admin = { "x-user": `root@${acme.manifests.ownerEmailDomain}`, "x-user-groups": b64(["acme-admins"]) };
  const pages = [await get("/security", admin), await get("/security", alice), await get("/security/manuals", alice), await get("/security/nowhere", alice)];
  assert.deepEqual(
    pages.map((p) => p.status),
    [200, 200, 200, 404],
  );
  assert.match(pages[0].body, /You are an admin: 6 apps/);
  for (const [i, page] of pages.entries()) assert.deepEqual(inventoryHits(page.body, OUTPUT_ROWS), [], `page ${i} names the default configuration`);
  // The footer's address is the acme domain's.
  assert.match(pages[1].body, new RegExp(`https://&lt;name&gt;\\.${acme.domain.replaceAll(".", "\\.")}`));
});
