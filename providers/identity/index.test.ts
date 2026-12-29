// The identity provider table.
// Invariant 7 by construction: the cloud table holds twingate only, and nothing returns the
// stand-in for a cloud configuration, even when a table is edited by mistake.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { PROVIDER_CHOICES } from "../../generator/records.ts";
import { dev } from "./dev.ts";
import { loadConfig } from "../../config/load.ts";
import { BY_PROFILE, checkedGatewayPeers, chooseIdentityProvider, gatewayPeerProblems, identityProvider, identityProviders } from "./index.ts";
import type { IdentityProvider } from "./index.ts";
import { oidcFixture, oidcFixtureConfig } from "./testdata/oidc-fixture.ts";
import { TWINGATE_SERVICE_ACCOUNT_ID, twingate } from "./twingate.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
// any: test inputs a typed caller cannot write (wrong names, wrong profiles).
type Json = any;

test("the cloud table's keys are exactly [twingate] and the local table's exactly [dev]: adding a provider is a reviewed change", () => {
  assert.deepEqual(Object.keys(BY_PROFILE), ["cloud", "local"]);
  assert.deepEqual(Object.keys(BY_PROFILE.cloud), ["twingate"]);
  assert.deepEqual(Object.keys(BY_PROFILE.local), ["dev"]);
  assert.equal(BY_PROFILE.cloud.twingate, twingate);
  assert.equal(BY_PROFILE.local.dev, dev);
  // The configuration's allowed names (generator/records.ts) and the tables agree.
  assert.deepEqual(Object.keys(BY_PROFILE.cloud), [...PROVIDER_CHOICES.identity.cloud]);
  assert.deepEqual(Object.keys(BY_PROFILE.local), [...PROVIDER_CHOICES.identity.local]);
  assert.deepEqual(twingate.profiles, ["cloud"]);
  assert.deepEqual(dev.profiles, ["local"]);
  assert.deepEqual(identityProviders(), [twingate, dev]);
  for (const frozen of [BY_PROFILE, BY_PROFILE.cloud, BY_PROFILE.local, twingate, dev, twingate.claims, twingate.accessKinds, dev.accessKinds])
    assert.ok(Object.isFrozen(frozen));
});

test("identityProvider: each profile gets its own provider, chosen or by default; dev is refused in a cloud configuration", () => {
  assert.equal(identityProvider({ profile: "cloud", providers: { identity: "twingate" } }), twingate);
  assert.equal(identityProvider({ profile: "cloud" }), twingate);
  assert.equal(identityProvider({ profile: "local", providers: { identity: "dev" } }), dev);
  assert.equal(identityProvider({ profile: "local" }), dev);
  assert.throws(() => identityProvider({ profile: "cloud", providers: { identity: "dev" } } as Json), {
    message: 'providers.identity: "dev" is not an identity provider of the cloud profile',
  });
  assert.throws(() => identityProvider({ profile: "local", providers: { identity: "twingate" } } as Json), {
    message: 'providers.identity: "twingate" is not an identity provider of the local profile',
  });
});

test("an unknown or misspelt provider name, or an unknown profile, fails closed: nothing falls back to a default", () => {
  for (const name of [
    "",
    "Twingate",
    "TWINGATE",
    "oidc-proxy",
    "oidc-fixture",
    "standin",
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
    null,
    0,
    {},
  ]) {
    for (const profile of ["cloud", "local"]) {
      assert.throws(
        () => identityProvider({ profile, providers: { identity: name } } as Json),
        /^Error: providers\.identity: .* is not an identity provider of the (cloud|local) profile$/,
        `${profile} ${String(name)}`,
      );
    }
  }
  for (const profile of ["staging", "", "__proto__", "toString"]) {
    assert.throws(() => identityProvider({ profile, providers: { identity: "twingate" } } as Json), /is not a profile/, profile);
  }
});

test("a misplaced provider is refused: dev put into the cloud table, or a provider under another provider's name, still throws", () => {
  const misplaced = { cloud: { twingate, dev }, local: { dev } };
  assert.throws(() => chooseIdentityProvider(misplaced, { profile: "cloud", providers: { identity: "dev" } } as Json), {
    message: 'providers.identity: "dev" is not an identity provider of the cloud profile',
  });
  assert.equal(chooseIdentityProvider(misplaced, { profile: "cloud", providers: { identity: "twingate" } }), twingate);
  const renamed = { cloud: { twingate: dev }, local: { dev } };
  assert.throws(
    () => chooseIdentityProvider(renamed, { profile: "cloud", providers: { identity: "twingate" } }),
    /is not an identity provider of the cloud profile/,
  );
  assert.throws(() => chooseIdentityProvider(renamed, { profile: "cloud" }), /is not an identity provider of the cloud profile/);
  const disguised = { cloud: { twingate: { ...dev, name: "twingate" } }, local: { dev } };
  assert.throws(() => chooseIdentityProvider(disguised, { profile: "cloud" }), /is not an identity provider of the cloud profile/);
});

test("manifest/schema.json names no provider's service account ID, and takes every ID the twingate provider takes", () => {
  const text = readFileSync(here("../../manifest/schema.json"), "utf8");
  const { pattern, maxLength } = JSON.parse(text).$defs.serviceAccountId;
  assert.ok(!text.includes("U2VydmljZUFjY291bnQ"), "the schema holds the prefix of a Twingate service account ID");
  for (const n of ["1", "12", "123", "00000000-1111-4222-8333-444444444444"]) {
    const id = Buffer.from(`ServiceAccount:${n}`).toString("base64");
    assert.match(id, TWINGATE_SERVICE_ACCOUNT_ID);
    assert.match(id, new RegExp(pattern, "u"));
    assert.ok(id.length <= maxLength);
  }
  assert.equal(dev.serviceAccountId, TWINGATE_SERVICE_ACCOUNT_ID);
});

test("every provider module imports only node: modules, generator/objects.ts, generator/records.ts and its own folder (invariant 3)", () => {
  const dir = here(".");
  const modules = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("testdata/"),
  );
  assert.ok(modules.includes("index.ts") && modules.includes("twingate.ts") && modules.includes("dev.ts"));
  for (const file of modules) {
    const text = readFileSync(join(dir, file), "utf8");
    for (const [, specifier] of text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      const allowed =
        specifier.startsWith("node:") ||
        /^\.\/[a-z-]+\.ts$/.test(specifier) ||
        [
          "../../generator/objects.ts",
          "../../generator/records.ts",
          "../../../generator/objects.ts",
          "../../../generator/records.ts",
          "../types.ts",
          "../index.ts",
          "../twingate.ts",
        ].includes(specifier);
      assert.ok(allowed, `${file} imports ${specifier}`);
    }
  }
});

test("every provider's gateway peers pass the check the render runs; an empty list or empty labels never do", () => {
  const today = loadConfig({ path: here("../../generator/platform.json") });
  const local = loadConfig({ path: here("../../examples/config/local.json") });
  const acme = loadConfig({ path: here("../../examples/config/acme.json") });
  for (const [provider, config] of [
    [twingate, today],
    [twingate, acme],
    [dev, local],
    [oidcFixture, oidcFixtureConfig(today)],
  ] as const) {
    assert.deepEqual(gatewayPeerProblems(provider.gatewayPeers(config)), [], provider.name);
  }
  assert.equal(gatewayPeerProblems([]).length, 1);
  assert.equal(gatewayPeerProblems([{ namespace: "x", podLabels: {} }]).length, 1);
});

test("The gateway peers are copied before they are checked, so what renders is what was checked", () => {
  let reads = 0;
  const peer = {
    get namespace() {
      reads += 1;
      return reads === 1 ? "twingate-gateway" : "every namespace";
    },
    podLabels: { "app.kubernetes.io/name": "gateway" },
  };
  const provider = { ...twingate, gatewayPeers: () => [peer] } as IdentityProvider;
  const peers = checkedGatewayPeers(provider, loadConfig({ path: here("../../generator/platform.json") }));
  assert.equal(peers[0].namespace, "twingate-gateway");
  assert.equal(peers[0].namespace, "twingate-gateway");
  assert.equal(reads, 1);
});
