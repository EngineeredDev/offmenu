// Run: mise exec -- npx vitest run test/agent-setup.test.ts
// Test/agent-setup.sh prepares an empty folder for a Claude Code session with the offmenu MCP server
// and the skill. It writes .mcp.json and the skill, starts nothing, checks that the laptop installation's configuration
// exists, and is safe to run again. The server entry it writes is started here exactly as Claude Code would start it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, test } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "test/agent-setup.sh");
const CONFIG = join(ROOT, "examples/config/local.json");
const work = realpathSync(mkdtempSync(join(tmpdir(), "agent-setup-")));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let counter = 0;
const fresh = () => join(work, `folder-${++counter}`);

const setup = (folder: string, env: Record<string, string> = {}) =>
  spawnSync(SCRIPT, [folder], { encoding: "utf8", env: { ...process.env, OFFMENU_CONFIG: CONFIG, ...env }, timeout: 120_000 });
const entryOf = (folder: string) => JSON.parse(readFileSync(join(folder, ".mcp.json"), "utf8")).mcpServers.offmenu;

describe("test/agent-setup.sh", () => {
  test("writes the server entry and the skill, prints the next steps, and exits 0 when the configuration exists", () => {
    const folder = fresh();
    const ran = setup(folder);
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.deepEqual(readdirSync(folder).sort(), [".claude", ".mcp.json"]);
    assert.equal(readFileSync(join(folder, ".claude/skills/offmenu/SKILL.md"), "utf8"), readFileSync(join(ROOT, "skills/offmenu/SKILL.md"), "utf8"));
    const entry = entryOf(folder);
    assert.equal(entry.args.at(-1), folder, "the workspace is the folder");
    assert.deepEqual(entry.args.slice(0, 5), ["-C", ROOT, "exec", "--", "node"]);
    assert.ok(entry.args.includes(join(ROOT, "cli/offmenu.ts")) && entry.args.includes("mcp"));
    assert.deepEqual(entry.env, { OFFMENU_CONFIG: CONFIG });
    assert.ok(existsSync(entry.command), "the full path of mise");
    assert.match(ran.stdout, /claude mcp add --env OFFMENU_CONFIG=.* --transport stdio --scope project offmenu -- /);
    assert.match(ran.stdout, /build and deploy a small notes app/);
    assert.match(ran.stdout, /offmenu\.localhost\/\.offmenu\/identity/);
  });

  test("without the installation's configuration: the files are written, it says how to start the installation, exit 1", () => {
    const folder = fresh();
    const ran = setup(folder, { OFFMENU_CONFIG: join(work, "no-such.json") });
    assert.equal(ran.status, 1, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /NOT READY: the laptop installation does not exist/);
    assert.match(ran.stdout, /cli\/offmenu\.ts up/);
    assert.ok(existsSync(join(folder, ".mcp.json")) && existsSync(join(folder, ".claude/skills/offmenu/SKILL.md")));
  });

  test("run again: the same files; an entry of another server in .mcp.json stays; an edited skill is put back", () => {
    const folder = fresh();
    mkdirSync(folder);
    writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "true" } }, extra: 1 }));
    assert.equal(setup(folder).status, 0);
    const first = readFileSync(join(folder, ".mcp.json"), "utf8");
    writeFileSync(join(folder, ".claude/skills/offmenu/SKILL.md"), "edited");
    assert.equal(setup(folder).status, 0);
    assert.equal(readFileSync(join(folder, ".mcp.json"), "utf8"), first);
    assert.deepEqual(Object.keys(JSON.parse(first).mcpServers).sort(), ["offmenu", "other"]);
    assert.equal(JSON.parse(first).extra, 1);
    assert.equal(readFileSync(join(folder, ".claude/skills/offmenu/SKILL.md"), "utf8"), readFileSync(join(ROOT, "skills/offmenu/SKILL.md"), "utf8"));
  });

  test("refuses a folder inside this repository, the home folder and a folder that holds it, and a missing argument; writes nothing", () => {
    const inside = setup(join(ROOT, "scratch-should-not-exist"));
    assert.equal(inside.status, 2);
    assert.match(inside.stderr, /inside this repository/);
    assert.ok(!existsSync(join(ROOT, "scratch-should-not-exist")), "the refused folder is not left behind");
    assert.ok(!existsSync(join(ROOT, ".mcp.json")) && !existsSync(join(ROOT, ".claude/skills/offmenu")));
    const parent = fresh();
    mkdirSync(join(parent, "home"), { recursive: true });
    assert.equal(setup(join(parent, "home"), { HOME: join(parent, "home") }).status, 2);
    assert.equal(setup(parent, { HOME: join(parent, "home") }).status, 2);
    assert.deepEqual(readdirSync(parent), ["home"]);
    assert.equal(spawnSync(SCRIPT, [], { encoding: "utf8" }).status, 2);
  });

  test("the entry it wrote starts the real server: six tools, exit 0 at the end of input, no temporary folder left", () => {
    const folder = fresh();
    assert.equal(setup(folder).status, 0);
    const entry = entryOf(folder);
    const tmp = join(work, "server-tmp");
    mkdirSync(tmp);
    const input = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]
      .map((m) => JSON.stringify(m))
      .join("\n");
    const ran = spawnSync(entry.command, entry.args, {
      cwd: folder,
      input: `${input}\n`,
      encoding: "utf8",
      env: { ...process.env, ...entry.env, TMPDIR: tmp },
      timeout: 60_000,
    });
    assert.equal(ran.status, 0, ran.stderr);
    const answers = ran.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      answers[1].result.tools.map((t: { name: string }) => t.name),
      ["list_templates", "new_app", "validate_manifest", "deploy", "status", "deploy_log"],
    );
    assert.match(ran.stderr, new RegExp(`workspace ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.deepEqual(readdirSync(tmp), []);
  });
});
