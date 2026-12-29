// Test-only: an identity provider shaped like the generic
// OIDC proxy sketch, to prove the interface is not Twingate's shape. Flat claims (email, sub, groups),
// one gateway peer in the cluster, no access kinds, the cloud profile only. It is never in the tables
// of providers/identity/index.ts, so identityProvider() can never return it; the tests reach the
// generator through generateWith and the render through renderWith, both test-only.
import { fileURLToPath } from "node:url";

import { cloudKeySetProblem } from "../../../generator/records.ts";
import type { PlatformConfig } from "../../../generator/records.ts";
import type { AccessOutput, IdentityProvider } from "../types.ts";

export const OIDC_FIXTURE_PEERS = [{ namespace: "oidc-proxy", podLabels: { "app.kubernetes.io/name": "oauth2-proxy" } }] as const;

/** The jwt values of the sketch, at a made-up identity provider. */
export const OIDC_FIXTURE_JWT = {
  issuer: "https://login.example.com",
  audience: "offmenu-client",
  jwksUri: "https://login.example.com/keys",
  provider: "oidc",
} as const;

/** A cloud configuration for the fixture: `base` with the sketch's jwt values. */
export const oidcFixtureConfig = <C extends Pick<PlatformConfig, "jwt">>(base: C): C => ({ ...base, jwt: { ...base.jwt, ...OIDC_FIXTURE_JWT } });

const none = (): AccessOutput => ({ perApp: new Map(), platform: [], notes: new Map(), summary: {} });

/**
 * The fixture's identity parts, beside it (a provider must supply every part a
 * template does not mark optional). It writes no Twingate object, so its [namespace] part refuses them outright.
 */
export const OIDC_FIXTURE_PARTS = fileURLToPath(new URL("./parts", import.meta.url));

export const oidcFixture: IdentityProvider = Object.freeze<IdentityProvider>({
  name: "oidc-fixture",
  label: "OIDC proxy",
  profiles: Object.freeze(["cloud"] as const),
  claims: Object.freeze({ username: "email", id: "sub", groups: "groups", serviceAccount: Object.freeze({ claim: "sub", valueType: "String" as const }) }),
  forwardedProto: "https",
  jwtProblems: (jwt, config) => {
    const problems: string[] = [];
    const keySet = cloudKeySetProblem(jwt.jwksUri);
    if (keySet) problems.push(`jwt.jwksUri: ${keySet}`);
    if (!/^https:\/\/[a-z0-9.-]+(\/|$)/.test(jwt.issuer)) problems.push("jwt.issuer: must be an https URL with the OIDC proxy");
    if (config.forwardedProto !== "https") problems.push('forwardedProto: must be "https" with the OIDC proxy');
    return problems;
  },
  gatewayPeers: () => OIDC_FIXTURE_PEERS.map((peer) => ({ namespace: peer.namespace, podLabels: { ...peer.podLabels } })),
  accessKinds: Object.freeze({}),
  accessObjects: none,
  checkAccessObject: (_entry, _config, fail) => fail("the OIDC proxy has no access objects"),
  serviceAccountId: /^U2VydmljZUFjY291bnQ6[A-Za-z0-9+/=]{4,52}$/,
  reservedGroups: Object.freeze([]),
  platformNamespaces: () => ["oidc-proxy"],
});
