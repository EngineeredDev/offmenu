// The `twingate` identity provider:
// the Twingate Gateway in the cluster ends the browser's TLS and sends Envoy the tenant's signed
// token in jwt.tokenHeader. Its access objects are the Twingate operator's TwingateResourceAccess (the
// wildcard grant per group) and, in operator mode, a TwingateResource and its grants per app. Its
// configuration is the `twingate` group and `operatorMode`. node: imports only (invariant 3).
import { PLATFORM_DIR, annotationKey, appMetadata, groupSlug, hostFor } from "../../generator/objects.ts";
import { cloudKeySetProblem, LOCAL, twingateGroup } from "../../generator/records.ts";
import type { InvariantEntry, KubeObject, ObjectMeta } from "../../generator/objects.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import type { AccessInput, AccessOutput, ClaimMap, IdentityProvider } from "./types.ts";

// The claim that names a Twingate service account (manifest access.serviceAccounts).
// A headless client's token carries no user: Twingate writes user.id and user.username as
// the service account KEY's ID (it changes with every key) and user.groups as [the account's name,
// the account's ID]. The
// account's ID is the only stable value that cannot be mistaken for a group: the name can equal a
// group name. One constant, so a change in the token's layout is one edit here.
export const SERVICE_ACCOUNT_CLAIM = { name: "user.groups", valueType: "StringArray" } as const;

/** Twingate's token layout. The stand-in (providers/identity/dev.ts) signs the same layout. */
export const TWINGATE_CLAIMS: ClaimMap = Object.freeze({
  username: "user.username",
  id: "user.id",
  groups: "user.groups",
  serviceAccount: Object.freeze({ claim: SERVICE_ACCOUNT_CLAIM.name, valueType: SERVICE_ACCOUNT_CLAIM.valueType }),
});

/**
 * A Twingate service account ID as the Admin Console and the API show it: base64 of
 * ServiceAccount:<uuid> or of ServiceAccount:<number>. Not a key's ID, which changes with every key.
 * The manifest validator applies it (manifest/settings.ts); manifest/schema.json names no provider's ID.
 */
export const TWINGATE_SERVICE_ACCOUNT_ID = /^U2VydmljZUFjY291bnQ6(?:[A-Za-z0-9+/]{4}){0,11}(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)$/;

export const TWINGATE_KINDS = { TwingateResource: "twingate.com/v1beta", TwingateResourceAccess: "twingate.com/v1beta" } as const;

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Generated Twingate objects share twingate.namespace with platform-owned ones (the Gateway and
// the wildcard resource of platform.json). These prefixes keep them apart: no app name can make a
// generated name equal a platform name (app names cannot start with "offmenu").
export const wildcardAccessName = (group: string): string => `wildcard-group-${groupSlug(group)}`;
export const appResourceName = (name: string): string => `app-${name}`;
export const appAccessName = (name: string, group: string): string => `app-${name}-group-${groupSlug(group, `${name}\n${group}`)}`;

/** The tenant's key set: https://<twingate.network>.<twingate.tenantHost>/api/v1/jwk/ec. */
export const tenantKeySet = (config: Pick<PlatformConfig, "twingate">): string =>
  `https://${twingateGroup(config, "the twingate identity provider").network}.${twingateGroup(config, "the twingate identity provider").tenantHost}/api/v1/jwk/ec`;

function twingateMetadata(name: string, config: PlatformConfig, labels: Record<string, string>, annotations: Record<string, string>): ObjectMeta {
  return {
    name,
    namespace: twingateGroup(config, "the twingate identity provider").namespace,
    labels: { "app.kubernetes.io/part-of": "offmenu", ...labels },
    annotations,
  };
}

function wildcardAccess(group: string, config: PlatformConfig): KubeObject {
  return {
    apiVersion: "twingate.com/v1beta",
    kind: "TwingateResourceAccess",
    metadata: twingateMetadata(wildcardAccessName(group), config, {}, { [annotationKey(config, "group")]: group }),
    spec: {
      resourceRef: structuredClone(twingateGroup(config, "the twingate identity provider").wildcardResourceRef),
      principalExternalRef: { type: "group", name: group },
    },
  };
}

function appTwingateResource(app: AccessInput, config: PlatformConfig): KubeObject {
  const { name } = app;
  return {
    apiVersion: "twingate.com/v1beta",
    kind: "TwingateResource",
    metadata: twingateMetadata(
      appResourceName(name),
      config,
      { "app.kubernetes.io/name": name },
      { ...appMetadata(app, config).annotations, [annotationKey(config, "app")]: name },
    ),
    spec: {
      type: "WebApp",
      name: `offmenu-${name}`,
      address: hostFor(name, config),
      // The operator's model defaults this to true, which the CRD rejects for WebApp.
      isBrowserShortcutEnabled: false,
      gatewayRef: structuredClone(twingateGroup(config, "the twingate identity provider").gatewayRef),
      downstream: structuredClone(twingateGroup(config, "the twingate identity provider").downstream),
      upstream: structuredClone(twingateGroup(config, "the twingate identity provider").upstream),
    },
  };
}

function appAccess(app: AccessInput, group: string, config: PlatformConfig): KubeObject {
  const { name } = app;
  return {
    apiVersion: "twingate.com/v1beta",
    kind: "TwingateResourceAccess",
    metadata: twingateMetadata(
      appAccessName(name, group),
      config,
      { "app.kubernetes.io/name": name },
      { [annotationKey(config, "app")]: name, [annotationKey(config, "group")]: group },
    ),
    spec: {
      resourceRef: { name: appResourceName(name), namespace: twingateGroup(config, "the twingate identity provider").namespace },
      principalExternalRef: { type: "group", name: group },
    },
  };
}

/**
 * One wildcard grant per group any web app names (archived ones too), in the platform folder. In
 * operator mode each web app with groups also gets its own TwingateResource and one grant
 * per group, archived or not. A preview is never an input: it stays on the wildcard resource.
 */
function accessObjects(apps: AccessInput[], config: PlatformConfig): AccessOutput {
  const perApp = new Map<string, KubeObject[]>();
  const notes = new Map<string, string[]>();
  const groups = new Set<string>();
  for (const app of apps) {
    for (const group of app.groups ?? []) groups.add(group);
    if (!config.operatorMode) continue;
    if (app.groups) {
      perApp.set(app.name, [appTwingateResource(app, config), ...[...app.groups].sort(byCodeUnit).map((group) => appAccess(app, group, config))]);
      if (!app.archived && app.users)
        notes.set(app.name, ["operator mode: users are checked by Envoy, but only the groups get the app's own Twingate resource"]);
    } else if (!app.archived) {
      notes.set(app.name, ["operator mode: no groups, so no own Twingate resource; stays on the wildcard resource"]);
    }
  }
  const wildcardGroups = [...groups].sort(byCodeUnit);
  return {
    perApp,
    platform: wildcardGroups.map((group) => wildcardAccess(group, config)),
    notes,
    summary: { operatorMode: config.operatorMode, wildcardGroups },
  };
}

function checkAccessObject(entry: InvariantEntry, config: PlatformConfig, fail: (message: string) => never): void {
  const { dir, object } = entry;
  const { kind, metadata } = object;
  const tg = twingateGroup(config, "the twingate identity provider").namespace;
  const isPlatform = dir === PLATFORM_DIR;
  if (metadata.namespace !== tg) fail(`Twingate objects live in ${tg} only`);
  const spec = object.spec!;
  for (const field of ["id", "remoteNetworkId", "securityPolicyId", "principalId", "groupRef", "alias"]) {
    if (field in spec) fail(`spec.${field} must never be set`);
  }
  if (kind === "TwingateResource") {
    if (isPlatform) fail("the platform folder never holds a TwingateResource");
    if (metadata.name !== appResourceName(dir)) fail("resource name");
    if (spec.address !== hostFor(dir, config)) fail(`address must be ${hostFor(dir, config)}`);
    if (JSON.stringify(spec.gatewayRef) !== JSON.stringify(twingateGroup(config, "the twingate identity provider").gatewayRef)) fail("gatewayRef");
    if (spec.type !== "WebApp" || spec.isBrowserShortcutEnabled !== false) fail("type");
  } else {
    const expected = isPlatform ? twingateGroup(config, "the twingate identity provider").wildcardResourceRef : { name: appResourceName(dir), namespace: tg };
    if (JSON.stringify(spec.resourceRef) !== JSON.stringify(expected)) fail("resourceRef");
    if (spec.principalExternalRef?.type !== "group") fail("principal must be a group by name");
    const prefix = isPlatform ? "wildcard-group-" : `app-${dir}-group-`;
    if (!metadata.name.startsWith(prefix)) fail(`name must start with ${prefix}`);
  }
}

/** Invariant 7 again, and the tenant's key set: the token is the tenant's, over https. */
function jwtProblems(jwt: PlatformConfig["jwt"], config: PlatformConfig): string[] {
  const problems: string[] = [];
  if (jwt.issuer === LOCAL.issuer)
    problems.push(`jwt.issuer: must not be ${JSON.stringify(LOCAL.issuer)} with the twingate identity provider: it is the local stand-in's issuer`);
  const keySet = cloudKeySetProblem(jwt.jwksUri);
  if (keySet) problems.push(`jwt.jwksUri: ${keySet}`);
  else if (jwt.jwksUri !== tenantKeySet(config))
    problems.push(
      `jwt.jwksUri: must be ${JSON.stringify(tenantKeySet(config))} with the twingate identity provider (the tenant's key set: twingate.network, twingate.tenantHost)`,
    );
  if (config.forwardedProto !== "https")
    problems.push('forwardedProto: must be "https" with the twingate identity provider (the Twingate Gateway serves the browser over TLS)');
  return problems;
}

export const twingate: IdentityProvider = Object.freeze<IdentityProvider>({
  name: "twingate",
  label: "Twingate",
  profiles: Object.freeze(["cloud"] as const),
  claims: TWINGATE_CLAIMS,
  forwardedProto: "https",
  jwtProblems,
  gatewayPeers: (config: PlatformConfig) => [
    {
      namespace: twingateGroup(config, "the twingate identity provider").namespace,
      podLabels: { "app.kubernetes.io/name": "gateway", "app.kubernetes.io/instance": twingateGroup(config, "the twingate identity provider").gatewayRef.name },
    },
  ],
  accessKinds: Object.freeze({ ...TWINGATE_KINDS }),
  accessObjects,
  checkAccessObject,
  serviceAccountId: TWINGATE_SERVICE_ACCOUNT_ID,
  // Twingate's built-in group; a manifest uses access.everyone instead (row C14).
  reservedGroups: Object.freeze(["Everyone"]),
  platformNamespaces: (config: PlatformConfig) => ["twingate", "twingate-connector", twingateGroup(config, "the twingate identity provider").namespace],
});
