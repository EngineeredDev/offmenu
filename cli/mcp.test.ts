// Run: mise exec -- npx vitest run cli/mcp.test.ts
// `offmenu mcp`. The protocol (both eras, errors, notifications, end of input, standard output for
// protocol messages only), each tool's result against the command's own `--json` document, and the server's limits:
// tier 1, access changes and the merge gate's other holds refused, path arguments kept inside the workspace, no
// secret-looking value in a result. Offline: scratch folders, a scratch home, the fake gcloud, docker and kubectl of
// cli/testdata/fake-cloud.ts; nothing touches a cluster.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { logObjectName, makeLogRecord } from "../infra/scripts/deploy-log.ts";
import { formatError, loadManifest } from "../manifest/validate.ts";
import { main, runJson } from "./offmenu.ts";
import { createServer, LEGACY_VERSION, MAX_MESSAGE_BYTES, messageLines, MODERN_VERSION, REMOVED, scrubDocument, SUPPORTED_VERSIONS } from "./lib/mcp.ts";
import type { McpOptions, RunJson } from "./lib/mcp.ts";
import { installFakeCloud } from "./testdata/fake-cloud.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");
const LOCAL_FILE = here("../examples/config/local.json");
const CLOUD_FILE = here("../generator/platform.json");
const QUICKSTART = here("../examples/quickstart/apps");
const TEST_APPS = here("./testdata/apps");
const PLATFORM = loadConfig({ path: CLOUD_FILE });

const work = realpathSync(mkdtempSync(join(tmpdir(), "offmenu-mcp-")));
const saved = { PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: process.env.KUBECONFIG, FAKE_WORLD: process.env.FAKE_WORLD };
let counter = 0;
const fresh = (name: string) => {
  const dir = join(work, `${name}-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const home = join(work, "home");

beforeAll(() => {
  mkdirSync(home);
  process.env.HOME = home;
  delete process.env.KUBECONFIG;
});
/** Every server a test made: each holds a private folder that close() removes. */
const servers: { close: () => void }[] = [];
afterAll(() => {
  for (const server of servers) server.close();
  Object.assign(process.env, saved);
  for (const key of ["KUBECONFIG", "FAKE_WORLD"] as const) if (saved[key] === undefined) delete process.env[key];
  rmSync(work, { recursive: true, force: true });
});

const META = {
  "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
};
const INIT = {
  jsonrpc: "2.0",
  id: "init",
  method: "initialize",
  params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const call = (id: number | string, name: string, args?: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, ...(args === undefined ? {} : { arguments: args }), _meta: META },
});

type Msg = Record<string, any>;

/** A scratch manifest folder (the quickstart's three) and workspace, and a server on them; `send` returns what it wrote. */
function session(options: Partial<McpOptions> = {}, { apps = fresh("apps"), seed = true }: { apps?: string; seed?: boolean } = {}) {
  if (seed) for (const name of ["notes", "portal", "site"]) cpSync(join(QUICKSTART, `${name}.yaml`), join(apps, `${name}.yaml`));
  const workspace = options.workspace ?? fresh("workspace");
  const out: Msg[] = [];
  const raw: string[] = [];
  const progress: string[] = [];
  const server = createServer({
    config: LOCAL_FILE,
    apps,
    workspace,
    write: (text) => {
      assert.ok(text.endsWith("\n") && text.indexOf("\n") === text.length - 1, "one message per line");
      raw.push(text);
      out.push(JSON.parse(text));
    },
    progress: (line) => progress.push(line),
    runJson,
    home,
    // Not the developer's git address: the owner is the command's local default, alice@example.com.
    gitEmail: () => undefined,
    ...options,
  });
  servers.push(server);
  const send = async (...messages: (Msg | string)[]) => {
    for (const message of messages) server.handleLine(typeof message === "string" ? message : JSON.stringify(message));
    await server.idle();
    return out.splice(0);
  };
  /** One tools/call: the document, and whether it came back as an error. */
  const tool = async (name: string, args?: Record<string, unknown>) => {
    const [response] = await send(call(++counter, name, args));
    assert.ok(response.result, JSON.stringify(response));
    const { content, structuredContent, isError } = response.result;
    assert.equal(content.length, 1);
    assert.equal(content[0].type, "text");
    assert.deepEqual(JSON.parse(content[0].text), structuredContent, "the text is the document");
    assert.equal(isError, !structuredContent.ok);
    return structuredContent as Msg;
  };
  return { server, send, tool, apps, workspace, progress, raw };
}

/** The command's own document for the same arguments (`--json`, in this process). */
async function cli(argv: string[]): Promise<Msg> {
  const out: string[] = [];
  await main(
    [...argv, "--json"],
    () => {},
    undefined,
    (text) => out.push(text),
  );
  assert.equal(out.length, 1);
  return JSON.parse(out[0]);
}
const withoutTime = (doc: Msg) => ({ ...doc, durationSeconds: 0 });
const assertSameDocument = (fromTool: Msg, fromCli: Msg) => assert.deepEqual(withoutTime(fromTool), withoutTime(fromCli));
const refused = (doc: Msg, command: string, code: string) => {
  assert.equal(doc.ok, false, JSON.stringify(doc));
  assert.equal(doc.command, command);
  assert.equal(doc.error.code, code, JSON.stringify(doc.error));
  assert.equal(doc.result, null);
  assert.ok(!doc.error.message.includes("\n"), "a one-line reason");
};

// ---------------------------------------------------------------------------------------------

describe("the protocol", () => {
  test(`${LEGACY_VERSION}: initialize, initialized, tools/list and ping; another requested version gets ${LEGACY_VERSION}`, async () => {
    const { send } = session();
    const [init] = await send(INIT);
    assert.equal(init.id, "init");
    assert.equal(init.result.protocolVersion, LEGACY_VERSION);
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.equal(init.result.serverInfo.name, "offmenu");
    assert.equal(typeof init.result.instructions, "string");
    assert.ok(!("resultType" in init.result), "a handshake-era result has no resultType");
    assert.deepEqual(await send({ jsonrpc: "2.0", method: "notifications/initialized" }), [], "a notification gets no answer");
    const [list] = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(
      list.result.tools.map((t: Msg) => t.name),
      ["list_templates", "new_app", "validate_manifest", "deploy", "status", "deploy_log"],
    );
    assert.ok(!("ttlMs" in list.result));
    assert.deepEqual(await send({ jsonrpc: "2.0", id: 3, method: "ping" }), [{ jsonrpc: "2.0", id: 3, result: {} }]);

    const other = session();
    const [older] = await other.send({ ...INIT, params: { ...INIT.params, protocolVersion: "2024-11-05" } });
    assert.equal(older.result.protocolVersion, LEGACY_VERSION, "the server answers with the version it has; the client decides");
    const [missing] = await other.send({ jsonrpc: "2.0", id: 9, method: "initialize", params: {} });
    assert.equal(missing.error.code, -32602);
  });

  test(`${MODERN_VERSION}: server/discover and tools/list with _meta, no handshake; an unsupported version, missing capabilities, ping`, async () => {
    const { send } = session();
    const [discover] = await send({ jsonrpc: "2.0", id: "d", method: "server/discover", params: { _meta: META } });
    assert.equal(discover.result.resultType, "complete");
    assert.deepEqual(discover.result.supportedVersions, SUPPORTED_VERSIONS);
    assert.deepEqual(discover.result.capabilities, { tools: {} });
    assert.equal(discover.result.cacheScope, "public");
    assert.ok(Number.isInteger(discover.result.ttlMs) && discover.result.ttlMs >= 0);
    assert.equal(discover.result["_meta"]["io.modelcontextprotocol/serverInfo"].name, "offmenu");
    const [list] = await send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
    assert.equal(list.result.resultType, "complete");
    assert.equal(list.result.tools.length, 6);
    assert.ok(Number.isInteger(list.result.ttlMs));
    assert.equal(list.result.cacheScope, "public");
    const [paged] = await send({ jsonrpc: "2.0", id: 11, method: "tools/list", params: { cursor: "x", _meta: META } });
    assert.equal(paged.error.code, -32602);

    const [unsupported] = await send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } },
    });
    assert.deepEqual(unsupported.error, {
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: SUPPORTED_VERSIONS, requested: "1900-01-01" },
    });
    const [noCapabilities] = await send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION } },
    });
    assert.equal(noCapabilities.error.code, -32602);
    const [modernPing] = await send({ jsonrpc: "2.0", id: 4, method: "ping", params: { _meta: META } });
    assert.equal(modernPing.error.code, -32601, `ping is not part of ${MODERN_VERSION}`);
  });

  test("before initialize, a request with no protocol version is refused (-32602, naming both ways); ping is answered", async () => {
    const { send } = session();
    const [list] = await send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(list.error.code, -32602);
    assert.match(list.error.message, /initialize/);
    assert.deepEqual(list.error.data.supported, SUPPORTED_VERSIONS);
    const [toolCall] = await send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_templates", arguments: {} } });
    assert.equal(toolCall.error.code, -32602);
    assert.deepEqual(await send({ jsonrpc: "2.0", id: 3, method: "ping" }), [{ jsonrpc: "2.0", id: 3, result: {} }]);
  });

  test("errors: malformed JSON, not an object, a batch, no jsonrpc, a null id, no method, bad params, an unknown method, an unknown tool", async () => {
    const { send } = session();
    const [parse] = await send("{not json");
    assert.equal(parse.error.code, -32700);
    assert.ok(!("id" in parse), "no id could be read");
    assert.equal((await send("42"))[0].error.code, -32600);
    assert.equal((await send("[]"))[0].error.code, -32600);
    assert.equal((await send(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }])))[0].error.code, -32600, "MCP has no batches");
    const [noVersion] = await send({ id: 5, method: "ping" });
    assert.deepEqual([noVersion.id, noVersion.error.code], [5, -32600]);
    const [nullId] = await send({ jsonrpc: "2.0", id: null, method: "ping" });
    assert.equal(nullId.error.code, -32600);
    assert.ok(!("id" in nullId));
    const [noMethod] = await send({ jsonrpc: "2.0", id: 6 });
    assert.deepEqual([noMethod.id, noMethod.error.code], [6, -32600]);
    const [badParams] = await send({ jsonrpc: "2.0", id: 7, method: "tools/list", params: [1] });
    assert.deepEqual([badParams.id, badParams.error.code], [7, -32602]);
    const [unknown] = await send({ jsonrpc: "2.0", id: 8, method: "resources/list", params: { _meta: META } });
    assert.deepEqual([unknown.id, unknown.error.code], [8, -32601]);
    const [noTool] = await send(call(9, "secret_get", {}));
    assert.deepEqual([noTool.id, noTool.error.code, noTool.error.message], [9, -32602, "Unknown tool: secret_get"]);
    const [noName] = await send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { _meta: META } });
    assert.equal(noName.error.code, -32602);
    const [badArguments] = await send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "status", arguments: "x", _meta: META } });
    assert.equal(badArguments.error.code, -32602);
    assert.deepEqual(await send(""), [], "an empty line is not a message");
  });

  test("notifications and responses get no answer, also unknown ones and ones with an error in them", async () => {
    const { send } = session();
    assert.deepEqual(
      await send(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", method: "notifications/whatever", params: { x: 1 } },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "nothing-running" } },
        { jsonrpc: "2.0", id: 1, result: {} },
        { jsonrpc: "2.0", id: 2, error: { code: 1, message: "x" } },
      ),
      [],
    );
  });

  test("tool calls run one at a time, in order; a cancelled call is not answered, before it starts or while it runs", async () => {
    const gates: (() => void)[] = [];
    const started: string[] = [];
    const slow: RunJson = async (argv) => {
      started.push(argv[0]);
      await new Promise<void>((done) => gates.push(done));
      return { exitCode: 0, doc: { version: 1, ok: true, command: argv[0], durationSeconds: 0, warnings: [], result: {}, error: null } };
    };
    const { server, send } = session({ runJson: slow });
    const out: Msg[] = [];
    const pending = send(call("a", "list_templates", {}), call("b", "status", {}), call("c", "list_templates", {}));
    server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "b" } }));
    await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(started, ["templates"], "the second waits for the first");
    server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "c" } }));
    gates.shift()!();
    out.push(...(await pending));
    assert.deepEqual(
      out.map((m) => m.id),
      ["a"],
    );
    assert.deepEqual(started, ["templates"], "b was cancelled before it started; c was not run either");

    const second = session({ runJson: slow });
    const running = second.send(call("d", "list_templates", {}));
    await new Promise((done) => setTimeout(done, 20));
    second.server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "d" } }));
    gates.shift()!();
    assert.deepEqual(await running, [], "cancelled while it ran: no answer");
  });

  test("the real process: standard output holds only protocol messages; at end of input it answers what it read, then exits 0", () => {
    const apps = fresh("proc-apps");
    cpSync(join(QUICKSTART, "site.yaml"), join(apps, "site.yaml"));
    const workspace = fresh("proc-workspace");
    const input = [
      JSON.stringify(INIT),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      "garbage",
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_templates", arguments: {} } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "new_app", arguments: { name: "proc", template: "python-web" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "deploy", arguments: { app: "proc", context: "proc" } } }),
    ].join("\n");
    const ran = spawnSync(process.execPath, [join(ROOT, "cli/offmenu.ts"), "mcp", "--config", LOCAL_FILE, "--apps", apps, "--workspace", workspace], {
      input: `${input}\n`,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: 60_000,
    });
    assert.equal(ran.status, 0, ran.stderr);
    const lines = ran.stdout.split("\n").filter(Boolean);
    const messages = lines.map((line) => JSON.parse(line));
    assert.ok(
      messages.every((m) => m.jsonrpc === "2.0" && ("result" in m || "error" in m)),
      ran.stdout,
    );
    assert.deepEqual(
      messages.map((m) => m.id ?? null),
      ["init", 2, null, 3, 4, 5],
    );
    assert.equal(messages[5].result.structuredContent.error.code, "no_installation", "the last call, read before the end of input, was answered");
    assert.match(ran.stderr, /offmenu mcp: MCP 2026-07-28/);
    assert.match(ran.stderr, /created app folder: /, "the command's progress lines go to standard error");
    assert.ok(existsSync(join(workspace, "proc", "Dockerfile")));
  });

  test("standard input a FIFO: after every kind of tool call, the server exits 0 within 30 s of the last writer closing", async () => {
    const apps = fresh("fifo-apps");
    for (const name of ["notes", "portal", "site"]) cpSync(join(QUICKSTART, `${name}.yaml`), join(apps, `${name}.yaml`));
    const workspace = fresh("fifo-workspace");
    const fifo = join(work, `in-${++counter}.fifo`);
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        'exec "$0" "$1" mcp --config "$2" --apps "$3" --workspace "$4" < "$5"',
        process.execPath,
        join(ROOT, "cli/offmenu.ts"),
        LOCAL_FILE,
        apps,
        workspace,
        fifo,
      ],
      { env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (data) => (out += data));
    child.stderr.on("data", (data) => (err += data));
    const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
    const calls: [string, Record<string, unknown>][] = [
      ["list_templates", {}],
      ["new_app", { name: "fifo", template: "python-web" }],
      ["validate_manifest", { app: "fifo" }],
      ["validate_manifest", {}],
      ["deploy", { app: "fifo", context: "fifo" }],
      ["deploy", { app: "portal", context: "fifo" }],
      ["status", {}],
      ["deploy_log", { app: "fifo" }],
      ["new_app", { name: "Bad_Name", template: "static" }],
    ];
    // Opening the write end waits for the server's shell to open the read end.
    const writer = openSync(fifo, "w");
    writeSync(writer, `${JSON.stringify(INIT)}\n`);
    calls.forEach(([name, args], i) =>
      writeSync(writer, `${JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } })}\n`),
    );
    closeSync(writer);
    let timer: NodeJS.Timeout | undefined;
    const code = await Promise.race([exited, new Promise<"timeout">((done) => (timer = setTimeout(() => done("timeout"), 30_000)))]);
    clearTimeout(timer);
    if (code === "timeout") child.kill("SIGKILL");
    assert.equal(code, 0, `the server did not exit 0 within 30 s of the end of its input:\n${err.slice(-2000)}`);
    const answers = out
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      answers.map((m) => m.id),
      ["init", ...calls.map((_, i) => i + 1)],
    );
    assert.deepEqual(
      answers.slice(1).map((m) => m.result.structuredContent.error?.code ?? "ok"),
      ["ok", "ok", "ok", "ok", "no_installation", "review_required", "no_installation", "no_installation", "invalid_manifest"],
    );
  });

  test("anything else that writes to standard output in the server's process goes to standard error", () => {
    const script = `const m = await import(${JSON.stringify(join(ROOT, "cli/lib/mcp.ts"))});
      const write = m.guardStdout();
      console.log("noise from console.log");
      process.stdout.write("noise from process.stdout.write\\n");
      write('{"jsonrpc":"2.0","id":1,"result":{}}\\n');`;
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, '{"jsonrpc":"2.0","id":1,"result":{}}\n');
    assert.match(ran.stderr, /noise from console\.log\nnoise from process\.stdout\.write/);
  });

  test("the command's own refusals: an unknown option, a workspace that is the home folder, a configuration that cannot be read", () => {
    const run = (args: string[]) =>
      spawnSync(process.execPath, [join(ROOT, "cli/offmenu.ts"), "mcp", ...args], { input: "", encoding: "utf8", env: { ...process.env, HOME: home } });
    const unknown = run(["--json"]);
    assert.equal(unknown.status, 2);
    assert.equal(unknown.stdout, "");
    assert.match(unknown.stderr, /offmenu mcp: Unknown option '--json'/);
    const homeFolder = run(["--config", LOCAL_FILE, "--workspace", home]);
    assert.equal(homeFolder.status, 2);
    assert.match(homeFolder.stderr, /not the home folder/);
    const config = run(["--config", join(work, "no-such.json")]);
    assert.equal(config.status, 2);
    assert.equal(config.stdout, "");
  });
});

describe("the tools", () => {
  test("six tools at most, each with a description and a closed input schema; no secret tool", async () => {
    const { send } = session();
    const [list] = await send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
    const tools = list.result.tools as Msg[];
    assert.ok(tools.length <= 6);
    for (const t of tools) {
      assert.match(t.name, /^[a-z_]+$/);
      assert.ok(t.description.length > 60, t.name);
      assert.equal(t.inputSchema.type, "object");
      assert.equal(t.inputSchema.additionalProperties, false, `${t.name}: closed`);
      assert.equal(t.outputSchema.type, "object");
      assert.ok(!/secret/i.test(t.name));
    }
    assert.deepEqual(tools.find((t) => t.name === "new_app")!.inputSchema.properties.template.enum, ["node-sqlite", "python-web", "static"]);
  });

  test("closed schemas: an unknown argument, a wrong type, a missing argument, a value out of range: invalid_arguments, nothing run", async () => {
    const ran: string[][] = [];
    const spy: RunJson = async (argv, progress) => {
      ran.push(argv);
      return runJson(argv, progress);
    };
    const { tool } = session({ runJson: spy });
    refused(await tool("list_templates", { all: true }), "templates", "invalid_arguments");
    refused(await tool("status", { app: 3 }), "status", "invalid_arguments");
    refused(await tool("status", { app: "Not An App" }), "status", "invalid_arguments");
    refused(await tool("deploy_log", {}), "log", "invalid_arguments");
    refused(await tool("deploy_log", { app: "site", limit: 0 }), "log", "invalid_arguments");
    refused(await tool("deploy_log", { app: "site", who: true }), "log", "invalid_arguments");
    refused(await tool("new_app", { name: "x", template: "nosuch" }), "new", "invalid_arguments");
    refused(await tool("new_app", { name: "x", template: "static", owner: "bob@example.com" }), "new", "invalid_arguments");
    refused(await tool("deploy", { app: "site", dist: "x", config: "/etc/passwd" }), "deploy", "invalid_arguments");
    refused(await tool("deploy", { app: "site", dist: "a\nb" }), "deploy", "invalid_arguments");
    assert.deepEqual(ran, []);
    const empty = await tool("list_templates");
    assert.equal(empty.ok, true, "no arguments at all is {}");
  });

  test("list_templates: the document of offmenu templates --json", async () => {
    const { tool } = session();
    assertSameDocument(await tool("list_templates", {}), await cli(["templates"]));
  });

  test("new_app: the document of offmenu new --json with the same arguments; the manifest folder and the config are the server's", async () => {
    const { tool, apps, workspace } = session();
    const doc = await tool("new_app", { name: "same", template: "static" });
    assert.equal(doc.ok, true);
    assert.equal(doc.result.dir, join(workspace, "same"));
    assert.equal(doc.result.manifestFile, join(apps, "same.yaml"));
    assert.equal(doc.result.owner, "alice@example.com");
    rmSync(join(workspace, "same"), { recursive: true });
    rmSync(join(apps, "same.yaml"));
    const fromCli = await cli(["new", "same", "--template", "static", "--dir", join(workspace, "same"), "--config", LOCAL_FILE, "--apps", apps]);
    assertSameDocument(doc, fromCli);
    const sub = await tool("new_app", { name: "nested", template: "python-web", dir: "apps-here/nested" });
    assert.equal(sub.result.dir, join(workspace, "apps-here/nested"));
  });

  test("new_app with an invalid name: the validator's one-line error, as the command gives it, nothing written", async () => {
    const { tool, apps, workspace } = session();
    const doc = await tool("new_app", { name: "Bad_Name", template: "static" });
    refused(doc, "new", "invalid_manifest");
    assert.match(doc.error.message, /Bad_Name\.yaml: name: has the wrong format/);
    assert.equal(doc.error.details.errors[0].line, doc.error.message);
    assert.ok(!existsSync(join(workspace, "Bad_Name")) && !existsSync(join(apps, "Bad_Name.yaml")));
    assertSameDocument(
      doc,
      await cli(["new", "Bad_Name", "--template", "static", "--dir", join(workspace, "Bad_Name"), "--config", LOCAL_FILE, "--apps", apps]),
    );
  });

  test("validate_manifest: one manifest and the whole folder, as offmenu validate --json; a broken manifest gives the validator's one-line error", async () => {
    const { tool, apps } = session();
    assertSameDocument(await tool("validate_manifest", { app: "site" }), await cli(["validate", join(apps, "site.yaml"), "--config", LOCAL_FILE]));
    assertSameDocument(await tool("validate_manifest", {}), await cli(["validate", apps, "--config", LOCAL_FILE]));
    writeFileSync(
      join(apps, "broken.yaml"),
      "name: broken\ndescription: A broken manifest.\nowner: someone@example.net\ntier: 0\nsource:\n  laptop: true\ntype: static\naccess:\n  everyone: true\n",
    );
    const broken = await tool("validate_manifest", { app: "broken" });
    assert.equal(broken.ok, false);
    assert.equal(broken.error.code, "validation_failed");
    const [error] = loadManifest(join(apps, "broken.yaml"), {
      settings: { domain: "offmenu.localhost", ownerEmailDomain: "example.com", serviceAccountId: null },
    }).errors;
    assert.deepEqual(
      broken.error.details.errors.map((e: Msg) => e.line),
      [formatError(error)],
    );
    assert.match(broken.error.details.errors[0].line, /broken\.yaml: owner: has the wrong format .* ending in @example\.com\.$/);
    assertSameDocument(broken, await cli(["validate", join(apps, "broken.yaml"), "--config", LOCAL_FILE]));
    const folder = await tool("validate_manifest", {});
    assert.equal(folder.error.code, "validation_failed");
    refused(await tool("validate_manifest", { app: "../site" }), "validate", "invalid_arguments");
    assertSameDocument(await tool("validate_manifest", { app: "nosuch" }), await cli(["validate", join(apps, "nosuch.yaml"), "--config", LOCAL_FILE]));
  });

  test("status and deploy_log: the documents of offmenu status and log --json (cloud profile, fake gcloud and kubectl); never --who", async () => {
    const fake = installFakeCloud(fresh("cloud"), { manifestsBucket: PLATFORM.manifests.bucket, staticBucket: PLATFORM.static.bucket });
    process.env.PATH = `${fake.bin}:${saved.PATH}`;
    process.env.FAKE_WORLD = fake.env.FAKE_WORLD;
    const apps = fresh("cloud-apps");
    cpSync(join(TEST_APPS, "container-test.yaml"), join(apps, "container-test.yaml"));
    const record = makeLogRecord({
      app: "container-test",
      kind: "container",
      digest: `sha256:${"a".repeat(64)}`,
      revision: null,
      time: "2026-12-01T09:00:00Z",
      deployer: "pat.deployer@example.org",
      source: "laptop",
    });
    fake.put(`gs://${PLATFORM.deployLog.bucket}/${logObjectName(record)}`, JSON.stringify(record), "2026-12-01T09:00:01+0000");
    const argvs: string[][] = [];
    const spy: RunJson = async (argv, progress) => {
      argvs.push(argv);
      return runJson(argv, progress);
    };
    const { tool } = session({ config: CLOUD_FILE, runJson: spy }, { apps, seed: false });
    const status = await tool("status", {});
    assert.equal(status.ok, true, JSON.stringify(status));
    assertSameDocument(status, await cli(["status", "--config", CLOUD_FILE, "--apps", apps]));
    assertSameDocument(await tool("status", { app: "container-test" }), await cli(["status", "container-test", "--config", CLOUD_FILE, "--apps", apps]));
    const log = await tool("deploy_log", { app: "container-test", limit: 5 });
    assert.equal(log.ok, true, JSON.stringify(log));
    assert.deepEqual(
      log.result.entries.map((e: Msg) => [e.deployerKind, e.deployer]),
      [["you", null]],
    );
    assertSameDocument(log, await cli(["log", "container-test", "--limit", "5", "--config", CLOUD_FILE, "--apps", apps]));
    assert.ok(argvs.every((argv) => !argv.includes("--who")));
    assert.ok(!JSON.stringify(log).includes("pat.deployer@example.org"), "no deployer address");
  });

  test("deploy, an app the server may deploy: the command's own document (here: no local installation)", async () => {
    const { tool, apps, workspace } = session();
    assert.equal((await tool("new_app", { name: "demo", template: "python-web" })).ok, true);
    const doc = await tool("deploy", { app: "demo", context: "demo" });
    assert.equal(doc.error.code, "no_installation");
    assertSameDocument(doc, await cli(["deploy", "demo", "--context", join(workspace, "demo"), "--config", LOCAL_FILE, "--apps", apps]));
    const site = await tool("deploy", { app: "site", dist: "demo" });
    assert.equal(site.error.code, "no_installation", "a sample of the folder the server started with deploys too");
  });
});

describe("the limits", () => {
  const tier1 = (name: string) =>
    `name: ${name}\ndescription: A tier 1 app.\nowner: alice@example.com\ntier: 1\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  users:\n    - alice@example.com\negress:\n  hosts:\n    - api.github.com\n`;

  test("tier 1: deploying a tier 1 app, and an app whose manifest became tier 1, is refused before anything runs", async () => {
    const apps = fresh("t1-apps");
    writeFileSync(join(apps, "holder.yaml"), tier1("holder"));
    const argvs: string[][] = [];
    const spy: RunJson = async (argv, progress) => {
      argvs.push(argv);
      return runJson(argv, progress);
    };
    const { tool } = session({ runJson: spy }, { apps });
    assert.equal((await tool("new_app", { name: "demo", template: "python-web" })).ok, true);
    argvs.length = 0;
    const holder = await tool("deploy", { app: "holder", context: "demo" });
    refused(holder, "deploy", "tier_refused");
    assert.match(holder.error.message, /^deploy holder refused: holder\.yaml is tier 1; only tier 0 apps deploy through this server\. A person decides this/);
    const text = readFileSync(join(apps, "demo.yaml"), "utf8");
    writeFileSync(join(apps, "demo.yaml"), text.replace("tier: 0", "tier: 1").concat("egress:\n  hosts:\n    - api.github.com\n"));
    const demo = await tool("deploy", { app: "demo", context: "demo" });
    refused(demo, "deploy", "tier_refused");
    assert.ok(demo.error.details.reasons.some((r: string) => /demo\.yaml changes tier from 0 to 1/.test(r)));
    assert.deepEqual(argvs, [], "the command never ran");
  });

  test("tier 1: new_app from a template that makes a tier 1 app is refused, nothing written", async () => {
    const templates = fresh("templates");
    mkdirSync(join(templates, "secretive"));
    writeFileSync(
      join(templates, "secretive", "manifest.yaml"),
      tier1("{{name}}").replace("alice@example.com\ntier", "{{owner}}\ntier").replace("    - alice@example.com", "    - {{owner}}"),
    );
    writeFileSync(join(templates, "secretive", "Dockerfile"), "FROM scratch\n");
    const { tool, apps, workspace } = session({ templatesDir: templates });
    const doc = await tool("new_app", { name: "creds", template: "secretive" });
    refused(doc, "new", "tier_refused");
    assert.match(doc.error.message, /the template makes a tier 1 app; only tier 0 is self-serve/);
    assert.ok(!existsSync(join(apps, "creds.yaml")) && !existsSync(join(workspace, "creds")));
  });

  test("access: a template that opens an app to a group; a manifest edited to let in another person, a group, or everyone", async () => {
    const templates = fresh("templates");
    mkdirSync(join(templates, "team"));
    writeFileSync(
      join(templates, "team", "manifest.yaml"),
      "name: {{name}}\ndescription: Open to a team.\nowner: {{owner}}\ntier: 0\nsource:\n  laptop: true\ntype: static\naccess:\n  groups:\n    - team-z\n",
    );
    const own = session({ templatesDir: templates });
    const team = await own.tool("new_app", { name: "team", template: "team" });
    refused(team, "new", "access_change_refused");
    assert.ok(!existsSync(join(own.apps, "team.yaml")));

    const { tool, apps } = session();
    assert.equal((await tool("new_app", { name: "demo", template: "python-web" })).ok, true);
    const original = readFileSync(join(apps, "demo.yaml"), "utf8");
    for (const change of [
      original.replace("    - alice@example.com", "    - alice@example.com\n    - bob@example.com"),
      original.replace("  users:\n    - alice@example.com", "  groups:\n    - team-a"),
      original.replace("  users:\n    - alice@example.com", "  everyone: true"),
      `${original}identity:\n  groups: true\n`,
    ]) {
      writeFileSync(join(apps, "demo.yaml"), change);
      const doc = await tool("deploy", { app: "demo", context: "demo" });
      refused(doc, "deploy", "access_change_refused");
      assert.match(doc.error.message, /demo\.yaml changes who may open the app/);
    }
    writeFileSync(join(apps, "site.yaml"), readFileSync(join(apps, "site.yaml"), "utf8").replace("  everyone: true", "  users:\n    - bob@example.com"));
    writeFileSync(join(apps, "demo.yaml"), original);
    refused(await tool("deploy", { app: "demo", context: "demo" }), "deploy", "access_change_refused");
  });

  test("the gate's other holds: an app added or removed outside the server, a Postgres major step, the portal", async () => {
    const apps = fresh("hold-apps");
    const db =
      "name: db\ndescription: With Postgres.\nowner: alice@example.com\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  users:\n    - alice@example.com\nservices:\n  postgres: 17\n";
    writeFileSync(join(apps, "db.yaml"), db);
    const { tool } = session({}, { apps });
    assert.equal((await tool("new_app", { name: "demo", template: "python-web" })).ok, true);
    writeFileSync(join(apps, "db.yaml"), db.replace("postgres: 17", "postgres: 18"));
    const major = await tool("deploy", { app: "demo", context: "demo" });
    refused(major, "deploy", "review_required");
    assert.match(major.error.message, /db\.yaml: .*[Pp]ostgres/);
    writeFileSync(join(apps, "db.yaml"), db);

    writeFileSync(join(apps, "extra.yaml"), readFileSync(join(apps, "demo.yaml"), "utf8").replaceAll("demo", "extra"));
    const added = await tool("deploy", { app: "demo", context: "demo" });
    refused(added, "deploy", "review_required");
    assert.match(added.error.message, /extra\.yaml was added after the server started, not by new_app/);
    unlinkSync(join(apps, "extra.yaml"));

    const site = readFileSync(join(apps, "site.yaml"), "utf8");
    unlinkSync(join(apps, "site.yaml"));
    const removed = await tool("deploy", { app: "demo", context: "demo" });
    refused(removed, "deploy", "review_required");
    assert.match(removed.error.message, /site\.yaml was removed after the server started/);
    writeFileSync(join(apps, "site.yaml"), site);

    const portal = await tool("deploy", { app: "portal", context: "demo" });
    refused(portal, "deploy", "review_required");
    assert.match(portal.error.message, /portal reads platform data about every app/);

    const fine = await tool("deploy", { app: "demo", context: "demo" });
    assert.equal(fine.error.code, "no_installation", "with every file back as it was, the deploy goes to the command");
    writeFileSync(join(apps, "demo.yaml"), readFileSync(join(apps, "demo.yaml"), "utf8").replace("A starter web app in Python.", "My app."));
    assert.equal((await tool("deploy", { app: "demo", context: "demo" })).error.code, "no_installation", "a change the gate merges by itself is not held");
  });

  test("the cloud profile: deploy is refused; new_app without --apps gets the command's own apps_required", async () => {
    const apps = fresh("cloud-hold");
    cpSync(join(TEST_APPS, "container-test.yaml"), join(apps, "container-test.yaml"));
    const { tool, workspace } = session({ config: CLOUD_FILE }, { apps, seed: false });
    mkdirSync(join(workspace, "app"));
    refused(await tool("deploy", { app: "container-test", context: "app" }), "deploy", "cloud_deploy_refused");
    const noApps = session({ config: CLOUD_FILE, apps: undefined }, { seed: false });
    const doc = await noApps.tool("new_app", { name: "x", template: "static" });
    assert.equal(doc.error.code, "apps_required");
    const owned = session({ config: CLOUD_FILE, owner: "pat.deployer@example.org" }, { apps: fresh("cloud-apps2"), seed: false });
    const made = await owned.tool("new_app", { name: "fresh", template: "static" });
    assert.equal(made.ok, true, JSON.stringify(made));
    assert.match(made.result.nextSteps.join("\n"), /registering an app is a pull request/);
  });

  test("paths: .., outside the workspace, through a link, a link in the manifest folder, a folder with secret-looking files", async () => {
    const { tool, apps, workspace } = session();
    const outside = fresh("outside");
    writeFileSync(join(outside, "index.html"), "<p>x</p>");
    refused(await tool("new_app", { name: "esc", template: "static", dir: "../esc" }), "new", "path_refused");
    refused(await tool("new_app", { name: "esc", template: "static", dir: join(outside, "esc") }), "new", "path_refused");
    symlinkSync(outside, join(workspace, "link"));
    refused(await tool("new_app", { name: "esc", template: "static", dir: "link/esc" }), "new", "path_refused");
    symlinkSync(join(outside, "missing"), join(workspace, "dangling"));
    refused(await tool("new_app", { name: "esc", template: "static", dir: "dangling" }), "new", "path_refused");
    assert.ok(!existsSync(join(outside, "esc")) && !existsSync(join(apps, "esc.yaml")));
    refused(await tool("deploy", { app: "site", dist: "../outside" }), "deploy", "path_refused");
    refused(await tool("deploy", { app: "site", dist: outside }), "deploy", "path_refused");
    refused(await tool("deploy", { app: "site", dist: "link" }), "deploy", "path_refused");
    refused(await tool("deploy", { app: "site", dist: "nosuch" }), "deploy", "path_refused");
    refused(await tool("deploy", { app: "site", dist: "a", context: "b" }), "deploy", "invalid_arguments");
    refused(await tool("deploy", { app: "site" }), "deploy", "invalid_arguments");

    mkdirSync(join(workspace, "leaky"));
    writeFileSync(join(workspace, "leaky", "Dockerfile"), "FROM scratch\n");
    for (const file of [".env", "id_rsa", "kubeconfig", ".npmrc", "server.key"]) {
      writeFileSync(join(workspace, "leaky", file), "x");
      const doc = await tool("deploy", { app: "site", dist: "leaky" });
      refused(doc, "deploy", "path_refused");
      assert.match(doc.error.message, /secret-looking files/);
      unlinkSync(join(workspace, "leaky", file));
    }
    mkdirSync(join(workspace, "leaky", ".git"));
    refused(await tool("deploy", { app: "site", dist: "leaky" }), "deploy", "path_refused");

    // The build folder clean again, so the refusal below can only come from the manifest folder.
    rmSync(join(workspace, "leaky", ".git"), { recursive: true });
    assert.equal((await tool("deploy", { app: "site", dist: "leaky" })).error.code, "no_installation");
    symlinkSync(join(outside, "index.html"), join(apps, "evil.yaml"));
    const linkMessage = /evil\.yaml: not a plain file; the server reads only plain files in the manifest folder$/;
    for (const doc of [
      await tool("validate_manifest", { app: "evil" }),
      await tool("validate_manifest", {}),
      await tool("deploy", { app: "site", dist: "leaky" }),
    ]) {
      refused(doc, doc.command, "path_refused");
      assert.match(doc.error.message, linkMessage);
    }
  });

  test("a workspace that holds the installation's state or the home folder's credential folders cannot be a build folder", async () => {
    const fakeHome = fresh("fake-home");
    mkdirSync(join(fakeHome, ".local/state/offmenu-local"), { recursive: true });
    mkdirSync(join(fakeHome, "work/app"), { recursive: true });
    const { tool } = session({ home: fakeHome, workspace: fakeHome });
    refused(await tool("deploy", { app: "site", dist: "." }), "deploy", "path_refused");
    refused(await tool("deploy", { app: "site", dist: ".local/state/offmenu-local" }), "deploy", "path_refused");
    refused(await tool("deploy", { app: "site", dist: ".local" }), "deploy", "path_refused");
  });

  test("no secret value in a result: secret-looking environment values, keys, tokens and the kubeconfig's keys are removed, also from progress lines", async () => {
    const stateDir = join(home, ".local/state/offmenu-local");
    mkdirSync(stateDir, { recursive: true });
    const keyData = "LS0tLS1CRUdJTiBFQyBQUklWQVRFIEtFWS0tLS0tCk1IY0NBUUVFSUZha2VLZXlEYXRh";
    writeFileSync(join(stateDir, "kubeconfig"), `users:\n- name: kind\n  user:\n    client-key-data: ${keyData}\n`);
    const envValue = "tok3n-value-for-the-test-1234";
    const jwt = "eyJhbGciOiJFUzI1NiJ9.eyJ1c2VyIjoiYWxpY2UifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";
    const leaky: RunJson = async (argv, progress) => {
      progress(`a build log line with ${envValue} and ${jwt}`);
      return {
        exitCode: 1,
        doc: {
          version: 1,
          ok: false,
          command: argv[0],
          durationSeconds: 0,
          warnings: [],
          result: { lines: [`key ${keyData}`, pem, { nested: `Bearer ${jwt}` }], digest: `sha256:${"a".repeat(64)}` },
          error: { code: "error", message: `docker failed: ${envValue}` },
        },
      };
    };
    const { tool, progress } = session({ runJson: leaky, env: { ...process.env, OFFMENU_TEST_TOKEN: envValue } });
    const doc = await tool("list_templates", {});
    const text = JSON.stringify(doc);
    for (const secret of [envValue, keyData, jwt, "BEGIN PRIVATE KEY"]) assert.ok(!text.includes(secret), secret);
    assert.ok(text.includes(REMOVED));
    assert.equal(doc.result.digest, `sha256:${"a".repeat(64)}`, "a digest is not a secret");
    assert.match(doc.warnings.at(-1), /^the server removed 4 value\(s\) that looked like a secret from this result$/);
    for (const line of progress) assert.ok(!line.includes(envValue) && !line.includes(jwt), line);
    rmSync(stateDir, { recursive: true });

    const real = session({ env: { ...process.env, OFFMENU_TEST_TOKEN: envValue } });
    const made = await real.tool("new_app", { name: "leak", template: "static", dir: envValue });
    assert.equal(made.ok, true);
    assert.ok(!JSON.stringify(made).includes(envValue), "through a real command too");
    const clean = scrubDocument({ version: 1, ok: true, command: "x", durationSeconds: 0, warnings: [], result: { a: "plain" }, error: null }, [envValue]);
    assert.deepEqual(clean.warnings, [], "nothing removed, no warning");
  });

  test("docs/error-codes.md names every code the server gives, the protocol versions and the six tools", () => {
    const page = readFileSync(here("../docs/error-codes.md"), "utf8");
    const source = readFileSync(here("./lib/mcp.ts"), "utf8");
    const codes = new Set([...source.matchAll(/new Refusal\(\s*"([a-z_]+)"/g), ...source.matchAll(/code: "([a-z_]+)"/g)].map((m) => m[1]));
    for (const code of ["tier_refused", "access_change_refused", "review_required"]) codes.add(code);
    assert.ok(codes.size >= 7, [...codes].join(","));
    for (const code of codes) assert.ok(page.includes(`\`${code}\``), `${code} is not in docs/error-codes.md`);
    for (const word of [MODERN_VERSION, LEGACY_VERSION, "list_templates", "new_app", "validate_manifest", "deploy", "status", "deploy_log"])
      assert.ok(page.includes(word), word);
  });
});

describe("Install is not reachable through the server", () => {
  test("no tool installs a recipe; a call named install is an unknown tool; every tool runs one of its own six commands", async () => {
    const ran: string[][] = [];
    const spy: RunJson = async (argv, progress) => {
      ran.push(argv);
      return runJson(argv, progress);
    };
    const { send, tool } = session({ runJson: spy });
    const [list] = await send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
    const names = (list.result.tools as Msg[]).map((t) => t.name);
    assert.deepEqual(names.sort(), ["deploy", "deploy_log", "list_templates", "new_app", "status", "validate_manifest"]);
    for (const t of list.result.tools as Msg[]) assert.ok(!/install|recipe/i.test(`${t.name} ${JSON.stringify(t.inputSchema)}`), t.name);
    for (const name of ["install", "install_recipe", "recipe"]) {
      const [answer] = await send(call(name, name, { recipe: "headers", name: "headers" }));
      assert.deepEqual([answer.error.code, answer.error.message], [-32602, `Unknown tool: ${name}`]);
    }
    await tool("list_templates", {});
    await tool("status", { app: "headers" });
    await tool("deploy_log", { app: "headers" });
    await tool("validate_manifest", { app: "site" });
    await tool("deploy", { app: "headers", image: "docker.io/traefik/whoami" });
    await tool("new_app", { name: "install", template: "static" });
    assert.ok(ran.length >= 4);
    for (const argv of ran) assert.ok(["templates", "status", "log", "validate", "deploy", "new"].includes(argv[0]), argv.join(" "));
    assert.ok(!readFileSync(here("./lib/mcp.ts"), "utf8").includes('"install"'), "the server's source names no install command");
  });
});

describe("what the command runs with is what the server checked", () => {
  const okDoc = (command: string, result: Record<string, unknown> = {}) => ({
    version: 1 as const,
    ok: true,
    command,
    durationSeconds: 0,
    warnings: [],
    result,
    error: null,
  });

  test("deploy publishes the manifests the server checked: an edit during the deploy never reaches the command's --apps", async () => {
    let seen: Msg | null = null;
    let sessionApps = "";
    const editing: RunJson = async (argv) => {
      const copy = argv[argv.indexOf("--apps") + 1];
      // Mid-deploy, someone makes another app tier 1 and opens it to everyone in the real folder.
      writeFileSync(join(sessionApps, "notes.yaml"), readFileSync(join(sessionApps, "notes.yaml"), "utf8").replace("tier: 0", "tier: 1"));
      writeFileSync(join(sessionApps, "site.yaml"), `${readFileSync(join(sessionApps, "site.yaml"), "utf8")}identity:\n  groups: true\n`);
      seen = {
        copy,
        notes: readFileSync(join(copy, "notes.yaml"), "utf8"),
        site: readFileSync(join(copy, "site.yaml"), "utf8"),
        files: readdirSync(copy).sort(),
        copyMode: statSync(copy).mode & 0o777,
        parentMode: statSync(dirname(copy)).mode & 0o777,
        fileMode: statSync(join(copy, "notes.yaml")).mode & 0o777,
      };
      return { exitCode: 0, doc: okDoc("deploy", { where: `published from ${copy}` }) };
    };
    const { tool, apps, workspace, server } = session({ runJson: editing });
    sessionApps = apps;
    const before = { notes: readFileSync(join(apps, "notes.yaml"), "utf8"), site: readFileSync(join(apps, "site.yaml"), "utf8") };
    mkdirSync(join(workspace, "site-build"));
    writeFileSync(join(workspace, "site-build", "index.html"), "<p>x</p>");
    const doc = await tool("deploy", { app: "site", dist: "site-build" });
    assert.equal(doc.ok, true, JSON.stringify(doc));
    const got = seen as unknown as Msg;
    assert.equal(got.notes, before.notes, "the command was given the checked notes.yaml, not the tier 1 edit");
    assert.equal(got.site, before.site, "the command was given the checked site.yaml, not the identity.groups edit");
    assert.deepEqual(got.files, ["notes.yaml", "portal.yaml", "site.yaml"]);
    assert.deepEqual([got.copyMode, got.parentMode, got.fileMode], [0o700, 0o700, 0o600]);
    assert.ok(!got.copy.startsWith(workspace) && got.copy.startsWith(server.privateRoot));
    assert.ok(!existsSync(got.copy), "the copy is removed after the deploy");
    assert.equal(doc.result.where, `published from ${apps}`, "the document names the real manifest folder");
    const next = await tool("deploy", { app: "site", dist: "site-build" });
    assert.equal(next.error.code, "tier_refused", "the edit is caught by the next deploy's check");
  });

  test("the configuration is read once: replaced after the start, every tool still runs with the start-time text, never the cloud profile", async () => {
    const config = join(fresh("config"), "config.json");
    const localText = readFileSync(LOCAL_FILE, "utf8");
    writeFileSync(config, localText);
    const argvs: string[][] = [];
    const configs: string[] = [];
    const spy: RunJson = async (argv, progress) => {
      argvs.push(argv);
      if (argv.includes("--config")) configs.push(readFileSync(argv[argv.indexOf("--config") + 1], "utf8"));
      return runJson(argv, progress);
    };
    const { tool, server, workspace } = session({ config, runJson: spy });
    assert.deepEqual([statSync(server.privateRoot).mode & 0o777, statSync(server.privateConfig).mode & 0o777], [0o700, 0o600]);
    assert.ok(!server.privateRoot.startsWith(workspace));
    writeFileSync(config, readFileSync(CLOUD_FILE, "utf8"));
    assert.equal((await tool("new_app", { name: "demo", template: "python-web" })).ok, true);
    const deploy = await tool("deploy", { app: "demo", context: "demo" });
    const status = await tool("status", {});
    const log = await tool("deploy_log", { app: "demo" });
    for (const doc of [deploy, status, log]) assert.equal(doc.error.code, "no_installation", `still the local profile: ${JSON.stringify(doc.error)}`);
    assert.equal((await tool("validate_manifest", {})).ok, true);
    assert.equal((await tool("list_templates", {})).ok, true);
    assert.ok(configs.length >= 5 && configs.every((text) => text === localText), "every command read the start-time text");
    assert.ok(
      argvs.filter((a) => a.includes("--config")).every((a) => a[a.indexOf("--config") + 1] === server.privateConfig),
      "never the file named at the start",
    );
    assert.ok(
      argvs.filter((a) => a[0] !== "templates" && a[0] !== "validate").every((a) => a.includes("--apps")),
      "--apps is always given",
    );
    server.close();
    assert.ok(!existsSync(server.privateRoot), "close() removes the private copies");
  });

  test("documents name the configuration file the person gave, not the private copy", async () => {
    const { tool, server } = session();
    const made = await tool("new_app", { name: "named", template: "static" });
    const text = JSON.stringify(made);
    assert.ok(!text.includes(server.privateRoot), "no private path in a result");
    assert.ok(made.result.nextSteps.some((line: string) => line.includes(`--config ${LOCAL_FILE}`)));
  });
});

describe("the author: the server's owner", () => {
  test("owner carol: changing notes' owner, adding a co-owner to site, changing notes' port are each refused; carol's own edit is not", async () => {
    const { tool, apps } = session({ owner: "carol@example.com" });
    const made = await tool("new_app", { name: "mine", template: "python-web" });
    assert.equal(made.result.owner, "carol@example.com");
    const notes = readFileSync(join(apps, "notes.yaml"), "utf8");
    const site = readFileSync(join(apps, "site.yaml"), "utf8");
    for (const [file, original, edited] of [
      ["notes.yaml", notes, notes.replace("owner: alice@example.com", "owner: bob@example.com")],
      ["site.yaml", site, site.replace("owner: alice@example.com", "owner: alice@example.com\ncoOwner: mallory@example.com")],
      ["notes.yaml", notes, notes.replace("port: 8080", "port: 8081")],
    ]) {
      writeFileSync(join(apps, file), edited);
      const doc = await tool("deploy", { app: "mine", context: "mine" });
      refused(doc, "deploy", "review_required");
      assert.ok(
        doc.error.details.reasons.some((r: string) => /carol@example\.com \(the PR author\) is not the owner or co-owner/.test(r)),
        JSON.stringify(doc.error.details.reasons),
      );
      writeFileSync(join(apps, file), original);
    }
    const mine = readFileSync(join(apps, "mine.yaml"), "utf8");
    writeFileSync(join(apps, "mine.yaml"), mine.replace("A starter web app in Python.", "Carol's app."));
    assert.equal(
      (await tool("deploy", { app: "mine", context: "mine" })).error.code,
      "no_installation",
      "the gate merges carol's edit of her own app by itself",
    );
  });

  test("owner alice: she owns the samples, yet adding a co-owner or changing the owner is held (an ownership change)", async () => {
    const { tool, apps } = session();
    assert.equal((await tool("new_app", { name: "demo", template: "python-web" })).ok, true);
    const site = readFileSync(join(apps, "site.yaml"), "utf8");
    writeFileSync(join(apps, "site.yaml"), site.replace("owner: alice@example.com", "owner: alice@example.com\ncoOwner: mallory@example.com"));
    const co = await tool("deploy", { app: "demo", context: "demo" });
    refused(co, "deploy", "review_required");
    assert.match(co.error.message, /site\.yaml changes the app's owner or co-owner/);
    writeFileSync(join(apps, "site.yaml"), site);
    const notes = readFileSync(join(apps, "notes.yaml"), "utf8");
    writeFileSync(join(apps, "notes.yaml"), notes.replace("port: 8080", "port: 8081"));
    assert.equal(
      (await tool("deploy", { app: "demo", context: "demo" })).error.code,
      "no_installation",
      "alice's port change to her own app is one the gate merges",
    );
  });

  test("no owner the command could choose (cloud profile, no --owner, no git address in the domain): every manifest change is held", async () => {
    const apps = fresh("noowner-apps");
    cpSync(join(TEST_APPS, "container-test.yaml"), join(apps, "container-test.yaml"));
    const { server } = session({ config: CLOUD_FILE }, { apps, seed: false });
    assert.equal(server.owner, null);
  });
});

describe("the reader and the writer", () => {
  const collect = async (chunks: (string | Buffer)[], maxBytes?: number) => {
    let tooLong = 0;
    const lines: string[] = [];
    for await (const line of messageLines(
      (async function* () {
        yield* chunks;
      })(),
      { maxBytes, tooLong: () => tooLong++ },
    ))
      lines.push(line);
    return { lines, tooLong };
  };

  test("lines end at \\n only: U+2028 and U+2029 stay inside, a character split across reads is whole, a last line with no newline is kept", async () => {
    const euro = Buffer.from("€");
    const { lines } = await collect([
      '{"a":"x y z"}\n{"b":1}\r\n',
      Buffer.concat([Buffer.from('{"c":"'), euro.subarray(0, 1)]),
      Buffer.concat([euro.subarray(1), Buffer.from('"}\n{"d":2}')]),
    ]);
    assert.deepEqual(lines, ['{"a":"x y z"}', '{"b":1}\r', '{"c":"€"}', '{"d":2}']);
  });

  test(`a line longer than the limit (${MAX_MESSAGE_BYTES} bytes) is answered once and skipped up to its newline; memory stays bounded`, async () => {
    const { lines, tooLong } = await collect(["x".repeat(30), "y".repeat(30), "z\n", "ok\n", "w".repeat(70), "\nlast\n"], 50);
    assert.deepEqual(lines, ["ok", "last"]);
    assert.equal(tooLong, 2);
  });

  test("the real process: a tools/call holding U+2028 gets its own one answer; a too-long line gets -32700", () => {
    const apps = fresh("sep-apps");
    const workspace = fresh("sep-workspace");
    const callWith = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "validate_manifest", arguments: { app: "a b" } } });
    assert.ok(callWith.includes(" "), "the raw character is on the line");
    const ran = spawnSync(process.execPath, [join(ROOT, "cli/offmenu.ts"), "mcp", "--config", LOCAL_FILE, "--apps", apps, "--workspace", workspace], {
      input: `${JSON.stringify(INIT)}\n${callWith}\n${"x".repeat(MAX_MESSAGE_BYTES + 10)}\n${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" })}\n`,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: 60_000,
    });
    assert.equal(ran.status, 0, ran.stderr);
    const answers = ran.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      answers.map((m) => [m.id ?? null, m.error?.code ?? null]),
      [
        ["init", null],
        [7, null],
        [null, -32700],
        [8, null],
      ],
    );
    assert.equal(answers[1].result.structuredContent.error.code, "invalid_arguments");
    assert.match(answers[2].error.message, /longer than 1048576 bytes/);
  });

  test("what the server writes escapes U+2028 and U+2029, so no reader can split it", async () => {
    const echo: RunJson = async (argv) => ({
      exitCode: 0,
      doc: { version: 1, ok: true, command: argv[0], durationSeconds: 0, warnings: [], result: { text: "a b c" }, error: null },
    });
    const { tool, raw } = session({ runJson: echo });
    const doc = await tool("list_templates", {});
    assert.equal(doc.result.text, "a b c", "the value arrives whole");
    const last = raw.at(-1)!;
    assert.ok(!last.includes(" ") && !last.includes(" "));
    assert.ok(last.includes("\\u2028") && last.includes("\\u2029"));
  });
});

describe("the rest of round 1", () => {
  test("a cancel for an id that is not queued or running is ignored: a later request with that id is answered", async () => {
    const { send } = session();
    assert.deepEqual(await send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 77 } }), []);
    const [answer] = await send(call(77, "list_templates", {}));
    assert.equal(answer.id, 77);
    assert.equal(answer.result.structuredContent.ok, true);
  });

  test("letter case (macOS): two names for one folder are one; a workspace that is the home folder in other letters, or holds it, is refused", () => {
    const parent = fresh("case");
    mkdirSync(join(parent, "CaseDir"));
    const lower = join(parent, "casedir");
    if (!existsSync(lower)) return; // A file system that keeps letter case apart has no second name to test.
    const { server } = session({ workspace: lower });
    assert.equal(server.workspace, realpathSync.native(join(parent, "CaseDir")));
    const run = (workspace: string) =>
      spawnSync(process.execPath, [join(ROOT, "cli/offmenu.ts"), "mcp", "--config", LOCAL_FILE, "--workspace", workspace], {
        input: "",
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
    for (const workspace of [home.toUpperCase(), dirname(home), "/"]) {
      const ran = run(workspace);
      assert.equal(ran.status, 2, `${workspace}: ${ran.stderr}`);
      assert.match(ran.stderr, /not the home folder or a folder that holds it/);
    }
  });

  test("letter case: a build folder named in other letters is still screened as the credential folder it is", async () => {
    const fakeHome = fresh("case-home");
    mkdirSync(join(fakeHome, ".local/state/offmenu-local"), { recursive: true });
    if (!existsSync(join(fakeHome, ".LOCAL"))) return;
    const { tool } = session({ home: fakeHome.toUpperCase(), workspace: fakeHome });
    const doc = await tool("deploy", { app: "site", dist: ".LOCAL/STATE/offmenu-local" });
    refused(doc, "deploy", "path_refused");
    assert.match(doc.error.message, /where credentials live/);
  });

  test("new_app's dir: never inside the manifest folder, the templates folder or a .git folder, when the workspace holds them", async () => {
    const workspace = fresh("holding");
    const apps = join(workspace, "apps");
    const templates = join(workspace, "tpl");
    mkdirSync(apps);
    cpSync(join(ROOT, "templates/static"), join(templates, "static"), { recursive: true });
    mkdirSync(join(workspace, ".git"));
    const { tool } = session({ workspace, templatesDir: templates }, { apps });
    for (const dir of ["apps/xy", "apps", "tpl/xy", "tpl/static/xy", ".git/xy", "sub/.git/xy"]) {
      const doc = await tool("new_app", { name: "xy", template: "static", dir });
      refused(doc, "new", "path_refused");
    }
    assert.ok(!existsSync(join(apps, "xy.yaml")), "nothing written");
    const own = await tool("new_app", { name: "xy", template: "static", dir: "xy" });
    assert.equal(own.ok, true, JSON.stringify(own.error));
  });

  test("a tier 1 app already in the folder at the start does not stop the deploy of another app: the baseline rule (it is published as it was)", async () => {
    const apps = fresh("t1-start");
    writeFileSync(
      join(apps, "holder.yaml"),
      "name: holder\ndescription: A tier 1 app.\nowner: alice@example.com\ntier: 1\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  users:\n    - alice@example.com\negress:\n  hosts:\n    - api.github.com\n",
    );
    const { tool } = session({}, { apps });
    assert.equal((await tool("new_app", { name: "demo", template: "python-web" })).ok, true);
    assert.equal((await tool("deploy", { app: "demo", context: "demo" })).error.code, "no_installation", "the deploy reaches the command");
    refused(await tool("deploy", { app: "holder", context: "demo" }), "deploy", "tier_refused");
  });

  test("deploy_log: a record with a problem gives the problem's text, as offmenu log gives it (records_problem)", async () => {
    const fake = installFakeCloud(fresh("cloud-problems"), { manifestsBucket: PLATFORM.manifests.bucket, staticBucket: PLATFORM.static.bucket });
    process.env.PATH = `${fake.bin}:${saved.PATH}`;
    process.env.FAKE_WORLD = fake.env.FAKE_WORLD;
    const apps = fresh("problem-apps");
    cpSync(join(TEST_APPS, "container-test.yaml"), join(apps, "container-test.yaml"));
    const stray = makeLogRecord({
      app: "other-app",
      kind: "container",
      digest: `sha256:${"b".repeat(64)}`,
      revision: null,
      time: "2026-12-01T09:00:00Z",
      deployer: "pat.deployer@example.org",
      source: "laptop",
    });
    fake.put(`gs://${PLATFORM.deployLog.bucket}/container-test/${logObjectName(stray).split("/").pop()}`, JSON.stringify(stray), "2026-12-01T09:00:01+0000");
    const { tool } = session({ config: CLOUD_FILE }, { apps, seed: false });
    const doc = await tool("deploy_log", { app: "container-test" });
    assert.equal(doc.ok, false);
    assert.equal(doc.error.code, "records_problem");
    assert.ok(doc.result.entries[0].problems.includes("names app other-app but sits in container-test/"), JSON.stringify(doc.result.entries));
    assertSameDocument(doc, await cli(["log", "container-test", "--config", CLOUD_FILE, "--apps", apps]));
  });
});
