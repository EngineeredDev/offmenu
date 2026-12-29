// The generator behind the identity provider interface.
// The OIDC fixture proves the interface is not Twingate's shape; the security rules
// of the SecurityPolicy hold for every provider; a provider cannot add a kind; the test-only entries stay
// test-only.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { normalize } from "../manifest/validate.ts";
import { dev } from "../providers/identity/dev.ts";
import { identityProviders } from "../providers/identity/index.ts";
import { OIDC_FIXTURE_JWT, oidcFixture, oidcFixtureConfig } from "../providers/identity/testdata/oidc-fixture.ts";
import { twingate } from "../providers/identity/twingate.ts";
import type { IdentityProvider } from "../providers/identity/types.ts";
import { checkInvariants, checkInvariantsWith, generate, generateWith } from "./generate.ts";
import type { GenerateResult, InvariantEntry, KubeObject } from "./generate.ts";
import { LOCAL } from "./records.ts";
import type { PlatformConfig } from "./records.ts";
import { asUpWrites } from "./testdata/local/outputs.ts";

// any: parsed output objects, tampered with in place.
type Json = any;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");
const TODAY = loadConfig({ path: here("./platform.json") });
const PUBLISHED = { ...TODAY, static: { ...TODAY.static, image: `${TODAY.registry}/static-base@sha256:${"5".repeat(64)}`, imageIsPlaceholder: false } };
const LOCAL_CONFIG = asUpWrites();
const FIXTURE_CONFIG = oidcFixtureConfig(PUBLISHED);
const SERVICE_ACCOUNT = "U2VydmljZUFjY291bnQ6MTIzNDU2Nzg5MA==";

/** Web apps with every access form and identity opt-in, a static site, a worker and an archived web app. */
function manifestsFor(config: PlatformConfig) {
  const settings = settingsFrom(config);
  const owner = `jane.doe@${config.manifests.ownerEmailDomain}`;
  const app = (edit: object) => normalize({ description: "An app.", owner, tier: 0, source: { laptop: true }, type: "container", ...edit }, { settings });
  return [
    app({ name: "groups", port: 8080, access: { groups: ["Team A", "offmenu-users"] } }),
    app({ name: "users", port: 8080, access: { users: [`bob@${config.manifests.ownerEmailDomain}`] }, identity: { id: true } }),
    app({ name: "both", port: 8080, access: { groups: ["Team A"], users: [owner] }, identity: { id: true, groups: true } }),
    app({ name: "robots", port: 8080, access: { serviceAccounts: [SERVICE_ACCOUNT] } }),
    app({ name: "open", port: 8080, access: { everyone: true }, identity: { groups: true } }),
    app({ name: "jobs", kind: "worker" }),
    app({ name: "old", port: 8080, access: { groups: ["Archived Team"] } }),
  ];
}
const releasesFor = (config: PlatformConfig, names: string[]) =>
  Object.fromEntries(names.map((name) => [name, { image: `${config.registry}/${name}@sha256:${"d".repeat(64)}` }]));
const ARCHIVED = (text: string) => ({
  old: {
    v: 1,
    app: "old",
    reason: "idle",
    archivedAt: "2027-03-01T00:00:00.000Z",
    kind: "web",
    type: "container",
    manifest: { sha256: "", text },
    release: null,
    volume: null,
    restoredAt: null,
    deletedAt: null,
  },
});

async function archivedRecord() {
  const { createHash } = await import("node:crypto");
  const text = "name: old\n";
  const record: Json = ARCHIVED(text);
  record.old.manifest.sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  return record;
}

const entriesOf = (result: GenerateResult): InvariantEntry[] =>
  [...result.files].map(([path, text]) => ({ dir: path.split("/")[0], object: JSON.parse(text) as KubeObject }));
const appNamesOf = (result: GenerateResult) => new Set([...result.files.keys()].map((p) => p.split("/")[0]).filter((d) => d !== "platform"));
const policies = (result: GenerateResult): Json[] =>
  [...result.files].filter(([path]) => path.includes("/securitypolicy-")).map(([, text]) => JSON.parse(text));

const CASES: [string, IdentityProvider, PlatformConfig][] = [
  ["twingate", twingate, PUBLISHED],
  ["twingate, operator mode", twingate, { ...PUBLISHED, operatorMode: true }],
  ["dev", dev, LOCAL_CONFIG],
  ["oidc-fixture", oidcFixture, FIXTURE_CONFIG],
  ["oidc-fixture, operator mode set", oidcFixture, { ...FIXTURE_CONFIG, operatorMode: true }],
];

async function generated(provider: IdentityProvider, config: PlatformConfig): Promise<GenerateResult> {
  const manifests = manifestsFor(config);
  return generateWith(
    provider,
    manifests,
    config,
    releasesFor(
      config,
      manifests.map((m) => m.name),
    ),
    {},
    await archivedRecord(),
  );
}

test("the OIDC fixture generates with no twingate.com object, an empty platform folder, and SecurityPolicies on email, sub and groups", async () => {
  for (const config of [FIXTURE_CONFIG, { ...FIXTURE_CONFIG, operatorMode: true }]) {
    const result = await generated(oidcFixture, config);
    const objects = entriesOf(result).map((e) => e.object);
    assert.deepEqual(
      objects.filter((o) => o.apiVersion.startsWith("twingate.com/") || o.kind.startsWith("Twingate")),
      [],
    );
    assert.deepEqual(
      [...result.files.keys()].filter((path) => path.startsWith("platform/") || path.includes("twingate")),
      [],
    );
    assert.deepEqual(result.summary.wildcardGroups, []);
    assert.equal(result.summary.operatorMode, false);
    const byApp = Object.fromEntries(policies(result).map((p) => [p.metadata.name, p.spec]));
    assert.deepEqual(Object.keys(byApp).sort(), ["both", "groups", "old", "open", "robots", "users"]);
    for (const spec of Object.values<Json>(byApp)) {
      const [jwt] = spec.jwt.providers;
      assert.deepEqual(
        { name: jwt.name, issuer: jwt.issuer, audiences: jwt.audiences, uri: jwt.remoteJWKS.uri },
        { name: OIDC_FIXTURE_JWT.provider, issuer: OIDC_FIXTURE_JWT.issuer, audiences: [OIDC_FIXTURE_JWT.audience], uri: OIDC_FIXTURE_JWT.jwksUri },
      );
    }
    assert.deepEqual(byApp.groups.jwt.providers[0].claimToHeaders, [{ header: "X-User", claim: "email" }]);
    assert.deepEqual(byApp.users.jwt.providers[0].claimToHeaders, [
      { header: "X-User", claim: "email" },
      { header: "X-User-Id", claim: "sub" },
    ]);
    assert.deepEqual(byApp.both.jwt.providers[0].claimToHeaders, [
      { header: "X-User", claim: "email" },
      { header: "X-User-Id", claim: "sub" },
      { header: "X-User-Groups", claim: "groups" },
    ]);
    const claimsOf = (spec: Json) => spec.authorization.rules.map((r: Json) => r.principal.jwt.claims.map((c: Json) => [c.name, c.valueType]));
    assert.deepEqual(claimsOf(byApp.groups), [[["groups", "StringArray"]]]);
    assert.deepEqual(claimsOf(byApp.users), [[["email", "String"]]]);
    assert.deepEqual(claimsOf(byApp.both), [[["groups", "StringArray"]], [["email", "String"]]]);
    assert.deepEqual(claimsOf(byApp.robots), [[["sub", "String"]]]);
    assert.equal(byApp.open.authorization, undefined);
    // checkInvariants passes with the fixture, and the configuration's own provider (twingate) refuses
    // the same output: the rules are the provider's claims, not Twingate's literals.
    checkInvariantsWith(oidcFixture, entriesOf(result), config, appNamesOf(result), new Set(), new Map());
    assert.throws(() => checkInvariants(entriesOf(result), config, appNamesOf(result)), /claimToHeaders must be user\.username to X-User/);
  }
});

test("generateWith runs only a provider of the configuration's profile, and even it never trusts the stand-in in a cloud configuration", async () => {
  const manifests = manifestsFor(PUBLISHED);
  assert.throws(() => generateWith(dev, manifests, PUBLISHED), /the dev identity provider never runs in the cloud profile/);
  assert.throws(
    () => generateWith(oidcFixture, manifestsFor(LOCAL_CONFIG), LOCAL_CONFIG),
    /the oidc-fixture identity provider never runs in the local profile/,
  );
  assert.throws(() => checkInvariantsWith(dev, [], PUBLISHED, new Set(), new Set(), new Map()), /the dev identity provider never runs in the cloud profile/);
  for (const jwt of [{ issuer: LOCAL.issuer }, { jwksUri: LOCAL.jwksUri }, { jwksUri: "https://standin.offmenu-identity.svc.cluster.local/jwks.json" }]) {
    const config = { ...FIXTURE_CONFIG, jwt: { ...FIXTURE_CONFIG.jwt, ...jwt } };
    assert.throws(() => generateWith(oidcFixture, manifests, config), /stand-in|https:\/\/|must match/, JSON.stringify(jwt));
  }
  // The provider's own jwt rules run: the fixture wants an https issuer, twingate the tenant's key set.
  assert.throws(() => generateWith(oidcFixture, manifests, { ...FIXTURE_CONFIG, jwt: { ...FIXTURE_CONFIG.jwt, issuer: "login-example" } }), {
    message: "platformConfig.jwt.issuer: must be an https URL with the OIDC proxy",
  });
  assert.throws(() => generate(manifests, { ...PUBLISHED, jwt: { ...PUBLISHED.jwt, jwksUri: "https://keys.example.com/jwks" } }), {
    message:
      'platformConfig.jwt.jwksUri: must be "https://offmenu.twingate.example/api/v1/jwk/ec" with the twingate identity provider (the tenant\'s key set: twingate.network, twingate.tenantHost)',
  });
});

const tamperPolicy = (result: GenerateResult, app: string, edit: (spec: Json) => void): InvariantEntry[] =>
  entriesOf(result).map((entry) => {
    if (entry.object.kind === "SecurityPolicy" && entry.dir === app) edit(entry.object.spec);
    return entry;
  });

test("the SecurityPolicy rules hold for every provider: a policy with another provider's or a made-up claim, another token or no Deny is refused", async () => {
  for (const [label, provider, config] of CASES) {
    const result = await generated(provider, config);
    const apps = appNamesOf(result);
    const check = (entries: InvariantEntry[]) => checkInvariantsWith(provider, entries, config, apps, new Set(), new Map());
    check(entriesOf(result));
    const other = provider === oidcFixture ? twingate.claims : oidcFixture.claims;
    const cases: [string, string, (spec: Json) => void, RegExp][] = [
      ["a made-up claim to X-User", "groups", (spec) => (spec.jwt.providers[0].claimToHeaders[0].claim = "name"), /claimToHeaders must be/],
      [
        "another provider's username claim to X-User",
        "groups",
        (spec) => (spec.jwt.providers[0].claimToHeaders[0].claim = other.username),
        /claimToHeaders must be/,
      ],
      ["another header", "groups", (spec) => (spec.jwt.providers[0].claimToHeaders[0].header = "X-Email"), /claimToHeaders must be/],
      [
        "an Allow rule on a made-up claim",
        "groups",
        (spec) => (spec.authorization.rules[0].principal.jwt.claims[0].name = "name"),
        /an Allow rule matches only/,
      ],
      [
        "an Allow rule on another provider's groups claim",
        "groups",
        (spec) => (spec.authorization.rules[0].principal.jwt.claims[0].name = other.groups),
        /an Allow rule matches only/,
      ],
      [
        "an Allow rule with another value type",
        "users",
        (spec) => (spec.authorization.rules[0].principal.jwt.claims[0].valueType = "StringArray"),
        /an Allow rule matches only/,
      ],
      [
        "an Allow rule on another token",
        "users",
        (spec) => (spec.authorization.rules[0].principal.jwt.provider = "other"),
        /every authorization rule allows on the platform token/,
      ],
      [
        "an Allow rule with no claim",
        "users",
        (spec) => (spec.authorization.rules[0].principal.jwt.claims = []),
        /every authorization rule allows on the platform token/,
      ],
      ["a second JWT provider", "groups", (spec) => spec.jwt.providers.push(structuredClone(spec.jwt.providers[0])), /JWT provider must be the platform's/],
      ["another issuer", "groups", (spec) => (spec.jwt.providers[0].issuer = "https://evil.example.com"), /JWT provider must be the platform's/],
      ["default Allow", "users", (spec) => (spec.authorization.defaultAction = "Allow"), /default Deny/],
    ];
    for (const [what, app, edit, error] of cases) assert.throws(() => check(tamperPolicy(result, app, edit)), error, `${label}: ${what}`);
  }
});

test("an access object of an undeclared kind makes generate() throw, and no provider may declare a platform or built-in kind", async () => {
  const config = FIXTURE_CONFIG;
  const manifests = manifestsFor(config);
  const releases = releasesFor(
    config,
    manifests.map((m) => m.name),
  );
  const object = (apiVersion: string, kind: string): KubeObject => ({ apiVersion, kind, metadata: { name: "x", namespace: "groups" }, spec: {} });
  const returning = (perApp: Map<string, KubeObject[]>, platform: KubeObject[] = []): IdentityProvider => ({
    ...oidcFixture,
    accessObjects: () => ({ perApp, platform, notes: new Map(), summary: {} }),
  });
  for (const [apiVersion, kind] of [
    ["v1", "Secret"],
    ["networking.k8s.io/v1", "NetworkPolicy"],
    ["rbac.authorization.k8s.io/v1", "RoleBinding"],
    ["twingate.com/v1beta", "TwingateResourceAccess"],
  ]) {
    assert.throws(
      () => generateWith(returning(new Map([["groups", [object(apiVersion, kind)]]])), manifests, config, releases),
      /is not one of its access kinds/,
      kind,
    );
    assert.throws(() => generateWith(returning(new Map(), [object(apiVersion, kind)]), manifests, config, releases), /is not one of its access kinds/, kind);
  }
  // A declared kind with another apiVersion, and an object for an app that is not in the output, are refused too.
  const declaring = (accessKinds: Record<string, string>, perApp: Map<string, KubeObject[]>): IdentityProvider => ({
    ...returning(perApp),
    accessKinds,
  });
  assert.throws(
    () =>
      generateWith(
        declaring({ Grant: "access.example.com/v1" }, new Map([["groups", [object("access.example.com/v2", "Grant")]]])),
        manifests,
        config,
        releases,
      ),
    /is not one of its access kinds/,
  );
  assert.throws(
    () =>
      generateWith(
        declaring({ Grant: "access.example.com/v1" }, new Map([["nobody", [object("access.example.com/v1", "Grant")]]])),
        manifests,
        config,
        releases,
      ),
    /nobody is not a web app of this output/,
  );
  for (const [kind, apiVersion] of [
    ["Secret", "v1"],
    ["NetworkPolicy", "networking.k8s.io/v1"],
    ["ClusterRoleBinding", "rbac.authorization.k8s.io/v1"],
    ["SecurityPolicy", "gateway.envoyproxy.io/v1alpha1"],
    ["Deployment", "apps/v1"],
  ]) {
    assert.throws(() => generateWith(declaring({ [kind]: apiVersion }, new Map()), manifests, config, releases), /is a platform or built-in kind/, kind);
  }
});

test("checkInvariants runs the access-kind check itself: a provider that declares a platform kind cannot take its objects out of the platform's rules", async () => {
  const result = await generated(oidcFixture, FIXTURE_CONFIG);
  const bad = tamperPolicy(result, "groups", (spec) => (spec.jwt.providers[0].issuer = "https://evil.example.com"));
  const claimsPolicies: IdentityProvider = { ...oidcFixture, accessKinds: { SecurityPolicy: "gateway.envoyproxy.io/v1alpha1" }, checkAccessObject: () => {} };
  assert.throws(
    () => checkInvariantsWith(claimsPolicies, bad, FIXTURE_CONFIG, appNamesOf(result), new Set(), new Map()),
    /access kind gateway\.envoyproxy\.io\/v1alpha1 SecurityPolicy is a platform or built-in kind/,
  );
  const secrets: IdentityProvider = { ...oidcFixture, accessKinds: { Secret: "v1" }, checkAccessObject: () => {} };
  assert.throws(
    () => checkInvariantsWith(secrets, entriesOf(result), FIXTURE_CONFIG, appNamesOf(result), new Set(), new Map()),
    /is a platform or built-in kind/,
  );
});

test("an object of another identity provider's kinds is refused in a cloud output too, and in the platform folder only access objects are allowed", async () => {
  const result = await generated(oidcFixture, FIXTURE_CONFIG);
  const twingateAccess: InvariantEntry = {
    dir: "platform",
    object: {
      apiVersion: "twingate.com/v1beta",
      kind: "TwingateResourceAccess",
      metadata: { name: "wildcard-group-x", namespace: FIXTURE_CONFIG.twingate!.namespace },
      spec: { resourceRef: FIXTURE_CONFIG.twingate!.wildcardResourceRef, principalExternalRef: { type: "group", name: "x" } },
    },
  };
  const check = (entries: InvariantEntry[]) => checkInvariantsWith(oidcFixture, entries, FIXTURE_CONFIG, appNamesOf(result), new Set(), new Map());
  assert.throws(() => check([...entriesOf(result), twingateAccess]), /the cloud profile has no Twingate objects \(identity provider oidc-fixture\)/);
  const service = entriesOf(result).find((e) => e.object.kind === "Service")!.object;
  const moved = { dir: "platform", object: { ...service, metadata: { ...service.metadata, name: "moved" } } };
  assert.throws(() => check([...entriesOf(result), moved]), /the platform folder holds OIDC proxy access objects only/);
});

test("every provider's claim names are short names that cannot carry CEL, YAML or a header", () => {
  for (const provider of [...identityProviders(), oidcFixture]) {
    const { username, id, groups, serviceAccount } = provider.claims;
    for (const claim of [username, id, groups, ...(serviceAccount ? [serviceAccount.claim] : [])]) {
      assert.match(claim, /^[A-Za-z_][A-Za-z0-9_.]{0,63}$/, `${provider.name}: ${claim}`);
    }
  }
});

test("the test-only entries stay test-only: only generate.ts, the render and tests name generateWith, checkInvariantsWith, renderWith or the OIDC fixture", () => {
  const files = readdirSync(ROOT, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.includes("node_modules") && !file.startsWith(".claude") && !file.endsWith(".test.ts"),
  );
  const naming = files.filter((file) =>
    /\b(generateWith|checkInvariantsWith|renderWith|oidcFixture|oidc-fixture)\b/.test(readFileSync(join(ROOT, file), "utf8")),
  );
  assert.ok(naming.includes("generator/generate.ts"));
  for (const file of naming) assert.ok(["generator/generate.ts", "platform/render.ts"].includes(file) || file.startsWith("providers/identity/testdata/"), file);
  assert.doesNotMatch(readFileSync(join(ROOT, "providers/identity/index.ts"), "utf8"), /testdata|oidc/);
});

test("checkInvariants allows only USER_HEADER as the username header, whatever the configuration says", () => {
  const config = { ...PUBLISHED, jwt: { ...PUBLISHED.jwt, userHeader: "X-Other-User" } };
  const manifests = manifestsFor(PUBLISHED);
  const result = generate(
    manifests,
    PUBLISHED,
    releasesFor(
      PUBLISHED,
      manifests.map((m) => m.name),
    ),
  );
  const entries = entriesOf(result);
  const policy = entries.find(({ object }) => object.kind === "SecurityPolicy")!;
  // Today's output passes with a configuration that names another header: the allowed shape comes from USER_HEADER.
  checkInvariants(entries, config, appNamesOf(result));
  (policy.object as Json).spec.jwt.providers[0].claimToHeaders[0].header = "X-Other-User";
  assert.throws(() => checkInvariants(entries, config, appNamesOf(result)), /claimToHeaders must be user\.username to X-User,/);
});
