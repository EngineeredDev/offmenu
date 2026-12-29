// Run: mise exec -- npx vitest run skills/
// The agent skill (skills/offmenu/SKILL.md), AGENTS.md say only what is true. Every
// tool name is a tool the server lists, every command is in `offmenu` USAGE, every refusal code is one the documents
// define, every manifest field is in the schema, and the facts about running an app are the template's. The pages name
// no installation.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "vitest";

import { inventoryHits, SHARED_ROWS } from "../config/assumptions.ts";
import { USAGE } from "../cli/offmenu.ts";
import { SMOKE_CONTAINER_UID } from "../cli/lib/docker.ts";
import { toolDefinitions } from "../cli/lib/mcp.ts";
import { listTemplates, TEMPLATES_DIR } from "../cli/lib/new.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const skill = read("skills/offmenu/SKILL.md");
const agents = read("AGENTS.md");
const tools = toolDefinitions(listTemplates(TEMPLATES_DIR)).map((tool) => tool.name);

/** The first-column codes of the tables in the documents: `code` cells. */
const documented = (path: string) => [...read(path).matchAll(/^\| `([a-z_]+)`(?:, `([a-z_]+)`)* \|/gm)].flatMap((m) => m.slice(1).filter(Boolean));
const CODES = new Set(documented("docs/error-codes.md"));
const backticked = (text: string) => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
/** `status` states and a file name the skill gives as an example: not tools or codes. */
const STATES = new Set(["not_deployed", "not_published", "not_applied", "rolling_out", "in_sync"]);
const snake = (text: string) => backticked(text).filter((token) => /^[a-z]+(_[a-z]+)+$/.test(token));

describe("the skill's form", () => {
  test("a SKILL.md with frontmatter: name offmenu, a description that says when to use it, short enough to read whole", () => {
    assert.match(skill, /^---\nname: offmenu\ndescription: [^\n]+\n---\n/);
    const description = skill.match(/^description: (.+)$/m)![1];
    assert.ok(description.length < 1536, "Claude Code cuts the description at 1,536 characters");
    for (const tool of ["list_templates", "new_app", "validate_manifest", "deploy", "status", "deploy_log"])
      assert.ok(description.includes(tool), `the description names ${tool}`);
    assert.ok(skill.split("\n").length < 150, `${skill.split("\n").length} lines`);
  });

  test("AGENTS.md is short, and every file it points to exists", () => {
    assert.ok(agents.split("\n").length < 60);
    for (const path of agents.matchAll(/\]\(([^)#]+)\)/g)) assert.ok(existsSync(join(ROOT, path[1])), path[1]);
  });
});

describe("every name in the skill is real", () => {
  test("it names each of the server's six tools, and every other snake_case word is a refusal or error code the documents define", () => {
    assert.equal(tools.length, 6);
    for (const tool of tools) assert.ok(backticked(skill).includes(tool), `the skill never names ${tool}`);
    const unknown = snake(skill).filter((token) => !tools.includes(token) && !CODES.has(token) && !STATES.has(token) && token !== "id_rsa");
    assert.deepEqual(unknown, [], "a tool or code that does not exist");
  });

  test("AGENTS.md names only tools the server lists", () => {
    for (const text of [agents]) {
      const named = [...text.matchAll(/mcp__offmenu__([a-z_]+)/g)].map((m) => m[1]).filter((name) => name !== "");
      for (const name of named) assert.ok(tools.includes(name), name);
      for (const token of snake(text)) assert.ok(tools.includes(token) || CODES.has(token), token);
    }
  });

  test("every `offmenu <command>` is a command in USAGE, and every --option is in USAGE", () => {
    const commands = new Set([...USAGE.matchAll(/^ {2}(?:<value on stdin> \| )?offmenu ([a-z]+)/gm)].map((m) => m[1]));
    for (const text of [skill, agents]) {
      const spans = backticked(text).concat([...text.matchAll(/cli\/offmenu\.ts ([a-z]+)/g)].map((m) => `offmenu ${m[1]}`));
      for (const span of spans) {
        const m = span.match(/^(?:mise exec -- node cli\/)?offmenu(?:\.ts)? ([a-z]+)/);
        if (m && m[1] !== "mcp") assert.ok(commands.has(m[1]), `${span}: offmenu ${m[1]} is not a command`);
      }
    }
    for (const word of ["templates", "new", "validate", "deploy", "status", "log", "schema", "doctor"]) assert.ok(commands.has(word), word);
    for (const flag of new Set(skill.match(/--[a-z][a-z-]*/g))) if (flag !== "--chmod") assert.ok(USAGE.includes(flag), `${flag} is not in USAGE`);
  });

  test("the refusal codes of the server are all in the skill, with what to do", () => {
    for (const code of [
      "tier_refused",
      "access_change_refused",
      "review_required",
      "cloud_deploy_refused",
      "path_refused",
      "invalid_arguments",
      "validation_failed",
      "no_installation",
    ]) {
      assert.match(skill, new RegExp(`\\| \`${code}\``), code);
      assert.ok(CODES.has(code), `${code} is in docs/error-codes.md`);
    }
  });

  test("every manifest field the skill names is in the schema", () => {
    const schema = JSON.parse(read("manifest/schema.json")).properties as Record<string, unknown>;
    const line = skill.split("\n").find((l) => l.startsWith("You rarely edit them"))!;
    for (const field of backticked(line).filter(
      (token) => /^[a-z][a-zA-Z]*$/.test(token) && !["offmenu", "users", "groups", "everyone", "static", "container", "none", "sqlite"].includes(token),
    )) {
      if (field === "schema" || field === "table") continue;
      assert.ok(field in schema, `${field} is not a manifest field`);
    }
  });
});

describe("the skill's facts about running an app are the template's", () => {
  const dockerfile = readFileSync(join(TEMPLATES_DIR, "node-sqlite/Dockerfile"), "utf8");
  const server = readFileSync(join(TEMPLATES_DIR, "node-sqlite/server.mjs"), "utf8");
  const manifest = readFileSync(join(TEMPLATES_DIR, "node-sqlite/manifest.yaml"), "utf8");

  test("port 8080, user 10001, the database path and its fallback, the pragmas, the signal, the copy mode", () => {
    assert.match(manifest, /^port: 8080$/m);
    assert.match(skill, /8080/);
    assert.equal(SMOKE_CONTAINER_UID, 10001);
    assert.match(dockerfile, /USER 10001:10001/);
    assert.match(skill, /user 10001/);
    assert.match(server, /process\.env\.DATABASE_PATH \?\? "\/tmp\/app\.db"/);
    assert.ok(skill.includes('process.env.DATABASE_PATH ?? "/tmp/app.db"'));
    assert.match(server, /PRAGMA busy_timeout = 5000/);
    assert.ok(skill.includes("PRAGMA busy_timeout = 5000") && skill.includes("PRAGMA journal_mode = WAL"));
    assert.match(server, /"SIGTERM"/);
    assert.match(dockerfile, /COPY --chmod=0644/);
    assert.ok(skill.includes("COPY --chmod=0644"));
    assert.match(server, /x-user/);
    assert.match(server, /sec-fetch-site/);
  });
});

describe("the pages name no installation", () => {
  for (const path of ["skills/offmenu/SKILL.md", "AGENTS.md"]) {
    test(`${path} names no installation`, () => {
      const text = read(path);
      // F5 matches the folder of the laptop installation (offmenu-local), which the pages must name. The live one has no suffix.
      assert.deepEqual(inventoryHits(text, { ...SHARED_ROWS, F5: "the laptop installation's state folder" }), []);
      assert.doesNotMatch(text, /\.local\/state\/offmenu(?!-local)/);
    });
  }
});
