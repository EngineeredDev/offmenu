// The only way to get a secrets provider.
// An unknown name throws, nothing falls back, and a provider's configuration rules run before it is returned, so
// the generator, the render and the CLI never act on a configuration the provider refuses.
import { PROVIDER_CHOICES, SECRETS_TIER1 } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { kubernetes } from "./kubernetes.ts";
import { none } from "./none.ts";
import { secretManager } from "./secret-manager.ts";
import type { SecretsProvider } from "./types.ts";

export const SECRETS_PROVIDERS: Readonly<Record<string, SecretsProvider>> = Object.freeze({ "secret-manager": secretManager, kubernetes, none });

/** What secretsProvider reads: the profile, `providers` (absent keys: the profile's defaults) and what the provider checks. */
export type SecretsChoice = Omit<PlatformConfig, "providers"> & {
  providers?: Partial<PlatformConfig["providers"]>;
};

/** The provider `config` chooses, or a one-line error per problem, each naming its key. */
export function secretsProvider(config: SecretsChoice): SecretsProvider {
  const name: unknown = config.providers?.secrets === undefined ? PROVIDER_CHOICES.secrets[config.profile]?.[0] : config.providers.secrets;
  const provider = typeof name === "string" && Object.hasOwn(SECRETS_PROVIDERS, name) ? SECRETS_PROVIDERS[name] : undefined;
  if (!provider || provider.name !== name || SECRETS_TIER1[provider.name] !== provider.tier1)
    throw new Error(`providers.secrets: ${JSON.stringify(name)} is not a secrets provider`);
  const storage = config.providers?.storage ?? PROVIDER_CHOICES.storage[config.profile]?.[0];
  const problems = provider.configProblems({
    ...config,
    providers: { ...config.providers, storage },
  } as PlatformConfig);
  if (problems.length) throw new Error(problems.join("\n"));
  return provider;
}

export { SECRETS_MOUNT, SECRET_NAME } from "./types.ts";
export type { PodCheck, SecretListing, SecretState, SecretsPodParts, SecretsProvider, SecretsTools, Tool, ToolOptions, ToolResult } from "./types.ts";
