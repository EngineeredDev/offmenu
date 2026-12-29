// The `dev` identity provider:
// the stand-in gateway of the local profile (platform/local/identity), which signs
// Twingate's token layout with a key of its own so Envoy's objects are the cloud ones. It has no
// configuration of its own: its issuer, audience and key set are the constants LOCAL
// (generator/records.ts, which the loader needs without this module), pinned by LOCAL_PINNED.
// Invariant 7: it is in the local table of index.ts only, and its `profiles` say so a second time.
import { LOCAL } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { TWINGATE_CLAIMS, TWINGATE_SERVICE_ACCOUNT_ID } from "./twingate.ts";
import type { AccessOutput, IdentityProvider } from "./types.ts";

/** The stand-in's pods (platform/local/identity/deployment.yaml), the only source of Envoy's proxy port in the local profile. */
export const STANDIN = { namespace: "offmenu-identity", podLabels: { "app.kubernetes.io/name": "standin" } } as const;

/** Every jwt key the stand-in decides, and forwardedProto: the local profile serves plain HTTP. */
function jwtProblems(jwt: PlatformConfig["jwt"], config: PlatformConfig): string[] {
  const problems: string[] = [];
  for (const key of ["issuer", "audience", "jwksUri"] as const) {
    if (jwt[key] !== LOCAL[key]) problems.push(`jwt.${key}: must be ${JSON.stringify(LOCAL[key])} with the dev identity provider (the stand-in's)`);
  }
  if (config.forwardedProto !== "http") problems.push('forwardedProto: must be "http" with the dev identity provider (the local profile serves plain HTTP)');
  return problems;
}

const none = (): AccessOutput => ({ perApp: new Map(), platform: [], notes: new Map(), summary: {} });

export const dev: IdentityProvider = Object.freeze<IdentityProvider>({
  name: "dev",
  label: "stand-in",
  profiles: Object.freeze(["local"] as const),
  // The stand-in signs Twingate's layout, so the local profile tests the same SecurityPolicies.
  claims: TWINGATE_CLAIMS,
  forwardedProto: "http",
  jwtProblems,
  gatewayPeers: () => [{ namespace: STANDIN.namespace, podLabels: { ...STANDIN.podLabels } }],
  accessKinds: Object.freeze({}),
  accessObjects: none,
  checkAccessObject: (_entry, _config, fail) => fail("the stand-in has no access objects"),
  // Twingate's pattern, so the local profile takes the same manifests; the stand-in signs no service
  // account token, so such an app answers 403 locally.
  serviceAccountId: TWINGATE_SERVICE_ACCOUNT_ID,
  reservedGroups: Object.freeze([]),
  platformNamespaces: () => [STANDIN.namespace],
});
