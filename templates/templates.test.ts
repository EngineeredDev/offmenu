// Run: mise exec -- npx vitest run templates/
// Each starter template is what its README says, follows the platform's contract, names no
// installation, person or company, and its app shows the visitor from X-User. oss-check does not scan templates/
// (it runs the acme configuration through the tools), so the no-installation-value check is here.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterAll, describe, test } from "vitest";

import { inventoryHits, SHARED_ROWS } from "../config/assumptions.ts";
import { checkStaticFolder, secretReason } from "../cli/lib/deploy.ts";
import { fill, listTemplates, readTemplate } from "../cli/lib/new.ts";
import { loadManifestText } from "../manifest/validate.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { loadConfig } from "../config/load.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here(".");
const LOCAL = loadConfig({ path: here("../examples/config/local.json") });
const TOKENS = { name: "demo-app", owner: "alice@example.com", portal: "http://portal.offmenu.localhost/whoami" };
const CONTAINER = ["node-sqlite", "python-web"];

const files = (template: string): string[] =>
  readdirSync(join(ROOT, template), { recursive: true })
    .map(String)
    .filter((path) => statSync(join(ROOT, template, path)).isFile())
    .sort();
const text = (template: string, path: string) => readFileSync(join(ROOT, template, path), "utf8");

/** What a template or its README may not name: a person, a company, an installation's host. */
const NAMES = /twingate|olivia|platform-owner|acme|google|gmail|github\.com|\.int\b|@(?!example\.com|sha256:)/i;

test("the templates are the three", () => {
  assert.deepEqual(listTemplates(), ["node-sqlite", "python-web", "static"]);
});

describe("every template", () => {
  for (const template of ["static", "node-sqlite", "python-web"]) {
    describe(`template ${template}`, () => {
      test("its README's file table lists the files of the app folder, no more and no less", () => {
        const listed = [...text(template, "README.md").matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]).sort();
        assert.deepEqual(
          listed,
          files(template).filter((path) => path !== "manifest.yaml"),
        );
      });

      test("the manifest is valid for the local installation once new has filled it in, and is closed, tier 0 and owner-only", () => {
        const manifest = fill(readTemplate(template).manifest, TOKENS, true);
        const { manifest: parsed, errors } = loadManifestText("demo-app.yaml", manifest, { settings: settingsFrom(LOCAL) });
        assert.deepEqual(errors, []);
        assert.equal(parsed?.tier, 0);
        assert.deepEqual(parsed?.access, { users: ["alice@example.com"] });
        assert.deepEqual(parsed?.source, { laptop: true });
      });

      test("only the three tokens, and no installation value, person or company", () => {
        for (const path of files(template)) {
          const body = text(template, path);
          for (const token of body.match(/\{\{[^}]*\}\}/g) ?? []) assert.ok(["{{name}}", "{{owner}}", "{{portal}}"].includes(token), `${path}: ${token}`);
          assert.deepEqual(inventoryHits(fill(body, TOKENS), SHARED_ROWS), [], path);
          assert.equal(fill(body, TOKENS).match(NAMES)?.[0], undefined, `${path} names ${fill(body, TOKENS).match(NAMES)?.[0]}`);
          assert.equal(secretReason(path), null, `${path} looks like a secret file to the deploy command`);
        }
      });

      test("the README says which header carries the visitor, and the rules a new app must keep", () => {
        const readme = text(template, "README.md");
        assert.match(readme, /X-User/);
        assert.match(readme, /Never write a login|No login/);
        assert.match(readme, /Who may open it/);
      });
    });
  }

  test("static: the folder passes the deploy command's static checks; the page asks /_offmenu/whoami and keeps the portal's link for when it cannot", () => {
    const dist = mkdtempSync(join(tmpdir(), "offmenu-template-static-"));
    try {
      const { files: site } = readTemplate("static");
      assert.deepEqual(
        site.map((file) => file.path),
        ["README.md", "site/index.html"],
      );
      const page = fill(site.find((file) => file.path === "site/index.html")!.text, TOKENS);
      assert.match(page, /<p id="elsewhere" hidden>.*href="http:\/\/portal\.offmenu\.localhost\/whoami"/);
      assert.match(page, /fetch\("\/_offmenu\/whoami"/);
      assert.match(page, /\.textContent = who\.user;/);
      assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|<script src|cannot read the/);
      rmSync(dist, { recursive: true });
      cpFolder(join(ROOT, "static", "site"), dist);
      assert.deepEqual(checkStaticFolder(dist).files, ["index.html"]);
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  // [what /_offmenu/whoami does, what the first paragraph then says, whether the portal's link shows]
  const answers: [string, () => Promise<Response>, string, boolean][] = [
    ["answers alice", async () => Response.json({ user: "alice@example.com" }), "Hello, alice@example.com.", false],
    ["answers a name that looks like HTML", async () => Response.json({ user: "<img src=x onerror=alert(1)>" }), "Hello, <img src=x onerror=alert(1)>.", false],
    ["answers user null", async () => Response.json({ user: null }), "The platform sent no name with this request.", false],
    [
      "is an older static server: the site's index.html with 200",
      async () => new Response("<!doctype html><p>page</p>", { headers: { "content-type": "text/html" } }),
      "This page could not ask",
      true,
    ],
    ["answers 404", async () => new Response("not found", { status: 404, headers: { "content-type": "text/html" } }), "This page could not ask", true],
    ["answers 500 in JSON", async () => Response.json({ error: "x" }, { status: 500 }), "This page could not ask", true],
    ["cannot be reached (the page opened from a file)", () => Promise.reject(new TypeError("Failed to fetch")), "This page could not ask", true],
  ];
  for (const [what, answer, says, link] of answers) {
    test(`static: the page's script, when /_offmenu/whoami ${what}`, async () => {
      const page = fill(readTemplate("static").files.find((file) => file.path === "site/index.html")!.text, TOKENS);
      const { visitor, elsewhere, asked } = await runStaticPage(page, answer);
      assert.deepEqual(asked, ["/_offmenu/whoami"]);
      assert.ok(visitor.text.startsWith(says), visitor.text);
      assert.equal(!elsewhere.hidden, link);
      if (says.startsWith("Hello, ")) assert.equal(visitor.strong, says.slice(7, -1), "the name is the text of one <strong>");
    });
  }

  for (const template of CONTAINER) {
    test(`${template}: the Dockerfile follows the image contract`, () => {
      const dockerfile = text(template, "Dockerfile");
      const lines = dockerfile.split("\n").filter((line) => /^[A-Z]+ /.test(line.replace(/\\$/, "")) && !line.startsWith("#"));
      const from = lines.filter((line) => line.startsWith("FROM "));
      assert.equal(from.length, 1, "one base image");
      assert.match(from[0], /^FROM [a-z0-9./:_-]+@sha256:[0-9a-f]{64}$/, "pinned by digest");
      assert.ok(lines.includes("USER 10001:10001"), "a numeric non-root user");
      const port = fill(readTemplate(template).manifest, TOKENS, true).match(/^port: (\d+)$/m)?.[1];
      assert.ok(lines.includes(`EXPOSE ${port}`), "exposes the manifest's port");
      assert.equal(lines.filter((line) => line.startsWith("ENTRYPOINT ")).length, 1);
      for (const line of lines.filter((l) => l.startsWith("COPY "))) {
        const source = line.split(/\s+/).filter((word) => !word.startsWith("--") && word !== "COPY")[0];
        assert.ok(existsSync(join(ROOT, template, source)), `${source} exists`);
      }
      assert.doesNotMatch(dockerfile, /^(ADD|ARG|ENV [A-Z_]*(KEY|TOKEN|SECRET|PASSWORD))/im);
      const dockerignore = text(template, ".dockerignore").split("\n");
      assert.ok(dockerignore.includes("README.md"), "the README stays out of the image");
    });
  }

  test("node-sqlite: node: modules only, and the SQLite contract is in the code", () => {
    const source = text("node-sqlite", "server.mjs");
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
    assert.ok(imports.length > 0);
    for (const specifier of imports) assert.match(specifier, /^node:/, specifier);
    assert.ok(!existsSync(join(ROOT, "node-sqlite", "package.json")), "no package.json: nothing to install");
    for (const part of ["PRAGMA journal_mode = WAL", "busy_timeout", "process.env.DATABASE_PATH", "process.on(signal"]) assert.ok(source.includes(part), part);
    assert.equal((source.match(/new DatabaseSync/g) ?? []).length, 1, "one connection: one writer");
  });

  test("python-web: the standard library only", () => {
    const source = text("python-web", "server.py");
    const STANDARD = new Set(["html", "http", "json", "os", "signal", "threading", "sys", "time", "re", "logging", "urllib", "base64", "string"]);
    const imports = [...source.matchAll(/^(?:import|from) ([a-z_]+)/gm)].map((match) => match[1]);
    assert.ok(imports.length > 0);
    for (const name of imports) assert.ok(STANDARD.has(name), `${name} is not on the standard library list`);
    assert.ok(!existsSync(join(ROOT, "python-web", "requirements.txt")));
  });
});

function cpFolder(from: string, to: string) {
  spawnSync("cp", ["-R", from, to]);
}

/** A paragraph of the static page as its script leaves it: text only, as `textContent` sets it. */
type Paragraph = { text: string; hidden: boolean; strong: string | null };
/** An element the script creates and puts in a paragraph. */
type Child = { tag: string; textContent: string };

/**
 * Runs the static page's inline script with a stand-in document and `fetch`, and returns what the
 * paragraphs say once the script has settled. The stand-in has no HTML parser: the page must
 * only set text, which the source checks above assert.
 */
async function runStaticPage(page: string, answer: () => Promise<Response>) {
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, "one inline script");
  const paragraph = (hidden: boolean): Paragraph => ({ text: "", hidden, strong: null });
  const elements: Record<string, Paragraph> = { visitor: paragraph(false), elsewhere: paragraph(true) };
  const asked: string[] = [];
  const document = {
    getElementById: (id: string) => {
      const element = elements[id];
      return {
        set textContent(value: string) {
          element.text = String(value);
          element.strong = null;
        },
        set hidden(hidden: boolean) {
          element.hidden = hidden;
        },
        replaceChildren: (...nodes: (string | Child)[]) => {
          element.text = nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join("");
          element.strong = nodes.filter((node): node is Child => typeof node !== "string").find((node) => node.tag === "strong")?.textContent ?? null;
        },
      };
    },
    createElement: (tag: string) => ({ tag, textContent: "" }),
  };
  const fetch = (url: string) => {
    asked.push(url);
    return answer();
  };
  runInNewContext(script, { document, fetch });
  await new Promise((settle) => setTimeout(settle, 50));
  return { visitor: elements.visitor, elsewhere: elements.elsewhere, asked };
}

// ---------------------------------------------------------------------------------------------
// The apps themselves: started on this machine, asked as the platform would ask (X-User set by the gateway).

const children: ChildProcess[] = [];
const scratch = mkdtempSync(join(tmpdir(), "offmenu-template-run-"));
afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

const freePort = (): Promise<number> =>
  new Promise((resolvePort) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolvePort(port));
    });
  });

async function start(template: string, command: string, args: string[], env: Record<string, string>, port: number): Promise<ChildProcess> {
  const dir = join(scratch, template);
  spawnSync("cp", ["-R", join(ROOT, template), dir]);
  // Fill the tokens in the copy, as `new` would.
  const source = args[0];
  const sourcePath = join(dir, source);
  const filled = fill(readFileSync(sourcePath, "utf8"), TOKENS);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(sourcePath, filled);
  const child = spawn(command, [sourcePath], { env: { PATH: process.env.PATH ?? "", ...env, PORT: String(port) }, stdio: "ignore" });
  children.push(child);
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).status === 200) return child;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`${template} did not answer /healthz`);
}

const get = async (port: number, path: string, headers: Record<string, string> = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  return { status: response.status, body: await response.text() };
};

describe("the apps answer as the platform would ask", () => {
  test("node-sqlite: shows the visitor escaped, keeps a note across a restart, refuses a cross-site post and an anonymous one", async () => {
    const port = await freePort();
    const env = { DATABASE_PATH: join(scratch, "db", "app.db") };
    let child = await start("node-sqlite", process.execPath, ["server.mjs"], env, port);
    const page = await get(port, "/", { "x-user": "alice@example.com" });
    assert.equal(page.status, 200);
    assert.match(page.body, /Hello, <strong>alice@example\.com<\/strong>/);
    assert.match((await get(port, "/", { "x-user": "<script>x</script>@example.com" })).body, /&#60;script&#62;x&#60;\/script&#62;@example\.com/);
    assert.deepEqual(JSON.parse((await get(port, "/whoami", { "x-user": "alice@example.com" })).body), { user: "alice@example.com" });
    const post = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}/notes`, { method: "POST", body: "text=remember <this>", headers, redirect: "manual" });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ "x-user": "alice@example.com", origin: "http://evil.example" })).status, 403);
    assert.equal((await post({ "x-user": "alice@example.com", "sec-fetch-site": "cross-site" })).status, 403);
    const saved = await post({ "x-user": "alice@example.com", origin: `http://127.0.0.1:${port}` });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.get("location"), "/");
    child.kill("SIGTERM");
    await new Promise((resolveExit) => child.once("exit", resolveExit));
    child = await start("node-sqlite", process.execPath, ["server.mjs"], env, port);
    const again = (await get(port, "/", { "x-user": "bob@example.com" })).body;
    assert.match(again, /remember &#60;this&#62; <small>by alice@example\.com/);
    assert.equal((await get(port, "/nowhere")).status, 404);
  }, 60_000);

  const python = spawnSync("python3", ["--version"]).status === 0;
  test.skipIf(!python)(
    "python-web: shows the visitor escaped, and answers /healthz and /whoami",
    async () => {
      const port = await freePort();
      const child = await start("python-web", "python3", ["server.py"], {}, port);
      const page = await get(port, "/", { "x-user": "alice@example.com" });
      assert.equal(page.status, 200);
      assert.match(page.body, /Hello, <strong>alice@example\.com<\/strong>/);
      assert.match((await get(port, "/", { "x-user": "<b>x</b>@example.com" })).body, /&lt;b&gt;x&lt;\/b&gt;@example\.com/);
      assert.match((await get(port, "/")).body, /nobody: no X-User header/);
      assert.deepEqual(JSON.parse((await get(port, "/whoami", { "x-user": "alice@example.com" })).body), { user: "alice@example.com" });
      assert.equal((await get(port, "/nowhere")).status, 404);
      child.kill("SIGTERM");
      const code = await new Promise((resolveExit) => child.once("exit", (exitCode) => resolveExit(exitCode)));
      assert.equal(code, 0, "SIGTERM stops it cleanly");
    },
    60_000,
  );
});
