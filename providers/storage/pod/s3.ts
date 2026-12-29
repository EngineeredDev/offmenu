// The pod side of the `s3` storage provider.
//
// Cloud profile: a pod signs in with a web-identity token only. The projected volume `aws` holds one token of
// the pod's ServiceAccount, for the audience s3.webIdentityAudience, valid an hour at most. The platform's
// containers that use it (Litestream, the static fetcher) get the role <s3.roleArnPrefix><app>-<account>, the
// token file and the STS endpoint in their environment, and exchange the token themselves
// (AssumeRoleWithWebIdentity). No static key ever goes into an app namespace.
//
// Local profile: the fetcher reads unsigned. Litestream v0.5.18 cannot send an unsigned request, so its two
// containers sign with local.litestreamKey, a random pair `offmenu up` makes for each installation. The server
// lets that pair read and write every app's database backups, and nothing else.
import { AWS_AUDIENCE, litestreamKeyOf, s3AudienceOf, s3ConfigProblems } from "../../../generator/records.ts";
import type { EnvVar, Volume } from "../../../generator/objects.ts";
import type { PlatformConfig, S3Settings } from "../../../generator/records.ts";
import { storageEgressPolicy } from "./local-egress.ts";
import type { PodAccount, PodCredential, StoragePodProvider } from "./types.ts";

export const S3_POD = { volume: "aws", mount: "/var/run/offmenu/aws", tokenSeconds: 3600, tokenPath: "token" } as const;

export { AWS_AUDIENCE };

/** The accounts that have an S3 role. The platform reader and the secrets fetcher read Google services only. */
export const S3_ACCOUNTS: readonly PodAccount[] = ["litestream", "fetcher"];

/** The local profile's Litestream environment: the installation's own key pair. */
export function localLitestreamEnv(config: PlatformConfig): EnvVar[] {
  const key = litestreamKeyOf(config);
  return [
    { name: "AWS_ACCESS_KEY_ID", value: key.accessKeyId },
    { name: "AWS_SECRET_ACCESS_KEY", value: key.secretAccessKey },
  ];
}

/** The environment names of a cloud pod's S3 credential, in order. */
export const S3_ENV_NAMES = ["AWS_REGION", "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ENDPOINT_URL_STS"] as const;

/**
 * The environment names no app container may hold with s3 (generator/generate.ts checkInvariants, and the admission
 * part providers/storage/parts/s3/admission-pod-credential, which holds this pattern's text exactly): a static key in
 * any of the names AWS's SDKs read (AWS_ACCESS_KEY_ID, AWS_ACCESS_KEY, AWS_SECRET_ACCESS_KEY, AWS_SECRET_KEY,
 * AWS_SESSION_TOKEN, AWS_SECURITY_TOKEN), the web-identity names, any service endpoint (AWS_ENDPOINT_URL*), and every
 * other way to point an SDK at a credential: a credentials or config file, a profile, the container credential
 * endpoint and its token. A prefix match, so AWS_ACCESS_KEY also covers AWS_ACCESS_KEY_ID. Region names
 * (AWS_REGION, AWS_DEFAULT_REGION) and the rest stay allowed: they carry no credential.
 */
export const S3_APP_ENV_REFUSED =
  "^AWS_(ACCESS_KEY|SECRET_ACCESS_KEY|SECRET_KEY|SESSION_TOKEN|SECURITY_TOKEN|ROLE_ARN|WEB_IDENTITY_TOKEN_FILE|ENDPOINT_URL|SHARED_CREDENTIALS_FILE|CONFIG_FILE|PROFILE|CONTAINER_CREDENTIALS_FULL_URI|CONTAINER_CREDENTIALS_RELATIVE_URI|CONTAINER_AUTHORIZATION_TOKEN)";

/** The `s3` group, or an error: s3Settings is called only after configProblems passed. */
function settings(config: PlatformConfig): S3Settings {
  if (!config.s3) throw new Error("s3: the group is required with providers.storage s3");
  return config.s3;
}

export const audienceOf = (s3: S3Settings): string => s3AudienceOf(s3);

/** Flux's Bucket provider: aws when pods use AWS's STS (the source controller's own web identity on EKS), else generic. */
export const usesAwsSts = (config: PlatformConfig): boolean => config.profile === "cloud" && audienceOf(settings(config)) === AWS_AUDIENCE;

/** The rules for the s3 group and the storage keys, one line each: generator/records.ts s3ConfigProblems, which the loader runs too. */
export { s3ConfigProblems };

/** s3://<bucket>/<app>/app.db with the endpoint, region and path style as Litestream v0.5.18 reads them from the URL. */
export function s3ReplicaUrl(name: string, config: PlatformConfig): string {
  const s3 = settings(config);
  return `s3://${config.sqlite.backupBucket}/${name}/app.db?endpoint=${config.storage.endpoint}&region=${s3.region}&forcePathStyle=${s3.pathStyle}`;
}

/** The role of one app's account: <roleArnPrefix><app>-<account>. */
export const roleArn = (config: PlatformConfig, app: string, account: PodAccount): string => `${settings(config).roleArnPrefix}${app}-${account}`;

/** The cloud credential of one app's account; null in the local profile. */
export function s3PodCredential(config: PlatformConfig, account: PodAccount, app: string): PodCredential | null {
  if (config.profile !== "cloud") return null;
  if (!S3_ACCOUNTS.includes(account))
    throw new Error(`storage s3: the ${account} ServiceAccount has no S3 role (only ${S3_ACCOUNTS.join(" and ")} sign in to S3)`);
  const s3 = settings(config);
  const volume: Volume = {
    name: S3_POD.volume,
    projected: { sources: [{ serviceAccountToken: { audience: audienceOf(s3), expirationSeconds: S3_POD.tokenSeconds, path: S3_POD.tokenPath } }] },
  };
  return {
    volume,
    mount: { name: S3_POD.volume, mountPath: S3_POD.mount, readOnly: true },
    annotations: {},
    env: [
      { name: "AWS_REGION", value: s3.region },
      { name: "AWS_ROLE_ARN", value: roleArn(config, app, account) },
      { name: "AWS_WEB_IDENTITY_TOKEN_FILE", value: `${S3_POD.mount}/${S3_POD.tokenPath}` },
      { name: "AWS_ENDPOINT_URL_STS", value: s3.stsEndpoint! },
    ],
  };
}

export const s3: StoragePodProvider = Object.freeze<StoragePodProvider>({
  name: "s3",
  credentialVolume: S3_POD.volume,
  configProblems: s3ConfigProblems,
  replicaUrl: s3ReplicaUrl,
  litestreamEnv: (config, app) => (config.profile === "cloud" ? s3PodCredential(config, "litestream", app)!.env : localLitestreamEnv(config)),
  // offmenu-fetch's fourth argument selects the S3 read path: s3 with path-style addresses, s3-vhost with the bucket in the host name.
  fetchArgs: (name, config) => [config.static.bucket, name, config.storage.endpoint, settings(config).pathStyle ? "s3" : "s3-vhost"],
  fetchEnv: (config, app) => (config.profile === "cloud" ? s3PodCredential(config, "fetcher", app)!.env : []),
  podCredential: s3PodCredential,
  egressPolicy: (namespace, config) => (config.profile === "local" ? storageEgressPolicy(namespace, config) : null),
});

/** The Secret in flux-system that holds the Bucket source's key on a server without AWS's STS (a person creates it; Flux never writes it). */
export const FLUX_S3_SECRET = "offmenu-manifests-s3";

/**
 * The Bucket source's provider and credential lines (platform/flux/sync.yaml, spec, two-space indent): `aws` with the
 * source controller's own web identity where pods use AWS's STS; `generic` with FLUX_S3_SECRET on another server;
 * `generic` with no secret, over plain HTTP, in the local profile.
 */
export function fluxSourceLines(config: PlatformConfig): string {
  const s3 = settings(config);
  const url = new URL(config.storage.endpoint);
  const lines =
    config.profile === "local"
      ? [
          "  # provider generic, no secretRef: the local profile's in-cluster S3 server takes unsigned requests, over",
          "  # plain HTTP inside the cluster (insecure).",
          "  provider: generic",
        ]
      : usesAwsSts(config)
        ? [
            "  # provider aws, no secretRef: source-controller uses its own web identity (on EKS, the IAM role of the",
            "  # ServiceAccount flux-system/source-controller, with read on this bucket). No key.",
            "  provider: aws",
          ]
        : [
            `  # provider generic: the key is in the Secret flux-system/${FLUX_S3_SECRET}, which a person creates and`,
            "  # Flux only reads. Never in an app namespace.",
            "  provider: generic",
            "  secretRef:",
            `    name: ${FLUX_S3_SECRET}`,
          ];
  return [...lines, `  endpoint: ${url.host}`, `  region: ${s3.region}`, ...(url.protocol === "http:" ? ["  insecure: true"] : [])].join("\n");
}
