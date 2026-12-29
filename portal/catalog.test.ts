// Run: mise exec -- npx vitest run portal/catalog.test.ts
// The portal's catalog pages (/catalog, /catalog/<recipe>) on a fixture catalog (testdata/catalog.json:
// headers, a tier 0 recipe with no parameter; pinger, a tier 0 recipe with parameters; atlas, a tier 1 recipe with secrets,
// required parameters and a long manifest). The pages read no data source for the list, hold no credential, escape every
// value, and build the link only from values the filler accepted.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { test, onTestFinished } from "vitest";

import { loadConfig } from "../config/load.ts";
import type { PlatformConfig } from "../config/load.ts";
import { LOCAL_TEMPLATE } from "../generator/testdata/local/outputs.ts";
import { renderManifest } from "../recipes/fill.ts";
import type { Catalog } from "../recipes/catalog.ts";
import { appNameProblem, checkCatalog, fillContext, inputFor, MAX_LINK, newFileBase, readChoices } from "./catalog.ts";
import type { Sources } from "./data.ts";
import { start } from "./server.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig();
const ACME = loadConfig({ path: here("../examples/config/acme.json") });
const LOCAL = LOCAL_TEMPLATE;
const CATALOG: Catalog = checkCatalog(JSON.parse(readFileSync(here("testdata/catalog.json"), "utf8")));
const INDEX = JSON.parse(readFileSync(here("testdata/apps.json"), "utf8"));
const NOW = Date.parse("2027-03-10T12:00:00.000Z");
const b64 = (groups: unknown) => Buffer.from(JSON.stringify(groups)).toString("base64");
const ALICE = { "x-user": "alice@example.com", "x-user-groups": b64(["team-a"]) };
const entryOf = (name: string) => CATALOG.recipes.find((r) => r.name === name)!;

/** What a browser does with an attribute value. */
const unescape = (value: string) =>
  value
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const hrefs = (body: string) => [...body.matchAll(/<a href="([^"]*)"/g)].map((m) => unescape(m[1]));
const newFileLinks = (body: string) => hrefs(body).filter((h) => /\/new\//.test(h));

async function portal({
  config = TODAY,
  catalog = CATALOG,
  index = async () => structuredClone(INDEX),
}: { config?: PlatformConfig; catalog?: Catalog; index?: () => Promise<unknown> } = {}) {
  const calls: string[] = [];
  const data: Sources = {
    index: async () => (calls.push("index"), index()),
    summary: async () => (calls.push("summary"), null as never),
    deploys: async (app) => (calls.push(`deploys:${app}`), []),
  };
  // Bound to 127.0.0.1, where the requests go: on macOS another test file's server bound later to 127.0.0.1 on the same
  // ephemeral port shadows a wildcard listener, and a request then reached that server.
  const server = await start({ port: 0, host: "127.0.0.1", config, catalog, data, now: () => NOW, log: () => {} });
  onTestFinished((() => server.close()) as () => void);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string, headers: Record<string, string> = ALICE, init: RequestInit = {}) => {
    const res = await fetch(`${base}${path}`, { headers, ...init });
    return { status: res.status, headers: res.headers, body: await res.text() };
  };
  return { get, calls };
}

const textOf = (body: string) =>
  unescape(
    body
      .replace(/<style>[\s\S]*<\/style>/, "")
      .replace(/<\/?(code|strong|em|a|span|time)\b[^>]*>/g, "")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " "),
  );

// ---- the list ---------------------------------------------------------------------------------

test("/catalog: each recipe's name, what it is, tier, needs, the command and the link", async () => {
  const { get, calls } = await portal({ config: ACME });
  const page = await get("/catalog");
  assert.equal(page.status, 200);
  const text = textOf(page.body);
  for (const r of CATALOG.recipes) {
    assert.ok(text.includes(r.title) && text.includes(r.summary), r.name);
    assert.ok(page.body.includes(`<a href="/catalog/${r.name}">`), `a link to ${r.name}'s page`);
  }
  assert.match(text, /3 recipes/);
  // headers: tier 0, nothing more, the command and the link.
  assert.match(text, /Request headers .* Tier 0: no secret/);
  assert.match(text, /Sign-in no accounts/);
  assert.match(text, /nothing more: no data, no secret/);
  assert.ok(
    text.includes(
      "mise exec -- node cli/offmenu.ts install headers --name headers --owner alice@example.com --apps '<checkout of the manifest repository>/apps'",
    ),
  );
  // atlas: tier 1, services, secrets with who provides them, a conditional secret, outbound hosts, a group, required parameters.
  assert.match(text, /Tier 1: it holds secrets or reaches named hosts/);
  assert.match(text, /postgres 18 beside it/);
  assert.match(text, /secret ENCRYPTION_KEY: generated for you/);
  assert.match(text, /secret AWS_SECRET_ACCESS_KEY: you provide it/);
  assert.match(text, /secret GITHUB_APP_PRIVATE_KEY: you provide it \(only with githubAppId\)/);
  assert.match(text, /outbound hosts: .*api\.github\.com/);
  assert.match(text, /a group that may open it/);
  assert.match(text, /parameter tenantHost \(required\)/);
  assert.match(text, /parameter bootstrapServerUrl \(required\)/);
  // A recipe that needs input does not get a made-up command: the page points to its own page.
  assert.match(text, /Fill in the recipe's page to get the command/);
  assert.ok(!text.includes("install atlas"));
  // The list reads no data source at all.
  assert.deepEqual(calls, []);
});

test("the link's exact form, from the configuration's repository and branch, and the text it carries is the filler's", async () => {
  const { get } = await portal({ config: ACME });
  const page = await get("/catalog");
  const links = newFileLinks(page.body);
  assert.equal(links.length, 2, "headers and pinger have a default install; atlas needs input");
  const [headers] = links;
  const text = renderManifest(
    entryOf("headers"),
    entryOf("headers").template,
    inputFor({ username: "alice@example.com" }, readChoices(entryOf("headers"), new URLSearchParams())),
    fillContext(ACME),
  ).text;
  assert.equal(headers, `https://github.com/acme-tools/manifests/new/main/apps?filename=headers.yaml&value=${encodeURIComponent(text)}`);
  assert.ok(
    headers.startsWith(
      "https://github.com/acme-tools/manifests/new/main/apps?filename=headers.yaml&value=%23%20offmenu%20install%20headers%20(recipe%20version%201)%3A%20",
    ),
  );
  const url = new URL(headers);
  assert.equal(url.searchParams.get("filename"), "headers.yaml");
  assert.equal(url.searchParams.get("value"), text);
  // Today's configuration points at today's repository.
  const today = await (await portal()).get("/catalog");
  assert.ok(
    newFileLinks(today.body)[0].startsWith(`https://github.com/${TODAY.manifests.repository}/new/${TODAY.manifests.branch}/apps?filename=headers.yaml&value=`),
  );
  assert.ok(!today.body.includes("acme-tools"));
});

test("the page shows the manifest text, and the text is what install writes: the header line, the owner, the filled template", async () => {
  const { get } = await portal({ config: ACME });
  const page = await get("/catalog/headers");
  assert.equal(page.status, 200);
  const pre = [...page.body.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].map((m) => unescape(m[1]));
  assert.equal(pre.length, 2, "the command and the manifest");
  const manifest = pre[1];
  assert.equal(new URL(newFileLinks(page.body)[0]).searchParams.get("value"), manifest, "the link carries exactly the text shown");
  assert.match(manifest, /^# offmenu install headers \(recipe version 1\): offmenu install headers --name headers --owner alice@example\.com\nname: headers\n/);
  assert.match(manifest, /\nowner: alice@example\.com\nsource:\n {2}laptop: true\naccess:\n {2}users:\n {4}- alice@example\.com\n/);
  assert.ok(manifest.endsWith(`${entryOf("headers").template}`));
});

// ---- one recipe, with choices -----------------------------------------------------------------

test("/catalog/<recipe>: the form, the parameters, and the command and manifest for the visitor's choices", async () => {
  const { get } = await portal({ config: ACME });
  const page = await get("/catalog/pinger?name=p1&param.mode=loud&param.greeting=Hi%20there&param.contact=bob%40example.com");
  assert.equal(page.status, 200);
  assert.match(page.body, /<form method="get" action="\/catalog\/pinger">/);
  assert.match(page.body, /<select id="param\.mode" name="param\.mode">.*<option value="loud" selected>loud<\/option>/);
  assert.match(page.body, /<input id="name" name="name" value="p1"/);
  assert.match(page.body, /<input id="param\.greeting" name="param\.greeting" value="Hi there"/);
  const [command, manifest] = [...page.body.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].map((m) => unescape(m[1]));
  assert.equal(
    command,
    "mise exec -- node cli/offmenu.ts install pinger --name p1 --owner alice@example.com --param contact=bob@example.com --param 'greeting=Hi there' --param mode=loud --apps '<checkout of the manifest repository>/apps'",
  );
  assert.match(manifest, /\n {2}WHOAMI_NAME: 'Hi there'\n {2}MODE: 'loud'\n {2}WORKERS: '2'\n {2}CONTACT: 'bob@example\.com'\n/);
  assert.equal(new URL(newFileLinks(page.body)[0]).searchParams.get("filename"), "p1.yaml");
  // The defaults need no choice at all.
  const plain = await get("/catalog/pinger");
  assert.match(plain.body, /--name pinger --owner alice@example\.com --apps/);
  assert.ok(!/CONTACT/.test(plain.body), "an optional parameter with no value adds no line");
  assert.match(plain.body, /placeholder="default Hello"/);
});

test("a tier 1 recipe with required parameters and a group: the page asks for them, and gives the text to paste when the link would be too long", async () => {
  const { get } = await portal({ config: ACME });
  const empty = await get("/catalog/atlas");
  assert.equal(empty.status, 200);
  assert.match(empty.body, /<input id="group" name="group"/);
  assert.match(empty.body, /<input id="param\.tenantHost" name="param\.tenantHost" value="" placeholder="required"/);
  assert.ok(!/<pre>/.test(empty.body), "no command and no manifest until the required values are given");
  assert.deepEqual(newFileLinks(empty.body), []);
  assert.match(textOf(empty.body), /--param tenantHost: is required/);
  const full = await get("/catalog/atlas?group=team-a&param.tenantHost=example.twingate.com&param.bootstrapServerUrl=https%3A%2F%2Fatlas.example.com");
  assert.equal(full.status, 200);
  const pre = [...full.body.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].map((m) => unescape(m[1]));
  assert.match(
    pre[0],
    /^mise exec -- node cli\/offmenu\.ts install atlas --name atlas --owner alice@example\.com --group team-a --param bootstrapServerUrl=https:\/\/atlas\.example\.com --param tenantHost=example\.twingate\.com --apps /,
  );
  assert.match(pre[1], /NODE_OPTIONS: /);
  const [link] = newFileLinks(full.body);
  assert.ok(link.length <= MAX_LINK && new URL(link).searchParams.get("value") === pre[1]);
});

test("a manifest too long for a link: the file name only, and the text on the page to paste", async () => {
  const long = structuredClone(CATALOG);
  const headers = long.recipes.find((r) => r.name === "headers")!;
  headers.template = `# ${"padding ".repeat(1200)}\n${headers.template}`;
  const { get } = await portal({ config: ACME, catalog: checkCatalog(long) });
  const page = await get("/catalog/headers");
  assert.deepEqual(newFileLinks(page.body), ["https://github.com/acme-tools/manifests/new/main/apps?filename=headers.yaml"]);
  assert.match(textOf(page.body), /too long for a link, so paste the text below/);
  const manifest = unescape([...page.body.matchAll(/<pre>([\s\S]*?)<\/pre>/g)][1][1]);
  assert.ok(encodeURIComponent(manifest).length > MAX_LINK && manifest.includes("padding padding"));
  assert.match(manifest, /\nowner: alice@example\.com\n/);
});

test("the 8,000-character cap: a link is made at the cap and not above it", async () => {
  const filler = (n: number) => `# ${"a".repeat(n)}\n`;
  const entry = { ...entryOf("headers"), template: filler(0) + entryOf("headers").template };
  const base = newFileBase(ACME)!;
  const { newFileLink } = await import("./catalog.ts");
  const prefix = `${base}?filename=x.yaml&value=`.length;
  const exact = newFileLink(base, "x", "a".repeat(MAX_LINK - prefix));
  assert.equal(exact.url.length, MAX_LINK);
  assert.ok(exact.withText);
  const over = newFileLink(base, "x", "a".repeat(MAX_LINK - prefix + 1));
  assert.equal(over.url, `${base}?filename=x.yaml`);
  assert.ok(!over.withText);
  assert.ok(entry.template.length > 0);
});

// ---- the local profile ------------------------------------------------------------------------

test("on a laptop: the command with no --apps, no link, a word that says so, and tier 1 marked cloud only", async () => {
  const { get } = await portal({ config: LOCAL });
  const list = await get("/catalog");
  assert.equal(list.status, 200);
  assert.deepEqual(newFileLinks(list.body), []);
  assert.ok(!list.body.includes("github.com/") || hrefs(list.body).every((h) => !/\/new\//.test(h)));
  const text = textOf(list.body);
  assert.ok(text.includes("mise exec -- node cli/offmenu.ts install headers --name headers --owner alice@example.com"));
  assert.ok(!text.includes("--apps"));
  assert.match(text, /the command writes the manifest and deploys at once\. There is no manifest repository, so there is no link/i);
  assert.match(text, /Cloud only: it does not run on a laptop/);
  assert.match(text, /needs secrets, which a laptop installation has no store for/);
  assert.ok(!text.includes("install atlas"), "no command for a recipe that cannot run there");
  const one = await get("/catalog/headers");
  assert.deepEqual(newFileLinks(one.body), []);
  assert.ok(!one.body.includes("filename="));
  assert.ok(!textOf(one.body).includes("Twingate"), "a laptop page names no Twingate");
  // The wording a laptop's other pages carry is here too: addresses come from siteUrl.
  assert.match(one.body, /http:\/\/&lt;name&gt;\.offmenu\.localhost/);
  assert.ok(!/https:\/\/<?&?l?t?;?name/.test(one.body));
});

test("a configuration with an odd repository or branch gets no link, and says so", async () => {
  for (const manifests of [
    { ...ACME.manifests, repository: "not a repo" },
    { ...ACME.manifests, repository: "a/b/c" },
    { ...ACME.manifests, branch: "main?x=1" },
    { ...ACME.manifests, branch: "../x" },
  ]) {
    const config = { ...ACME, manifests } as PlatformConfig;
    assert.equal(newFileBase(config), null, JSON.stringify(manifests));
    const { get } = await portal({ config });
    const page = await get("/catalog/headers");
    assert.deepEqual(newFileLinks(page.body), []);
    assert.match(textOf(page.body), /The link to the manifest repository is not available: this installation names none/);
    assert.match(page.body, /<pre>mise exec/);
  }
});

// ---- escaping and validation ------------------------------------------------------------------

const HOSTILE = `<script>alert(1)</script>"'><img src=x onerror=alert(2)>&amp;`;

test("every value of the catalog is escaped, and a hostile address is not a link", async () => {
  const base = structuredClone(CATALOG);
  const bad = base.recipes.find((r) => r.name === "atlas")!;
  Object.assign(bad, { title: HOSTILE, summary: HOSTILE, license: HOSTILE, homepage: "javascript:alert(1)" });
  bad.image.tag = HOSTILE;
  bad.needs.egressHosts = [HOSTILE];
  bad.needs.services = { '<i>"&': 1 };
  bad.needs.secrets[0].name = HOSTILE;
  bad.needs.secrets[0].description = HOSTILE;
  bad.parameters.tenantHost.description = HOSTILE;
  bad.signIn.headers = [HOSTILE];
  const catalog = checkCatalog(structuredClone(base));
  const { get } = await portal({ config: ACME, catalog });
  for (const path of ["/catalog", "/catalog/atlas", `/catalog/atlas?name=${encodeURIComponent(HOSTILE)}`]) {
    const page = await get(path);
    assert.equal(page.status, 200, path);
    const body = page.body.replace(/<style>[\s\S]*<\/style>/, "");
    assert.ok(!/<script|<img/i.test(body), `${path}: no raw tag`);
    assert.ok(!/onerror=alert\(2\)>/.test(body.replace(/&lt;img[^&]*onerror=alert\(2\)&gt;/g, "")), path);
    assert.ok(body.includes("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&gt;&lt;img"), `${path}: shown, escaped`);
    assert.ok(!hrefs(page.body).some((h) => h.startsWith("javascript:")), `${path}: no script link`);
  }
});

test("a catalog that is not in shape is refused whole", () => {
  const good = JSON.parse(readFileSync(here("testdata/catalog.json"), "utf8"));
  const edit = (change: (c: any) => void) => {
    const c = structuredClone(good);
    change(c);
    return () => checkCatalog(c);
  };
  assert.doesNotThrow(() => checkCatalog(good));
  assert.throws(
    edit((c) => (c.format = 2)),
    /expected \{format: 1/,
  );
  assert.throws(
    edit((c) => (c.recipes[0].name = "Bad Name")),
    /recipes\[0\]\.name/,
  );
  assert.throws(
    edit((c) => c.recipes.push(structuredClone(c.recipes[0]))),
    /atlas twice/,
  );
  assert.throws(
    edit((c) => (c.recipes[1].tier = 7)),
    /headers\.tier/,
  );
  assert.throws(
    edit((c) => (c.recipes[1].template = 5)),
    /headers\.template/,
  );
  assert.throws(
    edit((c) => (c.recipes[0].parameters.tenantHost.type = "shell")),
    /parameters\.tenantHost/,
  );
  assert.throws(
    edit((c) => (c.recipes[0].needs.secrets[0].from = "elsewhere")),
    /needs\.secrets/,
  );
});

test("query values are data: only the recipe's own keys are read, each checked by the filler's rules, and a bad one reaches no command, link or text", async () => {
  const { get } = await portal({ config: ACME });
  const q = (pairs: Record<string, string>) => `/catalog/pinger?${new URLSearchParams(pairs)}`;
  const cases: [string, Record<string, string>, RegExp][] = [
    ["a script in a pattern parameter", { "param.greeting": "<script>alert(1)</script>" }, /parameter greeting .*must match \^\[A-Za-z0-9 \]\{1,40\}\$/],
    ["a script with quotes", { "param.greeting": HOSTILE }, /parameter greeting .*holds a quote/],
    ["a value not in the enum", { "param.mode": "<b>x</b>" }, /parameter mode .*must be one of: quiet, loud/],
    ["an integer that is not one", { "param.workers": "2; rm -rf /" }, /parameter workers .*must be a whole number in decimal/],
    ["an address that is not one", { "param.contact": "a@b" }, /parameter contact /],
    ["a quote", { "param.greeting": "it's" }, /parameter greeting .*holds a quote/],
    ["a template token", { "param.greeting": "{{owner}}" }, /holds "\{\{" or "\}\}"/],
    ["a newline", { "param.greeting": "a\nname: x" }, /parameter greeting .*newline/],
    ["a bad name", { name: HOSTILE }, /name .*must be 1 to 20 lower-case letters/],
    ["a reserved name", { name: "kube-thing" }, /reserved for the platform/],
    ["a long name", { name: "a".repeat(21) }, /name .*must be 1 to 20/],
    ["a secret-looking value", { "param.greeting": "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }, /parameter greeting/],
  ];
  for (const [what, pairs, expected] of cases) {
    const page = await get(q(pairs));
    assert.equal(page.status, 200, what);
    assert.match(textOf(page.body), expected, what);
    assert.ok(!/<pre>/.test(page.body), `${what}: no command and no manifest`);
    assert.deepEqual(newFileLinks(page.body), [], `${what}: no link`);
    const body = page.body.replace(/<style>[\s\S]*<\/style>/, "");
    assert.ok(!/<script|<img|<b>/i.test(body), `${what}: nothing reflected raw`);
    const value = Object.values(pairs)[0];
    assert.ok(![...body.matchAll(/value="([^"]*)"/g)].some((m) => unescape(m[1]) === value), `${what}: not put back in the form`);
  }
  // Unknown keys are ignored, and never shown. A key given twice is refused.
  const unknown = await get("/catalog/pinger?evilkey=%3Cscript%3E&param.zzzz=1&group=x");
  assert.match(unknown.body, /<pre>mise exec/);
  assert.ok(!unknown.body.includes("evilkey") && !unknown.body.includes("zzzz"));
  const twice = await get("/catalog/pinger?name=aa&name=bb");
  assert.match(textOf(twice.body), /name: given more than once/);
  assert.ok(!/<pre>/.test(twice.body));
  // An empty value is no value.
  const blank = await get("/catalog/pinger?name=&param.mode=");
  assert.match(blank.body, /--name pinger /);
});

test("the app name rule", () => {
  for (const ok of ["a", "my-app", "a1-b2"]) assert.equal(appNameProblem(ok), null, ok);
  for (const bad of ["", "A", "1a", "a--b", "a-", "a".repeat(21), "offmenu-x", "twingate", "kube-system", "flux2", "a_b"])
    assert.notEqual(appNameProblem(bad), null, bad);
});

// ---- name taken, unknown recipes, identity ----------------------------------------------------

test("name taken: from the app index, and when the index cannot be read the page says so and still works", async () => {
  const { get, calls } = await portal();
  const taken = await get("/catalog/headers?name=notes");
  assert.equal(taken.status, 200);
  assert.match(textOf(taken.body), /The name notes is taken: an app has it already/);
  const free = await get("/catalog/headers?name=brand-new");
  assert.ok(!/is taken/.test(free.body));
  assert.deepEqual(calls, ["index", "index"]);
  const down = await portal({ index: async () => Promise.reject(new Error("storage is down")) });
  const page = await down.get("/catalog/headers");
  assert.equal(page.status, 200);
  assert.match(textOf(page.body), /cannot say whether the name headers is taken/);
  assert.match(page.body, /<pre>mise exec/);
  const list = await down.get("/catalog");
  assert.equal(list.status, 200);
  assert.deepEqual(down.calls, ["index"], "the list never reads the index");
});

test("an unknown recipe, an odd path, no identity, a write", async () => {
  const { get, calls } = await portal();
  const missing = await get("/catalog/nothing-here");
  assert.equal(missing.status, 404);
  assert.match(textOf(missing.body), /No such recipe/);
  assert.equal((await get("/catalog/Bad_Name")).status, 404);
  assert.equal((await get("/catalog/headers/extra")).status, 404);
  assert.equal((await get("/catalog/")).status, 404);
  assert.deepEqual(calls, [], "none of them reads data");
  for (const path of ["/catalog", "/catalog/headers"]) {
    const none = await get(path, {});
    assert.equal(none.status, 401, path);
    assert.ok(!none.body.includes("Request headers"), `${path}: nothing shown without identity`);
    const post = await get(path, ALICE, { method: "POST", body: "x=1" });
    assert.equal(post.status, 405, path);
  }
  const forged = await get("/catalog/headers?owner=mallory%40example.com&x-user=mallory%40example.com", {
    ...ALICE,
    "x-forwarded-user": "mallory@example.com",
  });
  assert.ok(!forged.body.includes("mallory"), "the owner is the verified X-User only");
  assert.match(forged.body, /--owner alice@example\.com/);
});

// ---- the portal's own rules -------------------------------------------------------------------

test("the catalog pages keep the portal's headers; only the recipe page lets its own form send", async () => {
  const { get } = await portal();
  const home = await get("/");
  for (const path of ["/catalog", "/catalog/headers", "/catalog/pinger?name=x1"]) {
    const page = await get(path);
    for (const name of ["cache-control", "referrer-policy", "x-content-type-options", "x-frame-options", "content-type"])
      assert.equal(page.headers.get(name), home.headers.get(name), `${path}: ${name}`);
    const csp = page.headers.get("content-security-policy")!;
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(!/script-src/.test(csp) && !/<script/i.test(page.body), `${path}: no script`);
    assert.equal(
      csp,
      path === "/catalog"
        ? home.headers.get("content-security-policy")
        : home.headers.get("content-security-policy")!.replace("form-action 'none'", "form-action 'self'"),
    );
    assert.ok(!/ on[a-z]+=|style="/.test(page.body.replace(/<style>[\s\S]*<\/style>/, "")), `${path}: no inline handler or style`);
  }
});

test("the other pages are the same, and each links to the catalog", async () => {
  const { get } = await portal();
  const link = `<a href="/catalog">Catalog</a>`;
  for (const path of ["/", "/mine", "/whoami"]) {
    const page = await get(path);
    assert.equal(page.status, 200);
    assert.ok(page.body.includes(link), `${path} links to the catalog`);
    assert.equal(
      page.body.match(/<nav[\s\S]*?<\/nav>/)![0],
      `<nav aria-label="Portal"><a href="/"${path === "/" ? ' aria-current="page"' : ""}>Apps I can open</a><a href="/mine"${path === "/mine" ? ' aria-current="page"' : ""}>Apps I own</a>${link}<a href="/whoami"${path === "/whoami" ? ' aria-current="page"' : ""}>Who am I</a></nav>`,
    );
  }
  assert.match((await get("/whoami")).body, /<dt>Username<\/dt><dd>alice@example\.com<\/dd>/);
  assert.equal((await get("/healthz")).body, "ok\n");
  assert.equal((await get("/nowhere")).status, 404);
});

test("the catalog adds no data read, no write and no outbound call: /catalog reads nothing, /catalog/<recipe> reads the app index only", async () => {
  const { get, calls } = await portal();
  await get("/catalog");
  assert.deepEqual(calls, []);
  await get("/catalog/pinger?param.mode=loud");
  assert.deepEqual(calls, ["index"]);
  const source = readFileSync(here("catalog.ts"), "utf8") + readFileSync(here("server.ts"), "utf8");
  assert.ok(
    !/\bfetch\(|node:https\b|node:net\b|node:tls|node:dns|node:dgram|process\.env\.[A-Z_]*(TOKEN|KEY|SECRET)/.test(source.replace(/import type[^\n]*\n/g, "")),
    "no request out, no credential read",
  );
});

test("the real catalog.json is valid and the portal serves it with no catalog injected", async () => {
  const real = checkCatalog(JSON.parse(readFileSync(here("../recipes/catalog.json"), "utf8")));
  assert.ok(real.recipes.length >= 1);
  const data: Sources = { index: async () => structuredClone(INDEX), summary: async () => null as never, deploys: async () => [] };
  const server = await start({ port: 0, host: "127.0.0.1", config: ACME, data, log: () => {} });
  onTestFinished((() => server.close()) as () => void);
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/catalog`, { headers: ALICE });
  const body = await res.text();
  for (const r of real.recipes) assert.ok(body.includes(`<a href="/catalog/${r.name}">`), r.name);
});
