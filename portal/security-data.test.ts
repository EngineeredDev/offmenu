// Run: mise exec -- npx vitest run portal/security-data.test.ts
// Tier and outbound hosts, the reaper's warnings and the refusal counts on the security
// pages, and the access rules around them. Who sees which app's warnings and counts, that nothing is read for an app the
// visitor may not see, old and new summaries, hostile text, a refused read, apps named like Object.prototype members,
// and that only a person is ever an admin. Fixtures use example names only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { test, onTestFinished } from "vitest";

import { loadConfig } from "../config/load.ts";
import { LOCAL_TEMPLATE } from "../generator/testdata/local/outputs.ts";
import { WARNING_STAGES as REAPER_STAGES } from "../reaper/decide.ts";
import { warningMessage } from "../reaper/records.ts";
import type { ListItem, Sources, Storage } from "./data.ts";
import { checkSummary } from "./portal.ts";
import { checkRefusals } from "./refusals.ts";
import { start } from "./server.ts";
import { checkWarning, MAX_NAMES, readWarnings, standardText, WARNING_STAGES, warningsSource } from "./warnings.ts";
import type { WarningsSource } from "./warnings.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../generator/platform.json") });
const CONFIG = { ...TODAY, admins: { groups: ["offmenu-admins"] } };
const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

const app = (name: string, owner: string, extra: Record<string, unknown> = {}) => ({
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
    app("alpha", "alice@example.com"),
    app("bravo", "alice@example.com", {
      coOwner: "carol@example.com",
      tier: 1,
      egressHosts: ["api.example.com"],
      access: { everyone: false, groups: ["team-a"], users: [] },
    }),
    app("secret-ops", "bob@example.com", {
      tier: 1,
      egressHosts: ["internal.example.com"],
      access: { everyone: false, groups: [], users: ["bob@example.com"] },
    }),
    // Names that are members of Object.prototype or look like them: valid app names that no visit or deploy record mentions.
    app("constructor", "alice@example.com"),
    app("tostring", "alice@example.com"),
    app("valueof", "bob@example.com"),
    { ...app("worker-x", "carol@example.com"), kind: "worker", url: null, access: null },
  ],
};
const SUMMARY_OLD = { v: 1, readThrough: "2026-12-03T11:55:00.000Z", lastVisit: { alpha: "2026-12-03T09:30:00.000Z" } };
const SUMMARY = {
  ...SUMMARY_OLD,
  refused: {
    alpha: { "2026-12-03": 4, "2026-12-02": 3, "2026-11-20": 100 },
    bravo: { "2026-12-01": 2 },
    "secret-ops": { "2026-12-03": 77 },
  },
  refusedSince: "2026-11-19T00:00:00.000Z",
};

const ADMIN = { "x-user": "root@example.com", "x-user-groups": b64(["offmenu-admins"]) };
const ALICE = { "x-user": "alice@example.com", "x-user-groups": b64(["team-a"]) };
const BOB = { "x-user": "bob@example.com", "x-user-groups": b64(["team-b"]) };
const ERIN = { "x-user": "erin@example.com", "x-user-groups": b64(["team-e"]) };

/** A warning record as reaper/records.ts writes it (and with the owner's address, which no page may show). */
const record = (name: string, stage = "sleep", extra: Record<string, unknown> = {}) => {
  const base = {
    app: name,
    stage: stage as (typeof REAPER_STAGES)[number],
    effectiveOn: "2026-12-10T00:00:00.000Z",
    lastActivity: "2026-10-01T00:00:00.000Z",
    idleDays: 63,
  };
  return {
    v: 1,
    ...base,
    reason: "idle",
    writtenAt: "2026-12-02T00:00:00.000Z",
    owner: "alice@example.com",
    coOwner: null,
    message: warningMessage(base),
    ...extra,
  };
};

type Records = Record<string, unknown>;
interface Options {
  config?: typeof CONFIG;
  index?: unknown;
  summary?: () => Promise<unknown>;
  records?: Records;
  names?: () => Promise<{ names: string[]; cut: boolean }>;
  /** A source of the test's own (the production one over a fake storage), instead of the fake below. */
  source?: WarningsSource;
  getRecord?: (name: string) => Promise<unknown>;
  noWarningsSource?: boolean;
}

async function portal({
  config = CONFIG,
  index = INDEX,
  summary = async () => structuredClone(SUMMARY),
  records = {},
  names,
  getRecord,
  noWarningsSource,
  source,
}: Options = {}) {
  const calls: string[] = [];
  const data: Sources = {
    index: async () => (calls.push("index"), structuredClone(index)),
    summary: async () => (calls.push("summary"), summary()),
    deploys: async (name) => (
      calls.push(`deploys:${name}`),
      name === "alpha" ? ([{ name: "alpha/20261201T100000Z-aaaaaaaaaaaa.json", timeCreated: "2026-12-01T10:00:01.000Z" }] as ListItem[]) : []
    ),
  };
  const warnings: WarningsSource = {
    names: async () => (calls.push("warnings:names"), names ? names() : { names: Object.keys(records), cut: false }),
    record: async (name) => {
      calls.push(`warnings:${name}`);
      if (getRecord) return getRecord(name);
      if (!Object.hasOwn(records, name)) throw Object.assign(new Error("HTTP 404"), { status: 404 });
      return structuredClone(records[name]);
    },
  };
  const server = await start({
    port: 0,
    host: "127.0.0.1",
    config,
    data,
    warnings: noWarningsSource ? null : (source ?? warnings),
    now: () => NOW,
    log: () => {},
  });
  onTestFinished((() => server.close()) as () => void);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, { headers });
    return { status: res.status, body: await res.text() };
  };
  return { get, calls };
}
const card = (body: string, name: string) => body.split("<li><h2>").find((s) => s.startsWith(`<a href="/security/${name}">`)) ?? "";
const RECORDS = {
  alpha: record("alpha", "sleep", { writtenAt: "2026-12-03T10:00:00.000Z" }),
  bravo: record("bravo", "delete"),
  "secret-ops": record("secret-ops", "sleep", { owner: "bob@example.com" }),
  constructor: record("constructor"),
  ghost: record("ghost", "delete"),
};

// ---- tier and outbound hosts, from the index ---------------------------------------------------

test("tier and outbound hosts come from the index, for an admin and for an owner", async () => {
  const { get } = await portal();
  for (const [headers, names] of [
    [ADMIN, ["alpha", "bravo", "secret-ops"]],
    [ALICE, ["alpha", "bravo"]],
  ] as const) {
    const body = (await get("/security", headers)).body;
    assert.match(card(body, "bravo"), /<dt>Data tier<\/dt><dd>1: holds a credential[\s\S]*only these hosts, on port 443: <code>api\.example\.com<\/code>/);
    assert.match(card(body, "alpha"), /<dt>Data tier<\/dt><dd>0: internal[\s\S]*any public HTTPS host \(the baseline\)/);
    for (const name of names) assert.ok(!card(body, name).includes("not in the app index yet"), name);
  }
  assert.match((await get("/security/secret-ops", ADMIN)).body, /<code>internal\.example\.com<\/code>/);
});

// ---- who sees warnings and counts, and what is read ---------------------------------------------

test("an owner sees the warnings and the refusal counts of their own apps only, and only their own records are read", async () => {
  const { get, calls } = await portal({ records: RECORDS });
  const alice = (await get("/security", ALICE)).body;
  assert.deepEqual(
    [...alice.matchAll(/<h2><a href="\/security\/([a-z0-9-]+)">/g)].map((m) => m[1]),
    ["alpha", "bravo", "constructor", "tostring"],
  );
  assert.match(
    card(alice, "alpha"),
    /<dt>Reaper warnings<\/dt><dd>1 current<ul><li>idle: it will be put to sleep; written <time datetime="2026-12-03T10:00:00\.000Z">/,
  );
  assert.match(card(alice, "alpha"), /alpha has had no visit and no deploy since 2026-10-01 \(63 days\)\. It will be put to sleep on 2026-12-10/);
  assert.match(card(alice, "bravo"), /final notice: it will be deleted/);
  assert.match(
    card(alice, "alpha"),
    /<dt>Refused requests<\/dt><dd>today 4, last 7 days 7 \(Envoy's 401 and 403 answers on its route; counted since <time datetime="2026-11-19T00:00:00\.000Z">2026-11-19 00:00 UTC<\/time> \(14 days ago\); the log was last read /,
  );
  assert.match(card(alice, "bravo"), /today 0, last 7 days 2/);
  assert.match(card(alice, "constructor"), /<dt>Reaper warnings<\/dt><dd>1 current/);
  assert.match(card(alice, "tostring"), /<dt>Refused requests<\/dt><dd>today 0, last 7 days 0/);
  for (const other of ["secret-ops", "valueof", "ghost", "worker-x", "77", "internal.example.com"])
    assert.ok(!alice.includes(other), `alice's page shows ${other}`);
  assert.deepEqual(
    calls.filter((c) => c.startsWith("warnings:")).sort(),
    ["warnings:alpha", "warnings:bravo", "warnings:constructor", "warnings:tostring"],
    "a direct read of each of alice's apps, and no list of the folder",
  );
  assert.ok(!calls.includes("warnings:names"), "an owner's page makes no list call at all");
  // The record's owner and co-owner addresses are never copied to the page.
  assert.ok(!alice.includes("bob@example.com"));
});

test("a visitor who owns nothing gets nothing, and no warning, no summary and no deploy read happens for them", async () => {
  const { get, calls } = await portal({ records: RECORDS });
  const erin = await get("/security", ERIN);
  assert.equal(erin.status, 200);
  assert.match(erin.body, /You own no app on the platform\./);
  assert.deepEqual(calls, ["index"]);
  for (const name of Object.keys(RECORDS)) assert.ok(!erin.body.includes(name === "constructor" ? "1 current" : name), name);
  // Another owner's app by direct address: 404, and still nothing read.
  assert.equal((await get("/security/secret-ops", ERIN)).status, 404);
  assert.equal((await get("/security/alpha", BOB)).status, 404);
  assert.deepEqual(calls, ["index", "index", "index"]);
  // Bob owns secret-ops and valueof: only their records are read for him, and alice's warnings and counts are not on his page.
  const bob = await get("/security", BOB);
  assert.match(card(bob.body, "secret-ops"), /today 77/);
  assert.ok(!bob.body.includes("alpha") && !bob.body.includes("today 4"));
  assert.deepEqual(
    calls.filter((c) => c.startsWith("warnings:")),
    ["warnings:secret-ops", "warnings:valueof"],
    "only bob's two apps, read by name, and no list",
  );
});

test("a warning that belongs to no app of the index is for admins only", async () => {
  const { get, calls } = await portal({ records: RECORDS });
  const admin = (await get("/security", ADMIN)).body;
  assert.match(admin, /<h2>Warnings for apps that are not in the app index<\/h2><ul><li><code>ghost<\/code>: <li>final notice: it will be deleted/);
  assert.ok(calls.includes("warnings:ghost") && calls.includes("warnings:names"));
  calls.length = 0;
  for (const headers of [ALICE, BOB, ERIN]) assert.ok(!(await get("/security", headers)).body.includes("ghost"));
  assert.ok(!calls.includes("warnings:names") && !calls.includes("warnings:ghost"), "no list and no read of it for anyone but an admin");
  calls.length = 0;
  await get("/security/alpha", ADMIN);
  assert.ok(!calls.includes("warnings:names"), "an admin's page of one app lists nothing");
  assert.ok(!(await get("/security/alpha", ADMIN)).body.includes("ghost"), "the page of one app shows no platform-wide warning");
  assert.ok(!(await get("/security/ghost", ADMIN)).body.includes("final notice"));
  assert.equal((await get("/security/ghost", ADMIN)).status, 404);
});

test("a warning is superseded when the app was visited after it was written, and the count says so", async () => {
  const later = { ...SUMMARY, lastVisit: { alpha: "2026-12-03T09:30:00.000Z" } };
  const { get } = await portal({ records: { alpha: record("alpha") }, summary: async () => later });
  const body = card((await get("/security", ALICE)).body, "alpha");
  assert.match(body, /0 current<ul><li>[\s\S]*superseded: the app was visited or deployed after this/);
});

// ---- the refusal counts: old and new summaries ----------------------------------------------------

test("an old summary says the counts are not there yet; a new one shows today and seven days; a bad one is unavailable and the page answers 200", async () => {
  const old = await portal({ summary: async () => structuredClone(SUMMARY_OLD) });
  const oldPage = await old.get("/security", ALICE);
  assert.equal(oldPage.status, 200);
  assert.match(card(oldPage.body, "alpha"), /not counted yet: the collector's next image writes it/);
  assert.match(card(oldPage.body, "alpha"), /<dt>Last visit<\/dt><dd><time datetime="2026-12-03T09:30:00\.000Z">/, "visits still work");
  const fresh = await portal();
  assert.match((await fresh.get("/security/alpha", ALICE)).body, /today 4, last 7 days 7/);
  for (const refused of [
    [],
    "x",
    { Bad_App: { "2026-12-03": 1 } },
    { alpha: { "2026-12-03": -1 } },
    { alpha: { "2026-12-03": 1.5 } },
    { alpha: { yesterday: 1 } },
    { alpha: [1] },
    { alpha: { "2026-12-03": "4" } },
  ]) {
    const p = await portal({ summary: async () => ({ ...SUMMARY_OLD, refused }) });
    const res = await p.get("/security", ALICE);
    assert.equal(res.status, 200, JSON.stringify(refused));
    assert.match(card(res.body, "alpha"), /unavailable: the counts in the visit summary are not in the expected shape/, JSON.stringify(refused));
    assert.match(card(res.body, "alpha"), /<dt>Last visit<\/dt><dd><time/, "the rest of the summary still shows");
  }
  // The portal's existing check takes the new summary unchanged (the live image's check is main's, which ignores unknown fields).
  assert.deepEqual(checkSummary(SUMMARY), { readThrough: SUMMARY.readThrough, lastVisit: SUMMARY.lastVisit });
  assert.equal(checkRefusals(SUMMARY).state, "ok");
  assert.equal(checkRefusals(SUMMARY_OLD).state, "not-counted");
  assert.equal(checkRefusals(null).state, "not-counted");
  // Seven days is today and the six before it.
  const view = checkRefusals({ refused: { alpha: { "2026-12-03": 1, "2026-11-27": 10, "2026-11-26": 100 } } });
  assert.equal(view.state, "ok");
});

// ---- hostile text, a refused read ---------------------------------------------------------------------

test("a warning's own text is shown only when it is the reaper's sentence; a person's name and markup are not shown, and what is shown is escaped", async () => {
  const hostile = record("alpha", "sleep", { message: "<script>alert(1)</script> Mallory Example <mallory@example.com> asked to keep it" });
  const named = record("bravo", "sleep", { message: `${record("bravo").message} Ask Mallory Example.` });
  const { get } = await portal({ records: { alpha: hostile, bravo: named } });
  const body = (await get("/security", ALICE)).body;
  for (const gone of ["<script>alert(1)", "Mallory", "mallory@example.com", "asked to keep it"]) assert.ok(!body.includes(gone), gone);
  assert.match(card(body, "alpha"), /\(the record's own text is not shown\)/);
  assert.match(card(body, "bravo"), /\(the record's own text is not shown\)/);
  // A record out of shape is unreadable for that app only, and what it says about itself is escaped, never copied.
  const bad = { ...record("alpha"), stage: "<img src=x onerror=alert(1)>" };
  const p = await portal({ records: { alpha: bad, bravo: record("bravo") }, getRecord: async (name) => (name === "alpha" ? bad : record(name)) });
  const res = (await p.get("/security", ALICE)).body;
  assert.match(card(res, "alpha"), /unavailable: the warning record for alpha is not valid: stage/);
  assert.ok(!res.includes("<img src=x"));
  assert.match(card(res, "bravo"), /1 current/);
  // Errors from the source are escaped too.
  const e = await portal({ records: { alpha: record("alpha") }, getRecord: async () => Promise.reject(new Error('<img src=x onerror=alert(2)>"')) });
  const text = (await e.get("/security", ALICE)).body;
  assert.ok(!text.includes("<img src=x"));
  assert.match(text, /unavailable: &lt;img src=x onerror=alert\(2\)&gt;&quot;/);
  // Unknown fields, extra text, bad times and bad sizes are refused by the check.
  for (const edit of [
    { extra: 1 },
    { writtenAt: "yesterday" },
    { idleDays: -1 },
    { idleDays: 1e9 },
    { message: "" },
    { message: "x".repeat(601) },
    { owner: "not an address" },
    { v: 2 },
    { app: "other" },
    { reason: "spite" },
  ]) {
    assert.throws(() => checkWarning("alpha", { ...record("alpha"), ...edit }), /the warning record for alpha is not valid/, JSON.stringify(edit).slice(0, 60));
  }
  assert.throws(() => checkWarning("alpha", { ...record("alpha"), stage: "sleep", app: undefined }), /app/);
});

test("a refused or failing warnings/ read shows 'not available' or 'unavailable' and the page still answers 200", async () => {
  const forbidden = () => Promise.reject(Object.assign(new Error("HTTP 403"), { status: 403 }));
  const noGrant = await portal({ getRecord: forbidden });
  for (const [path, headers] of [
    ["/security", ALICE],
    ["/security", ADMIN],
    ["/security/alpha", ALICE],
  ] as const) {
    const res = await noGrant.get(path, headers);
    assert.equal(res.status, 200, path);
    assert.match(
      res.body,
      /<dt>Reaper warnings<\/dt><dd>not available in this installation \(the platform team has not switched on the portal's read access to the warnings; see the note below\)/,
    );
    assert.match(
      res.body,
      /Reaper warnings:<\/strong> The platform team has not switched on the portal&#39;s read access to the reaper&#39;s warnings, so the portal cannot show them\./,
    );
    assert.ok(!res.body.includes("manifest lists") && !res.body.includes("platform-readers"));
    assert.match(res.body, /today 4/, "the other rows still show");
  }
  // One read refused is no grant for the whole view, even when another app's record answered 404.
  const mixed = await portal({
    getRecord: async (name) => {
      throw Object.assign(new Error(`HTTP ${name === "alpha" ? 404 : 403}`), { status: name === "alpha" ? 404 : 403 });
    },
  });
  assert.match((await mixed.get("/security", ALICE)).body, /<dt>Reaper warnings<\/dt><dd>not available in this installation \(the platform team/);
  // A record that fails otherwise is unavailable for that app only; one that is missing (404) is "none".
  const some = await portal({
    getRecord: async (name) => {
      if (name === "bravo") throw new Error("HTTP 500");
      if (name === "alpha") throw Object.assign(new Error("HTTP 404"), { status: 404 });
      return record(name);
    },
  });
  const m = (await some.get("/security", ALICE)).body;
  assert.match(card(m, "alpha"), /<dt>Reaper warnings<\/dt><dd>none<\/dd>/);
  assert.match(card(m, "bravo"), /<dt>Reaper warnings<\/dt><dd><span class="note">unavailable: HTTP 500/);
  assert.match(card(m, "constructor"), /1 current/);
});

test("the folder list is for the unmatched section only: if it is refused or fails, the per-app rows still show and that section says unavailable", async () => {
  for (const status of [403, 500]) {
    const { get, calls } = await portal({ records: RECORDS, names: () => Promise.reject(Object.assign(new Error(`list HTTP ${status}`), { status })) });
    const res = await get("/security", ADMIN);
    assert.equal(res.status, 200, String(status));
    assert.match(card(res.body, "alpha"), /<dt>Reaper warnings<\/dt><dd>1 current/, "the per-app rows show");
    assert.match(
      res.body,
      /<h2>Warnings for apps that are not in the app index<\/h2><p class="note">unavailable: list HTTP \d+\. The warnings of the apps above are not affected\./,
    );
    assert.ok(!res.body.includes("ghost"));
    assert.ok(calls.includes("warnings:names"));
  }
  // Records past the list's cut: the section says so instead of dropping names silently.
  const cut = await portal({ records: RECORDS, names: async () => ({ names: ["ghost"], cut: true }) });
  assert.match((await cut.get("/security", ADMIN)).body, /<code>ghost<\/code>[\s\S]*The list is cut: there are more such records than this page shows\./);
  // Nothing at all is read when no app is shown and unmatched records are not wanted; an admin with no app lists only.
  const erin = await portal({ records: RECORDS });
  await erin.get("/security", ERIN);
  assert.deepEqual(erin.calls, ["index"]);
  const empty = await portal({ records: { ghost: RECORDS.ghost }, index: { v: 1, apps: [] } });
  await empty.get("/security", ADMIN);
  assert.deepEqual(empty.calls.filter((c) => c.startsWith("warnings:")).sort(), ["warnings:ghost", "warnings:names"]);
});

test("the production source reads warnings/<app>.json by name and lists the folder only when asked, read-only", async () => {
  const seen: string[] = [];
  const storage: Storage = {
    list: async (bucket, prefix) => (
      seen.push(`list ${bucket} ${prefix}`),
      [
        { name: "warnings/alpha.json", timeCreated: "x" },
        { name: "warnings/not an app.json", timeCreated: "x" },
        { name: "warnings/", timeCreated: "x" },
      ] as ListItem[]
    ),
    getJson: async (bucket, name) => (seen.push(`get ${bucket} ${name}`), record("alpha")),
  };
  const source = warningsSource({ ...settingsFor(), deploysTtl: 60 }, { storage });
  await source.record("alpha");
  assert.deepEqual(seen, [`get ${TODAY.manifests.bucket} warnings/alpha.json`], "no list for a per-app read");
  assert.deepEqual(await source.names(), { names: ["alpha"], cut: false });
  await source.names();
  await source.record("alpha");
  assert.equal(seen.length, 2, "the second list and the second read come from the cache");
  assert.deepEqual(seen[1], `list ${TODAY.manifests.bucket} warnings/`);
  // More names than the cut: the list says it was cut.
  const many: Storage = {
    ...storage,
    list: async () => Array.from({ length: MAX_NAMES + 3 }, (_, i) => ({ name: `warnings/app-${i}.json`, timeCreated: "x" })) as ListItem[],
  };
  const cut = await warningsSource({ ...settingsFor(), deploysTtl: 60 }, { storage: many }).names();
  assert.equal(cut.names.length, MAX_NAMES);
  assert.equal(cut.cut, true);
  const code = readFileSync(here("warnings.ts"), "utf8") + readFileSync(here("refusals.ts"), "utf8");
  assert.ok(!/\bfetch\(|method:|POST|PUT\b|DELETE|PATCH|writeFile|node:fs|node:https?|process\.env/.test(code.replace(/\/\/[^\n]*\n/g, "")));
});

test("with the grant off, five loads within the cache time make one storage call; after it the storage is asked again; a missing record is kept too", async () => {
  let clock = NOW;
  const calls: string[] = [];
  const forbidden = Object.assign(new Error("HTTP 403"), { status: 403 });
  const missing = Object.assign(new Error("HTTP 404"), { status: 404 });
  const storage: Storage = {
    list: async () => (calls.push("list"), Promise.reject(forbidden)),
    getJson: async (_bucket, name) => (calls.push(name), Promise.reject(name === "warnings/alpha.json" ? forbidden : missing)),
  };
  const source = warningsSource({ ...settingsFor(), deploysTtl: 60 }, { storage, now: () => clock });
  const load = (shown: string[]) => readWarnings({ source, shown, indexNames: new Set(shown), wantUnmatched: false });
  for (let i = 0; i < 5; i += 1) assert.equal((await load(["alpha"])).state, "no-grant");
  assert.deepEqual(calls, ["warnings/alpha.json"], "five loads, one storage call");
  clock += 59_000;
  await load(["alpha"]);
  assert.equal(calls.length, 1, "still within the cache time");
  clock += 2_000;
  await load(["alpha"]);
  assert.equal(calls.length, 2, "asked again after the cache time");
  // A 404 ("none") is kept for the same time, for each app.
  calls.length = 0;
  for (let i = 0; i < 5; i += 1) {
    const view = await load(["bravo"]);
    assert.equal(view.state, "ok");
  }
  assert.deepEqual(calls, ["warnings/bravo.json"]);
  // The refused list is kept too.
  for (let i = 0; i < 3; i += 1) await readWarnings({ source, shown: [], indexNames: new Set(), wantUnmatched: true });
  assert.equal(calls.filter((c) => c === "list").length, 1);
  // Another kind of failure is not kept: it is asked again.
  const flaky: Storage = { ...storage, getJson: async (_b, name) => (calls.push(`flaky ${name}`), Promise.reject(new Error("HTTP 500"))) };
  const again = warningsSource({ ...settingsFor(), deploysTtl: 60 }, { storage: flaky, now: () => clock });
  calls.length = 0;
  for (let i = 0; i < 2; i += 1) await readWarnings({ source: again, shown: ["alpha"], indexNames: new Set(["alpha"]), wantUnmatched: false });
  assert.equal(calls.length, 2);
});
import { settings } from "./data.ts";
const settingsFor = () => settings(TODAY);

// ---- the laptop ----------------------------------------------------------------------------------------

test("on the laptop there is no warnings source and no collector: the laptop wording, and nothing is read for warnings", async () => {
  const config = { ...LOCAL_TEMPLATE, admins: { groups: ["offmenu-admins"] } };
  const index = { v: 1, apps: INDEX.apps.map((a) => (a.url ? { ...a, url: `http://${a.name}.offmenu.localhost/` } : a)) };
  const { get, calls } = await portal({ config: config as typeof CONFIG, index, noWarningsSource: true, summary: async () => null });
  const res = await get("/security", ADMIN);
  assert.equal(res.status, 200);
  assert.match(res.body, /A laptop installation runs no access-log collector/);
  assert.match(res.body, /A laptop installation runs no reaper/);
  assert.match(card(res.body, "alpha"), /<dt>Refused requests<\/dt><dd>not available in this installation/);
  assert.match(card(res.body, "alpha"), /<dt>Reaper warnings<\/dt><dd>not available in this installation/);
  assert.ok(!res.body.includes("Twingate") && !res.body.includes("https://"));
  assert.ok(!calls.some((c) => c.startsWith("warnings:")));
});

// ---- the reaper's text and kinds stay the portal's ---------------------------------------------------------

test("the portal's copy of the reaper's sentences and kinds equals the reaper's", () => {
  assert.deepEqual([...WARNING_STAGES], [...REAPER_STAGES]);
  for (const stage of REAPER_STAGES) {
    for (const [lastActivity, idleDays] of [
      ["2026-10-01T00:00:00.000Z", 63],
      ["2026-10-01T00:00:00.000Z", null],
      [null, null],
    ] as const) {
      const fields = { app: "alpha", stage, effectiveOn: "2026-12-10T00:00:00.000Z", lastActivity, idleDays };
      assert.equal(standardText(fields), warningMessage(fields), `${stage} ${lastActivity} ${idleDays}`);
      assert.equal(checkWarning("alpha", { ...record("alpha", stage), lastActivity, idleDays, message: warningMessage(fields) }).text, warningMessage(fields));
    }
  }
});

// ---- names that are members of Object.prototype ---------------------------------------------------------------

test("an app named constructor, with no visit, no deploy and no count, does not break any page for an admin, its owner or /mine", async () => {
  const { get } = await portal({ records: RECORDS });
  for (const [path, headers] of [
    ["/security", ADMIN],
    ["/security", ALICE],
    ["/security/constructor", ADMIN],
    ["/security/constructor", ALICE],
    ["/security/tostring", ALICE],
    ["/security/valueof", BOB],
    ["/mine", ALICE],
    ["/mine", BOB],
    ["/", ALICE],
  ] as const) {
    const res = await get(path, headers);
    assert.equal(res.status, 200, `${path} as ${headers["x-user"]}`);
  }
  const body = (await get("/security/constructor", ALICE)).body;
  assert.match(body, /<dt>Last visit<\/dt><dd>none recorded<\/dd>/);
  assert.match(body, /<dt>Last deploy<\/dt><dd>none in the deploy log<\/dd>/);
  assert.match(body, /today 0, last 7 days 0/);
  // And with the names present in the summary and the counts, they are read as the app's own.
  const named = await portal({
    summary: async () => ({ ...SUMMARY, lastVisit: { constructor: "2026-12-03T08:00:00.000Z" }, refused: { constructor: { "2026-12-03": 2 } } }),
  });
  const n = (await named.get("/security/constructor", ALICE)).body;
  assert.match(n, /<dt>Last visit<\/dt><dd><time datetime="2026-12-03T08:00:00\.000Z">/);
  assert.match(n, /today 2, last 7 days 2/);
});

// ---- only a person is ever an admin ---------------------------------------------------------------------------

test("a non-email X-User (a service account's key ID) in an admin group is not a visitor: 401 on /security and /security/<app>, and nothing is read", async () => {
  const { get, calls } = await portal({ records: RECORDS });
  const key = Buffer.from("ServiceAccountKey:1").toString("base64");
  for (const user of [key, "not an address", "root", ""]) {
    const headers = { "x-user": user, "x-user-groups": b64(["offmenu-admins"]) };
    for (const path of ["/security", "/security/alpha", "/security/nope"]) assert.equal((await get(path, headers)).status, 401, `${user} ${path}`);
  }
  assert.deepEqual(calls, []);
});

test("an admin with no app to see gets a sentence of their own, not the owner's", async () => {
  const { get } = await portal({ index: { v: 1, apps: [] } });
  const admin = (await get("/security", ADMIN)).body;
  assert.match(admin, /There is no app on the platform\./);
  assert.ok(!admin.includes("You own no app"));
  assert.match((await get("/security", ERIN)).body, /You own no app on the platform\./);
});
