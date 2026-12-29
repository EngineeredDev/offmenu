// The only way to get a registry provider.
// The table is keyed first by profile: Artifact Registry needs Google Cloud, so the local table has only `oci`. An
// unknown name throws, nothing falls back, and the provider's configuration rules run before it is returned.
import { PROVIDER_CHOICES } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { artifactRegistry } from "./artifact-registry.ts";
import { oci } from "./oci.ts";
import type { RegistryProvider } from "./types.ts";

const BY_PROFILE = {
  cloud: { "artifact-registry": artifactRegistry, oci },
  local: { oci },
} as const satisfies Record<PlatformConfig["profile"], Record<string, RegistryProvider>>;

/** Every registry provider, by name. */
export const REGISTRY_PROVIDERS: Readonly<Record<string, RegistryProvider>> = Object.freeze({ "artifact-registry": artifactRegistry, oci });

/** What registryProvider reads: absent `providers.registry` and `registryAuth` are the profile's defaults (a raw file, in tests). */
export type RegistryChoice = Omit<PlatformConfig, "providers" | "registryAuth"> & {
  providers?: Partial<PlatformConfig["providers"]>;
  registryAuth?: PlatformConfig["registryAuth"];
};

/** The provider `config` chooses, or a one-line error per problem, each naming its key. */
export function registryProvider(config: RegistryChoice): RegistryProvider {
  const name: unknown = config.providers?.registry === undefined ? PROVIDER_CHOICES.registry[config.profile]?.[0] : config.providers.registry;
  const table: Record<string, RegistryProvider> = BY_PROFILE[config.profile] ?? {};
  const provider = typeof name === "string" && Object.hasOwn(table, name) ? table[name] : undefined;
  if (!provider || provider.name !== name)
    throw new Error(`providers.registry: ${JSON.stringify(name)} is not a registry provider of the ${config.profile} profile`);
  const problems = provider.configProblems(withRegistryDefaults(config));
  if (problems.length) throw new Error(problems.join("\n"));
  return provider;
}

/** `config` with providers.registry and registryAuth filled in as the loader fills them. */
export function withRegistryDefaults(config: RegistryChoice): PlatformConfig {
  const registry = config.providers?.registry ?? PROVIDER_CHOICES.registry[config.profile][0];
  const registryAuth = config.registryAuth ?? (registry === "artifact-registry" ? "gcloud" : config.profile === "local" ? "none" : "docker");
  return { ...config, providers: { ...config.providers, registry }, registryAuth } as PlatformConfig;
}

export { APP_NAME, DIGEST, RegistryError } from "./types.ts";
export type { RegistryCredential, RegistryProvider, RegistrySession, RegistryTools, Tool, ToolOptions, ToolResult } from "./types.ts";
