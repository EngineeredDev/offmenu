// The platform render behind the identity provider interface.
// For each provider (twingate in the cloud render, dev in the local render, the OIDC
// fixture through the test-only renderWith) the admission policy pins its claim names and Envoy's proxy port
// takes exactly its gateway peers; jwt.userHeader reaches the admission policy and the ClientTrafficPolicy alike.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig, parseConfig } from "../config/load.ts";
import { generate } from "../generator/generate.ts";
import { normalize } from "../manifest/validate.ts";
import { dev } from "../providers/identity/dev.ts";
import { OIDC_FIXTURE_PARTS, OIDC_FIXTURE_PEERS, oidcFixture, oidcFixtureConfig } from "../providers/identity/testdata/oidc-fixture.ts";
import { fixtureCases } from "../providers/identity/testdata/oidc-fixture-cases.ts";
import { twingate } from "../providers/identity/twingate.ts";
import type { GatewayPeer, IdentityProvider } from "../providers/identity/types.ts";
import { render, renderText, renderWith, templateValues } from "./render.ts";
import type { PlatformConfig } from "../config/load.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../generator/platform.json") });
const LOCAL = loadConfig({ path: here("../examples/config/local.json") });
const FIXTURE = oidcFixtureConfig(TODAY);

/** The `from` peers of every NetworkPolicy whose own pods are Envoy's proxy and which admits ingress. */
function proxyIngressPeers(text: string): GatewayPeer[] {
  const peers: GatewayPeer[] = [];
  for (const doc of text.split(/^---$/m)) {
    const own = /^spec:\n {2}podSelector:\n {4}matchLabels:\n((?: {6}.*\n)+)/m.exec(doc);
    if (!own || !own[1].includes("app.kubernetes.io/component: proxy") || !/^ {2}policyTypes:\n(?: {4}- \w+\n)*? {4}- Ingress$/m.test(doc)) continue;
    const ingress = /^ {2}ingress:\n((?: {4}.*\n?)+)/m.exec(doc);
    assert.ok(ingress, "an ingress rule");
    for (const block of ingress[1].split(/^ {8}- (?=namespaceSelector:)/m).slice(1)) {
      const namespace = /kubernetes\.io\/metadata\.name: (\S+)/.exec(block)?.[1];
      const labels = /podSelector:\n {12}matchLabels:\n((?: {14}.*\n?)+)/.exec(block)?.[1] ?? "";
      assert.ok(namespace, `a namespace in ${block}`);
      peers.push({ namespace, podLabels: Object.fromEntries([...labels.matchAll(/^ {14}(\S+): (\S+)$/gm)].map((m) => [m[1], m[2]])) });
    }
  }
  return peers;
}

const CASES: [string, IdentityProvider, PlatformConfig, () => Map<string, string>][] = [
  ["twingate (cloud render)", twingate, TODAY, () => render(TODAY)],
  ["dev (local render)", dev, LOCAL, () => render(LOCAL)],
  ["oidc-fixture (renderWith)", oidcFixture, FIXTURE, () => renderWith(oidcFixture, FIXTURE, undefined, OIDC_FIXTURE_PARTS)],
];

test("for each provider, the admission render pins its claim names, and Envoy's proxy port takes exactly its gateway peers", () => {
  for (const [label, provider, config, produce] of CASES) {
    const tree = produce();
    const policy = tree.get("flux/admission/policy.yaml")!;
    const { username, id, groups } = provider.claims;
    assert.ok(policy.includes(`p.claimToHeaders[0].header == '${config.jwt.userHeader}' && p.claimToHeaders[0].claim == '${username}' &&`), label);
    assert.equal(policy.split(`p.claimToHeaders[1].claim == '${id}'`).length - 1, 2, `${label}: the ID claim`);
    assert.equal(policy.split(`p.claimToHeaders[1].claim == '${groups}'`).length - 1, 1, `${label}: the groups claim, second`);
    assert.equal(policy.split(`p.claimToHeaders[2].claim == '${groups}'`).length - 1, 1, `${label}: the groups claim, third`);
    assert.ok(policy.includes(`p.issuer == '${config.jwt.issuer}'`) && policy.includes(`p.remoteJWKS.uri == '${config.jwt.jwksUri}'`), label);
    // No other provider's claim is pinned.
    const others = [twingate, oidcFixture].filter((p) => p.claims.username !== username);
    for (const other of others) assert.ok(!policy.includes(`.claim == '${other.claims.username}'`), `${label}: not ${other.name}'s claim`);
    assert.deepEqual(proxyIngressPeers(tree.get("envoy/networkpolicies/envoy-gateway-system.yaml")!), provider.gatewayPeers(config), label);
    const gateway = tree.get("envoy/gateway.yaml")!;
    assert.ok(gateway.includes(`jwt_authn:${config.jwt.provider}:${username.replaceAll(".", ":")})%`), `${label}: the access log's user`);
  }
  assert.deepEqual(oidcFixture.gatewayPeers(FIXTURE), OIDC_FIXTURE_PEERS);
  assert.deepEqual(twingate.gatewayPeers(TODAY), [
    { namespace: "twingate-gateway", podLabels: { "app.kubernetes.io/name": "gateway", "app.kubernetes.io/instance": "twingate-gateway" } },
  ]);
  assert.deepEqual(dev.gatewayPeers(LOCAL), [{ namespace: "offmenu-identity", podLabels: { "app.kubernetes.io/name": "standin" } }]);
});

test("renderWith runs only a provider of the configuration's profile", () => {
  assert.throws(() => renderWith(dev, TODAY), /the dev identity provider never runs in the cloud profile/);
  assert.throws(() => renderWith(oidcFixture, LOCAL), /the oidc-fixture identity provider never runs in the local profile/);
});

test("jwt.userHeader is fixed to X-User: another value is refused by the loader and by generate() on an unloaded configuration; the Gateway removes X-User, X-User-Id and X-User-Groups", () => {
  const line =
    "jwt.userHeader: must be \"X-User\": the portal, the app templates and every app read the visitor's username from it, and the Gateway removes a client's copy of exactly that header";
  for (const path of ["../generator/platform.json", "../examples/config/acme.json", "../examples/config/local.json"]) {
    const raw = JSON.parse(readFileSync(here(path), "utf8"));
    for (const header of ["X-Visitor", "X-Email", "x-user", "X-User-Name"]) {
      assert.throws(
        () => parseConfig(JSON.stringify({ ...raw, jwt: { ...raw.jwt, userHeader: header } }), "test.json"),
        { message: `test.json: ${line}` },
        `${path} ${header}`,
      );
    }
  }
  const unloaded = JSON.parse(readFileSync(here("../generator/platform.json"), "utf8"));
  const app = normalize({
    name: "demo",
    description: "A demo app.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { groups: ["offmenu-users"] },
    identity: { id: true, groups: true },
  });
  assert.throws(() => generate([app], { ...unloaded, jwt: { ...unloaded.jwt, userHeader: "X-Visitor" } }, {}), { message: `platformConfig.${line}` });
  for (const [, , config, produce] of CASES) {
    const tree = produce();
    const ctp = tree
      .get("envoy/gateway.yaml")!
      .split(/^---$/m)
      .find((doc) => /^kind: ClientTrafficPolicy$/m.test(doc))!;
    const removed = [...ctp.match(/earlyRequestHeaders:\n\s+remove:\n((?:\s+- \S+\n)+)/)![1].matchAll(/- (\S+)/g)].map((m) => m[1]);
    assert.deepEqual(removed, ["X-User", "X-User-Id", "X-User-Groups"]);
    assert.ok(tree.get("flux/admission/policy.yaml")!.includes("p.claimToHeaders[0].header == 'X-User' &&"));
    assert.equal(config.jwt.userHeader, "X-User");
  }
  const headers = JSON.parse(generate([app], TODAY, {}).files.get("demo/securitypolicy-demo.yaml")!).spec.jwt.providers[0].claimToHeaders.map(
    (c: { header: string }) => c.header,
  );
  assert.deepEqual(headers, ["X-User", "X-User-Id", "X-User-Groups"]);
});

test("the gateway peers are checked before they render: none, empty labels, or a name, key or value that is not a Kubernetes name YAML reads as text is refused", () => {
  const withPeers = (peers: unknown): IdentityProvider => ({ ...oidcFixture, gatewayPeers: () => peers as GatewayPeer[] });
  const cases: [unknown, RegExp][] = [
    [[], /no gateway peer: an empty list would let every source reach Envoy's proxy port/],
    [[{ namespace: "oidc-proxy", podLabels: {} }], /podLabels: must name at least one label: none would select every pod of the namespace/],
    [[{ namespace: "Oidc_Proxy", podLabels: { app: "proxy" } }], /namespace: must be a namespace name/],
    [[{ namespace: "true", podLabels: { app: "proxy" } }], /namespace: must be a namespace name/],
    [[{ namespace: "oidc-proxy\n  evil: x", podLabels: { app: "proxy" } }], /namespace: must be a namespace name/],
    [[{ namespace: "oidc-proxy", podLabels: { "bad key": "proxy" } }], /"bad key" is not a Kubernetes label key/],
    [[{ namespace: "oidc-proxy", podLabels: { "Example.com/app": "proxy" } }], /is not a Kubernetes label key/],
    [[{ namespace: "oidc-proxy", podLabels: { app: "" } }], /must be a non-empty Kubernetes label value/],
    [[{ namespace: "oidc-proxy", podLabels: { app: "true" } }], /must be a non-empty Kubernetes label value/],
    [[{ namespace: "oidc-proxy", podLabels: { app: "1.5" } }], /must be a non-empty Kubernetes label value/],
    [[{ namespace: "oidc-proxy", podLabels: { app: "a: b" } }], /must be a non-empty Kubernetes label value/],
    [[{ namespace: "oidc-proxy", podLabels: { app: "proxy\n" } }], /must be a non-empty Kubernetes label value/],
  ];
  for (const [peers, error] of cases) {
    assert.throws(() => renderWith(withPeers(peers), FIXTURE, undefined, OIDC_FIXTURE_PARTS), error, JSON.stringify(peers));
    assert.throws(() => templateValues(FIXTURE, withPeers(peers)), error, JSON.stringify(peers));
  }
  // Two peers and a prefixed key are fine.
  const two = renderWith(
    withPeers([
      { namespace: "oidc-proxy", podLabels: { "app.kubernetes.io/name": "oauth2-proxy" } },
      { namespace: "sso", podLabels: { app: "gateway", tier: "edge" } },
    ]),
    FIXTURE,
    undefined,
    OIDC_FIXTURE_PARTS,
  );
  assert.equal(proxyIngressPeers(two.get("envoy/networkpolicies/envoy-gateway-system.yaml")!).length, 2);
});

test("the render runs the provider's jwt rules as generate() does: twingate's tenant key set, so the render never pins one the generator refuses", () => {
  const other = { ...TODAY, jwt: { ...TODAY.jwt, jwksUri: "https://keys.example.com/jwks" } };
  const message = /jwt\.jwksUri: must be "https:\/\/offmenu\.twingate\.example\/api\/v1\/jwk\/ec" with the twingate identity provider/;
  assert.throws(() => render(other), message);
  assert.throws(() => renderWith(oidcFixture, { ...FIXTURE, jwt: { ...FIXTURE.jwt, issuer: "login-example" } }), /jwt\.issuer: must be an https URL/);
  // The loader still takes another public https key set: generator/local.test.ts requires it.
  assert.equal(
    parseConfig(JSON.stringify({ ...JSON.parse(readFileSync(here("../generator/platform.json"), "utf8")), jwt: other.jwt }), "t.json").jwt.jwksUri,
    other.jwt.jwksUri,
  );
});

// A provider without a part is now an error unless the template marks it optional.
test("{{provider:identity:<name>}}: the chosen provider's part, rendered; a provider without it is an error unless the part is optional; a part holds no part and no unknown key", () => {
  const root = mkdtempSync(join(tmpdir(), "render-provider-"));
  const parts = mkdtempSync(join(tmpdir(), "render-provider-parts-"));
  const write = (base: string, path: string, text: string) => {
    mkdirSync(join(base, path, ".."), { recursive: true });
    writeFileSync(join(base, path), text);
  };
  try {
    write(root, "a.yaml.tmpl", "head\n{{provider:identity:rules?}}\ntail\n");
    write(root, "b.yaml.tmpl", "{{provider:identity:rules}}\n");
    write(parts, "twingate/rules", "namespace: {{twingate.namespace}}");
    const cloud = renderWith(twingate, TODAY, root, parts);
    assert.equal(cloud.get("a.yaml"), "head\nnamespace: twingate-gateway\ntail\n");
    assert.equal(cloud.get("b.yaml"), "namespace: twingate-gateway\n");
    assert.throws(() => renderWith(oidcFixture, FIXTURE, root, parts), {
      message:
        "platform/b.yaml.tmpl:1: {{provider:identity:rules}}: no part providers/identity/parts/oidc-fixture/rules (mark it {{provider:identity:rules?}} if a provider may have none)",
    });
    rmSync(join(root, "b.yaml.tmpl"));
    assert.equal(renderWith(oidcFixture, FIXTURE, root, parts).get("a.yaml"), "head\n\ntail\n", "an optional part is nothing");
    write(root, "b.yaml.tmpl", "{{provider:identity:rules}}\n");
    write(parts, "twingate/rules", "x: {{local:extra}}");
    assert.throws(() => renderWith(twingate, TODAY, root, parts), { message: "providers/identity/parts/twingate/rules: a part does not hold another part" });
    write(parts, "twingate/rules", "x: {{no.such.key}}");
    assert.throws(() => renderWith(twingate, TODAY, root, parts), {
      message: "providers/identity/parts/twingate/rules: {{no.such.key}}: not a configuration key",
    });
    write(parts, "twingate/rules", "x: 1");
    write(parts, "twingate/Bad_Name", "x: 1");
    assert.throws(() => renderWith(twingate, TODAY, root, parts), /a part's name is lowercase words joined by -/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(parts, { recursive: true, force: true });
  }
  // An interface with no parts is not a placeholder.
  assert.throws(() => renderText("x: {{provider:registry:rules}}\n", templateValues(TODAY), "platform/x.yaml.tmpl"), /not a placeholder/);
});

test("the claim forms come from the provider module: today's literals for twingate and dev", () => {
  for (const config of [TODAY, LOCAL]) {
    const values = templateValues(config);
    assert.equal(values.get("render.claimUsername"), "user.username");
    assert.equal(values.get("render.claimId"), "user.id");
    assert.equal(values.get("render.claimGroups"), "user.groups");
    assert.equal(values.get("render.accessLogUser"), "user:username");
  }
  const fixture = templateValues(FIXTURE, oidcFixture);
  assert.deepEqual(
    ["render.claimUsername", "render.claimId", "render.claimGroups", "render.accessLogUser"].map((k) => fixture.get(k)),
    ["email", "sub", "groups", "email"],
  );
});

test("the OIDC fixture's kind cases (platform/flux/test/local-kind.sh): its policy, its own objects to admit, and Twingate's claims and issuer to refuse", () => {
  const { policy, cases } = fixtureCases();
  assert.equal(policy, renderWith(oidcFixture, FIXTURE, undefined, OIDC_FIXTURE_PARTS).get("flux/admission/policy.yaml"));
  assert.ok(policy.includes("p.claimToHeaders[0].claim == 'email'") && !policy.includes("'user.username'"));
  const allow = cases.filter((c) => c.expect === "allow");
  assert.deepEqual(allow.map((c) => `${c.object.kind}/${c.object.metadata.namespace}`).sort(), [
    "HTTPRoute/manuals",
    "HTTPRoute/notes",
    "HTTPRoute/static-test",
    "SecurityPolicy/manuals",
    "SecurityPolicy/notes",
    "SecurityPolicy/static-test",
  ]);
  const claims = allow
    .filter((c) => c.object.kind === "SecurityPolicy")
    .flatMap((c) => (c.object.spec!.jwt as { providers: { claimToHeaders: { claim: string }[] }[] }).providers[0].claimToHeaders.map((h) => h.claim));
  assert.deepEqual([...new Set(claims)].sort(), ["email", "groups", "sub"]);
  assert.deepEqual(
    cases.filter((c) => c.expect !== "allow").map((c) => [c.file, c.expect]),
    [
      ["deny/oidc-fixture-twingate-username-claim.yaml", "[policy-jwt]"],
      ["deny/oidc-fixture-twingate-groups-claim.yaml", "[policy-jwt]"],
      ["deny/oidc-fixture-made-up-claim.yaml", "[policy-jwt]"],
      ["deny/oidc-fixture-twingate-issuer.yaml", "[policy-jwt]"],
      ["deny/oidc-fixture-other-user-header.yaml", "[policy-jwt]"],
    ],
  );
  for (const c of cases) assert.equal(c.object.metadata.labels?.["kustomize.toolkit.fluxcd.io/name"], "offmenu-apps", c.file);
});

// A CEL-shape check of the rendered policies (the kind cases need a cluster).
test("an identity provider with no Twingate objects: [namespace] refuses a TwingateResource outright, and the rule's CEL is whole", () => {
  const policies: [string, string][] = [
    ["the oidc fixture", renderWith(oidcFixture, FIXTURE, undefined, OIDC_FIXTURE_PARTS).get("flux/admission/policy.yaml")!],
    ["local.json (dev)", render(LOCAL).get("flux/admission/policy.yaml")!],
  ];
  for (const [name, policy] of policies) {
    assert.ok(policy.includes("    - name: isTwingate\n      expression: variables.kind in ['TwingateResource', 'TwingateResourceAccess']"), name);
    assert.match(policy, /\n {8}variables\.isTwingate\n {8}\? false\n {8}: \(variables\.appNameOk/, name);
    assert.match(policy, /\n {8}variables\.isTwingate\n {8}\? '\[namespace\] the identity provider writes no Twingate objects/, name);
    assert.doesNotMatch(policy, /\?[ \t]*\n[ \t]*:/, `${name}: no empty branch of a conditional`);
    assert.ok(!policy.includes("[twingate-resource]") && !policy.includes("[twingate-access]"), name);
    assert.ok(!policy.includes("{{"), name);
  }
  // Twingate's own render keeps today's rule, in its own namespace only.
  assert.match(render(TODAY).get("flux/admission/policy.yaml")!, /\n {8}variables\.isTwingate\n {8}\? request\.namespace == '[a-z0-9-]+'\n/);
});
