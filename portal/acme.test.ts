// Run: mise exec -- npx vitest run portal/
// The portal on a second installation (examples/config/acme.json): its pages, its error pages and the
// buckets it reads are acme's, and name none of the values lists for
// the default configuration (config/assumptions.ts). portal.test.ts runs it on today's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { test, onTestFinished } from "vitest";

import { inventoryHits, OUTPUT_ROWS } from "../config/assumptions.ts";
import { loadConfig } from "../config/load.ts";
import { settings, sources } from "./data.ts";
import type { Sources, Storage } from "./data.ts";
import { appsPage, checkIndex, errorPage, whoamiPage } from "./portal.ts";
import { start } from "./server.ts";
import { acmePortalFixtures } from "./testdata/acme.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ACME = loadConfig({ path: here("../examples/config/acme.json") });
const TODAY = loadConfig();
const GROUP = ACME.twingate!.platformGroup;
const { index: INDEX, summary: SUMMARY, alice: ALICE } = acmePortalFixtures(ACME);
const namesNothing = (what: string, body: string) => assert.deepEqual(inventoryHits(body, OUTPUT_ROWS), [], `${what} names the default configuration`);

async function portal() {
  const data: Sources = { index: async () => structuredClone(INDEX), summary: async () => structuredClone(SUMMARY), deploys: async () => [] };
  const server = await start({ port: 0, host: "127.0.0.1", config: ACME, data, now: () => Date.parse("2027-03-10T12:00:00.000Z"), log: () => {} });
  onTestFinished((() => server.close()) as () => void);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (path: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, { headers });
    return { status: res.status, body: await res.text() };
  };
}

test("every page names the acme domain and nothing of today's", async () => {
  const get = await portal();
  const pages = {
    apps: await get("/", ALICE),
    mine: await get("/mine", ALICE),
    whoami: await get("/whoami", ALICE),
    noIdentity: await get("/"),
    missing: await get("/nowhere", ALICE),
  };
  assert.deepEqual(
    Object.values(pages).map((p) => p.status),
    [200, 200, 200, 401, 404],
  );
  assert.match(pages.apps.body, new RegExp(`<a href="https://manuals\\.${ACME.domain.replaceAll(".", "\\.")}/">manuals</a>`));
  assert.match(pages.apps.body, new RegExp(`https://&lt;name&gt;\\.${ACME.domain.replaceAll(".", "\\.")}`));
  assert.match(pages.whoami.body, new RegExp(`\\*\\.${ACME.domain.replaceAll(".", "\\.")}`));
  assert.match(pages.noIdentity.body, new RegExp(`https://portal\\.${ACME.domain.replaceAll(".", "\\.")}`));
  for (const [name, page] of Object.entries(pages)) namesNothing(`the ${name} page`, page.body);
  // Index addresses outside the domain are refused: an index written for the default configuration is not acme's.
  assert.throws(() => checkIndex(JSON.parse(readFileSync(here("testdata/apps.json"), "utf8")), ACME.domain), /the app index is not valid: .*\.url/);
  assert.doesNotThrow(() => checkIndex(INDEX, ACME.domain));
  // The pure page functions take the domain they are given.
  const who = { username: ALICE["x-user"], groups: [GROUP], groupsNote: null };
  for (const page of [
    appsPage({ who, index: checkIndex(INDEX, ACME.domain), domain: ACME.domain }),
    whoamiPage({ who, domain: ACME.domain }),
    errorPage({ title: "x", message: "y", domain: ACME.domain }),
  ]) {
    namesNothing("a page", page);
    assert.ok(page.includes(ACME.domain));
  }
});

test("the check can fail: the same pages for today's configuration name today's domain", () => {
  const who = { username: "a@b.example", groups: [], groupsNote: null };
  assert.ok(inventoryHits(whoamiPage({ who, domain: TODAY.domain }), OUTPUT_ROWS).length > 0);
});

test("the data layer reads the acme buckets", async () => {
  const cfg = settings(ACME);
  assert.deepEqual(
    [cfg.manifestsBucket, cfg.deployLogBucket, cfg.accessLogBucket],
    ["offmenu-manifests-acme-offmenu", "offmenu-deploy-log-acme-offmenu", "offmenu-access-log-acme-offmenu"],
  );
  const reads: string[] = [];
  const storage: Storage = {
    getJson: async (bucket, name) => (reads.push(`${bucket}/${name}`), {}),
    list: async (bucket, prefix) => (reads.push(`${bucket}/${prefix}`), []),
  };
  const data = sources(cfg, { storage });
  await data.index();
  await data.summary();
  await data.deploys("manuals");
  assert.deepEqual(reads, [
    "offmenu-manifests-acme-offmenu/portal/apps.json",
    "offmenu-access-log-acme-offmenu/state/summary.json",
    "offmenu-deploy-log-acme-offmenu/manuals/",
  ]);
  assert.deepEqual(settings(TODAY).manifestsBucket, "offmenu-manifests-not-a-google-project");
  namesNothing("the settings", JSON.stringify(cfg));
});
