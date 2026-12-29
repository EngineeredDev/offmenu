// The pure parts of service-account.ts. Nothing here talks to the tenant.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { NAME_RE, deletePlan, keyFilePath, nameProblems, writeSecretFile } from "./service-account.ts";

const SCRIPT = fileURLToPath(new URL("./service-account.ts", import.meta.url));

test("names: offmenu-ci-<purpose> only, and never a group name in any case", () => {
  assert.deepEqual(nameProblems("offmenu-ci-atlas-example", ["offmenu-users", "Everyone"]), []);
  for (const bad of ["atlas-example-ci", "offmenu-users", "offmenu-ci-", "offmenu-ci-Atlas", "offmenu-ci-a b", `offmenu-ci-${"a".repeat(41)}`]) {
    assert.equal(NAME_RE.test(bad), false, bad);
    assert.equal(nameProblems(bad).length, 1, bad);
  }
  const clash = nameProblems("offmenu-ci-team", ["Offmenu-CI-Team"]);
  assert.equal(clash.length, 1);
  assert.match(clash[0], /a group named "Offmenu-CI-Team" exists/);
});

test("the key file: a new <name>.json directly in a 0700 folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-test-"));
  try {
    chmodSync(dir, 0o700);
    assert.equal(keyFilePath(join(dir, "offmenu-ci-x.json"), dir), join(dir, "offmenu-ci-x.json"));
    for (const bad of [dir, join(dir, "sub", "k.json"), join(dir, "..", "k.json"), join(dir, "k.txt"), "/etc/k.json", ""]) {
      // No error to match, only the message: the typings have no overload for an undefined predicate.
      assert.throws(() => keyFilePath(bad, dir), undefined as unknown as assert.AssertPredicate, bad);
    }
    chmodSync(dir, 0o755);
    assert.throws(() => keyFilePath(join(dir, "k.json"), dir), /mode 0700/);
    chmodSync(dir, 0o700);

    const file = join(dir, "k.json");
    assert.equal(writeSecretFile(file, '{"secret":"x"}'), 14);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, "utf8"), '{"secret":"x"}');
    assert.throws(() => writeSecretFile(file, "again"), /EEXIST/);
    const target = join(dir, "target.json");
    writeFileSync(target, "");
    symlinkSync(target, join(dir, "link.json"));
    assert.throws(() => writeSecretFile(join(dir, "link.json"), "x"), /EEXIST|ELOOP/);
    assert.equal(readFileSync(target, "utf8"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delete revokes the active keys only, then deletes the account", () => {
  const plan = deletePlan({
    id: "U2VydmljZUFjY291bnQ6MQ==",
    name: "offmenu-ci-x",
    keys: [
      { id: "k1", name: "a", status: "ACTIVE" },
      { id: "k2", name: "b", status: "REVOKED" },
      { id: "k3", name: "c", status: "EXPIRED" },
    ],
  });
  assert.deepEqual(
    plan.map((s) => [s.kind, s.id]),
    [
      ["keyRevoke", "k1"],
      ["accountDelete", "U2VydmljZUFjY291bnQ6MQ=="],
    ],
  );
});

test("the command line refuses before it reads the API key", () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, OFFMENU_EXAMPLE_CONFIG_OK: "1" },
    });
  const cases: [string[], RegExp][] = [
    [["create", "--name", "offmenu-ci-x", "--key-file", "/tmp/k.json"], /re-run with --confirm/],
    [["grant", "--name", "offmenu-ci-x"], /re-run with --confirm/],
    [["delete", "--name", "offmenu-ci-x"], /re-run with --confirm/],
    [["status"], /--name is required/],
    [["status", "--name", "offmenu-ci-x", "--confirm"], /status takes no --confirm/],
    [["grant", "--name", "offmenu-ci-x", "--key-file", "k.json", "--confirm"], /for create only/],
    [["delete", "--name", "offmenu-users", "--confirm"], /--name must match/],
    [["create", "--name", "offmenu-ci-x", "--key-file", "/tmp/k.json", "--expires-days", "0", "--confirm"], /--expires-days must be 1 to 365/],
    [["create", "--name", "offmenu-ci-x", "--key-file", "/tmp/k.json", "--confirm"], /--key-file must be a file directly in/],
  ];
  for (const [args, message] of cases) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, message, args.join(" "));
  }
});
