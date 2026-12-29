// The pod side of the storage interface:
// what the generator asks a storage provider for when a pod reads or writes storage
// itself (Litestream, the static fetcher, the platform reader, the secrets fetcher). Types only.
// providers/storage/pod/index.ts is the only way to get a provider.
import type { EnvVar, KubeObject, Volume, VolumeMount } from "../../../generator/objects.ts";
import type { PlatformConfig } from "../../../generator/records.ts";

/** The ServiceAccounts whose pods reach storage. Each has its own grant (gcs) or role (s3). */
export type PodAccount = "litestream" | "fetcher" | "platform-reader" | "secrets";

/** What a pod that signs in to storage is given: one projected volume, its mount, pod annotations and environment. */
export interface PodCredential {
  volume: Volume;
  mount: VolumeMount;
  /** Pod template annotations (gcs: the credential file); none for s3. */
  annotations: Record<string, string>;
  /** The environment of the platform containers that sign in (s3: the role and the token file); none for gcs. */
  env: EnvVar[];
}

export interface StoragePodProvider {
  readonly name: "gcs" | "s3";
  /** The name of the projected credential volume, the one projected volume the admission policy admits. */
  readonly credentialVolume: string;
  /** Problems with the configuration for this provider, one line each, naming the key. */
  configProblems(config: PlatformConfig): string[];
  /** Litestream's replica URL of one app. */
  replicaUrl(app: string, config: PlatformConfig): string;
  /** The whole environment of an app's Litestream containers. */
  litestreamEnv(config: PlatformConfig, app: string): EnvVar[];
  /** The static fetcher's arguments (platform/static-base/offmenu-fetch). */
  fetchArgs(app: string, config: PlatformConfig): string[];
  /** The static fetcher's whole environment; empty means the container states none. */
  fetchEnv(config: PlatformConfig, app: string): EnvVar[];
  /** The credential of a pod that runs as `account`; null when pods sign in with nothing (the local profile). Throws for an account the provider cannot serve. */
  podCredential(config: PlatformConfig, account: PodAccount, app: string): PodCredential | null;
  /** The NetworkPolicy that opens a storage pod's way to the store, or null when the baseline already allows it. */
  egressPolicy(namespace: string, config: PlatformConfig): KubeObject | null;
}
