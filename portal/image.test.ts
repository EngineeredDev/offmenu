// Run: mise exec -- npx vitest run portal/image.test.ts
// The portal image carries its configuration (Dockerfile, README "Configuration"): the image holds
// the portal's modules, the loader and the configuration file, each at its repository path, and the
// server starts from that layout and serves the installation it carries. Docker is not used: the test
// copies the files the Dockerfile copies into a folder and runs the entry point from there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { closure } from "../infra/scripts/deploy-action-build.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const dockerfile = readFileSync(join(ROOT, "portal/Dockerfile"), "utf8");
/** [source, destination folder] of every COPY line: repository paths to image paths. */
const COPIES = [...dockerfile.matchAll(/^COPY (.+) (\/app\/\S*)$/gm)].map(([, sources, to]) => ({ sources: sources.split(" "), to }));
const COPIED = COPIES.flatMap(({ sources, to }) => sources.map((source) => ({ source, image: `${to}${source.split("/").pop()}` })));

test("the image holds exactly what the server imports and reads, at the repository's relative paths", () => {
  const needed = closure(["portal/server.ts"], ROOT);
  assert.deepEqual(COPIED.map((c) => c.source).sort(), needed);
  for (const { source, image } of COPIED) assert.equal(image, `/app/${source}`, "the same relative path under /app");
  const ignored = readFileSync(join(ROOT, "portal/Dockerfile.dockerignore"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("!"))
    .map((line) => line.slice(1))
    .sort();
  assert.deepEqual(ignored, needed, "the build context lets in exactly those files");
  assert.match(dockerfile, /^ENTRYPOINT \["node", "--max-old-space-size=64", "\/app\/portal\/server\.ts"\]$/m);
});

async function serve(tree: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [join(tree, "portal/server.ts")], { cwd: tree, env: { PATH: process.env.PATH ?? "", PORT: "0", ...env } });
  let out = "";
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.on("data", (d) => {
      out += d;
      const found = /"port":(\d+)/.exec(out);
      if (found) resolve(Number(found[1]));
    });
    child.on("exit", (code) => reject(new Error(`the server exited (${code}): ${err}`)));
  });
  return {
    get: async (path: string, headers: Record<string, string> = {}) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers })).text(),
    stop: () => child.kill(),
  };
}

test("the server starts from the image layout, reads the configuration it carries, and $OFFMENU_CONFIG overrides it", async () => {
  const tree = mkdtempSync(join(tmpdir(), "portal-image-"));
  try {
    for (const { source } of COPIED) {
      mkdirSync(dirname(join(tree, source)), { recursive: true });
      copyFileSync(join(ROOT, source), join(tree, source));
    }
    mkdirSync(join(tree, "examples/config"), { recursive: true });
    copyFileSync(join(ROOT, "examples/config/acme.json"), join(tree, "examples/config/acme.json"));
    const headers = { "x-user": "alice@example.com" };
    const baked = await serve(tree, {});
    try {
      assert.match(await baked.get("/whoami", headers), /\*\.offmenu\.int/);
      const catalog = await baked.get("/catalog", headers);
      assert.match(catalog, /Request headers/, "the catalog the image carries is served");
      assert.match(await baked.get("/catalog/headers", headers), /--owner alice@example\.com/, "the filler the image carries fills it");
      assert.match(await baked.get("/"), /https:\/\/portal\.offmenu\.int/);
    } finally {
      baked.stop();
    }
    const other = await serve(tree, { OFFMENU_CONFIG: join(tree, "examples/config/acme.json") });
    try {
      const page = await other.get("/whoami", headers);
      assert.match(page, /\*\.apps\.acme\.internal/);
      assert.ok(!page.includes("offmenu.int"));
    } finally {
      other.stop();
    }
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
