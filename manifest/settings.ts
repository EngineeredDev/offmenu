// The installation values the manifest validator, checks and gate read, taken from the platform
// configuration and, from its identity provider
// (providers/identity/). node: imports only, like the rest of the exported checks.
import { loadConfig } from "../config/load.ts";
import type { ConfigOptions, PlatformConfig } from "../config/load.ts";
import { PROVIDER_CHOICES, SECRETS_TIER1 } from "../generator/records.ts";
import { adminGroupProblems, identityProvider } from "../providers/identity/index.ts";
import type { IdentityProvider } from "../providers/identity/index.ts";

/**
 * What the validator needs: `domain` and `manifests.ownerEmailDomain`, and the identity provider's
 * service account ID shape and reserved groups. The schema (manifest/schema.json, a static file) names
 * no provider's ID, so `serviceAccountId` is required: without it nothing would check the ID's form.
 */
export interface ManifestRules {
  domain: string;
  ownerEmailDomain: string;
  /** The provider's service account ID; null refuses access.serviceAccounts. */
  serviceAccountId: RegExp | null;
  /** Group names the provider reserves. */
  reservedGroups?: readonly string[];
  /**
   * False when the secrets provider holds no tier 1 app (`none`), so `tier: 1` is refused. Left out:
   * the schema decides. Only the validator and the gate set it (validatorSettings); every other caller keeps its own,
   * earlier tier refusal.
   */
  tier1?: boolean;
}

/** What the checks and the gate need: the rules, and `manifests.branch` and `manifests.repository`. */
export interface ManifestSettings extends ManifestRules {
  branch: string;
  repository: string;
}

export function settingsFrom(
  config: Pick<PlatformConfig, "domain" | "manifests" | "profile"> & Partial<Pick<PlatformConfig, "providers" | "admins">>,
  provider: IdentityProvider = identityProvider(config),
): ManifestSettings {
  // Every validator, check and deploy passes here, so a configuration that makes a service account or
  // a reserved group an admin of the portal's security pages stops before anything is built from it.
  const adminProblems = adminGroupProblems(config, provider);
  if (adminProblems.length) throw new Error(adminProblems.join("\n"));
  return {
    domain: config.domain,
    ownerEmailDomain: config.manifests.ownerEmailDomain,
    branch: config.manifests.branch,
    repository: config.manifests.repository,
    serviceAccountId: provider.serviceAccountId,
    reservedGroups: provider.reservedGroups,
  };
}

/**
 * settingsFrom plus the installation's tier rule (`tier1`): the settings of the validator
 * (`offmenu validate`, manifest/validate.ts) and the gate (manifest/checks.ts, manifest/gate.ts), which refuse `tier: 1`
 * when the secrets provider is `none`. Deploy, preview, status, publish,
 * log, doctor, new, install and the generator keep settingsFrom, so each answers a tier 1 app as it did before.
 */
export function validatorSettings(
  config: Pick<PlatformConfig, "domain" | "manifests" | "profile"> & Partial<Pick<PlatformConfig, "providers" | "admins">>,
  provider: IdentityProvider = identityProvider(config),
): ManifestSettings {
  return { ...settingsFrom(config, provider), tier1: SECRETS_TIER1[config.providers?.secrets ?? PROVIDER_CHOICES.secrets[config.profile][0]] };
}

/** The settings of the configuration `loadConfig` finds (a path, $OFFMENU_CONFIG, or today's file). */
export function loadSettings(options: ConfigOptions = {}): ManifestSettings {
  return settingsFrom(loadConfig(options));
}

/** The validator's and the gate's settings (validatorSettings) of the configuration `loadConfig` finds. */
export function loadValidatorSettings(options: ConfigOptions = {}): ManifestSettings {
  return validatorSettings(loadConfig(options));
}
