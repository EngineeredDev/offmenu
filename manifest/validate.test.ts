// Run: mise exec -- npx vitest run manifest/
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG } from "../config/load.ts";
import type { ManifestLike } from "./services.ts";
import type { SchemaObject, YamlMapping } from "./validate.ts";
import { RESOURCES, SCHEMA, checkSchema, formatError, normalize, parseYaml, validateAll, validateManifest } from "./validate.ts";

// These fixtures are the default configuration's (its owner domain and group): whatever OFFMENU_CONFIG
// says, they are checked against today's configuration. configurations.test.ts runs both.
vi.stubEnv("OFFMENU_CONFIG", DEFAULT_CONFIG);

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const VALID = here("./examples/valid");
const INVALID = here("./examples/invalid");

const base = (edit = {}) => ({
  name: "demo",
  description: "A demo app.",
  owner: "jane.doe@example.org",
  tier: 0,
  source: { laptop: true },
  type: "container",
  port: 8080,
  access: { groups: ["offmenu-users"] },
  ...edit,
});
const without = (manifest: Record<string, unknown>, ...keys: string[]) => {
  const out = { ...manifest };
  keys.forEach((key) => delete out[key]);
  return out;
};
const messages = (manifest: unknown) => validateManifest(manifest).map((e) => `${e.path}: ${e.message}`);
const passes = (manifest: unknown) => assert.deepEqual(messages(manifest), []);
function failsOnce(manifest: unknown, pattern: RegExp, label?: string) {
  const found = messages(manifest);
  const which = label === undefined ? "" : `case ${JSON.stringify(label)}: `;
  assert.equal(found.length, 1, `${which}expected one error, got:\n${found.join("\n")}`);
  assert.match(found[0], pattern, label === undefined ? undefined : `${which}${JSON.stringify(found[0])} does not match ${pattern}`);
}

test("failsOnce names the failing case when given one", () => {
  assert.throws(() => failsOnce(base(), /./, "valid"), /case "valid": expected one error/);
  assert.throws(() => failsOnce(base({ port: 1 }), /^name:/, "low port"), /case "low port": "port: must be at least 1024/);
});

// The schema itself.

test("schema uses only keywords the validator implements", () => {
  assert.deepEqual(checkSchema(SCHEMA), []);
});

test("checkSchema rejects keywords it does not implement and open objects", () => {
  assert.deepEqual(checkSchema({ oneOf: [] }), ["#: unsupported keyword oneOf"]);
  assert.deepEqual(checkSchema({ properties: { a: { format: "email" } } }), ["#/properties/a: unsupported keyword format"]);
  assert.deepEqual(checkSchema({ additionalProperties: true }), ["#: additionalProperties must be false"]);
  assert.deepEqual(checkSchema({ $ref: "https://example.com/x.json" }), ["#: only local #/$defs/ references are supported"]);
});

test("schema is closed: every object schema sets additionalProperties false", () => {
  const open: string[] = [];
  const walk = (node: unknown, at: string) => {
    if (!node || typeof node !== "object") return;
    if ((node as SchemaObject).type === "object" && (node as SchemaObject).additionalProperties !== false) open.push(at);
    for (const [key, value] of Object.entries(node)) walk(value, `${at}/${key}`);
  };
  walk(SCHEMA, "#");
  assert.deepEqual(open, []);
});

test("every top-level field has a description and the field list is the task's", () => {
  assert.deepEqual(Object.keys(SCHEMA.properties), [
    "name",
    "description",
    "owner",
    "coOwner",
    "tier",
    "source",
    "type",
    "kind",
    "port",
    "command",
    "processes",
    "release",
    "env",
    "access",
    "identity",
    "database",
    "services",
    "resources",
    "uses",
    "renewedOn",
    "platform",
    "llm",
    "mcp",
    "egress",
    "secrets",
    "secretsEnv",
    "bucket",
    "previews",
  ]);
  for (const [key, property] of Object.entries(SCHEMA.properties)) {
    const described = property.$ref ? SCHEMA.$defs[property.$ref.split("/").pop()!] : property;
    assert.ok(described.description, `${key} has a description`);
  }
});

test("no field can carry Kubernetes, image, host, namespace or Twingate settings", () => {
  // Env is a field now (plain values only, see the env tests); envFrom is not.
  for (const key of [
    "image",
    "namespace",
    "host",
    "hostname",
    "id",
    "annotations",
    "labels",
    "envFrom",
    "securityContext",
    "spec",
    "metadata",
    "replicas",
    "serviceAccount",
    "volumes",
  ]) {
    failsOnce(base({ [key]: "x" }), new RegExp(`^${key}: is not an allowed field`));
    failsOnce(base({ access: { groups: ["g"], [key]: "x" } }), new RegExp(`^access\\.${key}: is not an allowed field`));
    failsOnce(base({ source: { [key]: "x" } }), new RegExp(`^source\\.${key}: is not an allowed field`));
  }
});

// The examples: the acceptance check.

test("every valid example passes, as a folder and with defaults applied", () => {
  const { apps, errors } = validateAll(VALID);
  assert.deepEqual(errors.map(formatError), []);
  assert.deepEqual(
    apps.map((app) => app.manifest.name),
    ["ci-collector", "manuals", "portal", "team-dashboard"],
  );
});

test("manuals example: static web app from a laptop for one group", () => {
  // any: the assertion reads find()'s result without checking that an app was found.
  const { apps }: { apps: any[] } = validateAll(VALID);
  assert.deepEqual(apps.find((app) => app.manifest.name === "manuals").manifest, {
    name: "manuals",
    description: "Team manuals, a static site.",
    owner: "olivia@example.org",
    tier: 0,
    source: { laptop: true },
    type: "static",
    kind: "web",
    access: { groups: ["offmenu-users"] },
    database: "none",
    resources: "small",
    uses: [],
  });
});

test("portal example: tier 0 container web app open to everyone", () => {
  // any: the assertion reads find()'s result without checking that an app was found.
  const { apps }: { apps: any[] } = validateAll(VALID);
  assert.deepEqual(apps.find((app) => app.manifest.name === "portal").manifest, {
    name: "portal",
    description: "The offmenu portal. Shows who you are (whoami) and the apps you can open.",
    owner: "olivia@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    kind: "web",
    port: 8080,
    access: { everyone: true },
    database: "none",
    resources: "small",
    uses: [],
    platform: { read: ["apps", "deploys", "visits"], visitorGroups: true },
  });
});

test("platform: declared read-only access, for the app named portal only", () => {
  const portal = (platform: unknown, edit = {}) => base({ name: "portal", access: { everyone: true }, platform, ...edit });
  passes(portal({ read: ["apps"] }));
  passes(portal({ read: ["apps", "deploys", "visits"], visitorGroups: true }));
  passes(portal({ visitorGroups: true }));
  // Any other app, whatever it declares.
  for (const name of ["demo", "portal2", "my-portal", "portals"]) {
    failsOnce(base({ name, platform: { read: ["apps"] } }), /^platform: Only the app named portal may declare platform access/);
    failsOnce(base({ name, platform: { visitorGroups: true } }), /^platform: Only the app named portal/);
  }
  // Closed and exact.
  failsOnce(portal({}), /^platform: must set at least 1 of: read, visitorGroups/);
  failsOnce(portal({ read: [] }), /^platform\.read: must have at least 1 item/);
  failsOnce(portal({ read: ["records"] }), /^platform\.read\[0\]: must be one of: apps, deploys, visits \(got "records"\)/);
  failsOnce(portal({ read: ["apps", "apps"] }), /^platform\.read\[1\]: repeats "apps"/);
  failsOnce(portal({ read: ["apps"], write: ["apps"] }), /^platform\.write: is not an allowed field \(allowed: read, visitorGroups\)/);
  failsOnce(portal({ visitorGroups: false }), /^platform\.visitorGroups: must be true \(got false\)/);
  failsOnce(portal({ read: "apps" }), /^platform\.read: must be an array/);
  // The shape of an app with platform access: one container web pod, no database.
  failsOnce(portal({ read: ["apps"] }, { database: "sqlite" }), /^database: must be "none" \(got "sqlite"\)\. An app with platform access has no database/);
  failsOnce(
    without(portal({ read: ["apps"] }, { type: "static" }), "port"),
    /^type: must be "container" \(got "static"\)\. An app with platform access is a container app/,
  );
  // A worker takes no access block or port; the platform rule names kind.
  failsOnce(
    without(portal({ read: ["apps"] }, { kind: "worker" }), "access", "port"),
    /^kind: must be "web" \(got "worker"\)\. An app with platform access is a web app/,
  );
  // Absent by default: normalize adds nothing, so existing apps are unchanged.
  assert.equal("platform" in normalize(base()), false);
  assert.deepEqual(normalize(portal({ read: ["visits", "apps"] })).platform, { read: ["visits", "apps"] });
});

// Each invalid example breaks exactly one rule and gets exactly this one error.
const EXPECTED = {
  "access-empty.yaml": /^access: must be an object \(got nothing\)/,
  "access-group-twice.yaml": /^access\.groups\[1\]: repeats "offmenu-users"/,
  "co-owner-is-owner.yaml": /^coOwner: must be a different person from owner/,
  "container-no-port.yaml": /^port: is required\. A container web app must state the port/,
  "database-postgres.yaml": /^database: must be one of: none, sqlite \(got "postgres"\).*For Postgres, Redis or RabbitMQ use services/,
  "services-empty.yaml": /^services: must be an object \(got nothing\)/,
  "services-major.yaml": /^services\.postgres: must be one of: 17, 18 \(got 15\)/,
  "services-sqlite.yaml": /^database: must be "none" \(got "sqlite"\)\. An app with services has database: none/,
  "services-static.yaml": /^services: A static app has no server code, so it takes no services/,
  "services-unknown.yaml": /^services\.mysql: is not an allowed field \(allowed: postgres, redis, rabbitmq\)/,
  "services-version.yaml": /^services\.redis: must be an integer \(got string "7\.4"\)/,
  "description-missing.yaml": /^description: is required\. What the app does/,
  "everyone-false.yaml": /^access\.everyone: must be true \(got false\)/,
  "everyone-with-groups.yaml": /^access: must set at most 1 field\(s\) \(got everyone, groups\)\. everyone: true cannot be combined/,
  "identity-worker.yaml": /^identity: A worker has no route and no visitors, so it takes no identity block/,
  "identity-unknown.yaml": /^identity\.email: is not an allowed field \(allowed: id, groups\)/,
  "file-name-mismatch.yaml": /^name: the file must be named something-else\.yaml \(got file-name-mismatch\.yaml\)/,
  "group-everyone.yaml": /^access\.groups\[0\]: Use access\.everyone: true instead of the Everyone group/,
  "name-format.yaml": /^name: has the wrong format \(got "My-App"\)\. An app name/,
  "name-reserved-prefix.yaml": /^name: Names starting with kube-, gke-, .* are reserved for the platform/,
  "name-reserved.yaml": /^name: This name is reserved for the platform/,
  "name-too-long.yaml": /^name: must be at most 20 characters \(got 27\)/,
  "gmp.yaml":
    /^name: previews: an app named gmp cannot have previews: its preview name gmp-pv1 would be reserved for the platform \(Names starting with kube-, gke-/,
  "name-reserved-pr.yaml": /^name: A name ending in -pr-<digits> is a preview's address/,
  "name-reserved-pv.yaml": /^name: A name ending in -pv<digit> is a preview's namespace/,
  "previews-false.yaml": /^previews: must be true \(got false\)/,
  "previews-long-name.yaml": /^name: must be at most 16 characters \(got 18\)\. previews: an app with previews has a name of at most 16 characters/,
  "previews-tier1.yaml": /^tier: must be 0 \(got 1\)\. An app with previews is tier 0/,
  "previews-worker.yaml": /^kind: must be "web" \(got "worker"\)\. An app with previews is a web app/,
  "platform-not-portal.yaml": /^platform: Only the app named portal may declare platform access/,
  "owner-other-domain.yaml": /^owner: has the wrong format \(got "jane\.doe@example\.net"\).*@example\.org/,
  "port-privileged.yaml": /^port: must be at least 1024 \(got 80\)/,
  "repo-id-number.yaml": /^source\.githubRepositoryId: must be a string \(got integer 812345678\).*quoted string/,
  "egress-tier-0.yaml": /^egress: Only a tier 1 app takes egress/,
  "egress-ip.yaml": /^egress\.hosts\[0\]: has the wrong format \(got "203\.0\.113\.6"\).*Not an IP address/,
  "egress-cluster-name.yaml": /^egress\.hosts\[0\]: Cluster, metadata and platform names/,
  "reserved-llm.yaml": /^llm: llm is reserved for tier 1/,
  "reserved-mcp.yaml": /^mcp: mcp is reserved for tier 1/,
  "resources-large.yaml": /^resources: must be one of: small, medium \(got "large"\)/,
  "source-both.yaml": /^source: must set at most 1 of: githubRepositoryId, laptop/,
  "source-repo-name.yaml": /^source\.githubRepository: is not an allowed field \(allowed: githubRepositoryId, laptop\)/,
  "static-with-database.yaml": /^database: must be "none" \(got "sqlite"\)\. A static app has no server code/,
  "static-with-port.yaml": /^port: A static app takes no port/,
  "static-worker.yaml": /^kind: must be "web" \(got "worker"\)\. A static app is always kind: web/,
  "secrets-tier-0.yaml": /^secrets: Only a tier 1 app takes secrets/,
  "secret-lowercase.yaml": /^secrets\[0\]: has the wrong format \(got "api_token"\)/,
  "tier-1-everyone.yaml": /^access\.everyone: A tier 1 app cannot use everyone: true/,
  "tier-1-sqlite.yaml": /^database: must be "none" \(got "sqlite"\)\. A tier 1 app has database: none/,
  "tier-1-static.yaml": /^type: must be "container" \(got "static"\)\. A tier 1 app is a container app/,
  "tier-2.yaml": /^tier: must be one of: 0, 1 \(got 2\)\..*Tier 2 .*designed, not built/,
  "unknown-field.yaml": /^image: is not an allowed field \(allowed: name, description, /,
  "user-not-email.yaml": /^access\.users\[0\]: has the wrong format \(got "jane\.doe"\)/,
  "uses-self.yaml": /^uses\[0\]: an app cannot list itself in uses/,
  "uses-unknown-app.yaml": /^uses\[0\]: no app named no-such-app in /,
  "uses-worker.yaml": /^uses\[0\]: worker-with-access is a worker; it has no route to call/,
  "web-without-access.yaml": /^access: is required\. A web app must declare who may open it/,
  "worker-with-access.yaml": /^access: A worker has no route, so it takes no access block/,
  "worker-with-port.yaml": /^port: A worker has no route, so it takes no port/,
  "wrong-extension.yml": /^\(top level\): app manifests use the \.yaml extension, not \.yml/,
  "yaml-ambiguous-boolean.yaml": /^\(top level\): not valid manifest YAML: line 7: ambiguous value "yes"/,
  "yaml-anchor.yaml": /^\(top level\): not valid manifest YAML: line 4: unsupported YAML syntax at "&me/,
  "yaml-duplicate-key.yaml": /^\(top level\): not valid manifest YAML: line 13: duplicate key "port"/,
  "yaml-tab-indent.yaml": /^\(top level\): not valid manifest YAML: line 7: tab character/,
};

test("every invalid example fails with exactly its one expected error", () => {
  assert.deepEqual(readdirSync(INVALID).sort(), Object.keys(EXPECTED).sort());
  const { apps, errors } = validateAll(INVALID);
  assert.deepEqual(apps, []);
  const byFile = new Map<string, string[]>();
  for (const error of errors) {
    const name = error.file.slice(INVALID.length + 1);
    byFile.set(name, [...(byFile.get(name) ?? []), formatError(error)]);
  }
  for (const [file, pattern] of Object.entries(EXPECTED)) {
    const found = byFile.get(file) ?? [];
    assert.equal(found.length, 1, `${file}: expected one error, got:\n${found.join("\n")}`);
    const prefix = `${join(INVALID, file)}: `;
    assert.ok(found[0].startsWith(prefix), `${found[0]} names its file`);
    assert.match(found[0].slice(prefix.length), pattern, file);
  }
});

// Conditional rules, both sides.

test("identity: the visitor's Twingate ID and groups, web apps only, said once", () => {
  passes(base({ identity: { id: true } }));
  passes(base({ identity: { groups: true } }));
  passes(base({ identity: { id: true, groups: true } }));
  passes(base({ tier: 1, identity: { id: true, groups: true } }));
  failsOnce(base({ identity: {} }), /^identity: must set at least 1 of: id, groups/);
  failsOnce(base({ identity: { id: false } }), /^identity\.id: must be true \(got false\)/);
  failsOnce(base({ identity: { email: true } }), /^identity\.email: is not an allowed field \(allowed: id, groups\)/);
  failsOnce(without(base({ kind: "worker", identity: { id: true } }), "access", "port"), /^identity: A worker has no route and no visitors/);
  // The portal's platform.visitorGroups already sends X-User-Groups; identity.id may sit beside it.
  const portal = (identity: unknown) => base({ name: "portal", access: { everyone: true }, platform: { visitorGroups: true }, identity });
  passes(portal({ id: true }));
  failsOnce(portal({ groups: true }), /^identity\.groups: platform\.visitorGroups already sends the visitor's groups/);
  passes(base({ name: "portal", access: { everyone: true }, platform: { read: ["apps"] }, identity: { groups: true } }));
  assert.equal("identity" in normalize(base()), false);
  assert.deepEqual(Object.keys(normalize(base({ identity: { groups: true, id: true } }))).slice(8, 10), ["access", "identity"]);
});

test("static apps: web only, no port, no database, no uses", () => {
  const stat = without(base({ type: "static" }), "port");
  passes(stat);
  passes({ ...stat, database: "none", uses: [], kind: "web" });
  failsOnce({ ...stat, port: 8080 }, /^port: A static app takes no port/);
  failsOnce({ ...stat, database: "sqlite" }, /^database: must be "none"/);
  failsOnce({ ...stat, uses: ["portal"] }, /^uses: must have at most 0 item\(s\).*static app/);
  failsOnce(without({ ...stat, kind: "worker" }, "access"), /^kind: must be "web"/);
});

test("container web apps need a port; the kind default (web) counts", () => {
  passes(base());
  passes(base({ kind: "web" }));
  failsOnce(without(base(), "port"), /^port: is required/);
  failsOnce(without(base({ kind: "web" }), "port"), /^port: is required/);
  failsOnce(base({ port: 1023 }), /^port: must be at least 1024/);
  failsOnce(base({ port: 65536 }), /^port: must be at most 65535/);
  failsOnce(base({ port: "8080" }), /^port: must be an integer/);
  passes(base({ port: 1024 }));
  passes(base({ port: 65535 }));
});

test("workers: no access, no port; web apps (explicit or default) need access", () => {
  const worker = without(base({ kind: "worker" }), "port", "access");
  passes(worker);
  passes({ ...worker, database: "sqlite", uses: ["portal"] });
  failsOnce({ ...worker, access: { everyone: true } }, /^access: A worker has no route/);
  failsOnce({ ...worker, port: 8080 }, /^port: A worker has no route/);
  failsOnce(without(base(), "access"), /^access: is required\. A web app must declare/);
  failsOnce(without(base({ kind: "web" }), "access"), /^access: is required/);
});

test("access: everyone alone, or groups and/or users", () => {
  passes(base({ access: { everyone: true } }));
  passes(base({ access: { groups: ["offmenu-users", "Platform Team"] } }));
  passes(base({ access: { users: ["pat.lee@example.org"] } }));
  passes(base({ access: { groups: ["g1"], users: ["pat.lee@example.org"] } }));
  failsOnce(base({ access: {} }), /^access: must set at least 1 of: everyone, groups, users/);
  failsOnce(base({ access: { everyone: true, users: ["pat.lee@example.org"] } }), /cannot be combined/);
  failsOnce(base({ access: { groups: [] } }), /^access\.groups: must have at least 1 item/);
  failsOnce(base({ access: { groups: [" leading-space"] } }), /^access\.groups\[0\]: has the wrong format/);
  failsOnce(base({ access: { groups: ["a/b"] } }), /^access\.groups\[0\]: has the wrong format/);
  failsOnce(base({ access: { groups: ["x".repeat(65)] } }), /^access\.groups\[0\]: must be at most 64/);
  failsOnce(base({ access: { users: ["Pat.Lee@example.org"] } }), /^access\.users\[0\]: has the wrong format/);
  failsOnce(base({ access: { users: ["pat@example.org.evil.io"] } }), /^access\.users\[0\]: has the wrong format/);
  failsOnce(base({ access: { users: ["a@b.com", "a@b.com"].map(() => "pat@example.org") } }), /^access\.users\[1\]: repeats/);
});

test("access.serviceAccounts: Twingate service account IDs only, never a name or a key ID", () => {
  const sa = (n: number | string) => Buffer.from(`ServiceAccount:${n}`).toString("base64");
  assert.equal(sa(123), "U2VydmljZUFjY291bnQ6MTIz");
  for (const n of [1, 12, 123, 1234, 98765, 9007199254740991]) passes(base({ access: { serviceAccounts: [sa(n)] } }));
  // The form of the ID, decoded: ServiceAccount:<uuid>.
  passes(base({ access: { serviceAccounts: [sa("00000000-1111-4222-8333-444444444444")] } }));
  passes(base({ access: { groups: ["offmenu-users"], serviceAccounts: [sa(7), sa(8)] } }));
  passes(base({ access: { users: ["pat.lee@example.org"], serviceAccounts: [sa(7)] } }));
  failsOnce(base({ access: { everyone: true, serviceAccounts: [sa(7)] } }), /cannot be combined with groups, users or serviceAccounts/);
  failsOnce(base({ access: { serviceAccounts: [] } }), /^access\.serviceAccounts: must have at least 1 item/);
  failsOnce(base({ access: { serviceAccounts: [1, 2, 3, 4, 5, 6].map(sa) } }), /^access\.serviceAccounts: must have at most 5 item/);
  failsOnce(base({ access: { serviceAccounts: [sa(7), sa(7)] } }), /^access\.serviceAccounts\[1\]: repeats/);
  const wrong = [
    "atlas-example-ci", // a name: it sits in user.groups beside group names
    Buffer.from("ServiceAccountKey:7").toString("base64"), // a key ID: user.id, changes with every key
    Buffer.from("Group:7").toString("base64"),
    "U2VydmljZUFjY291bnQ6",
    `${sa(7)}\n`,
  ];
  for (const id of wrong)
    failsOnce(
      base({ access: { serviceAccounts: [id] } }),
      /^access\.serviceAccounts\[0\]: (is not a service account ID of the identity provider|has the wrong format)/,
    );
  // An ID put among the groups would be matched in the same claim, past the serviceAccounts check.
  failsOnce(
    base({ access: { groups: [sa(123)] } }),
    /^access\.groups\[0\]: is a service account ID of the identity provider: put it in access\.serviceAccounts/,
  );
});

test("source: exactly one of a quoted numeric repository ID or laptop: true", () => {
  passes(base({ source: { githubRepositoryId: "1" } }));
  passes(base({ source: { githubRepositoryId: "9223372036854775807" } }));
  failsOnce(base({ source: {} }), /^source: must set at least 1 of: githubRepositoryId, laptop/);
  failsOnce(base({ source: { laptop: false } }), /^source\.laptop: must be true/);
  failsOnce(base({ source: { githubRepositoryId: "0123" } }), /^source\.githubRepositoryId: has the wrong format/);
  failsOnce(base({ source: { githubRepositoryId: "example-org/offmenu" } }), /has the wrong format/);
  failsOnce(base({ source: { githubRepositoryId: "12345678901234567890" } }), /has the wrong format/);
  failsOnce(base({ source: "laptop" }), /^source: must be an object/);
});

test("tier: 0 and 1; 2 rejected with a message, not ignored", () => {
  passes(base({ tier: 0 }));
  passes(base({ tier: 1 }));
  for (const tier of [2, 3, -1]) {
    failsOnce(base({ tier }), /^tier: must be one of: 0, 1 \(got -?\d\)\..*designed, not built/);
  }
  failsOnce(base({ tier: "0" }), /^tier: must be an integer/);
  failsOnce(without(base(), "tier"), /^tier: is required/);
});

test("tier 1: secrets and egress, only at tier 1, container apps without a database", () => {
  const t1 = (edit = {}) => base({ tier: 1, ...edit });
  passes(t1({ secrets: ["API_TOKEN", "B", `X${"Y".repeat(63)}`], egress: { hosts: ["api.github.com", "example.org"] } }));
  passes(t1());
  passes(without(t1({ kind: "worker", secrets: ["TOKEN"] }), "port", "access"));
  passes(t1({ access: { users: ["pat.lee@example.org"] } }));
  // Only at tier 1.
  failsOnce(base({ secrets: ["TOKEN"] }), /^secrets: Only a tier 1 app takes secrets/);
  failsOnce(base({ egress: { hosts: ["api.github.com"] } }), /^egress: Only a tier 1 app takes egress/);
  // Secret names: names only, upper case, 1 to 30, no repeats.
  failsOnce(t1({ secrets: [] }), /^secrets: must have at least 1 item/);
  failsOnce(t1({ secrets: ["A", "A"] }), /^secrets\[1\]: repeats "A"/);
  failsOnce(t1({ secrets: Array.from({ length: 31 }, (_, i) => `S${i}`) }), /^secrets: must have at most 30 item/);
  for (const bad of ["token", "1TOKEN", "_TOKEN", "API-TOKEN", "API TOKEN", `X${"Y".repeat(64)}`, ""]) {
    failsOnce(t1({ secrets: [bad] }), /^secrets\[0\]: has the wrong format/, bad);
  }
  failsOnce(t1({ secrets: [7] }), /^secrets\[0\]: must be a string/);
  // Hosts: exact public names, no IP, wildcard, port, scheme, upper case or cluster name.
  failsOnce(t1({ egress: {} }), /^egress\.hosts: is required/);
  failsOnce(t1({ egress: { hosts: [] } }), /^egress\.hosts: must have at least 1 item/);
  failsOnce(t1({ egress: { hosts: ["a.com"], ports: [443] } }), /^egress\.ports: is not an allowed field/);
  failsOnce(t1({ egress: { hosts: ["a.com", "a.com"] } }), /^egress\.hosts\[1\]: repeats/);
  failsOnce(t1({ egress: { hosts: Array.from({ length: 21 }, (_, i) => `h${i}.example.com`) } }), /^egress\.hosts: must have at most 20/);
  for (const bad of [
    "10.0.0.1",
    "1.1.1.1",
    "*.github.com",
    "api.github.com:443",
    "https://api.github.com",
    "API.github.com",
    "github",
    "-a.com",
    "a-.com",
    "a..com",
    "a.com.",
    "a.c0m",
    `${"a".repeat(64)}.com`,
  ]) {
    failsOnce(t1({ egress: { hosts: [bad] } }), /^egress\.hosts\[0\]: has the wrong format/, bad);
  }
  for (const bad of [
    "metadata.google.internal",
    "kubernetes.default.svc",
    "x.cluster.local",
    "printer.local",
    "app.offmenu.int",
    "offmenu.int",
    "a.localhost",
  ]) {
    failsOnce(t1({ egress: { hosts: [bad] } }), /^egress\.hosts\[0\]: Cluster, metadata and platform names/, bad);
  }
  passes(t1({ egress: { hosts: ["who.int", "xn--bcher-kva.example", "a-b.c-d.example.co"] } }));
  // What tier 1 excludes.
  failsOnce(without(t1({ type: "static" }), "port"), /^type: must be "container" \(got "static"\)\. A tier 1 app is a container app/);
  failsOnce(t1({ database: "sqlite" }), /^database: must be "none".*A tier 1 app has database: none/);
  failsOnce(t1({ access: { everyone: true } }), /^access\.everyone: A tier 1 app cannot use everyone: true/);
  assert.ok(
    messages(t1({ name: "portal", access: { groups: ["g"] }, platform: { read: ["apps"] } })).some((m) =>
      /^platform: A tier 1 app cannot declare platform access/.test(m),
    ),
  );
  // The broker's fields stay reserved at every tier.
  for (const field of ["llm", "mcp"]) failsOnce(t1({ [field]: {} }), new RegExp(`^${field}: ${field} is reserved for tier 1`));
});

test("owner, coOwner and description", () => {
  passes(base({ coOwner: "john.roe@example.org" }));
  failsOnce(base({ coOwner: "jane.doe@example.org" }), /^coOwner: must be a different person/);
  failsOnce(base({ owner: "jane.doe@example.or" }), /^owner: has the wrong format/);
  failsOnce(without(base(), "owner"), /^owner: is required\. An email address/);
  // Empty breaks both the length and the format rule; both are reported.
  assert.deepEqual(
    messages(base({ description: "" })).map((m) => m.split(" (")[0]),
    ["description: must be at least 1 characters", "description: has the wrong format"],
  );
  failsOnce(base({ description: " padded" }), /^description: has the wrong format/);
  failsOnce(base({ description: "x".repeat(201) }), /^description: must be at most 200 characters/);
  failsOnce(base({ description: "hidden \u202e text" }), /^description: The description must not contain control or invisible/);
});

test("database, resources and reserved fields", () => {
  passes(base({ database: "sqlite", resources: "medium" }));
  failsOnce(base({ database: "postgres" }), /For Postgres, Redis or RabbitMQ use services/);
  for (const field of ["llm", "mcp"]) {
    failsOnce(base({ [field]: false }), new RegExp(`^${field}: ${field} is reserved for tier 1`));
    failsOnce(base({ [field]: {} }), new RegExp(`^${field}: ${field} is reserved for tier 1`));
  }
});

test("name: DNS-safe, at most 20 characters, reserved platform names rejected", () => {
  for (const name of ["ab", "manuals", "portal", "a1-b2", "x".repeat(20)]) {
    passes(base({ name }));
  }
  for (const name of ["a", "x".repeat(21), "1app", "-app", "app-", "a--b", "a_b", "A", "app.x", "xn--app"]) {
    assert.ok(
      messages(base({ name })).some((m) => m.startsWith("name: ")),
      name,
    );
  }
  // Every namespace on a GKE cluster that the platform or GKE owns, and
  // planned platform names. manuals is not one of them and stays a valid app name.
  for (const name of [
    "default",
    "echo",
    "envoy-gateway-system",
    "gke-managed-cim",
    "gke-managed-system",
    "gmp-public",
    "gmp-system",
    "kube-node-lease",
    "kube-public",
    "kube-system",
    "twingate",
    "twingate-connector",
    "twingate-gateway",
    "flux-system",
    "whoami-debug",
    "offmenu",
    "offmenu-x",
    "www",
    "api",
    "admin",
    "wpad",
    "static",
    "static-base",
  ]) {
    failsOnce(base({ name }), /^name: .*reserved for the platform/);
  }
  failsOnce(base({ uses: ["kube-system"] }), /^uses\[0\]: .*reserved/);
});

test("uses: unique app names, never itself", () => {
  passes(base({ uses: ["portal", "manuals"] }));
  failsOnce(base({ uses: ["portal", "portal"] }), /^uses\[1\]: repeats "portal"/);
  failsOnce(base({ uses: ["demo"] }), /^uses\[0\]: an app cannot list itself/);
  failsOnce(base({ uses: ["Portal"] }), /^uses\[0\]: has the wrong format/);
});

test("the file name must be <name>.yaml, checked only once the name is valid", () => {
  assert.deepEqual(validateManifest(base(), { file: "apps/demo.yaml" }), []);
  assert.deepEqual(
    validateManifest(base(), { file: "apps/demo.yml" }).map((e) => e.message),
    ["the file must be named demo.yaml (got demo.yml)"],
  );
  assert.equal(validateManifest(base({ name: "echo" }), { file: "apps/demo.yaml" }).length, 1);
});

test("validateAll: duplicate names, missing and worker targets, other files ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-manifest-"));
  try {
    const common = "description: d\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\n";
    const web = "port: 8080\naccess:\n  everyone: true\n";
    writeFileSync(join(dir, "web.yaml"), `name: web\n${common}${web}uses:\n  - job\n  - ghost\n`);
    writeFileSync(join(dir, "job.yaml"), `name: job\n${common}kind: worker\n`);
    writeFileSync(join(dir, "copy.yaml"), `name: web\n${common}${web}`);
    writeFileSync(join(dir, "README.md"), "not a manifest");
    const { apps, errors } = validateAll(dir);
    assert.deepEqual(
      errors.map((e) => `${e.file.slice(dir.length + 1)}: ${e.path}: ${e.message}`),
      [
        "copy.yaml: name: the file must be named web.yaml (got copy.yaml)",
        `web.yaml: name: web is already used by ${join(dir, "copy.yaml")}`,
        "web.yaml: uses[0]: job is a worker; it has no route to call",
        `web.yaml: uses[1]: no app named ghost in ${dir}`,
      ],
    );
    assert.deepEqual(
      apps.map((a) => a.manifest.name),
      ["job"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// normalize().

test("normalize applies the schema's defaults in schema order and keeps the result valid", () => {
  const input = without(base({ source: { githubRepositoryId: "42" } }), "description");
  input.description = "Last key in the input.";
  const frozen = structuredClone(input);
  const out = normalize(input);
  assert.deepEqual(input, frozen, "input is not changed");
  assert.deepEqual(Object.keys(out), ["name", "description", "owner", "tier", "source", "type", "kind", "port", "access", "database", "resources", "uses"]);
  assert.equal(out.kind, "web");
  assert.equal(out.database, "none");
  assert.equal(out.resources, "small");
  assert.deepEqual(out.uses, []);
  assert.deepEqual(validateManifest(out), []);
  assert.deepEqual(normalize(out), out, "idempotent");
  (out.uses as string[]).push("x");
  assert.deepEqual(SCHEMA.properties.uses.default, [], "defaults are copied, not shared");
});

test("normalize throws on an invalid manifest with every error", () => {
  assert.throws(
    () => normalize(base({ tier: 2, port: 1 })),
    (error: Error) => {
      assert.match(error.message, /tier: must be one of: 0, 1/);
      assert.match(error.message, /port: must be at least 1024/);
      return true;
    },
  );
});

// resources.

function quantity(text: string) {
  const match = /^(\d+)(m|Mi|Gi)?$/.exec(text);
  assert.ok(match, `quantity ${text}`);
  const unit = { m: 0.001, Mi: 2 ** 20, Gi: 2 ** 30, undefined: 1 }[match[2]];
  return Number(match[1]) * unit!;
}

test("resource sizes fit the baseline LimitRange and, two pods at once, the ResourceQuota", () => {
  const quotaText = readFileSync(here("../platform/baseline/base/resourcequota.yaml"), "utf8");
  const limitText = readFileSync(here("../platform/baseline/base/limitrange.yaml"), "utf8");
  const quota = (key: string) => quantity(new RegExp(`^ +${key.replace(".", "\\.")}: "?([^"\\s]+)"?$`, "m").exec(quotaText)![1]);
  const max = (key: string) => quantity(new RegExp(`max:\\n(?: +.*\\n)*? +${key}: "?([^"\\s]+)"?`).exec(limitText)![1]);
  const autopilotMin = { cpu: 0.05, memory: 52 * 2 ** 20 };
  for (const [size, { requests, limits }] of Object.entries(RESOURCES)) {
    for (const key of ["cpu", "memory", "ephemeral-storage"] as const) {
      const request = quantity(requests[key]);
      const limit = quantity(limits[key]);
      assert.ok(request <= limit, `${size} ${key}: request <= limit`);
      assert.ok(limit <= max(key), `${size} ${key}: limit within LimitRange max`);
      // A rolling update runs the old and the new pod together.
      assert.ok(2 * request <= quota(`requests.${key}`), `${size} ${key}: two pods' requests fit quota`);
      assert.ok(2 * limit <= quota(`limits.${key}`), `${size} ${key}: two pods' limits fit quota`);
    }
    const cpu = quantity(requests.cpu);
    const gib = quantity(requests.memory) / 2 ** 30;
    assert.ok(cpu >= autopilotMin.cpu && quantity(requests.memory) >= autopilotMin.memory, `${size}: Autopilot minimums`);
    assert.ok(gib / cpu >= 1 && gib / cpu <= 6.5, `${size}: Autopilot 1 to 6.5 GiB per vCPU`);
  }
});

test("the resources description states the same numbers as RESOURCES", () => {
  const say = ({ cpu, memory, "ephemeral-storage": disk }: { cpu: string; memory: string; "ephemeral-storage": string }) =>
    `${cpu} CPU, ${memory} memory, ${disk} disk`;
  const text = Object.entries(RESOURCES)
    .map(([size, r]) => `${size}: requests ${say(r.requests)}; limits ${say(r.limits)}.`)
    .join(" ");
  assert.equal(SCHEMA.properties.resources.description, text);
  assert.deepEqual(SCHEMA.properties.resources.enum, Object.keys(RESOURCES));
});

// The YAML subset.

test("parseYaml reads the supported subset", () => {
  assert.deepEqual(
    parseYaml(
      [
        "---",
        "# comment",
        "a: plain text # trailing comment",
        "b: 'it''s # not a comment'",
        'c: "say \\"hi\\" \\\\ ok"',
        "d: 42",
        "e: -7",
        "f: true",
        "g:",
        "h: []",
        "i:",
        "  j: x#y",
        "  k:",
        "  - one",
        "  -   two  # comment",
        "  l:",
        "    - three",
        "m: 1.2.3a",
        'n: "0123"',
        "",
      ].join("\r\n"),
    ),
    {
      a: "plain text",
      b: "it's # not a comment",
      c: 'say "hi" \\ ok',
      d: 42,
      e: -7,
      f: true,
      g: null,
      h: [],
      i: { j: "x#y", k: ["one", "two"], l: ["three"] },
      m: "1.2.3a",
      n: "0123",
    },
  );
});

test("parseYaml rejects everything outside the subset, with the line", () => {
  const cases: [string, RegExp][] = [
    ["a: *ref", /line 1: unsupported YAML syntax/],
    ["a: !!str x", /line 1: unsupported YAML syntax/],
    ["a: [x, y]", /line 1: unsupported YAML syntax/],
    ["a: {b: c}", /line 1: unsupported YAML syntax/],
    ["a: |\n  text", /line 1: unsupported YAML syntax/],
    ["a: >\n  text", /line 1: unsupported YAML syntax/],
    ["a: b\n  continued", /line 2: expected "key: value" .*values fit on one line/],
    ["a: b\n  c: d", /line 2: unexpected indentation/],
    ["a: 1\n---\nb: 2", /line 2: one document per file/],
    ["%YAML 1.2\na: 1", /line 1: one document per file/],
    ["<<: x", /line 1: expected "key: value"/],
    ["a:b", /line 1: expected "key: value"/],
    ['"a": 1', /line 1: expected "key: value"/],
    ["? a\n: b", /line 1: expected "key: value"/],
    ["a: 1\na: 2", /line 2: duplicate key "a"/],
    ["a:\n  - - x", /line 2: list items must be single values/],
    ["a:\n  - b: c", /line 2: list items must be single values/],
    ["a:\n  - x\n  b: z", /line 3: expected "- value"/],
    ["- a", /line 1: the file must be a mapping/],
    ["  a: 1", /line 1: the first line must not be indented/],
    ["a: on", /ambiguous value "on"/],
    ["a: No", /ambiguous value "No"/],
    ["a: True", /ambiguous value "True"/],
    ["a: NULL", /ambiguous value "NULL"/],
    ["a: 0123", /ambiguous number "0123"/],
    ["a: 1.5", /ambiguous number "1.5"/],
    ["a: 1e3", /ambiguous number "1e3"/],
    ["a: 0x1F", /ambiguous number "0x1F"/],
    ["a: .inf", /unsupported YAML syntax|ambiguous number/],
    ["a: +5", /ambiguous number "\+5"/],
    ["a: 12:30", /ambiguous number "12:30"/],
    ["a: 1_000", /ambiguous number "1_000"/],
    ["a: 99999999999999999999", /too large; quote it/],
    ["a: x: y", /unquoted ": "/],
    ["a: 'open", /unterminated quoted string/],
    ['a: "x\\n"', /unsupported escape \\n/],
    ['a: "x" y', /unexpected text after the closing quote/],
    ["a: x\u200b", /U\+200B is not allowed/],
    ["# \u202e hidden\na: 1", /line 1: control or invisible character U\+202E/],
    ["\ufeffa: 1", /U\+FEFF/],
    ["a: x\rb: y", /carriage return inside a line/],
    ["a:\n\t- x", /line 2: tab character/],
    ["", /the file is empty/],
    ["# only a comment", /the file is empty/],
    ["a:\n b:\n  c:\n   d:\n    e: 1", /nesting deeper than 4 levels/],
    [`a: ${"x".repeat(17000)}`, /larger than 16384 bytes/],
  ];
  for (const [text, pattern] of cases) {
    assert.throws(() => parseYaml(text), pattern, JSON.stringify(text));
  }
});

test("a parsed key named like an Object prototype member is just a field", () => {
  assert.deepEqual(messages({ ...base(), ...parseYaml("constructor: x\ntoString: z") }), [
    "constructor: is not an allowed field (allowed: name, description, owner, coOwner, tier, source, type, kind, port, command, processes, release, env, access, identity, database, services, resources, uses, renewedOn, platform, llm, mcp, egress, secrets, secretsEnv, bucket, previews)",
    "toString: is not an allowed field (allowed: name, description, owner, coOwner, tier, source, type, kind, port, command, processes, release, env, access, identity, database, services, resources, uses, renewedOn, platform, llm, mcp, egress, secrets, secretsEnv, bucket, previews)",
  ]);
  assert.throws(() => parseYaml("__proto__: x"), /expected "key: value"/);
});

// A worker's renewal date.
test("renewedOn: a worker may state the day it was last renewed (YYYY-MM-DD); a web app may not", () => {
  const worker = (edit = {}) => {
    const m: Record<string, unknown> = base({ kind: "worker", ...edit });
    delete m.access;
    delete m.port;
    return m;
  };
  passes(worker({ renewedOn: "2026-11-12" }));
  passes(worker());
  for (const bad of ["2026-13-01", "2026-11-32", "26-11-12", "2026-11-12T00:00:00Z", "next year", ""]) {
    failsOnce(worker({ renewedOn: bad }), /^renewedOn: /);
  }
  failsOnce(base({ renewedOn: "2026-11-12" }), /^renewedOn: Only a worker takes renewedOn/);
  const parsed = parseYaml("renewedOn: 2026-11-12");
  assert.equal(parsed.renewedOn, "2026-11-12", "an unquoted date is a string");
});

// Backing services.
test("services: one to three of postgres, redis, rabbitmq by catalog major; container apps with database none", async () => {
  const { CATALOG, majorsOf } = await import("./services.ts");
  passes(base({ services: { postgres: 18 } }));
  passes(base({ services: { postgres: 17, redis: 7, rabbitmq: 4 } }));
  passes(base({ tier: 1, services: { redis: 8, rabbitmq: 4 } }));
  passes(without(base({ kind: "worker", services: { rabbitmq: 4 } }), "port", "access"));
  failsOnce(base({ services: {} }), /^services: must set at least 1/);
  failsOnce(base({ services: { postgres: 16 } }), /^services\.postgres: must be one of: 17, 18 \(got 16\)/);
  failsOnce(base({ services: { postgres: "18" } }), /^services\.postgres: must be an integer/);
  failsOnce(base({ services: { mongodb: 7 } }), /^services\.mongodb: is not an allowed field/);
  failsOnce(base({ services: { redis: 8 }, database: "sqlite" }), /^database: must be "none".*An app with services/);
  failsOnce(without(base({ type: "static", services: { redis: 8 } }), "port"), /^services: A static app has no server code/);
  assert.ok(
    messages(base({ name: "portal", platform: { read: ["apps"] }, services: { redis: 8 } })).some((m) =>
      /^services: An app with platform access takes no services/.test(m),
    ),
  );
  // The schema's majors are the catalog's, retired ones included (an app already on one stays valid).
  for (const service of Object.keys(CATALOG.services)) {
    assert.deepEqual(SCHEMA.properties.services.properties![service].enum, majorsOf(service), service);
  }
  // Absent stays absent: normalize adds no services, so existing manifests are unchanged.
  assert.ok(!("services" in normalize(base())));
  assert.deepEqual(normalize(base({ services: { redis: 8, postgres: 18 } })).services, { redis: 8, postgres: 18 });
  assert.deepEqual(parseYaml("services:\n  postgres: 18\n  redis: 8").services, { postgres: 18, redis: 8 });
});

test("services catalog: shape, one pinned image per major, and the gate's rules", async () => {
  const { checkCatalog, CATALOG, retiredServices, serviceImage, servicesOf, servicesRules } = await import("./services.ts");
  assert.deepEqual(checkCatalog(), []);
  assert.match(serviceImage("postgres", 18)!, /^docker\.io\/library\/postgres:18\.[0-9]+-alpine@sha256:[0-9a-f]{64}$/);
  assert.equal(serviceImage("postgres", 16), null);
  const bad = structuredClone(CATALOG);
  bad.services.redis.majors["8"].image = "docker.io/library/redis:8-alpine";
  assert.match(checkCatalog(bad).join(), /redis\.majors\.8\.image/);
  const wrongMajor = structuredClone(CATALOG);
  wrongMajor.services.postgres.majors["17"].image = CATALOG.services.postgres.majors["18"].image;
  assert.match(checkCatalog(wrongMajor).join(), /postgres\.majors\.17\.image/);
  const allRetired = structuredClone(CATALOG);
  allRetired.services.rabbitmq.majors["4"].retired = true;
  assert.match(checkCatalog(allRetired).join(), /rabbitmq\.majors: at least one that is not retired/);
  assert.deepEqual(servicesOf(base({ services: { rabbitmq: 4, postgres: 18 } })), [
    { service: "postgres", major: 18 },
    { service: "rabbitmq", major: 4 },
  ]);
  assert.deepEqual(retiredServices(base({ services: { postgres: 18 } })), []);

  const m = (services?: Record<string, number>) => base(services ? { services } : {});
  const rules = (old: ManifestLike | null, now: ManifestLike) => servicesRules(old, now);
  assert.deepEqual(rules(null, m({ postgres: 18, redis: 8, rabbitmq: 4 })), { errors: [], human: [] });
  assert.deepEqual(rules(m({ redis: 7 }), m({ redis: 8 })), { errors: [], human: [] }, "Redis up: the new server reads the old data");
  assert.match(rules(m({ redis: 8 }), m({ redis: 7 })).errors.join(), /from 8 back to 7/);
  assert.match(
    rules(m({ postgres: 17 }), m({ postgres: 18 })).human.join(),
    /upgrade from 17 to 18: a code owner merges it and then runs the platform's upgrade/,
  );
  assert.match(rules(m({ postgres: 18 }), m({ postgres: 17 })).human.join(), /back from 18 to 17.*rollback/);
  assert.match(rules(m({ postgres: 18 }), m({ redis: 8 })).human.join(), /services\.postgres: removed/);
  assert.deepEqual(rules(m(), m({ postgres: 17 })), { errors: [], human: [] }, "adding a service is self-serve");
  assert.match(rules(null, { services: { postgres: 15 } }).errors.join(), /15 is not a major the platform runs \(supported: 17, 18\)/);
});

test("services gate: a retired major fails for a new app or a new use, and stays allowed where it already runs", async () => {
  // A catalog with postgres 17 retired, through a copy of the module beside a changed services.json.
  const { cpSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "offmenu-services-"));
  try {
    cpSync(here("./services.ts"), join(dir, "services.ts"));
    const catalog = JSON.parse(readFileSync(here("./services.json"), "utf8"));
    catalog.services.postgres.majors["17"].retired = true;
    writeFileSync(join(dir, "services.json"), JSON.stringify(catalog));
    const { retiredServices, servicesRules } = await import(join(dir, "services.ts"));
    const m = (services: Record<string, number>) => base({ services });
    assert.match(servicesRules(null, m({ postgres: 17 })).errors.join(), /services\.postgres: 17 is retired: no app may start using it; use 18/);
    assert.match(servicesRules(m({ redis: 8 }), m({ redis: 8, postgres: 17 })).errors.join(), /17 is retired/);
    assert.deepEqual(servicesRules(m({ postgres: 17 }), m({ postgres: 17, redis: 8 })), { errors: [], human: [] }, "an app already on it keeps it");
    assert.deepEqual(servicesRules(m({ postgres: 17 }), m({ postgres: 18 })).errors, [], "moving off it is the way out");
    assert.deepEqual(retiredServices(m({ postgres: 17, redis: 8 })), [{ service: "postgres", major: 17 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Command, processes, release, env, secretsEnv, bucket.

const t1 = (edit = {}) => base({ tier: 1, secrets: ["API_TOKEN"], egress: { hosts: ["example.com"] }, ...edit });

test("Command, processes, release and env are accepted on a container app, in the YAML subset", () => {
  const text = [
    "name: demo",
    "description: A demo app.",
    "owner: jane.doe@example.org",
    "tier: 0",
    "source:",
    "  laptop: true",
    "type: container",
    "port: 8080",
    "command:",
    "  - ./bin/start.sh",
    "  - web",
    "processes:",
    "  worker:",
    "    command:",
    "      - ./bin/start.sh",
    "      - worker",
    "    resources: medium",
    "release:",
    "  command:",
    "    - /bin/sh",
    "    - '-c'",
    "    - 'migrate && echo ''done'''",
    "env:",
    "  NODE_ENV: production",
    "  PORT: '4001'",
    "  EMPTY: ''",
    "  BUCKET: offmenu-files-demo-not-a-google-project",
    "access:",
    "  groups:",
    "    - offmenu-users",
  ].join("\n");
  const manifest = parseYaml(text) as YamlMapping & { release: { command: unknown } };
  passes(manifest);
  assert.deepEqual(manifest.release.command, ["/bin/sh", "-c", "migrate && echo 'done'"]);
  const normalized = normalize(manifest);
  assert.deepEqual(Object.keys(normalized).slice(7, 12), ["port", "command", "processes", "release", "env"]);
});

test("Process names: lower-case words, never the app container's own name or a platform container's", () => {
  passes(base({ processes: { worker: { command: ["w"] } } }));
  passes(without(base({ kind: "worker", processes: { web: { command: ["w"] } } }), "access", "port"));
  failsOnce(
    without(base({ kind: "worker", processes: { worker: { command: ["w"] } } }), "access", "port"),
    /^processes\.worker: worker is a name the platform uses in the pod \(the app container\)/,
  );
  failsOnce(base({ processes: { web: { command: ["w"] } } }), /^processes\.web: web is a name the platform uses in the pod \(the app container\)/);
  for (const name of ["release", "secrets", "postgres", "envoy", "litestream"]) {
    failsOnce(base({ processes: { [name]: { command: ["w"] } } }), new RegExp(`^processes\\.${name}: ${name} is a name the platform uses`));
  }
  failsOnce(base({ processes: { Worker: { command: ["w"] } } }), /^processes\.Worker: is not an allowed name/);
  failsOnce(base({ processes: { ["w".repeat(21)]: { command: ["w"] } } }), /is not an allowed name/);
  failsOnce(
    base({ processes: { a: { command: ["w"] }, b: { command: ["w"] }, c: { command: ["w"] }, d: { command: ["w"] } } }),
    /^processes: must set at most 3/,
  );
  failsOnce(base({ processes: { worker: {} } }), /^processes\.worker\.command: is required/);
  failsOnce(base({ processes: { worker: { command: ["w"], resources: "large" } } }), /^processes\.worker\.resources: must be one of/);
  failsOnce(base({ processes: { worker: { command: [] } } }), /^processes\.worker\.command: must have at least 1/);
  failsOnce(base({ command: ["bad\u0000"] }), /^command\[0\]: A command item must not contain control/);
});

test("Env refuses platform names, secret-looking names and values, and names that are also secrets", () => {
  passes(
    base({
      env: {
        S3_FORCE_PATH_STYLE: "false",
        SERVER_URL: "https://demo.offmenu.int",
        APP_DATABASE_URL: "postgresql://app@127.0.0.1:5432/atlas",
        GITHUB_CLIENT_ID: "Ov23liAbCdEfGh123456",
      },
    }),
  );
  for (const name of [
    "DATABASE_URL",
    "REDIS_URL",
    "AMQP_URL",
    "HTTPS_PROXY",
    "NO_PROXY",
    "NODE_USE_ENV_PROXY",
    "OFFMENU_SECRETS_DIR",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "KUBERNETES_SERVICE_HOST",
  ]) {
    failsOnce(base({ env: { [name]: "x" } }), new RegExp(`^env\\.${name}: ${name} is set by the platform`));
  }
  for (const name of [
    "ENCRYPTION_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_ACCESS_KEY_ID",
    "GITHUB_TOKEN",
    "DB_PASSWORD",
    "SERVER_SESSION_SECRET",
    "PRIVATE_PEM",
    "SENTRY_DSN",
    "MY_API_KEY",
    "STRIPE_APIKEY",
  ]) {
    failsOnce(base({ env: { [name]: "x" } }), new RegExp(`^env\\.${name}: ${name} looks like the name of a secret`));
  }
  failsOnce(t1({ env: { API_TOKEN_PATH: "/x" }, secrets: ["API_TOKEN_PATH"] }), /looks like the name of a secret|is also a secret/);
  failsOnce(t1({ env: { STAGE: "x" }, secrets: ["STAGE"] }), /^env\.STAGE: STAGE is also a secret/);
  failsOnce(base({ env: { CERT: "-----BEGIN RSA PRIVATE KEY-----" } }), /^env\.CERT: the value looks like a secret \(a PEM block\)/);
  failsOnce(base({ env: { UPSTREAM: "https://user:hunter2@example.com/x" } }), /a URL with a password/);
  failsOnce(base({ env: { SEED: "0123456789abcdef0123456789abcdef" } }), /a long unbroken token/);
  failsOnce(base({ env: { PORT: 4001 } }), /^env\.PORT: must be a string/);
  failsOnce(base({ env: { lower: "x" } }), /^env\.lower: is not an allowed name/);
  failsOnce(base({ env: { X: "a\nb" } }), /^env\.X: An environment value must not contain control/);
});

test("Where the new fields may appear", () => {
  const stat = { type: "static" };
  const statBase = (edit: Record<string, unknown>) => without(base({ ...stat, ...edit }), "port");
  failsOnce(statBase({ command: ["x"] }), /^command: A static app runs the platform's static image/);
  failsOnce(statBase({ env: { A: "b" } }), /^env: A static app has no server code/);
  failsOnce(statBase({ release: { command: ["x"] } }), /^release: A static app has no server code/);
  failsOnce(statBase({ processes: { w: { command: ["x"] } } }), /^processes: A static app runs the platform's static image/);
  failsOnce(base({ database: "sqlite", processes: { w: { command: ["x"] } } }), /^processes: A sqlite app has one writer/);
  failsOnce(base({ database: "sqlite", release: { command: ["x"] } }), /^release: A sqlite app takes no release command/);
  passes(base({ database: "sqlite", command: ["x"], env: { A: "b" } }));
  failsOnce(
    base({ name: "portal", platform: { read: ["apps"] }, release: { command: ["x"] } }),
    /^release: An app with platform access takes no release command/,
  );
  assert.match(messages(base({ secretsEnv: true, command: ["x"] })).join("\n"), /secretsEnv: Only a tier 1 app takes secretsEnv/);
  failsOnce(base({ bucket: true }), /^bucket: Only a tier 1 app takes bucket/);
  passes(t1({ secretsEnv: true, command: ["x"], bucket: true }));
  failsOnce(t1({ secretsEnv: true }), /^command: is required.*secretsEnv needs secrets/);
  failsOnce(t1({ bucket: false }), /^bucket: must be true/);
  failsOnce(base({ release: {} }), /^release\.command: is required/);
});

// Previews: true, and the two names previews use.
test("previews: true for tier 0 web apps of at most 16 characters, never the portal; false refused; absent by default", () => {
  const web = (edit = {}) => base({ previews: true, ...edit });
  passes(web());
  passes(web({ name: "sixteen-chars-ok" }));
  passes(without(web({ type: "static" }), "port"));
  passes(web({ database: "sqlite" }));
  passes(web({ services: { postgres: 18 } }));
  passes(web({ access: { everyone: true } }));
  failsOnce(web({ previews: false }), /^previews: must be true \(got false\)/);
  failsOnce(web({ name: "seventeen-chars-x" }), /^name: must be at most 16 characters \(got 17\)\. previews: .*<name>-pv1 to <name>-pv5/);
  failsOnce(web({ tier: 1 }), /^tier: must be 0 \(got 1\)\. An app with previews is tier 0/);
  failsOnce(without(web({ kind: "worker" }), "access", "port"), /^kind: must be "web" \(got "worker"\)\. An app with previews is a web app/);
  failsOnce(
    web({ name: "portal", access: { everyone: true }, platform: { read: ["apps"] } }),
    /^platform: An app with platform access \(the portal\) cannot have previews/,
  );
  // The other side of each rule: without previews, every one of these is allowed as before.
  passes(base({ name: "seventeen-chars-x" }));
  passes(without(base({ kind: "worker" }), "access", "port"));
  passes(base({ name: "portal", access: { everyone: true }, platform: { read: ["apps"] } }));
  // A tier 1 app with previews fails on the tier, whatever else it holds.
  failsOnce(web({ tier: 1, egress: { hosts: ["api.github.com"] } }), /^tier: must be 0/);
  assert.equal("previews" in normalize(base()), false);
  assert.equal(normalize(web()).previews, true);
});

test("app names may not end in -pr-<digits> or -pv<digit> (preview hosts and namespaces); near names stay allowed", () => {
  for (const name of ["x-pr-1", "notes-pr-12", "ab-pr-999999", "notes-pv1", "notes-pv0", "notes-pv9", "team-pv5"]) {
    failsOnce(base({ name }), /^name: A name ending in -p[rv]/, name);
  }
  for (const name of ["notes-pr", "notes-pv", "notes-pv10", "pr-1x", "notes-pr-1a", "pv1", "notes-prv1", "notes-pr1", "pv-notes"]) {
    passes(base({ name }));
  }
  // uses names an app, so a preview name can never be a uses target either.
  failsOnce(base({ uses: ["notes-pv1"] }), /^uses\[0\]: A name ending in -pv<digit>/);
});

test("previews: a parent whose preview names would be reserved (gke-pv1, kube-pv1, gmp-pv1) is refused; the same name without previews is allowed", () => {
  for (const name of ["gke", "kube", "gmp"]) {
    failsOnce(
      base({ name, previews: true }),
      new RegExp(`^name: previews: an app named ${name} cannot have previews: its preview name ${name}-pv1 would be reserved`),
      name,
    );
    passes(base({ name }));
  }
  passes(base({ name: "gk", previews: true }));
  passes(base({ name: "gkes", previews: true }));
});
