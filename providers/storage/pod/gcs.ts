// The pod side of the `gcs` storage provider:
// exactly what generator/generate.ts wrote before the provider boundary, so the output for today's
// configuration is byte-identical.
//
// Google credentials without a key and without the
// metadata server. A projected token of the pod's ServiceAccount (audience: the cluster's workload pool)
// and an `external_account` credential file, both in the projected volume `gcp`, mounted only in the
// platform's containers. The credential file comes from a pod annotation through the downward API, so no
// ConfigMap kind is needed. The local profile has none of it: its storage emulator takes no credentials.
import { annotationKey } from "../../../generator/objects.ts";
import type { EnvVar, Volume } from "../../../generator/objects.ts";
import type { PlatformConfig } from "../../../generator/records.ts";
import { storageEgressPolicy } from "./local-egress.ts";
import type { StoragePodProvider } from "./types.ts";

export const GCS_POD = { volume: "gcp", mount: "/var/run/offmenu/gcp", tokenSeconds: 3600 } as const;

/** gs://<bucket>/<app>/app.db: the app's managed folder `<app>/` in the backup bucket. */
export const gcsReplicaUrl = (name: string, config: Pick<PlatformConfig, "sqlite">): string => `gs://${config.sqlite.backupBucket}/${name}/app.db`;

/** The STS audience for this cluster's workload pool. */
export const stsAudience = (config: Pick<PlatformConfig, "sqlite">): string =>
  `identitynamespace:${config.sqlite.workloadPool}:${config.sqlite.workloadIdentityProvider}`;

/** The external_account credential file, as the exact annotation text (keys sorted, compact). */
export function gcpCredentials(config: Pick<PlatformConfig, "sqlite">): string {
  return JSON.stringify({
    audience: stsAudience(config),
    credential_source: { file: `${GCS_POD.mount}/token` },
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    type: "external_account",
  });
}

/**
 * Whether pods get a Google identity (the projected `gcp` volume, the credential
 * annotation, GOOGLE_APPLICATION_CREDENTIALS). Never in the local profile: its storage emulator needs
 * no credentials, and the ServiceAccounts stay so the admission rules about who runs as what hold.
 */
export const hasGoogleIdentity = (config: Pick<PlatformConfig, "profile">): boolean => config.profile === "cloud";

/**
 * In the no-credentials mode (platform.json
 * `storage.credentials: "none"`, the local profile only) the host and port of `storage.endpoint`, which
 * Google's client library reads from STORAGE_EMULATOR_HOST (Litestream, Flux's source-controller); else null.
 */
export const storageEmulatorHost = (config: Pick<PlatformConfig, "storage">): string | null =>
  config.storage.credentials === "none" ? new URL(config.storage.endpoint).host : null;

/** The Litestream containers' whole environment: the emulator's host locally, the credential file in the cloud. */
export const gcsLitestreamEnv = (config: Pick<PlatformConfig, "storage" | "profile">): EnvVar[] => {
  const host = storageEmulatorHost(config);
  if (host) return [{ name: "STORAGE_EMULATOR_HOST", value: host }];
  return hasGoogleIdentity(config) ? [{ name: "GOOGLE_APPLICATION_CREDENTIALS", value: `${GCS_POD.mount}/credentials.json` }] : [];
};

/** The fetch container's arguments: the static bucket and the app, and in the no-credentials mode the storage endpoint (offmenu-fetch's third argument). */
export const gcsFetchArgs = (name: string, config: Pick<PlatformConfig, "static" | "storage">): string[] => [
  config.static.bucket,
  name,
  ...(storageEmulatorHost(config) ? [config.storage.endpoint] : []),
];

/** The projected volume `gcp`: the ServiceAccount token and the credential file, nothing else. */
export function gcpVolume(config: Pick<PlatformConfig, "sqlite" | "annotationPrefix">): Volume {
  return {
    name: GCS_POD.volume,
    projected: {
      sources: [
        { serviceAccountToken: { audience: config.sqlite.workloadPool, expirationSeconds: GCS_POD.tokenSeconds, path: "token" } },
        {
          downwardAPI: {
            items: [{ path: "credentials.json", fieldRef: { fieldPath: `metadata.annotations['${annotationKey(config, "gcpCredentials")}']` } }],
          },
        },
      ],
    },
  };
}

export const gcs: StoragePodProvider = Object.freeze<StoragePodProvider>({
  name: "gcs",
  credentialVolume: GCS_POD.volume,
  // The loader holds the gcs rules (generator/records.ts: storage.endpoint pinned, credentials per profile).
  configProblems: () => [],
  replicaUrl: gcsReplicaUrl,
  litestreamEnv: (config) => gcsLitestreamEnv(config),
  fetchArgs: gcsFetchArgs,
  fetchEnv: () => [],
  // Every account signs in the same way; Terraform's grant decides what each may reach.
  podCredential: (config) =>
    hasGoogleIdentity(config)
      ? {
          volume: gcpVolume(config),
          mount: { name: GCS_POD.volume, mountPath: GCS_POD.mount, readOnly: true },
          annotations: { [annotationKey(config, "gcpCredentials")]: gcpCredentials(config) },
          env: [],
        }
      : null,
  egressPolicy: (namespace, config) => (config.profile === "local" ? storageEgressPolicy(namespace, config) : null),
});
