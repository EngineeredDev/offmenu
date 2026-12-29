// Run: mise exec -- npx vitest run portal/
// The portal against fixture data (testdata/): who sees which apps, who sees which logs, forged
// and missing identity headers, escaping, failing closed, and the data layer against a fake
// Cloud Storage and STS.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll as after, test, onTestFinished } from "vitest";
import { fileURLToPath } from "node:url";

import { cached, settings, sources, storage } from "./data.ts";
import type { ListItem, Sources } from "./data.ts";
import { canOpen, checkIndex, checkSummary, decodeGroups, deploysOf, html, openReason, owned, visitor } from "./portal.ts";
import type { IndexApp, Visitor, WebApp } from "./portal.ts";
import { start } from "./server.ts";

// The default configuration (generator/platform.json): these tests keep its values. portal/acme.test.ts runs another.
const DOMAIN = "offmenu.int";

/** The fixture index, and what the edit cases below change in a copy of it. */
type IndexFixture = { v: number; apps: IndexApp[] };
type Edit = (app: WebApp, copy: IndexFixture) => unknown;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(here(`testdata/${name}`), "utf8"));
const INDEX: IndexFixture = fixture("apps.json");
const SUMMARY: { v: number; readThrough: string; lastVisit: Record<string, string> } = fixture("summary.json");
const DEPLOYS: Record<string, ListItem[]> = fixture("deploys.json");
const NOW = Date.parse("2027-03-10T12:00:00.000Z");
const work = mkdtempSync(join(tmpdir(), "offmenu-portal-"));
after(() => rmSync(work, { recursive: true, force: true }));

const b64 = (groups: unknown) => Buffer.from(JSON.stringify(groups)).toString("base64");
// Two visitors with different groups, as Envoy describes them.
const ALICE = { "x-user": "alice@example.org", "x-user-groups": b64(["offmenu-users"]) };
const BOB = { "x-user": "bob@example.org", "x-user-groups": b64(["team-b"]) };

/** A running portal on fixture data; `calls` records every data read. */
async function portal({
  index = async () => structuredClone(INDEX),
  summary = async () => structuredClone(SUMMARY),
  deploys,
}: { index?: () => Promise<unknown>; summary?: () => Promise<unknown>; deploys?: Sources["deploys"] } = {}) {
  const calls: string[] = [];
  const data: Sources = {
    index: async () => (calls.push("index"), index()),
    summary: async () => (calls.push("summary"), summary()),
    deploys: deploys ?? (async (app) => (calls.push(`deploys:${app}`), structuredClone(DEPLOYS[app] ?? []))),
  };
  const server = await start({ port: 0, host: "127.0.0.1", data, now: () => NOW, log: () => {} });
  // close() returns the server, not a promise, so vitest has nothing to wait for.
  onTestFinished((() => server.close()) as () => void);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
    const res = await fetch(`${base}${path}`, { headers, ...init });
    return { status: res.status, headers: res.headers, body: await res.text() };
  };
  return { get, calls, base };
}

const links = (body: string) => [...body.matchAll(/<h2><a href="https:\/\/([a-z0-9-]+)\.offmenu\.int\/">/g)].map((m) => m[1]);
const headings = (body: string) => [...body.matchAll(/<h2>(?:<a [^>]*>)?([a-z0-9-]+)(?:<\/a>)?<\/h2>/g)].map((m) => m[1]);

// ---- acceptance: two users with different groups see different lists ------------------------

test("two visitors with different groups see different app lists", async () => {
  const { get } = await portal();
  const alice = await get("/", ALICE);
  const bob = await get("/", BOB);
  assert.equal(alice.status, 200);
  assert.deepEqual(links(alice.body), ["evil", "manuals", "notes"]);
  assert.deepEqual(links(bob.body), ["evil", "notes", "private-tool", "team-dash"]);
  assert.match(alice.body, /3 apps you can open, of 5 on the platform/);
  assert.match(alice.body, /You can open it: group offmenu-users\./);
  assert.match(bob.body, /private-tool[\s\S]*You can open it: you are listed\./);
  // Neither sees the worker (no route), and neither list names an app the other only may open.
  for (const body of [alice.body, bob.body]) assert.ok(!body.includes("ci-collector"));
  assert.ok(!alice.body.includes("team-dash") && !alice.body.includes("private-tool"));
  assert.ok(!bob.body.includes("manuals"));
});

test("the same visitor's list follows the groups header alone (the group-swap test)", async () => {
  const { get } = await portal();
  const user = "alice@example.org";
  assert.deepEqual(links((await get("/", { "x-user": user, "x-user-groups": b64(["offmenu-users"]) })).body), ["evil", "manuals", "notes"]);
  assert.deepEqual(links((await get("/", { "x-user": user, "x-user-groups": b64(["offmenu-swap"]) })).body), ["evil", "notes"]);
  assert.deepEqual(links((await get("/", { "x-user": user, "x-user-groups": b64(["offmenu-swap", "team-b"]) })).body), ["evil", "notes", "team-dash"]);
  assert.deepEqual(links((await get("/", { "x-user": user })).body), ["evil", "notes"]);
});

// ---- acceptance: an owner sees only their own apps' logs ------------------------------------

test("an owner sees only their own apps, and only their apps' logs are read", async () => {
  const a = await portal();
  const alice = await a.get("/mine", ALICE);
  assert.equal(alice.status, 200);
  assert.deepEqual(headings(alice.body), ["manuals", "notes"]);
  assert.deepEqual(a.calls.filter((c) => c.startsWith("deploys:")).sort(), ["deploys:manuals", "deploys:notes"]);
  assert.match(alice.body, /sha256:bbbbbbbbbbbb…[\s\S]*sha256:aaaaaaaaaaaa…/, "newest deploy first");
  assert.match(alice.body, /<time datetime="2027-03-10T09:30:00\.000Z">2027-03-10 09:30 UTC<\/time> \(today\)/, "notes' last visit");
  assert.match(alice.body, /none in the deploy log/);
  for (const other of ["team-dash", "cccccccccccc", "ci-collector", "dddddddddddd", "evil", "eeeeeeeeeeee", "2027-03-08T08:00", "private-tool"]) {
    assert.ok(!alice.body.includes(other), `alice's page shows nothing of ${other}`);
  }

  const b = await portal();
  const bob = await b.get("/mine", BOB);
  assert.deepEqual(headings(bob.body), ["ci-collector", "team-dash"]);
  assert.deepEqual(b.calls.filter((c) => c.startsWith("deploys:")).sort(), ["deploys:ci-collector", "deploys:team-dash"]);
  assert.match(bob.body, /team-dash[\s\S]*You are<\/dt><dd>owner/);
  assert.ok(!bob.body.includes("aaaaaaaaaaaa") && !bob.body.includes("manuals"));

  // A co-owner sees the app too; ownership comes from the index, never from the groups.
  const carol = await (await portal()).get("/mine", { "x-user": "carol@example.org", "x-user-groups": b64(["team-b", "offmenu-users"]) });
  assert.deepEqual(headings(carol.body), ["evil", "private-tool", "team-dash"]);
  assert.match(carol.body, /team-dash[\s\S]*You are<\/dt><dd>co-owner/);
  // Someone who owns nothing: no log is read at all.
  const d = await portal();
  const dave = await d.get("/mine", { "x-user": "dave@example.org", "x-user-groups": b64(["team-b"]) });
  assert.match(dave.body, /You own no app on the platform/);
  assert.deepEqual(d.calls, ["index"]);
});

test("the owner's page shows visit times and deploy digests, never a visitor or a deployer", async () => {
  const { get } = await portal();
  const body = (await get("/mine", ALICE)).body;
  assert.match(body, /never who/);
  // The summary's cursor pod name is not shown either; only last-visit times.
  assert.ok(!body.includes("envoy-offmenu-x"));
});

// ---- identity: Envoy's headers only ---------------------------------------------------------

test("no identity, a duplicated X-User or a malformed one: 401 and no data read", async () => {
  const { get, calls } = await portal();
  const cases: Record<string, string>[] = [
    {},
    // Headers a client might hope the portal reads instead of X-User.
    {
      "x-forwarded-user": "alice@example.org",
      "x-forwarded-email": "alice@example.org",
      "remote-user": "alice@example.org",
      "x-auth-request-user": "alice@example.org",
    },
    { "x-user": "not an address" },
    { "x-user": "<script>@example.org" },
  ];
  for (const headers of cases) {
    const res = await get("/", headers);
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.ok(!res.body.includes("manuals"));
  }
  // Two X-User values (a client copy that slipped past Envoy, plus Envoy's): refused, not merged.
  const { base } = await portal();
  const port = new URL(base).port;
  const twice = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const socket = connect(Number(port), "127.0.0.1", () =>
      socket.end("GET / HTTP/1.1\r\nHost: portal.offmenu.int\r\nX-User: mallory@example.org\r\nX-User: alice@example.org\r\nConnection: close\r\n\r\n"),
    );
    let text = "";
    socket.on("data", (c) => (text += c));
    socket.on("end", () => resolve({ status: Number(text.split(" ")[1]), body: text }));
    socket.on("error", reject);
  });
  assert.equal(twice.status, 401);
  assert.deepEqual(calls, [], "nothing read for an unknown visitor");
});

test("query strings and lookalike headers never change who the visitor is", async () => {
  const { get } = await portal();
  const res = await get("/mine?user=bob@example.org&groups=team-b", {
    ...ALICE,
    "x-user-email": "bob@example.org",
    "x-groups": b64(["team-b"]),
    "x-user-group": b64(["team-b"]),
  });
  assert.deepEqual(headings(res.body), ["manuals", "notes"]);
  // X_User (underscore) is dropped by the Gateway; here it is simply not X-User.
  assert.equal((await get("/", { x_user: "alice@example.org" })).status, 401);
});

test("an unreadable groups header grants no group", () => {
  const groups = (value: string) => visitor({ "x-user": ["alice@example.org"], "x-user-groups": [value] });
  assert.deepEqual(groups(b64(["team-b", "offmenu-users", "team-b"])).groups, ["offmenu-users", "team-b"]);
  for (const bad of ["team-b", "!!!", b64({ team: "b" }), b64("team-b"), b64([1]), b64(["<b>"]), b64(Array(201).fill("g"))]) {
    const who = groups(bad) as Visitor & { groupsNote: string };
    assert.deepEqual(who.groups, [], bad);
    assert.match(who.groupsNote, /could not be read/);
  }
  assert.match(visitor({ "x-user": ["alice@example.org"], "x-user-groups": [b64(["a"]), b64(["b"])] }).error!, /more than once/);
  assert.equal(decodeGroups(Buffer.from('["offmenu-users"]').toString("base64url"))!.length, 1);
});

// ---- whoami ---------------------------------------------------------------------------------

test("whoami shows the username and the groups the platform sees, and needs no data", async () => {
  const { get, calls } = await portal({ index: async () => Promise.reject(new Error("down")) });
  const res = await get("/whoami", { "x-user": "bob@example.org", "x-user-groups": b64(["team-b", "offmenu-users"]) });
  assert.equal(res.status, 200);
  assert.match(res.body, /<dt>Username<\/dt><dd>bob@example\.org<\/dd>/);
  assert.match(res.body, /<li><code>offmenu-users<\/code><\/li><li><code>team-b<\/code><\/li>/);
  assert.match(res.body, /only groups that grant you the platform appear/);
  assert.deepEqual(calls, []);
});

// ---- escaping and headers -------------------------------------------------------------------

test("every value from the index is escaped; the page carries no script and a strict policy", async () => {
  const { get } = await portal();
  const res = await get("/", BOB);
  assert.ok(!res.body.includes("<script>") && !res.body.includes("<img"), "no markup from data");
  assert.ok(res.body.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot; &#39;too&#39; &lt;img src=x onerror=alert(2)&gt;"));
  assert.ok(!/<script/i.test(res.body));
  const csp = res.headers.get("content-security-policy")!;
  assert.match(csp, /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]+=*'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(html(`<a href="x" onclick='y'>&</a>`), "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  // The sleep note for a sleeping app.
  assert.match(res.body, /evil[\s\S]*Asleep since <time datetime="2027-03-01T12:00:00\.000Z">/);
});

test("the index is checked: anything out of shape is refused whole", () => {
  assert.equal(checkIndex(INDEX, DOMAIN).apps.length, 6);
  const edit = (change: Edit) => {
    const copy = structuredClone(INDEX);
    change(copy.apps.find((a) => a.name === "manuals") as WebApp, copy);
    return () => checkIndex(copy, DOMAIN);
  };
  for (const [change, pattern] of [
    [(a) => (a.url = "https://evil.example.com/"), /manuals\.url/],
    [(a) => (a.url = "javascript:alert(1)"), /manuals\.url/],
    [(a) => (a.name = "Fe-Spec"), /name/],
    [(a) => (a.owner = "alice"), /manuals\.owner/],
    [(a) => (a.description = "line\nbreak"), /manuals\.description/],
    [(a) => (a.access.groups = ["a<b"]), /access\.groups/],
    [(a) => (a.access = { everyone: false, groups: [], users: [] }), /access is empty/],
    [(a) => (a.access = { everyone: true, groups: ["x"], users: [] }), /manuals\.access/],
    [(a) => (a.asleepSince = "yesterday"), /asleepSince/],
    [(_, copy) => copy.apps.push(structuredClone(copy.apps[2])), /manuals twice/],
    [(_, copy) => (copy.v = 2), /v: 1/],
  ] as [Edit, RegExp][]) {
    assert.throws(edit(change), pattern);
  }
});

// ---- failing closed -------------------------------------------------------------------------

test("no app list without the index: 503 with the reason, and no app shown", async () => {
  for (const index of [async () => Promise.reject(new Error("gs://x/portal/apps.json: HTTP 403")), async () => ({ v: 1, apps: [{ name: "x" }] })]) {
    const { get } = await portal({ index });
    for (const path of ["/", "/mine"]) {
      const res = await get(path, ALICE);
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "30");
      assert.match(res.body, /cannot read the app list right now/);
      assert.ok(!res.body.includes("manuals") && !res.body.includes("notes.offmenu.int"));
    }
  }
});

test("without the visit summary or a deploy listing the owner's page says so, and shows no guess", async () => {
  const { get } = await portal({
    summary: async () => Promise.reject(new Error("gs://x/state/summary.json: HTTP 403")),
    deploys: async () => Promise.reject(new Error("list: HTTP 403")),
  });
  const res = await get("/mine", ALICE);
  assert.equal(res.status, 200);
  assert.equal((res.body.match(/unavailable: gs:\/\/x\/state\/summary\.json: HTTP 403/g) ?? []).length, 2);
  assert.equal((res.body.match(/unavailable: list: HTTP 403/g) ?? []).length, 2);
  assert.ok(!res.body.includes("2027-03-10T09:30"));
  // A stale summary is shown with its age.
  const stale = await (await portal({ summary: async () => ({ ...SUMMARY, readThrough: "2027-03-09T12:00:00.000Z" }) })).get("/mine", ALICE);
  assert.match(stale.body, /the visit log was last read <time datetime="2027-03-09T12:00:00\.000Z">/);
});

test("only GET and HEAD; unknown paths 404; /healthz needs no identity", async () => {
  const { get } = await portal();
  assert.equal((await get("/healthz")).status, 200);
  assert.equal((await get("/healthz")).body, "ok\n");
  assert.equal((await get("/", ALICE, { method: "POST", body: "x" })).status, 405);
  assert.equal((await get("/admin", ALICE)).status, 404);
  assert.equal((await get("/", ALICE, { method: "HEAD" })).status, 200);
});

// ---- pure helpers ---------------------------------------------------------------------------

test("open and own follow the SecurityPolicy's rules exactly", () => {
  const { apps } = checkIndex(INDEX, DOMAIN);
  const who = (username: string, groups: string[]) => ({ username, groups });
  assert.deepEqual(
    canOpen(apps, who("x@example.org", [])).map((a) => a.name),
    ["evil", "notes"],
  );
  // Group names are case-sensitive, like Envoy's match.
  assert.deepEqual(
    canOpen(apps, who("x@example.org", ["Team-B"])).map((a) => a.name),
    ["evil", "notes"],
  );
  assert.equal(
    openReason(
      apps.find((a) => a.name === "ci-collector")!,
      who("bob@example.org", []),
    ),
    null,
  );
  assert.deepEqual(
    owned(apps, who("carol@example.org", [])).map((a) => a.name),
    ["evil", "private-tool", "team-dash"],
  );
});

test("deploy records: this app's names only, newest first, at most five", () => {
  const listing = [
    ...Array.from({ length: 7 }, (_, i) => ({
      name: `manuals/2027030${i + 1}T100000Z-${String(i).repeat(12)}.json`,
      timeCreated: `2027-03-0${i + 1}T10:00:00Z`,
    })),
    { name: "manuals-old/20270309T100000Z-ffffffffffff.json", timeCreated: "2027-03-09T10:00:00Z" },
    { name: "manuals/../x.json", timeCreated: "2027-03-09T10:00:00Z" },
  ];
  const list = deploysOf("manuals", listing);
  assert.equal(list.length, 5);
  assert.deepEqual(
    list.map((d) => d.digest),
    ["666666666666", "555555555555", "444444444444", "333333333333", "222222222222"],
  );
});

test("the summary keeps only times per app and the heartbeat", () => {
  assert.deepEqual(Object.keys(checkSummary(SUMMARY)).sort(), ["lastVisit", "readThrough"]);
  assert.throws(() => checkSummary({ v: 2 }), /v 1/);
  assert.deepEqual(checkSummary({ v: 1, readThrough: SUMMARY.readThrough, lastVisit: { "Bad App": SUMMARY.readThrough, ok: "x" } }).lastVisit, {});
});

// ---- the data layer -------------------------------------------------------------------------

/** A fake STS and Cloud Storage JSON API on one port. */
async function fakeGoogle({
  objects = {},
  listings = {},
  page = 2,
}: { objects?: Record<string, unknown>; listings?: Record<string, ListItem[]>; page?: number } = {}) {
  const seen: { method?: string; path: string; query: Record<string, string>; auth: string | null; body: string }[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization ?? null, body });
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === "/v1/token" && req.method === "POST") {
        const sent = JSON.parse(body);
        if (sent.subjectToken !== "projected-token") return json(400, { error: "invalid_grant" });
        return json(200, { access_token: "federated", expires_in: 3600 });
      }
      if (req.headers.authorization !== "Bearer federated") return json(401, { error: "no token" });
      const one = url.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/);
      if (one && url.searchParams.get("alt") === "media") {
        const key = `${one[1]}/${decodeURIComponent(one[2])}`;
        return key in objects ? json(200, objects[key]) : json(404, { error: "not found" });
      }
      const list = url.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o$/);
      if (list) {
        const all = (listings[list[1]] ?? []).filter((o) => o.name.startsWith(url.searchParams.get("prefix") ?? ""));
        const start = Number(url.searchParams.get("pageToken") ?? 0);
        return json(200, { items: all.slice(start, start + page), ...(start + page < all.length ? { nextPageToken: String(start + page) } : {}) });
      }
      json(400, { error: "unexpected" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  onTestFinished((() => server.close()) as () => void);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function credentials(stsUrl: string, tokenUrl = stsUrl) {
  const dir = mkdtempSync(join(work, "gcp-"));
  writeFileSync(join(dir, "token"), "projected-token\n");
  writeFileSync(
    join(dir, "credentials.json"),
    JSON.stringify({
      audience:
        "identitynamespace:not-a-google-project.svc.id.goog:https://container.googleapis.com/v1/projects/not-a-google-project/locations/us-central1-a/clusters/offmenu",
      credential_source: { file: join(dir, "token") },
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: tokenUrl,
      type: "external_account",
    }),
  );
  return join(dir, "credentials.json");
}

test("data: one token exchange, then read-only calls with the federated token; listings follow pages", async () => {
  const google = await fakeGoogle({
    objects: { "offmenu-manifests-not-a-google-project/portal/apps.json": INDEX, "offmenu-access-log-not-a-google-project/state/summary.json": SUMMARY },
    listings: { "offmenu-deploy-log-not-a-google-project": [...DEPLOYS["manuals"], ...DEPLOYS["team-dash"]] },
  });
  const cfg = { ...settings(), storageUrl: google.url, stsUrl: `${google.url}/v1/token`, credentials: credentials(`${google.url}/v1/token`) };
  const data = sources(cfg);
  assert.deepEqual(await data.index(), INDEX);
  assert.deepEqual(await data.summary(), SUMMARY);
  assert.deepEqual(
    (await data.deploys("manuals")).map((o) => o.name),
    DEPLOYS["manuals"].map((o) => o.name),
  );
  const sts = google.seen.filter((r) => r.path === "/v1/token");
  assert.equal(sts.length, 1, "the token is exchanged once and cached");
  assert.equal(JSON.parse(sts[0].body).audience.startsWith("identitynamespace:not-a-google-project.svc.id.goog:"), true);
  const calls = google.seen.filter((r) => r.path !== "/v1/token");
  assert.ok(calls.every((r) => r.method === "GET" && r.auth === "Bearer federated"));
  assert.deepEqual([...new Set(calls.map((r) => decodeURIComponent(r.path)))].sort(), [
    "/storage/v1/b/offmenu-access-log-not-a-google-project/o/state/summary.json",
    "/storage/v1/b/offmenu-deploy-log-not-a-google-project/o",
    "/storage/v1/b/offmenu-manifests-not-a-google-project/o/portal/apps.json",
  ]);
  assert.equal(calls.filter((r) => r.query.prefix === "manuals/").length, 2, "two pages of two");
  // Cached: a second read within the TTL makes no call.
  const before = google.seen.length;
  await data.index();
  await data.deploys("manuals");
  assert.equal(google.seen.length, before);
});

test("data: a credential file that points elsewhere, a missing file or a failed exchange is an error, never a fallback", async () => {
  const google = await fakeGoogle({ objects: { "offmenu-manifests-not-a-google-project/portal/apps.json": INDEX } });
  const sts = `${google.url}/v1/token`;
  const base = { ...settings(), storageUrl: google.url, stsUrl: sts };
  await assert.rejects(storage({ ...base, credentials: credentials(sts, "https://evil.example.com/token") }).getJson("b", "o"), /not the platform's/);
  await assert.rejects(storage({ ...base, credentials: join(work, "nope.json") }).getJson("b", "o"), /no Google credentials/);
  const bad = credentials(sts);
  writeFileSync(JSON.parse(readFileSync(bad, "utf8")).credential_source.file, "wrong-token");
  await assert.rejects(storage({ ...base, credentials: bad }).getJson("b", "o"), /token exchange: HTTP 400/);
  await assert.rejects(storage({ ...base, credentials: credentials(sts) }).getJson("offmenu-manifests-not-a-google-project", "missing.json"), /HTTP 404/);
  // Production settings name Google's STS and the platform's buckets.
  assert.equal(settings().stsUrl, "https://sts.googleapis.com/v1/token");
  assert.equal(settings().credentials, "/var/run/offmenu/gcp/credentials.json");
});

test("data: the cache keeps values for its TTL and never keeps a failure", async () => {
  let clock = 0;
  let calls = 0;
  let fail = false;
  const load = cached(
    30,
    async (key) => {
      calls += 1;
      if (fail) throw new Error("down");
      return `${key}:${calls}`;
    },
    () => clock,
  );
  assert.equal(await load("a"), "a:1");
  clock = 29_000;
  assert.equal(await load("a"), "a:1");
  clock = 31_000;
  fail = true;
  await assert.rejects(load("a"), /down/);
  fail = false;
  assert.equal(await load("a"), "a:3");
  assert.equal(await load("b"), "b:4");
});
