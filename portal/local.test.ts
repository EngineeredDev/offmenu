// Run: mise exec -- npx vitest run portal/local.test.ts
// The portal's reads in the no-credentials mode (`storage.credentials: "none"`, the
// local profile): the endpoint from `storage.endpoint`, no token exchange and no Authorization header,
// and a missing visit summary reads as "no visit data" where the cloud profile says unavailable.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, onTestFinished } from "vitest";

import { loadConfig } from "../config/load.ts";
import { siteUrl } from "../generator/records.ts";
import { LOCAL_TEMPLATE } from "../generator/testdata/local/outputs.ts";
import { settings, sources } from "./data.ts";
import { checkIndex } from "./portal.ts";
import { start } from "./server.ts";

const TODAY = loadConfig({ path: new URL("../generator/platform.json", import.meta.url).pathname });
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const ALICE = { "x-user": "alice@example.com", "x-user-groups": b64(["team-a"]) };

const INDEX = {
  v: 1,
  apps: [
    {
      name: "notes",
      description: "A notes API.",
      owner: "alice@example.com",
      coOwner: null,
      type: "container",
      kind: "web",
      url: "http://notes.offmenu.localhost/",
      access: { everyone: false, groups: ["team-a"], users: [] },
      asleepSince: null,
    },
  ],
};

/**
 * The local profile's S3 server as the portal reads it, path-style, unsigned: it fails any request
 * that carries an Authorization header. GET /<bucket>/<key> reads an object; GET /<bucket>?list-type=2 lists one deploy
 * record under the prefix.
 */
async function emulator(objects: Record<string, unknown>) {
  const seen: { path: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    seen.push({ path: url.pathname, authorization: req.headers.authorization });
    const date = { date: new Date().toUTCString() };
    const xml = (status: number, body: string) => res.writeHead(status, { "content-type": "application/xml", ...date }).end(body);
    if (req.headers.authorization !== undefined) return xml(403, "<Error><Code>AccessDenied</Code></Error>");
    const [, bucket, ...rest] = url.pathname.split("/");
    if (rest.length) {
      const key = `${bucket}/${decodeURIComponent(rest.join("/"))}`;
      if (!(key in objects)) return xml(404, "<Error><Code>NoSuchKey</Code></Error>");
      const body = JSON.stringify(objects[key]);
      return res.writeHead(200, { "content-type": "application/json", etag: '"0123456789abcdef0123456789abcdef"', ...date }).end(body);
    }
    if (url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      return xml(
        200,
        `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${prefix}20261201T100000Z-aaaaaaaaaaaa.json</Key><LastModified>2026-12-01T10:00:01.000Z</LastModified><ETag>"0123456789abcdef0123456789abcdef"</ETag><Size>2</Size></Contents></ListBucketResult>`,
      );
    }
    xml(400, "<Error><Code>InvalidRequest</Code></Error>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished((() => server.close()) as () => void);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const M = LOCAL_TEMPLATE.manifests.bucket;
const L = LOCAL_TEMPLATE.accessLog.bucket;

test("settings: the endpoint and the credentials mode come from the configuration; today's are Google's", () => {
  const local = settings(LOCAL_TEMPLATE);
  assert.equal(local.storageUrl, "http://storage.offmenu-storage.svc.cluster.local:4443");
  assert.equal(local.storageCredentials, "none");
  assert.equal(local.profile, "local");
  const cloud = settings(TODAY);
  assert.equal(cloud.storageUrl, "https://storage.googleapis.com");
  assert.equal(cloud.storageCredentials, "google");
});

test("no credentials: the index and the deploy listing are read with no Authorization header and no token exchange; the credential file is never read", async () => {
  const e = await emulator({ [`${M}/portal/apps.json`]: INDEX });
  // credentials points at a file that does not exist: reading it would throw.
  const cfg = { ...settings(LOCAL_TEMPLATE), storageUrl: e.url, credentials: "/no/such/credentials.json" };
  const data = sources(cfg);
  assert.deepEqual(await data.index(), INDEX);
  assert.equal((await data.deploys("notes")).length, 1);
  assert.deepEqual(
    e.seen.map((r) => decodeURIComponent(r.path)),
    [`/${M}/portal/apps.json`, `/${LOCAL_TEMPLATE.deployLog.bucket}`],
  );
  assert.ok(e.seen.every((r) => r.authorization === undefined));
});

test("a missing visit summary is null (no visit data) in the local profile; a missing index is still an error", async () => {
  const e = await emulator({});
  const data = sources({ ...settings(LOCAL_TEMPLATE), storageUrl: e.url });
  assert.equal(await data.summary(), null);
  await assert.rejects(data.index(), /apps\.json: HTTP 404/);
  const present = await emulator({ [`${L}/state/summary.json`]: { v: 1 } });
  assert.deepEqual(await sources({ ...settings(LOCAL_TEMPLATE), storageUrl: present.url }).summary(), { v: 1 });
});

test("the cloud profile still reports a missing visit summary as an error, and sends its token (unchanged)", async () => {
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished((() => server.close()) as () => void);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const data = sources({ ...settings(TODAY), storageUrl: url }, { token: async () => "tok" });
  await assert.rejects(data.summary(), /state\/summary\.json: HTTP 404/);
  assert.deepEqual(seen, ["Bearer tok"]);
});

test("/mine in the local profile: no visit data is said so, the deploy list is shown, nothing is called unavailable", async () => {
  const e = await emulator({ [`${M}/portal/apps.json`]: INDEX });
  const config = { ...LOCAL_TEMPLATE };
  const server = await start({
    port: 0,
    host: "127.0.0.1",
    config,
    data: sources({ ...settings(config), storageUrl: e.url }),
    now: () => Date.parse("2026-12-01T12:00:00.000Z"),
    log: () => {},
  });
  onTestFinished((() => server.close()) as () => void);
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mine`, { headers: ALICE });
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.match(body, /<dt>Last visit<\/dt><dd><span class="note">no visit data<\/span><\/dd>/);
  assert.match(body, /sha256:aaaaaaaaaaaa/);
  assert.ok(!body.includes("unavailable"));
});

test("the app index in the local profile has http URLs, with the laptop port when it is not 80; the cloud profile's stay https", () => {
  const indexAt = (url: string) => ({ ...INDEX, apps: [{ ...INDEX.apps[0], url }] });
  const local = (port: number) => ({ ...LOCAL_TEMPLATE, local: { ...LOCAL_TEMPLATE.local!, port } });
  assert.equal(siteUrl(local(80), "notes.offmenu.localhost"), "http://notes.offmenu.localhost/");
  assert.equal(siteUrl(local(8080), "notes.offmenu.localhost"), "http://notes.offmenu.localhost:8080/");
  assert.equal(siteUrl(TODAY, "notes.offmenu.int"), "https://notes.offmenu.int/");
  const urlOf = (config: typeof LOCAL_TEMPLATE) => (app: string) => siteUrl(config, `${app}.${config.domain}`);
  assert.equal(checkIndex(INDEX, "offmenu.localhost", urlOf(local(80))).apps.length, 1);
  assert.equal(checkIndex(indexAt("http://notes.offmenu.localhost:8080/"), "offmenu.localhost", urlOf(local(8080))).apps.length, 1);
  assert.throws(() => checkIndex(INDEX, "offmenu.localhost", urlOf(local(8080))), /notes\.url/, "the port must be the configuration's");
  assert.throws(
    () => checkIndex(indexAt("https://notes.offmenu.localhost/"), "offmenu.localhost", urlOf(local(80))),
    /notes\.url/,
    "https is not the local URL",
  );
  // Without a rule the check is the cloud's, as it always was.
  assert.throws(() => checkIndex(INDEX, "offmenu.localhost"), /notes\.url/);
  assert.equal(checkIndex(indexAt("https://notes.offmenu.localhost/"), "offmenu.localhost").apps.length, 1);
});

test("the pages in the local profile name no Twingate and no https URL; the 401 page says where to choose a user", async () => {
  const e = await emulator({ [`${M}/portal/apps.json`]: INDEX });
  const config = { ...LOCAL_TEMPLATE, local: { ...LOCAL_TEMPLATE.local!, port: 8080 } };
  const server = await start({
    port: 0,
    host: "127.0.0.1",
    config,
    data: sources({ ...settings(config), storageUrl: e.url }),
    now: () => Date.parse("2026-12-01T12:00:00.000Z"),
    log: () => {},
  });
  onTestFinished((() => server.close()) as () => void);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bodies = [
    await (await fetch(`${base}/`)).text(),
    await (await fetch(`${base}/`, { headers: ALICE })).text(),
    await (await fetch(`${base}/whoami`, { headers: ALICE })).text(),
    await (await fetch(`${base}/nowhere`, { headers: ALICE })).text(),
  ];
  for (const body of bodies) {
    assert.ok(!body.includes("Twingate"), body);
    assert.ok(!body.includes("https://"), body);
  }
  assert.match(bodies[0], /Choose a user at http:\/\/offmenu\.localhost:8080\/\.offmenu\/identity, then open http:\/\/portal\.offmenu\.localhost:8080\//);
  assert.match(bodies[1], /Signed in as <strong>alice@example\.com<\/strong>\./);
  assert.match(bodies[1], /Every app is at <code>http:\/\/&lt;name&gt;\.offmenu\.localhost:8080<\/code>/);
});

// The local profile on S3 reads its in-cluster server unsigned, through a store that writes nothing.
test("s3, local: the index and the deploy listing are read unsigned (no Authorization header, no token exchange)", async () => {
  const { fakeS3 } = await import("../providers/storage/testdata/fake-s3.ts");
  const { storage } = await import("./data.ts");
  const s3 = fakeS3({ buckets: ["offmenu-manifests-offmenu-local", "offmenu-deploy-log-offmenu-local"] });
  s3.put("offmenu-manifests-offmenu-local", "portal/apps.json", JSON.stringify({ apps: [] }));
  s3.put("offmenu-deploy-log-offmenu-local", "notes/1.json", "{}");
  const cfg = {
    ...settings(LOCAL_TEMPLATE),
    storageProvider: "s3" as const,
    storageCredentials: "none" as const,
    s3: { region: "us-east-1", pathStyle: true },
    storageUrl: s3.endpoint,
  };
  const read = storage(cfg, { fetchImpl: s3.fetchImpl as never, token: async () => assert.fail("no token in the local profile") });
  assert.deepEqual(await read.getJson("offmenu-manifests-offmenu-local", "portal/apps.json"), { apps: [] });
  assert.deepEqual(
    (await read.list("offmenu-deploy-log-offmenu-local", "notes/")).map((i) => i.name),
    ["notes/1.json"],
  );
  assert.ok(s3.requests.every((r) => !("authorization" in r.headers)));
});
