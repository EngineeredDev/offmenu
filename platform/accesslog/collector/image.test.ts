// Run: mise exec -- npx vitest run platform/accesslog/collector/image.test.ts
// The collector imports the platform's Cloud Storage store (providers/storage), so its image is
// built from the repository root and must copy exactly the collector and what it imports, at the repository's
// relative paths. Docker is not used: the test copies the files the Dockerfile copies into a folder and loads the
// program from there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "vitest";

import { closure } from "../../../infra/scripts/deploy-action-build.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const HERE = "platform/accesslog/collector";
const dockerfile = readFileSync(join(ROOT, HERE, "Dockerfile"), "utf8");
/** [source, destination folder] of every COPY line: repository paths to image paths. */
const COPIED = [...dockerfile.matchAll(/^COPY (.+) (\/app\/\S*)$/gm)].flatMap(([, sources, to]) =>
  sources.split(" ").map((source) => ({ source, image: `${to}${source.split("/").pop()}` })),
);

test("the image holds exactly what the collector imports, at the repository's relative paths", () => {
  const needed = closure([`${HERE}/collector.ts`], ROOT);
  assert.deepEqual(COPIED.map((c) => c.source).sort(), needed);
  for (const { source, image } of COPIED) assert.equal(image, `/app/${source}`, "the same relative path under /app");
  const allowed = readFileSync(join(ROOT, HERE, "Dockerfile.dockerignore"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("!"))
    .map((line) => line.slice(1))
    .sort();
  assert.deepEqual(allowed, needed, "the build context lets in exactly those files");
  assert.match(dockerfile, /^ENTRYPOINT \["node", "--max-old-space-size=32", "\/app\/platform\/accesslog\/collector\/collector\.ts"\]$/m);
});

test("the program loads from the image layout alone", () => {
  const tree = mkdtempSync(join(tmpdir(), "collector-image-"));
  try {
    for (const { source } of COPIED) {
      mkdirSync(dirname(join(tree, source)), { recursive: true });
      copyFileSync(join(ROOT, source), join(tree, source));
    }
    const program = pathToFileURL(join(tree, HERE, "collector.ts")).href;
    const loaded = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `const m = await import(${JSON.stringify(program)}); console.log(typeof m.storeClient);`],
      {
        cwd: tree,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "" },
      },
    );
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.equal(loaded.stdout.trim(), "function");
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
