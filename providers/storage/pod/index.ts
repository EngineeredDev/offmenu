// The only way to get a storage provider's pod side.
// Both providers serve both profiles. An unknown name throws, nothing falls back,
// and a provider's configuration rules run before it is returned, so the generator and the render never
// build pods from a configuration the provider refuses. `s3` is reached only by a configuration forced
// past the loader until step f adds it to PROVIDER_CHOICES.
import { PROVIDER_CHOICES } from "../../../generator/records.ts";
import type { PlatformConfig } from "../../../generator/records.ts";
import { gcs } from "./gcs.ts";
import type { StoragePodProvider } from "./types.ts";
import { s3 } from "./s3.ts";

export const STORAGE_PROVIDERS: Readonly<Record<string, StoragePodProvider>> = Object.freeze({ gcs, s3 });

/** What storageProvider reads: the profile, `providers.storage` (absent: the profile's default) and what the provider checks. */
export type StorageChoice = Omit<PlatformConfig, "providers"> & { providers?: Partial<Pick<PlatformConfig["providers"], "storage">> };

/** The provider `config` chooses, or a one-line error per problem, each naming its key. */
export function storageProvider(config: StorageChoice): StoragePodProvider {
  const name: unknown = config.providers?.storage === undefined ? PROVIDER_CHOICES.storage[config.profile]?.[0] : config.providers.storage;
  const provider = typeof name === "string" && Object.hasOwn(STORAGE_PROVIDERS, name) ? STORAGE_PROVIDERS[name] : undefined;
  if (!provider || provider.name !== name) throw new Error(`providers.storage: ${JSON.stringify(name)} is not a storage provider`);
  const problems = provider.configProblems(config as PlatformConfig);
  if (problems.length) throw new Error(problems.join("\n"));
  return provider;
}

export type { PodAccount, PodCredential, StoragePodProvider } from "./types.ts";
