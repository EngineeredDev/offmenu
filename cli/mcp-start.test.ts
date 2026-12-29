// Run: mise exec -- npx vitest run cli/mcp-start.test.ts
// The server's private temporary folder (offmenu-mcp-*) is removed when the start fails and when
// the process gets a stop signal; and a stop signal ends the process at once, also while its input is held open. Each test points TMPDIR at its own empty folder, so it sees only the folders it made.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, test } from "vitest";

import { runJson } from "./offmenu.ts";
import { createServer } from "./lib/mcp.ts";

const here = (path: string) => join(dirname(fileURLToPath(import.meta.url)), path);
const ROOT = here("..");
const LOCAL_FILE = here("../examples/config/local.json");
const work = realpathSync(mkdtempSync(join(tmpdir(), "offmenu-start-")));
const savedTmp = process.env.TMPDIR;
let counter = 0;
const fresh = (name: string) => {
  const dir = join(work, `${name}-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const left = (tmp: string) => readdirSync(tmp).filter((name) => name.startsWith("offmenu-mcp-"));
const env = (tmp: string) => ({ ...process.env, HOME: join(work, "home"), TMPDIR: tmp });

beforeAll(() => mkdirSync(join(work, "home")));
afterAll(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(work, { recursive: true, force: true });
});

describe("the private temporary folder", () => {
  test("a start that fails after the folder is made removes it (a manifest folder behind a dangling link)", () => {
    const tmp = fresh("tmp");
    const workspace = fresh("workspace");
    symlinkSync(join(work, "nowhere"), join(workspace, "dangling"));
    process.env.TMPDIR = tmp;
    assert.throws(
      () =>
        createServer({
          config: LOCAL_FILE,
          apps: join(workspace, "dangling", "sub"),
          workspace,
          write: () => {},
          progress: () => {},
          runJson,
        }),
      /./,
    );
    assert.deepEqual(left(tmp), [], "no offmenu-mcp-* folder is left");
  });

  test("the real process: --apps behind a dangling link exits 2 and leaves no folder", () => {
    const tmp = fresh("tmp");
    const workspace = fresh("workspace");
    symlinkSync(join(work, "nowhere"), join(workspace, "dangling"));
    const ran = spawnSync(
      process.execPath,
      [join(ROOT, "cli/offmenu.ts"), "mcp", "--config", LOCAL_FILE, "--apps", join(workspace, "dangling", "sub"), "--workspace", workspace],
      { input: "", encoding: "utf8", env: env(tmp), timeout: 60_000 },
    );
    assert.equal(ran.status, 2, ran.stderr);
    assert.deepEqual(left(tmp), []);
  });
});

/** A server process with its standard input held open: a pipe, or a FIFO that this process also holds open for writing. */
function startServer(kind: "pipe" | "fifo", { harness, extraEnv = {} }: { harness?: string; extraEnv?: Record<string, string> } = {}) {
  const tmp = fresh("tmp");
  const workspace = fresh("workspace");
  let stdin: "pipe" | number = "pipe";
  if (kind === "fifo") {
    const fifo = join(work, `fifo-${++counter}`);
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    stdin = openSync(fifo, "r+");
  }
  const args = harness ? [harness] : [join(ROOT, "cli/offmenu.ts"), "mcp", "--config", LOCAL_FILE, "--workspace", workspace];
  const child = spawn(process.execPath, args, {
    env: { ...env(tmp), CONFIG: LOCAL_FILE, WORKSPACE: workspace, ...extraEnv },
    stdio: [stdin, "ignore", "pipe"],
  });
  const state = { stderr: "" };
  child.stderr!.on("data", (chunk) => (state.stderr += chunk));
  const ended = new Promise<{ code: number | null; signal: string | null; seconds: number }>((resolve) => {
    const from = Date.now();
    child.once("exit", (code, signal) => resolve({ code, signal, seconds: (Date.now() - from) / 1000 }));
  });
  const until = async (done: () => boolean, what: string) => {
    const limit = Date.now() + 30_000;
    while (!done() && Date.now() < limit) await new Promise((r) => setTimeout(r, 50));
    assert.ok(done(), `${what}: ${state.stderr}`);
  };
  /** Sends the signal and waits at most 5 s for the process to end. */
  const stop = async (signal: NodeJS.Signals) => {
    const from = Date.now();
    child.kill(signal);
    const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5000));
    const result = await Promise.race([ended, timer]);
    if (result === "timeout") child.kill("SIGKILL");
    if (typeof stdin === "number") closeSync(stdin);
    assert.notEqual(result, "timeout", `${signal}: still running 5 s after the signal (${Date.now() - from} ms)`);
    return result as Awaited<typeof ended>;
  };
  return { child, tmp, state, until, stop };
}

const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

describe("a stop signal ends the server at once, whatever holds its standard input open", () => {
  for (const kind of ["pipe", "fifo"] as const) {
    for (const signal of SIGNALS) {
      test(`standard input a ${kind}, held open: ${signal} ends it within 5 s, with that signal as its status, and removes the folder`, async () => {
        const server = startServer(kind);
        await server.until(() => server.state.stderr.includes("offmenu mcp: MCP"), "started");
        assert.equal(left(server.tmp).length, 1, "the folder exists while the server runs");
        const result = await server.stop(signal);
        assert.equal(result.signal, signal, `status: ${JSON.stringify(result)}`);
        assert.deepEqual(left(server.tmp), [], "no offmenu-mcp-* folder is left");
      });
    }
  }

  test("during a slow tool call: each signal still ends it, and the private folders are removed", async () => {
    const harness = join(work, "harness.mjs");
    writeFileSync(
      harness,
      `import { mcpCommand } from ${JSON.stringify(join(ROOT, "cli/lib/mcp.ts"))};
const runJson = async (argv, progress) => {
  progress("slow call started");
  await new Promise((resolve) => setTimeout(resolve, 120000));
  return { exitCode: 0, doc: { version: 1, ok: true, command: argv[0], durationSeconds: 0, warnings: [], result: {}, error: null } };
};
process.exitCode = await mcpCommand(["--config", process.env.CONFIG, "--workspace", process.env.WORKSPACE], runJson);
`,
    );
    for (const signal of SIGNALS) {
      const server = startServer("pipe", { harness });
      await server.until(() => server.state.stderr.includes("offmenu mcp: MCP"), "started");
      server.child.stdin!.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } })}\n`,
      );
      server.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_templates", arguments: {} } })}\n`);
      await server.until(() => server.state.stderr.includes("slow call started"), "the call began");
      const result = await server.stop(signal);
      assert.equal(result.signal, signal, `${signal}: ${JSON.stringify(result)}`);
      assert.deepEqual(left(server.tmp), [], `${signal}: no offmenu-mcp-* folder is left`);
    }
  });

  test("during a deploy: the deploy's own Ctrl-C cleanup runs first, then the process ends by SIGINT, and the folder is removed", async () => {
    const marker = join(work, "deploy-cleanup-ran");
    const harness = join(work, "harness-deploy.mjs");
    writeFileSync(
      harness,
      `import { writeFileSync } from "node:fs";
import { mcpCommand } from ${JSON.stringify(join(ROOT, "cli/lib/mcp.ts"))};
const runJson = async (argv, progress) => {
  // What cli/offmenu.ts does while a deploy runs: a handler of its own that cleans up and then ends the process.
  process.once("SIGINT", () => {
    writeFileSync(process.env.MARKER, "cleanup done");
    process.exit(130);
  });
  progress("slow call started");
  await new Promise((resolve) => setTimeout(resolve, 120000));
  return { exitCode: 0, doc: { version: 1, ok: true, command: argv[0], durationSeconds: 0, warnings: [], result: {}, error: null } };
};
process.exitCode = await mcpCommand(["--config", process.env.CONFIG, "--workspace", process.env.WORKSPACE], runJson);
`,
    );
    const server = startServer("pipe", { harness, extraEnv: { MARKER: marker } });
    await server.until(() => server.state.stderr.includes("offmenu mcp: MCP"), "started");
    server.child.stdin!.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } })}\n`,
    );
    server.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_templates", arguments: {} } })}\n`);
    await server.until(() => server.state.stderr.includes("slow call started"), "the call began");
    const result = await server.stop("SIGINT");
    assert.equal(result.signal, "SIGINT", JSON.stringify(result));
    assert.equal(readFileSync(marker, "utf8"), "cleanup done", "the deploy's handler ran");
    assert.deepEqual(left(server.tmp), []);
  });
});
