// Run: mise exec -- npx vitest run infra/scripts/twingate/tenant-selection.test.ts
// Which tenant the Twingate scripts send the API key to. The key in <repo>/.env is the default configuration's tenant's, so
// the scripts act on the default configuration file, never on $OFFMENU_CONFIG; `--config <file>` names
// another file, and a file whose tenant differs from the default's is refused unless `--other-tenant` is
// given too. The scripts run from a copy of themselves in a temporary tree with a made-up key in its own
// .env and a stand-in for fetch that records the URL and sends nothing: the real .env is never read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { closure } from "../deploy-action-build.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPTS = ["infra/scripts/twingate/tenant.ts", "infra/scripts/twingate/service-account.ts", "infra/scripts/twingate/k8s-secret.ts"];
const FAKE_KEY = "fake-key-for-the-test-0000";
const TODAY_URL = "https://offmenu.twingate.example/api/graphql/";
const ACME_URL = "https://acme.twingate.acme.example/api/graphql/";

const tree = mkdtempSync(join(tmpdir(), "twingate-tree-"));
afterAll(() => rmSync(tree, { recursive: true, force: true }));
for (const file of [...new Set(closure(SCRIPTS, ROOT)), "examples/config/acme.json"]) {
  mkdirSync(dirname(join(tree, file)), { recursive: true });
  copyFileSync(join(ROOT, file), join(tree, file));
}
writeFileSync(join(tree, ".env"), `TWINGATE_API_KEY=${FAKE_KEY}\n`);
const log = join(tree, "requests.log");
const stub = join(tree, "stub-fetch.mjs");
writeFileSync(
  stub,
  `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init) => {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: String(url), keySent: init?.headers?.["X-API-KEY"] === ${JSON.stringify(FAKE_KEY)} }) + "\\n");
  return new Response(JSON.stringify({ errors: [{ message: "stand-in" }] }));
};
`,
);

function run(script: string, args: string[], env: Record<string, string> = {}) {
  rmSync(log, { force: true });
  const result = spawnSync(process.execPath, ["--import", stub, join(tree, script), ...args], {
    cwd: tree,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: join(tree, "home"), OFFMENU_EXAMPLE_CONFIG_OK: "1", ...env },
  });
  const requests = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { url: string; keySent: boolean })
    : [];
  return { status: result.status, out: result.stdout, err: result.stderr, requests };
}
const ACME_FILE = join(tree, "examples/config/acme.json");

test("$OFFMENU_CONFIG is ignored: the key goes to the default file's tenant", () => {
  for (const [script, args] of [
    ["infra/scripts/twingate/tenant.ts", ["status"]],
    ["infra/scripts/twingate/service-account.ts", ["status", "--name", "offmenu-ci-test"]],
  ] as const) {
    const r = run(script, [...args], { OFFMENU_CONFIG: ACME_FILE });
    assert.deepEqual(
      r.requests.map((q) => q.url).filter((u, i, all) => all.indexOf(u) === i),
      [TODAY_URL],
      `${script}: ${r.err}`,
    );
    assert.ok(r.requests.every((q) => q.keySent));
  }
  // An unreadable $OFFMENU_CONFIG does not even matter.
  const bad = run("infra/scripts/twingate/tenant.ts", ["status"], { OFFMENU_CONFIG: "/nonexistent/offmenu.json" });
  assert.equal(bad.requests[0]?.url, TODAY_URL, bad.err);
});

test("--config <file> names the tenant the key will go to, and a different tenant is refused before any request", () => {
  for (const [script, args] of [
    ["infra/scripts/twingate/tenant.ts", ["status"]],
    ["infra/scripts/twingate/service-account.ts", ["status", "--name", "offmenu-ci-test"]],
    ["infra/scripts/twingate/k8s-secret.ts", ["--context", "offmenu", "--dry-run"]],
  ] as const) {
    const refused = run(script, [...args, "--config", ACME_FILE]);
    assert.equal(refused.status, 1, `${script}: ${refused.out}${refused.err}`);
    assert.deepEqual(refused.requests, [], `${script} sent a request`);
    assert.ok(refused.out.includes(`tenant ${ACME_URL} (from ${ACME_FILE}): the API key will be sent there`), refused.out);
    assert.match(
      refused.err,
      /^error: refusing: .* names another tenant than the default configuration's \(https:\/\/offmenu\.twingate\.example\/api\/graphql\/\); add --other-tenant to send the key to https:\/\/acme\.twingate\.acme\.example\/api\/graphql\/$/m,
    );
  }
  // With the second flag the key goes to that tenant, and only after the line that says so.
  const allowed = run("infra/scripts/twingate/tenant.ts", ["status", "--config", ACME_FILE, "--other-tenant"]);
  assert.ok(allowed.out.startsWith(`tenant ${ACME_URL} (from ${ACME_FILE}): the API key will be sent there`));
  assert.deepEqual(
    allowed.requests.map((q) => q.url).filter((u, i, all) => all.indexOf(u) === i),
    [ACME_URL],
  );
  // The default file named explicitly is the same tenant: no confirmation needed, the line is still printed.
  const same = run("infra/scripts/twingate/tenant.ts", ["status", "--config", join(tree, "generator/platform.json")]);
  assert.ok(same.out.includes(`tenant ${TODAY_URL} (from ${join(tree, "generator/platform.json")}): the API key will be sent there`));
  assert.equal(same.requests[0]?.url, TODAY_URL);
});
