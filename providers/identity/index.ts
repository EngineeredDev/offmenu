// The only way to get an identity provider.
// The table is keyed first by profile: the cloud table holds `twingate` only and the
// local table `dev` only, so no code path returns the stand-in for a cloud configuration (invariant 7,
// layer 2). A second guard refuses a provider whose `profiles` lack the profile, so moving `dev` into
// the cloud table by mistake still throws. An unknown name throws; nothing falls back.
import { PROVIDER_CHOICES, YAML_NOT_TEXT } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { dev } from "./dev.ts";
import { twingate } from "./twingate.ts";
import type { GatewayPeer, IdentityProvider, Profile } from "./types.ts";

export type ProviderTable = Readonly<Record<Profile, Readonly<Record<string, IdentityProvider>>>>;

export const BY_PROFILE: ProviderTable = Object.freeze({
  cloud: Object.freeze({ twingate }),
  local: Object.freeze({ dev }),
});

/** What identityProvider reads: the profile, and `providers.identity` (absent: the profile's default, as the loader fills it in). */
export type IdentityChoice = Pick<PlatformConfig, "profile"> & { providers?: Partial<Pick<PlatformConfig["providers"], "identity">> };

/** The provider `config` chooses from `table`, or a one-line error naming providers.identity. */
export function chooseIdentityProvider(table: ProviderTable, config: IdentityChoice): IdentityProvider {
  const byProfile: Readonly<Record<string, IdentityProvider>> | undefined = Object.hasOwn(table, config.profile) ? table[config.profile] : undefined;
  if (!byProfile) throw new Error(`profile: ${JSON.stringify(config.profile)} is not a profile`);
  const name: unknown = config.providers?.identity === undefined ? PROVIDER_CHOICES.identity[config.profile][0] : config.providers.identity;
  const provider = typeof name === "string" && Object.hasOwn(byProfile, name) ? byProfile[name] : undefined;
  if (!provider || provider.name !== name || !provider.profiles.includes(config.profile))
    throw new Error(`providers.identity: ${JSON.stringify(name)} is not an identity provider of the ${config.profile} profile`);
  return provider;
}

export function identityProvider(config: IdentityChoice): IdentityProvider {
  return chooseIdentityProvider(BY_PROFILE, config);
}

/** Every provider of every table, once: the kinds of one are refused in another's output (generate.ts checkInvariants). */
export function identityProviders(table: ProviderTable = BY_PROFILE): IdentityProvider[] {
  return [...new Set(Object.values(table).flatMap((byProfile) => Object.values(byProfile)))];
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const LABEL_NAME = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const LABEL_PREFIX = /^(?=.{1,253}$)[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$/;

/**
 * Why a list of gateway peers cannot be Envoy's proxy ingress rule, one line each, or none. An empty
 * list would render `from:` with nothing under it, which lets every source in; empty labels select
 * every pod of the namespace; a namespace, label key or value goes into YAML unquoted, so each must be
 * a valid Kubernetes name that YAML reads as text.
 */
export function gatewayPeerProblems(peers: readonly GatewayPeer[]): string[] {
  if (!Array.isArray(peers) || !peers.length) return ["no gateway peer: an empty list would let every source reach Envoy's proxy port"];
  const problems: string[] = [];
  peers.forEach((peer, i) => {
    const at = `gatewayPeers[${i}]`;
    if (typeof peer?.namespace !== "string" || !DNS_LABEL.test(peer.namespace) || YAML_NOT_TEXT.test(peer.namespace))
      problems.push(`${at}.namespace: must be a namespace name (a DNS label YAML reads as text), got ${JSON.stringify(peer?.namespace)}`);
    const labels = peer?.podLabels && typeof peer.podLabels === "object" ? Object.entries(peer.podLabels) : [];
    if (!labels.length) problems.push(`${at}.podLabels: must name at least one label: none would select every pod of the namespace`);
    for (const [key, value] of labels) {
      const slash = key.lastIndexOf("/");
      const [prefix, name] = slash === -1 ? [null, key] : [key.slice(0, slash), key.slice(slash + 1)];
      if (!LABEL_NAME.test(name) || (prefix !== null && !LABEL_PREFIX.test(prefix)) || YAML_NOT_TEXT.test(key))
        problems.push(`${at}.podLabels: ${JSON.stringify(key)} is not a Kubernetes label key`);
      if (typeof value !== "string" || !LABEL_NAME.test(value) || YAML_NOT_TEXT.test(value))
        problems.push(`${at}.podLabels.${key}: must be a non-empty Kubernetes label value YAML reads as text, got ${JSON.stringify(value)}`);
    }
  });
  return problems;
}

/**
 * Why `admins.groups` may not hold a name, one line each, or none: a name the provider
 * reserves, and a name of the shape of the provider's service account ID, so a service account is never an admin
 * by configuration. Taken from the provider as manifest/validate.ts takes them for `access.groups`.
 */
export function adminGroupProblems(config: Pick<PlatformConfig, "admins">, provider: IdentityProvider): string[] {
  const problems: string[] = [];
  (config.admins?.groups ?? []).forEach((group, index) => {
    const key = `admins.groups[${index}]`;
    if (provider.reservedGroups.includes(group)) problems.push(`${key}: ${group} is a group the identity provider reserves`);
    else if (provider.serviceAccountId?.test(group)) problems.push(`${key}: is a service account ID of the identity provider, not a group`);
  });
  return problems;
}

/** The provider's gateway peers, copied as plain data and then checked (so what renders is what was checked), or an error naming the provider and every problem. */
export function checkedGatewayPeers(provider: IdentityProvider, config: PlatformConfig): GatewayPeer[] {
  const returned: unknown = provider.gatewayPeers(config);
  const peers = (returned === undefined ? returned : JSON.parse(JSON.stringify(returned))) as GatewayPeer[];
  const problems = gatewayPeerProblems(peers);
  if (problems.length) throw new Error(problems.map((problem) => `identity provider ${provider.name}: ${problem}`).join("\n"));
  return peers;
}

export type { AccessInput, AccessOutput, ClaimMap, GatewayPeer, IdentityProvider, Profile } from "./types.ts";
