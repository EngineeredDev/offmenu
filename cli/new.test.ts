// Run: mise exec -- npx vitest run cli/new.test.ts
// `offmenu new`. It writes local files only; every test runs in a scratch folder with a copy of the
// manifest folder, and every refusal checks that nothing was written.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { formatError, loadManifestText, validateAll } from "../manifest/validate.ts";
import { UsageError } from "./lib/deploy.ts";
import { chooseOwner, fill, listTemplates, newCommand, nextSteps, parseNewCommand, planNew, readTemplate } from "./lib/new.ts";
import { main, USAGE } from "./offmenu.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const LOCAL_PATH = here("../examples/config/local.json");
const LOCAL = loadConfig({ path: LOCAL_PATH });
const CLOUD_PATH = here("../generator/platform.json");
const ACME_PATH = here("../examples/config/acme.json");
const ACME = loadConfig({ path: ACME_PATH });

const root = mkdtempSync(join(tmpdir(), "offmenu-new-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let cwd: string;
let apps: string;
let n = 0;
beforeEach(() => {
  cwd = join(root, `case-${(n += 1)}`);
  apps = join(cwd, "apps");
  mkdirSync(cwd);
  cpSync(here("../examples/quickstart/apps"), apps, { recursive: true });
});

const tree = (dir: string): string[] => (!existsSync(dir) ? [] : readdirSync(dir, { recursive: true }).map(String).sort());
const snapshot = () => ({ cwd: tree(cwd), apps: readFileSync(join(apps, "site.yaml"), "utf8") });
const run = (argv: string[], deps = {}) => {
  const lines: string[] = [];
  const code = newCommand(argv, (line) => lines.push(line), {
    cwd,
    env: { OFFMENU_CONFIG: LOCAL_PATH },
    gitEmail: () => undefined,
    quickstartApps: apps,
    ...deps,
  });
  return { code, lines };
};
const refusal = (argv: string[], deps = {}): string => {
  const before = snapshot();
  try {
    run(argv, deps);
  } catch (error) {
    assert.ok(error instanceof UsageError, `a UsageError, not ${error}`);
    assert.deepEqual(snapshot(), before, "nothing was written");
    return error.message;
  }
  throw new Error("expected a refusal");
};

describe("the templates", () => {
  test("the three templates of decision D2", () => {
    assert.deepEqual(listTemplates(), ["node-sqlite", "python-web", "static"]);
  });

  for (const template of ["static", "node-sqlite", "python-web"]) {
    test(`${template}: a new app is valid, deploys from the printed command and leaves no token behind`, () => {
      const { lines } = run(["hello", "--template", template, "--dir", join(cwd, "hello-dir")]);
      const { apps: valid, errors } = validateAll(apps, { settings: settingsFrom(LOCAL) });
      assert.deepEqual(errors, []);
      const manifest = valid.find((app) => app.manifest.name === "hello")?.manifest;
      assert.ok(manifest);
      assert.equal(manifest.owner, "alice@example.com");
      assert.deepEqual(manifest.access, { users: ["alice@example.com"] });
      assert.equal(manifest.type, template === "static" ? "static" : "container");
      assert.equal(manifest.database, template === "node-sqlite" ? "sqlite" : "none");
      for (const file of readdirSync(join(cwd, "hello-dir"), { recursive: true }).map(String)) {
        const path = join(cwd, "hello-dir", file);
        if (!statSync(path).isFile()) continue;
        const text = readFileSync(path, "utf8");
        assert.ok(!text.includes("{{"), `${file} has a token left`);
        assert.equal(statSync(path).mode & 0o777, 0o644, file);
      }
      assert.ok(readFileSync(join(cwd, "hello-dir", "README.md"), "utf8").startsWith("# hello\n"));
      const next = lines.filter((line) => line.startsWith("  mise exec -- "));
      assert.deepEqual(next, [
        `  mise exec -- node cli/offmenu.ts deploy hello ${template === "static" ? `--dist ${join(cwd, "hello-dir", "site")}` : `--context ${join(cwd, "hello-dir")}`}`,
      ]);
      assert.ok(lines.includes("then open http://hello.offmenu.localhost/"), lines.join("\n"));
    });
  }

  test("the static page links the portal's whoami page of the installation in use", () => {
    run(["hello", "--template", "static"]);
    assert.match(readFileSync(join(cwd, "hello", "site", "index.html"), "utf8"), /href="http:\/\/portal\.offmenu\.localhost\/whoami"/);
    const other = join(cwd, "other");
    mkdirSync(other);
    run(["hello2", "--template", "static", "--owner", "x@acme.example", "--apps", other], { env: { OFFMENU_CONFIG: ACME_PATH } });
    assert.match(
      readFileSync(join(cwd, "hello2", "site", "index.html"), "utf8"),
      new RegExp(`href="https://portal\\.${ACME.domain.replaceAll(".", "\\.")}/whoami"`),
    );
  });
});

describe("what new refuses, with nothing written", () => {
  const template = ["--template", "static", "--dir", "target"];

  test("an invalid name: the validator's own line", () => {
    const message = refusal(["Bad_Name", ...template]);
    const file = "apps/Bad_Name.yaml";
    const text = fill(readTemplate("static").manifest, { name: "Bad_Name", owner: "alice@example.com", portal: "" }, true);
    const own = loadManifestText(file, text, { settings: settingsFrom(LOCAL) }).errors.map(formatError);
    assert.equal(own.length, 1);
    assert.equal(message, own[0]);
    assert.match(message, /^apps\/Bad_Name\.yaml: name: has the wrong format \(got "Bad_Name"\)\./);
  });

  test("a name that is too long, has a space, or a quote is still the validator's line", () => {
    for (const name of ["a".repeat(21), "has space", 'has"quote', "x"]) {
      assert.match(refusal([name, ...template]), /^apps\/.*\.yaml: name: /, name);
    }
  });

  test("a reserved name: the validator's own line", () => {
    for (const [name, line] of [
      ["static", "name: This name is reserved for the platform."],
      ["www", "name: This name is reserved for the platform."],
      ["offmenu-tools", "name: Names starting with kube-, gke-, gmp-, offmenu, twingate, envoy or flux are reserved for the platform."],
    ]) {
      const message = refusal([name, ...template]);
      assert.equal(message, `apps/${name}.yaml: ${line}`);
      const text = fill(readTemplate("static").manifest, { name, owner: "alice@example.com", portal: "" }, true);
      assert.equal(message, loadManifestText(`apps/${name}.yaml`, text, { settings: settingsFrom(LOCAL) }).errors.map(formatError)[0]);
    }
  });

  test("a name already taken in the manifest folder", () => {
    assert.equal(refusal(["notes", ...template]), "apps/notes.yaml: already exists; not overwriting it");
    writeFileSync(join(apps, "elsewhere.yaml"), readFileSync(join(apps, "site.yaml"), "utf8").replace("name: site", "name: taken"));
    assert.equal(refusal(["taken", ...template]), "apps/taken.yaml: name: taken is already used by apps/elsewhere.yaml");
  });

  test("a second new with the same name stops at the manifest the first one wrote", () => {
    run(["hello", ...template, "--apps", apps]);
    assert.equal(refusal(["hello", "--template", "static", "--dir", "another"]), "apps/hello.yaml: already exists; not overwriting it");
  });

  test("an unknown template, and no template", () => {
    assert.equal(refusal(["hello", "--template", "ruby", "--dir", "target"]), "unknown template ruby; the templates are: node-sqlite, python-web, static");
    assert.throws(() => parseNewCommand(["hello"]), /give --template <node-sqlite\|python-web\|static>/);
  });

  test("a folder that is not empty, and a file in its place", () => {
    mkdirSync(join(cwd, "target"));
    writeFileSync(join(cwd, "target", "mine.txt"), "mine");
    assert.match(refusal(["hello", ...template]), /^target: is not empty/);
    writeFileSync(join(cwd, "afile"), "x");
    assert.match(refusal(["hello", "--template", "static", "--dir", "afile"]), /^afile: exists and is not a folder/);
    assert.equal(readFileSync(join(cwd, "target", "mine.txt"), "utf8"), "mine");
  });

  test("an empty folder is fine", () => {
    mkdirSync(join(cwd, "target"));
    run(["hello", ...template]);
    assert.ok(existsSync(join(cwd, "target", "site", "index.html")));
  });

  test("an owner outside the configured domain: one validator line", () => {
    const message = refusal(["hello", ...template, "--owner", "bob@example.net"]);
    assert.equal(message.split("\n").length, 1);
    assert.match(message, /^apps\/hello\.yaml: owner: has the wrong format \(got "bob@example.net"\)\. .*ending in @example\.com\.$/);
  });

  test("the cloud profile needs --apps, and the folder must exist", () => {
    const env = { OFFMENU_CONFIG: CLOUD_PATH };
    assert.match(refusal(["hello", ...template, "--owner", "bob@example.org"], { env }), /^the cloud profile has no default manifest folder: pass --apps /);
    assert.match(refusal(["hello", ...template, "--owner", "bob@example.com", "--apps", "nowhere"], { env }), /^--apps nowhere: no such folder$/);
  });
});

describe("the owner", () => {
  test("--owner wins; then git's address in the owner domain; then alice in the local profile; else an error", () => {
    const git = (value: string | undefined) => () => value;
    assert.equal(chooseOwner({ flag: "x@example.com", platform: LOCAL, gitEmail: git("g@example.com") }), "x@example.com");
    assert.equal(chooseOwner({ flag: undefined, platform: LOCAL, gitEmail: git("G@Example.com ") }), "g@example.com");
    assert.equal(chooseOwner({ flag: undefined, platform: LOCAL, gitEmail: git("g@example.net") }), "alice@example.com");
    assert.equal(chooseOwner({ flag: undefined, platform: LOCAL, gitEmail: git(undefined) }), "alice@example.com");
    const cloud = loadConfig({ path: CLOUD_PATH });
    assert.equal(
      chooseOwner({ flag: undefined, platform: cloud, gitEmail: git(`me@${cloud.manifests.ownerEmailDomain}`) }),
      `me@${cloud.manifests.ownerEmailDomain}`,
    );
    assert.throws(() => chooseOwner({ flag: undefined, platform: cloud, gitEmail: git("me@example.net") }), /no owner: pass --owner <your address ending in @/);
    assert.equal(
      chooseOwner({ flag: undefined, platform: ACME, gitEmail: git(`me@${ACME.manifests.ownerEmailDomain}`) }),
      `me@${ACME.manifests.ownerEmailDomain}`,
    );
  });

  test("git is not asked when --owner is given", () => {
    run(["hello", "--template", "static", "--owner", "carol@example.com"], {
      gitEmail: () => {
        throw new Error("git was asked");
      },
    });
    assert.match(readFileSync(join(apps, "hello.yaml"), "utf8"), /^owner: carol@example\.com$/m);
  });
});

describe("the next steps", () => {
  test("local: the deploy command, --config and --apps only when they were given, and the address", () => {
    const plan = planNew(parseNewCommand(["hello", "--template", "node-sqlite", "--dir", "d", "--config", LOCAL_PATH, "--apps", apps]), {
      cwd,
      env: {},
      gitEmail: () => undefined,
      quickstartApps: apps,
    });
    const lines = nextSteps(plan, cwd);
    assert.deepEqual(lines.slice(0, 3), [
      "created app folder: d",
      "created manifest:   apps/hello.yaml  (template node-sqlite, owner alice@example.com)",
      "next:",
    ]);
    assert.equal(lines[3], `  mise exec -- node cli/offmenu.ts deploy hello --context d --config ${LOCAL_PATH} --apps apps`);
    assert.equal(lines[4], "then open http://hello.offmenu.localhost/");
  });

  test("a path with a space is quoted", () => {
    const plan = planNew(parseNewCommand(["hello", "--template", "static", "--dir", "my app"]), {
      cwd,
      env: { OFFMENU_CONFIG: LOCAL_PATH },
      gitEmail: () => undefined,
      quickstartApps: apps,
    });
    assert.match(nextSteps(plan, cwd)[3], / --dist 'my app\/site'$/);
  });

  test("a laptop port other than 80 is in the address", () => {
    const config = join(cwd, "ports.json");
    const text = JSON.stringify({ ...JSON.parse(readFileSync(LOCAL_PATH, "utf8")), local: { port: 8080, registryPort: 15001 } });
    writeFileSync(config, text);
    const { lines } = run(["hello", "--template", "static", "--config", config]);
    assert.ok(lines.includes("then open http://hello.offmenu.localhost:8080/"), lines.join("\n"));
    assert.ok(lines.some((line) => line.includes("http://offmenu.localhost:8080/.offmenu/identity")));
  });

  test("cloud: register through a pull request, then deploy from the manifest checkout", () => {
    const { lines } = run(
      ["hello", "--template", "python-web", "--owner", `me@${loadConfig({ path: CLOUD_PATH }).manifests.ownerEmailDomain}`, "--apps", apps],
      {
        env: { OFFMENU_CONFIG: CLOUD_PATH },
      },
    );
    const text = lines.join("\n");
    assert.match(text, /^  1\. commit the manifest in the manifest repository and open a pull request/m);
    assert.match(text, /^ {2}2\. mise exec -- node cli\/offmenu\.ts deploy hello --context hello --apps apps --allow-uncommitted$/m);
    assert.match(text, /^then open https:\/\/hello\.offmenu\.int$/m);
    assert.ok(!lines.some((line) => line.startsWith("  mise exec -- ")), "no runnable one-line step: a pull request comes first");
  });
});

describe("new through the command", () => {
  test("it is in the usage text, and `offmenu new --help` prints it", async () => {
    assert.match(USAGE, /offmenu new <name> --template <template>/);
    await assert.rejects(() => main(["new", "--help"]), /offmenu new <name> --template/);
  });

  test("main runs it and returns 0", async () => {
    const before = process.cwd();
    process.chdir(cwd);
    const saved = process.env.OFFMENU_CONFIG;
    process.env.OFFMENU_CONFIG = LOCAL_PATH;
    try {
      const lines: string[] = [];
      assert.equal(await main(["new", "viamain", "--template", "static", "--apps", apps, "--owner", "dave@example.com"], (line) => lines.push(line)), 0);
      assert.ok(existsSync(join(cwd, "viamain", "site", "index.html")));
      assert.ok(lines.includes("next:"));
    } finally {
      process.chdir(before);
      if (saved === undefined) delete process.env.OFFMENU_CONFIG;
      else process.env.OFFMENU_CONFIG = saved;
    }
  });
});
