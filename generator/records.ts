// Record checks: the platform configuration, releases, sleep records and
// archive records. Moved out of generate.ts (cleanup C5) so that a reader of records,
// such as the reaper report (reaper/sources.ts), does not carry the whole generator. Pure: no
// I/O. generate.ts imports and re-exports these checks; this module never imports generate.ts.
import { createHash } from "node:crypto";

// The SQLite volume of a `database: sqlite` app. Here, not in generate.ts, because an
// archive record names its claim (checkArchiveRecord); generate.ts imports it.
export const SQLITE = { mountPath: "/data", file: "/data/app.db", storage: "1Gi", claimName: "data" };

// ---------------------------------------------------------------------------------------------
// Platform configuration: a closed shape, checked on every call. The shape below lists every key
// and says which are stored and which are derived; config/load.ts is how a tool reads the file.

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const DOMAIN = /^([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// The host may carry a port, for a registry on a
// non-standard one (registryHostProblem checks the number).
const REGISTRY = /^[a-z0-9.-]+\.[a-z]{2,}(:[0-9]{1,5})?(\/[a-z0-9]+([._-][a-z0-9]+)*)+$/;
const DIGEST_REF = /^[a-z0-9.-]+\.[a-z]{2,}(:[0-9]{1,5})?(\/[a-z0-9]+([._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;
const DURATION = /^[1-9][0-9]{0,5}s$/;
const HEADER = /^[A-Za-z][A-Za-z0-9-]*$/;
export const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const BUCKET = /^offmenu-[a-z0-9-]{1,55}$/;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);
const CIDR = new RegExp(`^${OCTET}(\\.${OCTET}){3}/([0-9]|[12][0-9]|3[0-2])$`);
const BRANCH = /^(?!.*\.\.)[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?(\/[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?)*$/;
// A name that YAML 1.1 or 1.2 reads as something other than text when it stands unquoted: a number
// (decimal, hex, octal, binary, exponent, sexagesimal, .inf, .nan), a boolean, null, or a date. A branch
// name goes into workflow files unquoted, where `ref: 1.10` would check out the branch `1.1`.
export const YAML_NOT_TEXT =
  /^(?:[-+]?(?:\d[\d_]*(?:\.\d*)?(?:e[-+]?\d+)?|\.\d[\d_]*(?:e[-+]?\d+)?|\.(?:inf|nan)|0x[0-9a-f_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?::[0-5]?\d)+(?:\.\d*)?)|y|n|yes|no|true|false|on|off|null|~|\d{4}-\d\d?-\d\d?(?:[t ].*)?)$/i;
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const EMAIL = /^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?@([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const TWINGATE_NAME = /^[A-Za-z0-9]([A-Za-z0-9 ._-]{0,62}[A-Za-z0-9])?$/;
const LOCAL_PATH = /^~?(\/(?!\.\.?(\/|$))[A-Za-z0-9._-]+)+$/;

// ---------------------------------------------------------------------------------------------
// The local profile. The stand-in
// identity gateway's names, and the values a local configuration must hold. Invariant 7 of the
// The stand-in can never run outside the local profile, so its issuer and key set
// are refused in a cloud configuration, and a local configuration cannot name a real tenant,
// bucket, registry, cluster or state folder.

/** The header Envoy puts the verified username in: fixed (platformConfigProblems), because apps read it by this name. */
export const USER_HEADER = "X-User";

/** The Cloud Storage JSON API, the only storage endpoint the cloud profile allows. */
export const CLOUD_STORAGE_ENDPOINT = "https://storage.googleapis.com";

/** The stand-in gateway and the in-cluster S3 server, as the local profile names them. */
export const LOCAL = {
  issuer: "offmenu-local",
  audience: "offmenu-local",
  jwksUri: "http://standin.offmenu-identity.svc.cluster.local/jwks.json",
  storageEndpoint: "http://storage.offmenu-storage.svc.cluster.local:4443",
};

/**
 * Every value a local configuration must hold exactly, by key: the stand-in's token settings, the
 * in-cluster S3 server and its bucket names, and every key that names a cloud
 * (github.*, manifests.repository*, snapshots.*), fixed to values that name nothing real. The local
 * profile has no gcp or twingate group: no chosen provider reads them (PROVIDER_GROUPS).
 * `.localhost` never resolves to another machine (RFC 6761). The domain and the registry must end
 * in `.localhost` (localProblems).
 */
export const LOCAL_PINNED: Readonly<Record<string, unknown>> = {
  "jwt.issuer": LOCAL.issuer,
  "jwt.audience": LOCAL.audience,
  "jwt.jwksUri": LOCAL.jwksUri,
  "storage.endpoint": LOCAL.storageEndpoint,
  "storage.credentials": "none",
  forwardedProto: "http",
  operatorMode: false,
  "dnsForwarder.enabled": false,
  annotationPrefix: "offmenu.localhost/",
  "cluster.name": "offmenu-local",
  "cluster.context": "kind-offmenu-local",
  "cluster.stateDir": "~/.local/state/offmenu-local",
  "cluster.apiServerPort": 6443,
  "s3.region": "us-east-1",
  "s3.bucketSuffix": "offmenu-local",
  "s3.pathStyle": true,
  "github.workloadIdentityPool": "offmenu-none",
  "github.deployBranch": "main",
  "manifests.repository": "local/none",
  "manifests.repositoryId": "1",
  "snapshots.driver": "none",
  "snapshots.archiveClass": "none",
  "snapshots.backupClass": "none",
};

/**
 * The provider of each interface, by
 * profile. A value a profile does not list is refused with one line naming the key.
 */
export const PROVIDER_CHOICES = {
  identity: { cloud: ["twingate"], local: ["dev"] },
  // S3 in both profiles, with the `s3` group (s3ConfigProblems). The local profile runs an S3 server
  // in its cluster and no Cloud Storage emulator any more.
  storage: { cloud: ["gcs", "s3"], local: ["s3"] },
  // The first name is each profile's default, so a file without the key keeps today's provider.
  // The local profile's default is kubernetes, so a laptop runs tier 1 apps.
  secrets: { cloud: ["secret-manager", "none"], local: ["kubernetes", "none"] },
  // Any OCI registry in either profile; Artifact
  // Registry only in the cloud profile (it needs Google Cloud). The local profile's registry container is `oci`.
  registry: { cloud: ["artifact-registry", "oci"], local: ["oci"] },
} as const satisfies Record<string, Record<"cloud" | "local", readonly string[]>>;

/**
 * How the laptop and the CI sign in to the registry, by
 * registry provider and profile; the first is the default. `gcloud`: a short-lived Google token (Artifact Registry).
 * `docker`: the person's own Docker credential for that one host (providers/registry/oci.ts). `none`: no sign-in, the
 * local registry container only.
 */
export const REGISTRY_AUTH: Readonly<Record<"artifact-registry" | "oci", Readonly<Record<"cloud" | "local", readonly ("gcloud" | "docker" | "none")[]>>>> =
  Object.freeze({
    "artifact-registry": { cloud: ["gcloud"], local: [] },
    oci: { cloud: ["docker"], local: ["none"] },
  });

/**
 * Every annotation and label the platform writes is `annotationPrefix` followed by one of these names
 * (generator/objects.ts annotationKey). The admission policy, the sleep controller and the maintenance commands read the
 * same keys; changing the prefix on a live installation is a migration.
 */
export const ANNOTATIONS = {
  owner: "owner",
  coOwner: "co-owner",
  group: "group",
  app: "app",
  gcpCredentials: "gcp-credentials",
  asleepSince: "asleep-since",
  wokenAt: "woken-at",
  tier: "tier",
  egressProxyConfig: "egress-proxy-config",
  backup: "backup",
  archive: "archive",
  maintenance: "maintenance",
  postgresFrom: "postgres-from",
  postgresTo: "postgres-to",
  previewOf: "preview-of",
  idleMinutes: "idle-minutes",
  // The mark platform/flux/migration/per-app/migrate.ts writes on the Flux
  // Kustomizations it suspends; never on an app object.
  fluxMove: "flux-move",
} as const;

/** The CSI driver of GKE's persistent disks, whose snapshot classes take the region and the labels (snapshots.classParameters). */
export const GKE_SNAPSHOT_DRIVER = "pd.csi.storage.gke.io";

/**
 * Whether each secrets provider holds tier 1 apps (providers/secrets/, whose `tier1` must match:
 * providers/secrets/index.ts refuses a provider that disagrees). Here so the validator and the gate read it without
 * loading a provider module (manifest/settings.ts).
 */
export const SECRETS_TIER1: Readonly<Record<(typeof PROVIDER_CHOICES)["secrets"]["cloud" | "local"][number], boolean>> = Object.freeze({
  "secret-manager": true,
  kubernetes: true,
  none: false,
});

/** Why the cloud profile refuses Kubernetes Secrets (after `providers.secrets: `). */
export const SECRETS_KUBERNETES_CLOUD =
  "\"kubernetes\" is refused in the cloud profile until Flux's cluster-wide Secret read is narrowed: Flux's controllers could read every value";
/** Why the local profile refuses Secret Manager (after `providers.secrets: `). */
export const SECRETS_MANAGER_LOCAL = '"secret-manager" needs Google Cloud, which the local profile has not: use "kubernetes" or "none"';

type ProviderInterface = keyof typeof PROVIDER_CHOICES;
type ProviderName<I extends ProviderInterface> = (typeof PROVIDER_CHOICES)[I]["cloud" | "local"][number];

/** generator/platform.json, as checkPlatformConfig admits it (CONFIG_SHAPE), with every derived and defaulted key present. */
export interface PlatformConfig {
  /** true only in the example this repository ships: every tool that reaches a cloud refuses it. */
  example?: boolean;
  profile: "cloud" | "local";
  providers: { [I in ProviderInterface]: ProviderName<I> };
  /** Who sees every app on the portal's security pages. Absent means no group: nobody is an admin. */
  admins?: { groups: string[] };
  domain: string;
  annotationPrefix: string;
  gatewayParentRef: { group: string; kind: string; name: string; namespace: string; sectionName: string };
  jwt: {
    provider: string;
    issuer: string;
    audience: string;
    tokenHeader: string;
    jwksUri: string;
    cacheDuration: string;
    failedRefetchDuration: string;
    userHeader: string;
  };
  registry: string;
  /** How the laptop and the CI sign in to the registry (REGISTRY_AUTH). */
  registryAuth: "gcloud" | "docker" | "none";
  /** One Flux Kustomization for every folder, or one per folder (defaulted: `single`). Read it with fluxLayout(). */
  flux: { layout: FluxLayout };
  staticBaseImage: string;
  staticBaseImageIsPlaceholder: boolean;
  /** Present exactly when the identity provider is `twingate` (PROVIDER_GROUPS). */
  twingate?: {
    namespace: string;
    gatewayRef: { name: string; namespace: string };
    wildcardResourceRef: { name: string; namespace: string };
    downstream: { port: number; tlsMode: string };
    upstream: { port: number; tlsMode: string };
    tenantHost: string;
    network: string;
    apiUrl: string;
    remoteNetwork: string;
    gatewayCertificateAuthority: string;
    platformGroup: string;
  };
  operatorMode: boolean;
  forwardedProto: "https" | "http";
  storage: { endpoint: string; credentials: "google" | "none" | "web-identity" };
  /** The `s3` group, present exactly with `providers.storage: s3`. */
  s3?: S3Settings;
  /** litestreamKey: the pair Litestream signs with on the in-cluster S3 server; `offmenu up` makes it for each installation. */
  local?: { port: number; registryPort: number; litestreamKey?: { accessKeyId: string; secretAccessKey: string } };
  dnsForwarder: DnsForwarderConfig;
  static: { bucket: string; image: string; imageIsPlaceholder: boolean };
  deployLog: { bucket: string };
  /** workloadPool and workloadIdentityProvider are the `gcp` group's derived keys, present when it is. */
  sqlite: { backupBucket: string; litestreamImage: string; workloadPool?: string; workloadIdentityProvider?: string };
  /** secretsProject is derived from the `gcp` group, present when it is. */
  tier1: { proxyImage: string; secretsProject?: string };
  /** Present exactly when a Google provider is chosen (gcs, secret-manager, artifact-registry; PROVIDER_GROUPS). */
  gcp?: {
    project: string;
    projectNumber: string;
    region: string;
    zone: string;
    labels: Record<string, string>;
    nodeServiceAccount: string;
    vpc: { network: string; subnet: string; router: string; nat: string };
    stateBucket: string;
  };
  cluster: {
    name: string;
    context: string;
    stateDir: string;
    kubeconfig: string;
    nodeRange: string;
    podRange: string;
    serviceRange: string;
    apiServer: string;
    apiServerPort: number;
    kubeDns: string;
  };
  manifests: {
    bucket: string;
    repository: string;
    repositoryId: string;
    branch: string;
    codeOwners: string[];
    ownerEmailDomain: string;
    githubUsers: { id: string; login: string; email: string }[];
  };
  accessLog: { bucket: string };
  github: { workloadIdentityPool: string; deployBranch: string };
  reaper: { realActionsFrom: string };
  snapshots: {
    driver: string;
    archiveClass: string;
    backupClass: string;
    /** The `parameters` of both snapshot classes (defaulted: GKE's region and labels for GKE's driver). */
    classParameters: Record<string, string>;
    /** The claim label the backup job selects (value), and the key of every backup snapshot's kind label. */
    backupLabel: { key: string; value: string };
  };
  /**
   * The cloud profile only (the local profile has no manifest repository), and optional there: present
   * once the installation's preview grants are applied. Absent, no preview runs and no exported file mentions previews.
   */
  previews?: { stepMinutes: number; stepCron: string };
}

export interface S3Settings {
  region: string;
  bucketSuffix: string;
  pathStyle: boolean;
  /** Cloud only: where pods exchange their web-identity token (AssumeRoleWithWebIdentity). */
  stsEndpoint?: string;
  /** Cloud only: each pod's role is <roleArnPrefix><app>-<account>. */
  roleArnPrefix?: string;
  /** Cloud only: the audience of the pods' projected token; sts.amazonaws.com when absent. */
  webIdentityAudience?: string;
}

export interface DnsForwarderConfig {
  enabled: boolean;
  namespace: string;
  clusterIP: string;
}

/** A list of values of one shape, without repeats. */
class ListOf {
  item: Shape;
  min: number;
  max: number;
  constructor(item: Shape, min: number, max: number) {
    this.item = item;
    this.min = min;
    this.max = max;
  }
}

/** An object whose keys the installation chooses. */
class MapOf {
  key: RegExp;
  value: Shape;
  min: number;
  max: number;
  constructor(key: RegExp, value: Shape, min: number, max: number) {
    this.key = key;
    this.value = value;
    this.min = min;
    this.max = max;
  }
}

/** A whole number from a fixed list. */
class NumberIn {
  values: readonly number[];
  constructor(values: readonly number[]) {
    this.values = values;
  }
}

/** A pattern for a string, a kind of value, a list, a map, a number from a list, or an object of exactly these fields. */
type Shape = RegExp | "boolean" | "port" | ListOf | MapOf | NumberIn | { [field: string]: Shape };

/**
 * The minutes between runs of the preview step in the
 * manifest repository. Each divides an hour or a day; 5 is GitHub's shortest schedule, 1440 a day.
 */
export const PREVIEW_STEP_MINUTES = [5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720, 1440] as const;

/** The schedule of the preview step: every m minutes below an hour, every h hours from 60 to 720, daily at 1440. */
export function previewStepCron(minutes: number): string {
  if (!(PREVIEW_STEP_MINUTES as readonly number[]).includes(minutes))
    throw new Error(`previews.stepMinutes ${minutes} is not one of ${PREVIEW_STEP_MINUTES.join(", ")}`);
  if (minutes < 60) return `*/${minutes} * * * *`;
  if (minutes < 1440) return `0 */${minutes / 60} * * *`;
  return "0 0 * * *";
}

/** The interval in words, for the pull request comment: "about 15 minutes", "about an hour", "about 2 hours", "about a day". */
export function previewStepWords(minutes: number): string {
  previewStepCron(minutes);
  if (minutes < 60) return `about ${minutes} minutes`;
  if (minutes === 60) return "about an hour";
  if (minutes < 1440) return `about ${minutes / 60} hours`;
  return "about a day";
}

const LITESTREAM_KEY_TEXT = /^[A-Za-z0-9-]{16,40}$/;

/** Stands in for local.litestreamKey until `offmenu up` makes the real pair. The S3 server is never given it (serverSignIn refuses). */
export const LITESTREAM_KEY_STAND_IN = "offmenu-local-unsigned";

const CONFIG_SHAPE: Shape = {
  example: "boolean",
  // "cloud" for a real installation, "local" for the laptop quickstart.
  // profileProblems below holds each profile's rules.
  profile: /^(cloud|local)$/,
  // One provider per interface (PROVIDER_CHOICES); a file may leave the group out (DEFAULTED).
  providers: Object.fromEntries(
    Object.entries(PROVIDER_CHOICES).map(([name, byProfile]) => [name, new RegExp(`^(${[...new Set(Object.values(byProfile).flat())].join("|")})$`)]),
  ),
  // Group names as the manifest schema checks them; a file may leave the group out (OPTIONAL_GROUPS).
  admins: { groups: new ListOf(TWINGATE_NAME, 0, 20) },
  domain: DOMAIN,
  // The prefix of every annotation the platform writes. Changing it on a
  // live installation is a migration.
  annotationPrefix: /^(?=.{4,254}$)([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/$/,
  gatewayParentRef: {
    group: /^gateway\.networking\.k8s\.io$/,
    kind: /^Gateway$/,
    name: DNS_LABEL,
    namespace: DNS_LABEL,
    sectionName: DNS_LABEL,
  },
  jwt: {
    provider: DNS_LABEL,
    issuer: /^[A-Za-z0-9._:/-]{1,200}$/,
    audience: /^[A-Za-z0-9._:/-]{1,200}$/,
    tokenHeader: HEADER,
    // https://, or exactly the local stand-in's key set, which only the local profile may name.
    jwksUri: /^(https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?\/[A-Za-z0-9._~/-]*|http:\/\/standin\.offmenu-identity\.svc\.cluster\.local\/jwks\.json)$/,
    cacheDuration: DURATION,
    failedRefetchDuration: DURATION,
    userHeader: HEADER,
  },
  registry: REGISTRY,
  // REGISTRY_AUTH; a file may leave it out (DEFAULTED).
  registryAuth: /^(gcloud|docker|none)$/,
  // How Flux applies the generated folders, one
  // Kustomization for all (`single`) or one per folder (`per-app`); a file may leave it out (DEFAULTED).
  flux: { layout: /^(single|per-app)$/ },
  staticBaseImage: DIGEST_REF,
  staticBaseImageIsPlaceholder: "boolean",
  twingate: {
    namespace: DNS_LABEL,
    gatewayRef: { name: DNS_LABEL, namespace: DNS_LABEL },
    wildcardResourceRef: { name: DNS_LABEL, namespace: DNS_LABEL },
    downstream: { port: "port", tlsMode: /^TLS13$/ },
    upstream: { port: "port", tlsMode: /^NONE$/ },
    tenantHost: DOMAIN,
    network: DNS_LABEL,
    apiUrl: /^https:\/\/[a-z0-9.-]+\/api\/graphql\/$/,
    // Also the Connector's Kubernetes name, <remoteNetwork>-1 (platform/twingate/connector.yaml): a DNS label.
    remoteNetwork: /^[a-z0-9]([-a-z0-9]{0,59}[a-z0-9])?$/,
    gatewayCertificateAuthority: TWINGATE_NAME,
    platformGroup: TWINGATE_NAME,
  },
  operatorMode: "boolean",
  // The scheme every route tells its app in X-Forwarded-Proto: https behind the Twingate
  // Gateway, http on the laptop.
  forwardedProto: /^(https|http)$/,
  // The Cloud Storage JSON API every storage reader and writer uses, and whether it needs Google
  // credentials ("none": no token exchange, no Authorization header; the local emulator).
  storage: {
    endpoint: /^https?:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/,
    credentials: /^(google|none|web-identity)$/,
  },
  // The S3 storage provider's group.
  // stsEndpoint, roleArnPrefix and webIdentityAudience are the cloud profile's
  // and may be left out (S3_OPTIONAL).
  s3: {
    region: /^[a-z0-9-]{2,32}$/,
    bucketSuffix: DNS_LABEL,
    pathStyle: "boolean",
    stsEndpoint: /^https?:\/\/[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$/,
    roleArnPrefix: /^arn:[a-z-]+:iam::[0-9]{12}:role\/offmenu-[A-Za-z0-9+=,.@_-]*$/,
    webIdentityAudience: /^[A-Za-z0-9._:/-]{1,200}$/,
  },
  // The laptop ports of the local profile, both on 127.0.0.1 only. The group exists only there.
  local: {
    port: "port",
    registryPort: "port",
    litestreamKey: { accessKeyId: LITESTREAM_KEY_TEXT, secretAccessKey: LITESTREAM_KEY_TEXT },
  },
  // The DNS forwarder (platform/egress). Off: the generator writes nothing for it.
  dnsForwarder: {
    enabled: "boolean",
    namespace: /^offmenu-[a-z0-9-]{1,40}$/,
    clusterIP: /^10\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){2}$/,
  },
  // Static apps (STATIC above). The image is a placeholder until it is pushed.
  static: {
    bucket: BUCKET,
    image: DIGEST_REF,
    imageIsPlaceholder: "boolean",
  },
  // The deploy log (infra/terraform/main/deploy-log.tf). Never reaches a cluster object.
  deployLog: {
    bucket: BUCKET,
  },
  sqlite: {
    backupBucket: BUCKET,
    litestreamImage: DIGEST_REF,
    workloadPool: /^[a-z][a-z0-9-]{4,28}[a-z0-9]\.svc\.id\.goog$/,
    workloadIdentityProvider: /^https:\/\/container\.googleapis\.com\/v1\/projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]+\/clusters\/[a-z0-9-]+$/,
  },
  // The forward proxy's image, the same Envoy that Envoy Gateway runs, pulled from
  // Docker Hub by digest like the cluster's other public images; the project of the app secrets.
  tier1: {
    proxyImage: /^docker\.io\/envoyproxy\/envoy:distroless-v[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$/,
    secretsProject: GCP_PROJECT,
  },
  gcp: {
    project: GCP_PROJECT,
    projectNumber: /^[1-9][0-9]{5,19}$/,
    region: /^[a-z]+-[a-z]+[0-9]{1,2}$/,
    zone: /^[a-z]+-[a-z]+[0-9]{1,2}-[a-z]$/,
    labels: new MapOf(/^[a-z][a-z0-9_-]{0,62}$/, /^[a-z0-9_-]{0,63}$/, 1, 64),
    nodeServiceAccount: /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
    vpc: { network: DNS_LABEL, subnet: DNS_LABEL, router: DNS_LABEL, nat: DNS_LABEL },
    stateBucket: BUCKET,
  },
  cluster: {
    name: /^[a-z][-a-z0-9]{1,37}[a-z0-9]$/,
    context: /^[A-Za-z0-9]([A-Za-z0-9._@:/-]{0,251}[A-Za-z0-9])?$/,
    stateDir: LOCAL_PATH,
    kubeconfig: LOCAL_PATH,
    nodeRange: CIDR,
    podRange: CIDR,
    serviceRange: CIDR,
    apiServer: IPV4,
    apiServerPort: "port",
    kubeDns: IPV4,
  },
  manifests: {
    bucket: BUCKET,
    repository: /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/,
    repositoryId: /^[1-9][0-9]{0,19}$/,
    branch: BRANCH,
    codeOwners: new ListOf(GITHUB_LOGIN, 1, 20),
    ownerEmailDomain: DOMAIN,
    githubUsers: new ListOf({ id: /^[1-9][0-9]{0,14}$/, login: GITHUB_LOGIN, email: EMAIL }, 1, 100),
  },
  accessLog: {
    bucket: BUCKET,
  },
  github: {
    workloadIdentityPool: /^[a-z0-9][a-z0-9-]{2,30}[a-z0-9]$/,
    deployBranch: BRANCH,
  },
  reaper: {
    realActionsFrom: ISO_UTC,
  },
  snapshots: {
    driver: /^[a-z0-9]([-a-z0-9.]{0,61}[a-z0-9])?$/,
    archiveClass: DNS_LABEL,
    backupClass: DNS_LABEL,
    // Both defaulted. The keys of a class's parameters
    // are label-safe names (an optional DNS prefix and a slash); each value is one line of printable text, which the
    // class templates write as YAML text (platform/render.ts render.snapshotParameters).
    classParameters: new MapOf(/^([a-z0-9]([-a-z0-9.]{0,61}[a-z0-9])?\/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/, /^[\x20-\x7e]{0,256}$/, 0, 16),
    backupLabel: {
      // A label key under annotationPrefix (backupLabelProblems); a label value.
      key: /^(?=.{1,317}$)([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/[a-z0-9]([-a-z0-9_.]{0,61}[a-z0-9])?$/,
      value: /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/,
    },
  },
  // The preview step's interval (PREVIEW_STEP_MINUTES), and its schedule, derived. Cloud profile only.
  previews: {
    stepMinutes: new NumberIn(PREVIEW_STEP_MINUTES),
    stepCron: /^(\*\/[0-9]{1,2}|0) (\*|\*\/[0-9]{1,2}|0) \* \* \*$/,
  },
};

/**
 * Derived keys: each follows from stored keys by a fixed rule, so a configuration may leave it out
 * (the loader fills it in) and may not state a different value. `from` names the stored keys.
 */
// The bucket names' last part, from the chosen storage provider's group:
// gcp.project with gcs, s3.bucketSuffix with s3. Undefined while that group is missing, which
// providerProblems reports; the bucket keys are then left out.
const BUCKETS_FROM = (c: PlatformConfig) => ((c.providers?.storage ?? PROVIDER_CHOICES.storage[c.profile][0]) === "s3" ? "s3.bucketSuffix" : "gcp.project");
export function bucketSuffixOf(c: Pick<PlatformConfig, "profile" | "gcp" | "s3"> & { providers?: Partial<PlatformConfig["providers"]> }): string | undefined {
  const storage = c.providers?.storage ?? PROVIDER_CHOICES.storage[c.profile][0];
  return storage === "s3" ? c.s3?.bucketSuffix : c.gcp?.project;
}
const hasSuffix = (c: PlatformConfig) => bucketSuffixOf(c) !== undefined;
const hasGcp = (c: PlatformConfig) => c.gcp !== undefined;
const gcpOf = (c: PlatformConfig) => c.gcp!;

const DERIVED: Record<
  string,
  { from: string | ((config: PlatformConfig) => string); rule: (config: PlatformConfig) => string; when?: (config: PlatformConfig) => boolean }
> = {
  "twingate.apiUrl": {
    from: "twingate.network, twingate.tenantHost",
    rule: (c) => `https://${c.twingate!.network}.${c.twingate!.tenantHost}/api/graphql/`,
    when: (c) => c.twingate !== undefined,
  },
  "static.bucket": { from: BUCKETS_FROM, rule: (c) => `offmenu-static-${bucketSuffixOf(c)}`, when: hasSuffix },
  "deployLog.bucket": { from: BUCKETS_FROM, rule: (c) => `offmenu-deploy-log-${bucketSuffixOf(c)}`, when: hasSuffix },
  "sqlite.backupBucket": { from: BUCKETS_FROM, rule: (c) => `offmenu-sqlite-backups-${bucketSuffixOf(c)}`, when: hasSuffix },
  "sqlite.workloadPool": { from: "gcp.project", rule: (c) => `${gcpOf(c).project}.svc.id.goog`, when: hasGcp },
  "sqlite.workloadIdentityProvider": {
    from: "gcp.project, gcp.zone, cluster.name",
    rule: (c) => `https://container.googleapis.com/v1/projects/${gcpOf(c).project}/locations/${gcpOf(c).zone}/clusters/${c.cluster.name}`,
    when: hasGcp,
  },
  "tier1.secretsProject": { from: "gcp.project", rule: (c) => gcpOf(c).project, when: hasGcp },
  "gcp.stateBucket": { from: "gcp.project", rule: (c) => `offmenu-tfstate-${gcpOf(c).project}`, when: hasGcp },
  "cluster.kubeconfig": { from: "cluster.stateDir", rule: (c) => `${c.cluster.stateDir}/kubeconfig` },
  "manifests.bucket": { from: BUCKETS_FROM, rule: (c) => `offmenu-manifests-${bucketSuffixOf(c)}`, when: hasSuffix },
  "accessLog.bucket": { from: BUCKETS_FROM, rule: (c) => `offmenu-access-log-${bucketSuffixOf(c)}`, when: hasSuffix },
  // Only where the group exists (the cloud profile).
  "previews.stepCron": { from: "previews.stepMinutes", rule: (c) => previewStepCron(c.previews!.stepMinutes), when: (c) => c.previews !== undefined },
};

export const DERIVED_KEYS: readonly string[] = Object.keys(DERIVED);

/**
 * Defaulted keys. A file (and a caller of generate()) may leave one out, and the
 * loader fills in the default; a file may state another value the shape and the profile rules allow.
 */
const DEFAULTED: Record<string, { rule: (config: PlatformConfig) => unknown }> = {
  "providers.identity": { rule: (c) => PROVIDER_CHOICES.identity[c.profile][0] },
  "providers.storage": { rule: (c) => PROVIDER_CHOICES.storage[c.profile][0] },
  "providers.secrets": { rule: (c) => PROVIDER_CHOICES.secrets[c.profile][0] },
  "providers.registry": { rule: (c) => PROVIDER_CHOICES.registry[c.profile][0] },
  // Filled after `providers`, which they read.
  registryAuth: { rule: (c) => (c.providers.registry === "artifact-registry" ? "gcloud" : c.profile === "local" ? "none" : "docker") },
  // GKE's driver takes the region and the labels, as the class templates wrote them before. Any other driver gets none
  "snapshots.classParameters": {
    rule: (c) => (c.gcp && c.snapshots.driver === GKE_SNAPSHOT_DRIVER ? { "storage-locations": c.gcp.region, labels: gcpLabelText(c.gcp.labels) } : {}),
  },
  "snapshots.backupLabel": { rule: (c) => backupLabelOf({ annotationPrefix: c.annotationPrefix, snapshots: {} }) },
  // Today's one Kustomization in both profiles; examples/config/local.json states per-app.
  "flux.layout": { rule: () => "single" },
};

/** local.litestreamKey, or the stand-in pair before `offmenu up` has made one. */
export const litestreamKeyOf = (config: Pick<PlatformConfig, "local">): { accessKeyId: string; secretAccessKey: string } =>
  config.local?.litestreamKey ?? { accessKeyId: LITESTREAM_KEY_STAND_IN, secretAccessKey: LITESTREAM_KEY_STAND_IN };

/** The two Flux layouts. */
export type FluxLayout = "single" | "per-app";

/** flux.layout, or its default `single` when a configuration in the complete form leaves it out. */
export const fluxLayout = (config: { flux?: { layout?: FluxLayout } }): FluxLayout => config.flux?.layout ?? "single";

/**
 * snapshots.backupLabel, or its default `<annotationPrefix>backup` = `daily` when a configuration in the complete form
 * leaves it out (a defaulted key counts as its default there, as for `providers`).
 */
export function backupLabelOf(config: { annotationPrefix: string; snapshots: { backupLabel?: { key: string; value: string } } }): {
  key: string;
  value: string;
} {
  return config.snapshots.backupLabel ?? { key: `${config.annotationPrefix}backup`, value: "daily" };
}

/** Compute Engine's label syntax, `key=value,…`, for the `labels` parameter of GKE's snapshot classes. */
export const gcpLabelText = (labels: Record<string, string>): string =>
  Object.entries(labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");

export const DEFAULTED_KEYS: readonly string[] = Object.keys(DEFAULTED);

const at = (path: string, key: string) => (path && key ? `${path}.${key}` : path || key);

// Groups that only one profile has: absent from the shape's point of view, required or refused by profileProblems.
// PROFILE_GROUPS: the local profile's, required there. CLOUD_GROUPS: optional in the cloud profile and
// refused in the local one. `previews` present means "this installation's preview grants are applied" (Terraform's
// previews.tf): the manifest repository then runs the preview step, and `offmenu deploy --preview` may run.
const PROFILE_GROUPS = ["local"];
const CLOUD_GROUPS = ["previews"];
// A group either profile may leave out. Left out, it stays out of the loaded configuration, which is
// what the portal's security pages read: no group means no admin. `example` marks the shipped example only.
const OPTIONAL_GROUPS = ["admins", "example", "local.litestreamKey"];
// The provider groups. Each is required when a chosen provider reads it and refused when none does
// (PROVIDER_GROUPS), so the shape lets a file leave each out. The `s3` group's cloud-only keys may be left out
// (s3ConfigProblems requires them in the cloud profile).
const PROVIDER_GROUP_KEYS = ["gcp", "twingate", "s3", "s3.stsEndpoint", "s3.roleArnPrefix", "s3.webIdentityAudience"];
// The `gcp` group's derived keys outside the group: present when it is (the complete form requires them then).
const GCP_DERIVED_OUTSIDE = ["sqlite.workloadPool", "sqlite.workloadIdentityProvider", "tier1.secretsProject"];

/** `base`, and every group of the shape whose fields are all in it. */
const optionalWith = (base: readonly string[]): ReadonlySet<string> => {
  const keys = new Set(base);
  const visit = (shape: Shape, key: string): boolean => {
    if (keys.has(key)) return true;
    if (shape instanceof RegExp || typeof shape === "string" || shape instanceof ListOf || shape instanceof MapOf || shape instanceof NumberIn) return false;
    const all = Object.entries(shape)
      .map(([name, sub]) => visit(sub, at(key, name)))
      .every(Boolean);
    if (all && key) keys.add(key);
    return all;
  };
  visit(CONFIG_SHAPE, "");
  return keys;
};

// What a file may leave out: the derived and defaulted keys, a group that holds nothing else (deployLog, accessLog,
// providers), PROFILE_GROUPS, CLOUD_GROUPS and OPTIONAL_GROUPS.
const OPTIONAL_IN_FILE = optionalWith([...DERIVED_KEYS, ...DEFAULTED_KEYS, ...PROFILE_GROUPS, ...CLOUD_GROUPS, ...OPTIONAL_GROUPS, ...PROVIDER_GROUP_KEYS]);
// What the complete form (generate()) may leave out: the defaulted keys, which count as their defaults, PROFILE_GROUPS, CLOUD_GROUPS and OPTIONAL_GROUPS.
const OPTIONAL_IN_COMPLETE = optionalWith([
  ...DEFAULTED_KEYS,
  ...PROFILE_GROUPS,
  ...CLOUD_GROUPS,
  ...OPTIONAL_GROUPS,
  ...PROVIDER_GROUP_KEYS,
  ...GCP_DERIVED_OUTSIDE,
]);

interface ShapeCheck {
  root: string;
  optional: ReadonlySet<string>;
  problems: string[];
}

function checkShape(shape: Shape, value: unknown, key: string, check: ShapeCheck): void {
  const path = at(check.root, key);
  const fail = (message: string) => check.problems.push(path ? `${path}: ${message}` : message);
  if (shape instanceof RegExp) {
    if (typeof value !== "string" || !shape.test(value)) fail(`must match ${shape} (got ${JSON.stringify(value)})`);
    return;
  }
  if (shape === "boolean") {
    if (typeof value !== "boolean") fail("must be true or false");
    return;
  }
  if (shape === "port") {
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 65535) fail("must be a port");
    return;
  }
  if (shape instanceof NumberIn) {
    if (!Number.isInteger(value) || !shape.values.includes(value as number)) fail(`must be one of ${shape.values.join(", ")} (got ${JSON.stringify(value)})`);
    return;
  }
  if (shape instanceof ListOf) {
    if (!Array.isArray(value) || value.length < shape.min || value.length > shape.max) {
      fail(`must be a list of ${shape.min} to ${shape.max} values`);
      return;
    }
    if (new Set(value).size !== value.length) fail("must not repeat a value");
    value.forEach((item, index) => checkShape(shape.item, item, `${key}[${index}]`, check));
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("must be an object");
    return;
  }
  if (shape instanceof MapOf) {
    const entries = Object.entries(value);
    if (entries.length < shape.min || entries.length > shape.max) fail(`must have ${shape.min} to ${shape.max} entries`);
    for (const [name, item] of entries) {
      if (shape.key.test(name)) checkShape(shape.value, item, at(key, name), check);
      else check.problems.push(`${at(path, name)}: is not an allowed key (keys must match ${shape.key})`);
    }
    return;
  }
  for (const name of Object.keys(value)) {
    if (!Object.hasOwn(shape, name)) check.problems.push(`${at(path, name)}: is not an allowed field`);
  }
  for (const [name, sub] of Object.entries(shape)) {
    if (Object.hasOwn(value, name)) checkShape(sub, (value as Record<string, unknown>)[name], at(key, name), check);
    else if (!check.optional.has(at(key, name))) check.problems.push(`${at(path, name)}: is required`);
  }
}

/**
 * The URL of `host` (an app's `<app>.<domain>`, or the domain itself): `https://<host><path>` in the cloud
 * profile, `http://<host>[:<local.port>]<path>` in the local profile (no `:80`). The one helper that every
 * printed or stored app URL goes through: the deploy output, `offmenu status`, the portal index and the
 * portal's check of it.
 */
export function siteUrl(config: Pick<PlatformConfig, "profile" | "local">, host: string, path = "/"): string {
  if (config.profile !== "local") return `https://${host}${path}`;
  const port = config.local?.port ?? 80;
  return `http://${host}${port === 80 ? "" : `:${port}`}${path}`;
}

const getKey = (config: unknown, key: string): unknown => key.split(".").reduce<any>((value, name) => value?.[name], config);

/** A copy of a configuration that passed the file form, with every derived and defaulted key it leaves out filled in. */
export function withDefaults(config: unknown): PlatformConfig {
  const full = structuredClone(config) as PlatformConfig;
  const rules: [string, { rule: (config: PlatformConfig) => unknown; when?: (config: PlatformConfig) => boolean }][] = [
    ...Object.entries(DERIVED),
    ...Object.entries(DEFAULTED),
  ];
  for (const [key, { rule, when }] of rules) {
    if (getKey(full, key) !== undefined || (when && !when(full))) continue;
    const names = key.split(".");
    const last = names.pop()!;
    (names.reduce<any>((value, name) => (value[name] ??= {}), full) as Record<string, unknown>)[last] = rule(full);
  }
  return full;
}

const ipNumber = (ip: string) => ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
const rangeOf = (cidr: string) => {
  const [ip, bits] = cidr.split("/");
  const size = 2 ** (32 - Number(bits));
  return { first: ipNumber(ip), size };
};
const inRange = (ip: string, cidr: string) => {
  const { first, size } = rangeOf(cidr);
  return ipNumber(ip) >= first && ipNumber(ip) < first + size;
};
const overlap = (a: string, b: string) => {
  const x = rangeOf(a);
  const y = rangeOf(b);
  return x.first < y.first + y.size && y.first < x.first + x.size;
};

/**
 * Every problem with `config`, one line each: `<key>: <what is wrong>`, the key prefixed with
 * `root` when one is given. "file" lets derived keys be left out (config/load.ts fills them in);
 * "complete" requires them, as generate() does.
 */
export function platformConfigProblems(config: unknown, form: "file" | "complete", root = ""): string[] {
  const check: ShapeCheck = { root, optional: form === "file" ? OPTIONAL_IN_FILE : OPTIONAL_IN_COMPLETE, problems: [] };
  checkShape(CONFIG_SHAPE, config, "", check);
  if (check.problems.length) return check.problems;
  const c = withDefaults(config);
  const problem = (key: string, message: string) => check.problems.push(`${at(root, key)}: ${message}`);
  // The manifest schema refuses the Everyone group for an access group (groupName); here it would make every visitor an admin.
  // So would the group that holds the wildcard grant: every platform user is in it. The identity provider's own refusals
  // (its reserved groups and service account IDs) are `adminGroupProblems` in providers/identity/index.ts.
  (c.admins?.groups ?? []).forEach((group, index) => {
    if (group === "Everyone") problem(`admins.groups[${index}]`, "must not be Everyone: that would make every visitor an admin");
    else if (group === c.twingate?.platformGroup)
      problem(`admins.groups[${index}]`, "must not be twingate.platformGroup: every platform user is in it, so every one would be an admin");
  });
  if (c.twingate && c.twingate.wildcardResourceRef.namespace !== c.twingate.namespace) {
    problem("twingate.wildcardResourceRef.namespace", "must equal twingate.namespace");
  }
  if (!c.staticBaseImage.startsWith(`${c.registry}/`)) {
    problem("staticBaseImage", "must be in the registry");
  }
  // The all-zero digest is the placeholder; it can never be marked real.
  if (!c.staticBaseImageIsPlaceholder && /@sha256:0{64}$/.test(c.staticBaseImage)) {
    problem("staticBaseImage", "the all-zero placeholder digest needs staticBaseImageIsPlaceholder: true");
  }
  if (!c.static.image.startsWith(`${c.registry}/static-base@sha256:`)) {
    problem("static.image", "must be <registry>/static-base@sha256:<64 hex>");
  }
  if (!c.static.imageIsPlaceholder && /@sha256:0{64}$/.test(c.static.image)) {
    problem("static.image", "the all-zero placeholder digest needs imageIsPlaceholder: true");
  }
  // The Litestream image is mirrored into the registry at the reserved path `litestream` (a
  // reserved app name), so nodes pull from one registry and no app can own that path.
  if (!c.sqlite.litestreamImage.startsWith(`${c.registry}/litestream@sha256:`)) {
    problem("sqlite.litestreamImage", "must be <registry>/litestream@sha256:<64 hex>");
  }
  if (c.gcp) {
    const project = (c.sqlite.workloadPool ?? "").replace(/\.svc\.id\.goog$/, "");
    if (!(c.sqlite.workloadIdentityProvider ?? "").includes(`/projects/${project}/`)) {
      problem("sqlite.workloadIdentityProvider", "must be a cluster of the workload pool's project");
    }
    // The secrets' IAM grants name the workload pool's principals, which only that project's secrets accept.
    if (c.tier1.secretsProject !== project) {
      problem("tier1.secretsProject", "must be the workload pool's project");
    }
  }
  for (const [key, { from, rule, when }] of Object.entries(DERIVED)) {
    if (when && !when(c)) {
      // A key of an absent group's rule may not be stated at all (the gcp group's keys outside it).
      // When a chosen provider needs the group, its own missing line says it all.
      if (GCP_DERIVED_OUTSIDE.includes(key) && getKey(config, key) !== undefined && !PROVIDER_GROUPS.gcp(c))
        problem(key, "is derived from the gcp group, which this configuration has not");
      continue;
    }
    if (form === "complete" && getKey(config, key) === undefined) problem(key, "is required");
    else if (getKey(c, key) !== rule(c)) problem(key, `must be ${JSON.stringify(rule(c))} (derived from ${typeof from === "string" ? from : from(c)})`);
  }
  for (const key of ["manifests.branch", "github.deployBranch"]) {
    const name = getKey(c, key) as string;
    if (YAML_NOT_TEXT.test(name))
      problem(key, `must not be a name YAML reads as a number, a boolean or null (got ${JSON.stringify(name)}): workflow files hold it unquoted`);
  }
  c.manifests.githubUsers.forEach((user, index) => {
    const key = `manifests.githubUsers[${index}]`;
    if (!user.email.endsWith(`@${c.manifests.ownerEmailDomain}`)) problem(`${key}.email`, "must end in @<manifests.ownerEmailDomain>");
    const earlier = c.manifests.githubUsers.slice(0, index);
    if (earlier.some((other) => other.id === user.id)) problem(`${key}.id`, "must not repeat a GitHub user ID");
    if (earlier.some((other) => other.login.toLowerCase() === user.login.toLowerCase())) problem(`${key}.login`, "must not repeat a login");
  });
  const from = Date.parse(c.reaper.realActionsFrom);
  // Date.parse reads 2027-02-30 as March 2: the time must come back as written.
  if (Number.isNaN(from) || new Date(from).toISOString().slice(0, 19) !== c.reaper.realActionsFrom.slice(0, 19))
    problem("reaper.realActionsFrom", `must be a real time (got ${JSON.stringify(c.reaper.realActionsFrom)})`);
  if (c.gcp && !c.gcp.zone.startsWith(`${c.gcp.region}-`)) problem("gcp.zone", "must be a zone of gcp.region");
  for (const key of ["nodeRange", "podRange", "serviceRange"] as const) {
    const { first, size } = rangeOf(c.cluster[key]);
    if (first % size) problem(`cluster.${key}`, "must be a network address (no host bits set)");
  }
  for (const [a, b] of [
    ["nodeRange", "podRange"],
    ["nodeRange", "serviceRange"],
    ["podRange", "serviceRange"],
  ] as const) {
    if (overlap(c.cluster[a], c.cluster[b])) problem(`cluster.${b}`, `must not overlap cluster.${a}`);
  }
  if (!inRange(c.cluster.kubeDns, c.cluster.serviceRange)) problem("cluster.kubeDns", "must be in cluster.serviceRange");
  if (!inRange(c.dnsForwarder.clusterIP, c.cluster.serviceRange)) problem("dnsForwarder.clusterIP", "must be in cluster.serviceRange");
  // The plan validator (infra/scripts/validate-plan.ts) requires every resource name to start with the product prefix.
  for (const key of ["github.workloadIdentityPool", ...(c.gcp ? ["gcp.nodeServiceAccount"] : [])]) {
    if (!(getKey(c, key) as string).startsWith("offmenu-")) problem(key, 'must start with "offmenu-" (the plan validator requires it of every resource name)');
  }
  // platform/egress, the admission policy and platform/services/lookups.sh name the forwarder's namespace as a literal.
  if (c.dnsForwarder.namespace !== "offmenu-dns") problem("dnsForwarder.namespace", 'must be "offmenu-dns" (platform/egress and the admission policy name it)');
  // Twingate's built-in group; manifests refuse it too (use access.everyone).
  if (c.twingate?.platformGroup === "Everyone") problem("twingate.platformGroup", "must not be Everyone");
  // The header is the platform's contract, not a choice. The portal, the app
  // templates, the skill and every app read the visitor's username from X-User, and the Gateway removes a client's
  // copy of exactly that header; another name would leave a client's X-User in place while the apps still trust it.
  if (c.jwt.userHeader !== USER_HEADER)
    problem(
      "jwt.userHeader",
      `must be ${JSON.stringify(USER_HEADER)}: the portal, the app templates and every app read the visitor's username from it, and the Gateway removes a client's copy of exactly that header`,
    );
  providerProblems(c, problem, (line) => check.problems.push(root ? `${root}.${line}` : line));
  registryProblems(c, problem);
  snapshotProblems(c, problem);
  if (c.profile === "local") localProblems(c, problem);
  else cloudProblems(c, problem);
  return check.problems;
}

/** The host name of a registry or image reference, without its port. */
const hostOf = (reference: string) => reference.split("/")[0].replace(/:[0-9]+$/, "");
const canonical = (value: unknown) =>
  JSON.stringify(value, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));

/**
 * Last labels that name no public DNS zone: names inside a cluster (`svc`, `cluster`, `local`, the
 * namespace `default`), on this machine (`localhost`, `localdomain`), on a private network (`internal`,
 * `lan`, `home`, `corp`, `intranet`, `private`, `arpa` for home.arpa and reverse zones), and RFC 6761's
 * `invalid` and `test`. `example` is left out: it never resolves on the internet either, and the made-up
 * configuration (examples/config/acme.json) uses it.
 */
const NOT_PUBLIC_TLD = new Set([
  "local",
  "localhost",
  "localdomain",
  "internal",
  "svc",
  "cluster",
  "default",
  "invalid",
  "test",
  "lan",
  "home",
  "corp",
  "intranet",
  "private",
  "arpa",
]);

/**
 * Why a key set URI cannot serve a cloud installation, or null. It must be https:// on port 443 with a
 * host that is a public DNS name: one trailing dot is ignored; at least two labels, none empty; the
 * last label two or more letters and not in NOT_PUBLIC_TLD, so no IP address in any form (dotted,
 * shortened, octal or hex: WHATWG URL reads a host whose last label is a number as IPv4), no single
 * label, no `<service>.<namespace>` with a hyphen or digit in the namespace. The shape already refuses
 * user info and IPv6 literals. Not decidable by syntax: a public wildcard DNS service such as nip.io,
 * which answers any address it is asked for.
 */
export function cloudKeySetProblem(uri: string): string | null {
  const match = /^https:\/\/([^/:]+)(?::([0-9]+))?(?:\/|$)/.exec(uri);
  if (!match) return "must be https:// in the cloud profile";
  const [, raw, port] = match;
  if (port !== undefined && port !== "443") return `must use port 443 in the cloud profile (got ${port})`;
  const host = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  const labels = host.split(".");
  const last = labels[labels.length - 1];
  let parsed = host;
  try {
    parsed = new URL(`https://${host}/`).hostname;
  } catch {
    parsed = "";
  }
  if (labels.length < 2 || labels.some((label) => !label) || !/^[a-z]{2,63}$/.test(last) || NOT_PUBLIC_TLD.has(last) || parsed !== host || IPV4.test(parsed)) {
    return `must be https:// on a public DNS name in the cloud profile, not a host inside a cluster, on this machine, on a private network or an IP address (got ${raw})`;
  }
  return null;
}

/**
 * Provider groups: a group only some providers read is required when one of
 * them is chosen and refused when none is, each with one line. `twingate` for the Twingate identity provider; `gcp` for
 * any Google provider (Cloud Storage, Secret Manager, Artifact Registry); `s3` for the S3 storage provider. The value
 * says which choice reads the group, for the line.
 */
const PROVIDER_GROUPS: Record<string, (c: PlatformConfig) => string | null> = {
  twingate: (c) => (c.providers.identity === "twingate" ? "providers.identity twingate" : null),
  gcp: (c) =>
    c.providers.storage === "gcs"
      ? "providers.storage gcs"
      : c.providers.secrets === "secret-manager"
        ? "providers.secrets secret-manager"
        : c.providers.registry === "artifact-registry"
          ? "providers.registry artifact-registry"
          : null,
  s3: (c) => (c.providers.storage === "s3" ? "providers.storage s3" : null),
};

/**
 * The `gcp` group, for code that runs only with a Google provider (gcloud, Terraform, Artifact Registry,
 * Secret Manager, the Cloud Storage pod credential). Throws one line naming `who` when the configuration has no such
 * provider, so no Google call is ever made with a missing project.
 */
export function gcpGroup(config: Pick<PlatformConfig, "gcp">, who: string): NonNullable<PlatformConfig["gcp"]> {
  if (!config.gcp)
    throw new Error(
      `${who} needs the gcp group, which only a configuration with a Google provider has (providers.storage gcs, providers.secrets secret-manager or providers.registry artifact-registry)`,
    );
  return config.gcp;
}

/** The `twingate` group, for code that runs only with the Twingate identity provider; throws one line naming `who` otherwise. */
export function twingateGroup(config: Pick<PlatformConfig, "twingate">, who: string): NonNullable<PlatformConfig["twingate"]> {
  if (!config.twingate) throw new Error(`${who} needs the twingate group, which only a configuration with providers.identity twingate has`);
  return config.twingate;
}

/** AWS's own STS audience, the default of s3.webIdentityAudience. */
export const AWS_AUDIENCE = "sts.amazonaws.com";
const S3_ENDPOINT = /^https?:\/\/[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$/;
// AWS's STS hosts only: sts.amazonaws.com, sts.<region>.amazonaws.com with a region-shaped label (the GovCloud regions
// too), and sts.<region>.amazonaws.com.cn for the China regions. An S3 address of a bucket named sts
// (sts.s3.amazonaws.com, sts.s3-accelerate.amazonaws.com) is not one.
const AWS_STS_HOST = /^(sts\.amazonaws\.com|sts\.[a-z]{2}(-gov)?-[a-z]+-[0-9]\.amazonaws\.com|sts\.cn-[a-z]+-[0-9]\.amazonaws\.com\.cn)$/;

/** The audience of the pods' web-identity token: s3.webIdentityAudience, else AWS's. */
export const s3AudienceOf = (s3: Pick<S3Settings, "webIdentityAudience">): string => s3.webIdentityAudience ?? AWS_AUDIENCE;

/**
 * The rules for the `s3` group and the storage keys with `providers.storage:
 * s3`, one line each (the shape already holds each key's pattern). Here, not in the provider module, so the loader runs
 * them without loading a provider (the portal image copies only config/load.ts and this file).
 */
export function s3ConfigProblems(config: Pick<PlatformConfig, "profile" | "storage" | "s3">): string[] {
  const problems: string[] = [];
  const s3 = config.s3;
  if (!s3 || typeof s3 !== "object") return ["s3: the group is required with providers.storage s3"];
  const cloud = config.profile === "cloud";
  if (typeof s3.region !== "string" || !/^[a-z0-9-]{2,32}$/.test(s3.region)) problems.push("s3.region: must match ^[a-z0-9-]{2,32}$");
  if (typeof s3.bucketSuffix !== "string" || !DNS_LABEL.test(s3.bucketSuffix)) problems.push("s3.bucketSuffix: must be a DNS label");
  // The longest bucket name, offmenu-sqlite-backups-<suffix>, must stay within S3's 63 characters.
  else if (`offmenu-sqlite-backups-${s3.bucketSuffix}`.length > 63)
    problems.push("s3.bucketSuffix: offmenu-sqlite-backups-<suffix> must be 63 characters at most");
  if (typeof s3.pathStyle !== "boolean") problems.push("s3.pathStyle: must be true or false");
  const endpoint = config.storage.endpoint;
  if (typeof endpoint !== "string" || !S3_ENDPOINT.test(endpoint)) problems.push("storage.endpoint: must be http(s)://<host>[:<port>] with nothing after it");
  else if (cloud) {
    const problem = cloudKeySetProblem(endpoint);
    if (problem) problems.push(`storage.endpoint: ${problem}`);
  }
  if (cloud) {
    if (config.storage.credentials !== "web-identity") problems.push('storage.credentials: must be "web-identity" with s3 in the cloud profile');
    if (typeof s3.stsEndpoint !== "string" || !S3_ENDPOINT.test(s3.stsEndpoint)) problems.push("s3.stsEndpoint: must be https://<host> with nothing after it");
    else {
      const problem = cloudKeySetProblem(s3.stsEndpoint);
      if (problem) problems.push(`s3.stsEndpoint: ${problem}`);
    }
    // No "/" after offmenu-, so the prefix and an app's name cannot make a role under another path.
    if (typeof s3.roleArnPrefix !== "string" || !/^arn:[a-z-]+:iam::[0-9]{12}:role\/offmenu-[A-Za-z0-9+=,.@_-]*$/.test(s3.roleArnPrefix))
      problems.push("s3.roleArnPrefix: must be arn:<partition>:iam::<12 digits>:role/offmenu-<…>");
    const audience = s3AudienceOf(s3);
    if (typeof audience !== "string" || !/^[A-Za-z0-9._:/-]{1,200}$/.test(audience))
      problems.push("s3.webIdentityAudience: must match ^[A-Za-z0-9._:/-]{1,200}$");
    // Threat T9: a token minted for AWS is never sent to another STS, and AWS's audience is never used with one.
    if (typeof s3.stsEndpoint === "string" && S3_ENDPOINT.test(s3.stsEndpoint)) {
      const awsHost = AWS_STS_HOST.test(new URL(s3.stsEndpoint).hostname);
      if (audience === AWS_AUDIENCE && !awsHost)
        problems.push(`s3.stsEndpoint: the audience ${AWS_AUDIENCE} goes only to AWS's STS (sts.amazonaws.com or sts.<region>.amazonaws.com)`);
      if (awsHost && s3.webIdentityAudience !== undefined && audience !== AWS_AUDIENCE)
        problems.push(`s3.webIdentityAudience: AWS's STS takes the audience ${AWS_AUDIENCE}`);
    }
  } else {
    if (config.storage.credentials !== "none") problems.push('storage.credentials: must be "none" in the local profile');
    if (s3.pathStyle !== true) problems.push("s3.pathStyle: must be true in the local profile (the in-cluster server has no host name per bucket)");
    for (const key of ["stsEndpoint", "roleArnPrefix", "webIdentityAudience"] as const) {
      if (s3[key] !== undefined) problems.push(`s3.${key}: the local profile has no pod credential`);
    }
  }
  return problems;
}

/**
 * Each provider must be one its profile lists,
 * so `dev` in a cloud file and `twingate` in a local file are each one line. Nothing falls back.
 */
function providerProblems(c: PlatformConfig, problem: (key: string, message: string) => void, check: (line: string) => void): void {
  let chosen = true;
  for (const [name, byProfile] of Object.entries(PROVIDER_CHOICES)) {
    const allowed: readonly string[] = byProfile[c.profile];
    const value = c.providers[name as ProviderInterface];
    if (allowed.includes(value)) continue;
    chosen = false;
    // The secrets providers each profile refuses say why, in their own line.
    if (name === "secrets" && c.profile === "cloud" && value === "kubernetes") {
      problem("providers.secrets", SECRETS_KUBERNETES_CLOUD);
      continue;
    }
    if (name === "secrets" && c.profile === "local" && value === "secret-manager") {
      problem("providers.secrets", SECRETS_MANAGER_LOCAL);
      continue;
    }
    problem(`providers.${name}`, `must be ${allowed.map((v) => JSON.stringify(v)).join(" or ")} in the ${c.profile} profile (got ${JSON.stringify(value)})`);
  }
  // A pair or a group is judged only against providers the profile allows: a refused choice is already its one line.
  if (!chosen) return;
  if (c.providers.secrets === "secret-manager" && c.providers.storage !== "gcs")
    problem("providers.secrets", 'secret-manager needs providers.storage "gcs" (its fetcher signs in with the Google pod credential)');
  for (const [group, readBy] of Object.entries(PROVIDER_GROUPS)) {
    const reader = readBy(c);
    if (Object.hasOwn(c, group) && !reader) problem(group, "no chosen provider reads this group");
    // The shape's own words for a missing key; the profile and providers that read the group are.
    else if (!Object.hasOwn(c, group) && reader) problem(group, "is required");
  }
  if (c.providers.storage === "s3" && c.s3) for (const line of s3ConfigProblems(c)) check(line);
}

/**
 * The registry's port, and how the laptop and
 * the CI sign in (REGISTRY_AUTH). A refused provider is already its own line, so the sign-in is judged only for an
 * allowed one.
 */
function registryProblems(c: PlatformConfig, problem: (key: string, message: string) => void): void {
  const port = /^[^/]*:([0-9]+)\//.exec(c.registry)?.[1];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535 || String(Number(port)) !== port))
    problem("registry", `the port must be a number from 1 to 65535 without leading zeros (got ${port})`);
  if (!(PROVIDER_CHOICES.registry[c.profile] as readonly string[]).includes(c.providers.registry)) return;
  const allowed = REGISTRY_AUTH[c.providers.registry][c.profile];
  if (allowed.includes(c.registryAuth)) return;
  const why =
    c.registryAuth === "gcloud"
      ? "gcloud signs in to Artifact Registry only"
      : c.registryAuth === "none"
        ? "only the local registry container takes no sign-in"
        : c.profile === "local"
          ? "the local registry container takes no sign-in"
          : "Artifact Registry takes a Google token";
  problem(
    "registryAuth",
    `must be ${allowed.map((v) => JSON.stringify(v)).join(" or ")} with providers.registry ${JSON.stringify(c.providers.registry)} in the ${c.profile} profile (got ${JSON.stringify(c.registryAuth)}): ${why}`,
  );
}

/**
 * The backup label's key is under annotationPrefix, the platform's own prefix, which the
 * generator alone writes on a claim; never `kubernetes.io/`, `k8s.io/` or another tool's prefix.
 */
function snapshotProblems(c: PlatformConfig, problem: (key: string, message: string) => void): void {
  const key = c.snapshots.backupLabel.key;
  if (!key.startsWith(c.annotationPrefix))
    problem(
      "snapshots.backupLabel.key",
      `must be under annotationPrefix ${JSON.stringify(c.annotationPrefix)}: the platform's own prefix, which only the generator writes on a claim`,
    );
  // Never another platform key, whose own meaning (an archive snapshot, the tier, a preview) it would take.
  const taken = Object.entries(ANNOTATIONS).find(([name, suffix]) => name !== "backup" && key === `${c.annotationPrefix}${suffix}`);
  if (taken) problem("snapshots.backupLabel.key", `must not be ${JSON.stringify(key)}: the platform writes that key as its ${taken[0]} label or annotation`);
  // The local profile pins both classes to "none" (it has no snapshots).
  if (c.profile === "cloud" && c.snapshots.archiveClass === c.snapshots.backupClass)
    problem(
      "snapshots.backupClass",
      `must not be snapshots.archiveClass (${JSON.stringify(c.snapshots.archiveClass)}): archives keep their disk snapshots (Retain) and daily backups do not (Delete)`,
    );
}

/** Invariant 7 in a cloud configuration: nothing of the stand-in, the emulator or the laptop. */
function cloudProblems(c: PlatformConfig, problem: (key: string, message: string) => void): void {
  if (c.jwt.issuer === LOCAL.issuer)
    problem("jwt.issuer", `must not be ${JSON.stringify(LOCAL.issuer)} in the cloud profile: it is the local stand-in's issuer`);
  const keySet = cloudKeySetProblem(c.jwt.jwksUri);
  if (keySet) problem("jwt.jwksUri", keySet);
  if (c.domain.endsWith(".localhost")) problem("domain", "must not end in .localhost in the cloud profile");
  if (hostOf(c.registry).endsWith(".localhost")) problem("registry", "must not be a host under .localhost in the cloud profile");
  if (c.providers.storage === "gcs") {
    if (c.storage.credentials === "none") problem("storage.credentials", 'must be "google" in the cloud profile ("none" is the local emulator\'s)');
    else if (c.storage.credentials !== "google") problem("storage.credentials", 'must be "google" with providers.storage gcs ("web-identity" is s3\'s)');
    // Google credentials go to this host: only Google's own API. S3's endpoint has its own rules (s3ConfigProblems).
    if (c.storage.endpoint !== CLOUD_STORAGE_ENDPOINT) problem("storage.endpoint", `must be ${JSON.stringify(CLOUD_STORAGE_ENDPOINT)} in the cloud profile`);
  }
  if (c.forwardedProto !== "https") problem("forwardedProto", 'must be "https" in the cloud profile (the Twingate Gateway serves the browser over TLS)');
  for (const group of PROFILE_GROUPS) if (Object.hasOwn(c, group)) problem(group, "only the local profile has this group");
}

/** Invariant 7 in a local configuration: the stand-in, the emulator, and no real tenant, bucket, registry or cluster. */
function localProblems(c: PlatformConfig, problem: (key: string, message: string) => void): void {
  for (const [key, value] of Object.entries(LOCAL_PINNED)) {
    if (canonical(getKey(c, key)) !== canonical(value)) problem(key, `must be ${JSON.stringify(value)} in the local profile`);
  }
  if (!c.domain.endsWith(".localhost")) problem("domain", "must end in .localhost in the local profile");
  if (!hostOf(c.registry).endsWith(".localhost")) problem("registry", "must be a host under .localhost in the local profile");
  for (const group of PROFILE_GROUPS) if (!Object.hasOwn(c, group)) problem(group, "is required in the local profile");
  for (const group of CLOUD_GROUPS)
    if (Object.hasOwn(c, group)) problem(group, "only the cloud profile has this group (the local profile has no manifest repository)");
}

/** Throws unless `config` is exactly the platform configuration shape, with every derived key. One line per problem. */
export function checkPlatformConfig(config: unknown): asserts config is PlatformConfig {
  const problems = platformConfigProblems(config, "complete", "platformConfig");
  if (problems.length) throw new Error(problems.join("\n"));
}

// ---------------------------------------------------------------------------------------------
// Releases: what a deploy records per app, the object releases/<name>.json in the
// manifests bucket (cli/offmenu.ts writes it). Not part of the manifest, so a deploy needs no
// manifest PR, and the image path is bound to the app's own name:
//
//   { "image": "<registry>/<name>@sha256:<64 hex>", "meta": { ... } }
//
// `image` is the only field the generator uses. `meta` (optional, closed shape below) is the deploy
// log entry: when, who, from which source. It never reaches a generated object, so a
// release's metadata cannot change what runs, and the deployer's address stays out of the cluster.

const RELEASE_DIGEST = /^[0-9a-f]{64}$/;
// A gcloud account: a person or a service account. Stored, never used for a decision.
const ACCOUNT = /^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9]([a-z0-9.-]{0,180}[a-z0-9])?\.[a-z]{2,63}$/;
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const RECIPE_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const UPSTREAM_IMAGE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?(\/[a-z0-9]+([._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;
export const RELEASE_TOOL = "offmenu-cli/1";

/** releases/<name>.json, as checkRelease admits it. */
export interface ReleaseRecord {
  image: string;
  meta?: ReleaseMeta;
}

/** Where a laptop deploy's image came from: a build or a local image (`laptop`), or a recipe's upstream image (`recipe`). */
export type ReleaseSource =
  | { kind: "laptop"; revision: string | null; dirty: boolean | null; contentHash: string; tag: string }
  | { kind: "recipe"; recipe: string; version: number; upstream: string; platform: string; tag: string };

export interface ReleaseMeta {
  deployedAt: string;
  deployer: string;
  source: ReleaseSource;
  tool: typeof RELEASE_TOOL;
  previousImage: string | null;
}

export const isPlainObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const imagePrefix = (name: string, config: PlatformConfig) => `${config.registry}/${name}@sha256:`;
const isAppImage = (image: unknown, name: string, config: PlatformConfig) =>
  typeof image === "string" && image.startsWith(imagePrefix(name, config)) && RELEASE_DIGEST.test(image.slice(imagePrefix(name, config).length));

function checkReleaseMeta(where: string, name: string, meta: unknown, config: PlatformConfig): void {
  const fail: (message: string) => never = (message) => {
    throw new Error(`${where}: meta.${message}`);
  };
  if (!isPlainObject(meta)) throw new Error(`${where}: meta must be an object`);
  const allowed = ["deployedAt", "deployer", "source", "tool", "previousImage"];
  for (const key of Object.keys(meta)) {
    if (!allowed.includes(key)) fail(`${key}: is not an allowed field (allowed: ${allowed.join(", ")})`);
  }
  for (const key of allowed) {
    if (!Object.hasOwn(meta, key)) fail(`${key}: is required`);
  }
  if (typeof meta.deployedAt !== "string" || !ISO_UTC.test(meta.deployedAt) || Number.isNaN(Date.parse(meta.deployedAt))) {
    fail("deployedAt: must be an ISO 8601 UTC time such as 2026-11-11T21:04:26.034Z");
  }
  if (typeof meta.deployer !== "string" || meta.deployer.length > 254 || !ACCOUNT.test(meta.deployer)) {
    fail("deployer: must be the deploying gcloud account (a lowercase email address)");
  }
  if (meta.tool !== RELEASE_TOOL) fail(`tool: must be ${JSON.stringify(RELEASE_TOOL)}`);
  if (meta.previousImage !== null && !isAppImage(meta.previousImage, name, config)) {
    fail(`previousImage: must be null or ${imagePrefix(name, config)}<64 lowercase hex>`);
  }
  const { source } = meta;
  if (!isPlainObject(source)) fail("source: must be an object");
  // Laptop deploys, and recipe installs (an upstream image copied by digest). CI adds its own kind.
  if (source.kind !== "laptop" && source.kind !== "recipe") fail('source.kind: must be "laptop" or "recipe"');
  const sourceKeys =
    source.kind === "recipe" ? ["kind", "recipe", "version", "upstream", "platform", "tag"] : ["kind", "revision", "dirty", "contentHash", "tag"];
  for (const key of Object.keys(source)) {
    if (!sourceKeys.includes(key)) fail(`source.${key}: is not an allowed field (allowed: ${sourceKeys.join(", ")})`);
  }
  for (const key of sourceKeys) {
    if (!Object.hasOwn(source, key)) fail(`source.${key}: is required`);
  }
  if (typeof source.tag !== "string" || !IMAGE_TAG.test(source.tag)) fail("source.tag: must be a Docker tag");
  if (source.kind === "recipe") {
    if (typeof source.recipe !== "string" || !RECIPE_NAME.test(source.recipe)) fail("source.recipe: must be a recipe name");
    if (!Number.isSafeInteger(source.version) || (source.version as number) < 1) fail("source.version: must be a whole number from 1");
    if (typeof source.upstream !== "string" || !UPSTREAM_IMAGE.test(source.upstream)) fail("source.upstream: must be <repository>@sha256:<64 lowercase hex>");
    if (source.platform !== "linux/amd64" && source.platform !== "linux/arm64") fail("source.platform: must be linux/amd64 or linux/arm64");
    return;
  }
  if (source.revision !== null && !(typeof source.revision === "string" && /^[0-9a-f]{40}$/.test(source.revision))) {
    fail("source.revision: must be null (no git) or a 40-hex commit");
  }
  if (source.revision === null ? source.dirty !== null : typeof source.dirty !== "boolean") {
    fail("source.dirty: must be true or false with a revision, null without one");
  }
  if (typeof source.contentHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(source.contentHash)) {
    fail("source.contentHash: must be sha256:<64 lowercase hex>");
  }
}

/** Throws unless `release` is a valid release for app `name`. */
export function checkRelease(name: string, release: unknown, config: PlatformConfig): asserts release is ReleaseRecord {
  const where = `release ${name}`;
  if (!isPlainObject(release)) {
    throw new Error(`${where}: must be an object { "image": ..., "meta": ... }`);
  }
  const keys = Object.keys(release);
  const extra = keys.filter((key) => key !== "image" && key !== "meta");
  if (!keys.includes("image") || extra.length) {
    throw new Error(`${where}: must have the field image and optionally meta, nothing else (got ${keys.join(", ") || "none"})`);
  }
  const { image } = release;
  if (!isAppImage(image, name, config)) {
    throw new Error(`${where}: image must be ${imagePrefix(name, config)}<64 lowercase hex> (got ${JSON.stringify(image)})`);
  }
  if (Object.hasOwn(release, "meta")) {
    checkReleaseMeta(where, name, release.meta, config);
  }
}

// ---------------------------------------------------------------------------------------------
// Sleep records: gs://<manifests bucket>/sleep/<app>.json, written by reaper/act.ts,
// read by the publishers. Closed shape:
//
//   { "v": 1, "asleepSince": "<ISO UTC>", "reason": "idle" | "test", "idleDays": <whole days> | null }
//
// `reason: "test"` marks a sleep forced with reaper/act.ts --test-only-sleep (safeguards overridden).
// No person's name or address: the record reaches a Deployment annotation (asleepSince only).

/** sleep/<app>.json, as checkSleepRecord admits it. */
export interface SleepRecord {
  v: 1;
  asleepSince: string;
  reason: "idle" | "test";
  idleDays: number | null;
}

const SLEEP_REASONS: unknown[] = ["idle", "test"];

/** Throws unless `record` is a valid sleep record for app `name`. */
export function checkSleepRecord(name: string, record: unknown): asserts record is SleepRecord {
  const where = `sleep record ${name}`;
  if (!isPlainObject(record)) throw new Error(`${where}: must be an object`);
  const keys = ["v", "asleepSince", "reason", "idleDays"];
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new Error(`${where}: ${key} is not an allowed field (allowed: ${keys.join(", ")})`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) throw new Error(`${where}: ${key} is required`);
  }
  if (record.v !== 1) throw new Error(`${where}: v must be 1`);
  if (typeof record.asleepSince !== "string" || !ISO_UTC.test(record.asleepSince) || Number.isNaN(Date.parse(record.asleepSince))) {
    throw new Error(`${where}: asleepSince must be an ISO 8601 UTC time such as 2027-03-01T12:00:00.000Z`);
  }
  if (!SLEEP_REASONS.includes(record.reason)) throw new Error(`${where}: reason must be one of ${SLEEP_REASONS.join(", ")}`);
  if (record.idleDays !== null && !(Number.isSafeInteger(record.idleDays) && (record.idleDays as number) >= 0)) {
    throw new Error(`${where}: idleDays must be a whole number of days or null`);
  }
}

// ---------------------------------------------------------------------------------------------
// Archive records: gs://<manifests bucket>/archive/<app>.json, written by reaper/act.ts
// (a person's login), read by every publisher and by the reaper. Closed shape:
//
//   { "v": 1, "app", "reason": "idle" | "test", "archivedAt": <ISO UTC>,
//     "kind": "web" | "worker", "type": "static" | "container",
//     "manifest": { "sha256", "text" },                    the manifest as it was, byte for byte
//     "release": { "image" } | { "staticSha256" } | null,  what ran: digest, or the static upload
//     "volume": null | { "claim": "data", "snapshot", "snapshotContent", "snapshotHandle",
//                        "restoreSize", "snapshotReadyAt", "backupNewest", "claimDeletedAt" },
//     "restoredAt": <ISO UTC> | null, "deletedAt": <ISO UTC> | null,
//     "earlierSnapshots"?: [{ "snapshot", "snapshotContent", "snapshotHandle", "archivedAt", "restoredAt" }] }
//
// Only `restoredAt` changes what is generated: null means archived. The record keeps its history
// after a restore (the reaper counts `restoredAt` as activity) and after a delete (what was deleted).
// `earlierSnapshots` (optional, absent when empty): the snapshots of earlier archives that a restore
// left in place. A new archive carries them over so none is ever untracked; the archive's step B
// deletes them once its own snapshot is ready, and a delete deletes them too.

/** archive/<app>.json, as checkArchiveRecord admits it. */
export interface ArchiveRecord {
  v: 1;
  app: string;
  reason: "idle" | "test";
  archivedAt: string;
  kind: "web" | "worker";
  type: "static" | "container";
  manifest: { sha256: string; text: string };
  release: { image: string } | { staticSha256: string } | null;
  volume: ArchiveVolume | null;
  restoredAt: string | null;
  deletedAt: string | null;
  earlierSnapshots?: EarlierSnapshot[];
}

export interface ArchiveVolume {
  claim: string;
  snapshot: string | null;
  snapshotContent: string | null;
  snapshotHandle: string | null;
  restoreSize: string | null;
  snapshotReadyAt: string | null;
  backupNewest: string | null;
  claimDeletedAt: string | null;
}

export interface EarlierSnapshot {
  snapshot: string;
  snapshotContent: string | null;
  snapshotHandle: string | null;
  archivedAt: string;
  restoredAt: string;
}

const ARCHIVE_REASONS: unknown[] = ["idle", "test"];
const SHA256 = /^[0-9a-f]{64}$/;
const K8S_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const QUANTITY = /^[0-9]+(Ki|Mi|Gi|Ti)?$/;
const GCS_OBJECT = /^gs:\/\/offmenu-[a-z0-9-]+\/[A-Za-z0-9._/-]{1,512}#[0-9]{1,20}$/;
const SNAPSHOT_HANDLE = /^projects\/[a-z0-9-]+\/global\/snapshots\/[a-z0-9-]{1,63}$/;
const ARCHIVE_VOLUME_KEYS = ["claim", "snapshot", "snapshotContent", "snapshotHandle", "restoreSize", "snapshotReadyAt", "backupNewest", "claimDeletedAt"];

const isoOrNull = (value: unknown) => value === null || (typeof value === "string" && ISO_UTC.test(value) && !Number.isNaN(Date.parse(value)));

/** Throws unless `record` is a valid archive record for app `name`. */
export function checkArchiveRecord(name: string, record: unknown): asserts record is ArchiveRecord {
  const where = `archive record ${name}`;
  if (!isPlainObject(record)) throw new Error(`${where}: must be an object`);
  const keys = ["v", "app", "reason", "archivedAt", "kind", "type", "manifest", "release", "volume", "restoredAt", "deletedAt"];
  for (const key of Object.keys(record)) {
    if (!keys.includes(key) && key !== "earlierSnapshots")
      throw new Error(`${where}: ${key} is not an allowed field (allowed: ${keys.join(", ")}, earlierSnapshots)`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) throw new Error(`${where}: ${key} is required`);
  }
  if (record.v !== 1) throw new Error(`${where}: v must be 1`);
  if (record.app !== name) throw new Error(`${where}: app must be ${name}`);
  if (!ARCHIVE_REASONS.includes(record.reason)) throw new Error(`${where}: reason must be one of ${ARCHIVE_REASONS.join(", ")}`);
  if (record.archivedAt === null || !isoOrNull(record.archivedAt)) throw new Error(`${where}: archivedAt must be an ISO 8601 UTC time`);
  if (!(["web", "worker"] as unknown[]).includes(record.kind)) throw new Error(`${where}: kind must be web or worker`);
  if (!(["static", "container"] as unknown[]).includes(record.type)) throw new Error(`${where}: type must be static or container`);
  const m = record.manifest;
  if (
    !isPlainObject(m) ||
    Object.keys(m).sort().join() !== "sha256,text" ||
    !SHA256.test(m.sha256 as string) ||
    typeof m.text !== "string" ||
    m.text.length > 16384
  ) {
    throw new Error(`${where}: manifest must be { sha256, text } (text up to 16 KiB)`);
  }
  if (createHash("sha256").update(m.text, "utf8").digest("hex") !== m.sha256) throw new Error(`${where}: manifest.sha256 is not the sha256 of manifest.text`);
  const r = record.release;
  const releaseOk =
    r === null ||
    (isPlainObject(r) && Object.keys(r).join() === "image" && typeof r.image === "string" && DIGEST_REF.test(r.image)) ||
    (isPlainObject(r) && Object.keys(r).join() === "staticSha256" && typeof r.staticSha256 === "string" && SHA256.test(r.staticSha256));
  if (!releaseOk) throw new Error(`${where}: release must be null, { image: <registry path>@sha256:<64 hex> } or { staticSha256: <64 hex> }`);
  const v = record.volume;
  if (v !== null) {
    if (!isPlainObject(v) || Object.keys(v).sort().join() !== [...ARCHIVE_VOLUME_KEYS].sort().join()) {
      throw new Error(`${where}: volume must be null or have exactly ${ARCHIVE_VOLUME_KEYS.join(", ")}`);
    }
    if (v.claim !== SQLITE.claimName) throw new Error(`${where}: volume.claim must be ${SQLITE.claimName}`);
    for (const key of ["snapshot", "snapshotContent"]) {
      if (v[key] !== null && !(typeof v[key] === "string" && K8S_NAME.test(v[key])))
        throw new Error(`${where}: volume.${key} must be a Kubernetes name or null`);
    }
    if (v.snapshotHandle !== null && !(typeof v.snapshotHandle === "string" && SNAPSHOT_HANDLE.test(v.snapshotHandle)))
      throw new Error(`${where}: volume.snapshotHandle must be projects/<p>/global/snapshots/<name> or null`);
    if (v.restoreSize !== null && !(typeof v.restoreSize === "string" && QUANTITY.test(v.restoreSize)))
      throw new Error(`${where}: volume.restoreSize must be a quantity or null`);
    if (v.backupNewest !== null && !(typeof v.backupNewest === "string" && GCS_OBJECT.test(v.backupNewest)))
      throw new Error(`${where}: volume.backupNewest must be gs://<offmenu bucket>/<object>#<generation> or null`);
    for (const key of ["snapshotReadyAt", "claimDeletedAt"]) {
      if (!isoOrNull(v[key])) throw new Error(`${where}: volume.${key} must be an ISO 8601 UTC time or null`);
    }
    if (v.claimDeletedAt !== null && (v.snapshotReadyAt === null || v.snapshotHandle === null)) {
      throw new Error(`${where}: the claim can only be deleted after its snapshot is ready (snapshotReadyAt, snapshotHandle)`);
    }
  }
  for (const key of ["restoredAt", "deletedAt"]) {
    if (!isoOrNull(record[key])) throw new Error(`${where}: ${key} must be an ISO 8601 UTC time or null`);
  }
  if (record.restoredAt !== null && record.deletedAt !== null) throw new Error(`${where}: a deleted app cannot also be restored`);
  if (Object.hasOwn(record, "earlierSnapshots")) {
    const list = record.earlierSnapshots;
    if (!Array.isArray(list) || list.length > 50) throw new Error(`${where}: earlierSnapshots must be a list of at most 50 snapshots`);
    for (const e of list) {
      const ok =
        isPlainObject(e) &&
        Object.keys(e).sort().join() === "archivedAt,restoredAt,snapshot,snapshotContent,snapshotHandle" &&
        typeof e.snapshot === "string" &&
        K8S_NAME.test(e.snapshot) &&
        (e.snapshotContent === null || (typeof e.snapshotContent === "string" && K8S_NAME.test(e.snapshotContent))) &&
        (e.snapshotHandle === null || (typeof e.snapshotHandle === "string" && SNAPSHOT_HANDLE.test(e.snapshotHandle))) &&
        e.archivedAt !== null &&
        isoOrNull(e.archivedAt) &&
        e.restoredAt !== null &&
        isoOrNull(e.restoredAt);
      if (!ok)
        throw new Error(
          `${where}: each of earlierSnapshots must be { snapshot, snapshotContent, snapshotHandle, archivedAt, restoredAt } (content and handle may be null)`,
        );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Preview records: gs://<manifests bucket>/
// previews/<app>/<n>.json, one per preview, beside releases/ and sleep/. Written by `offmenu deploy
// --preview`, `offmenu preview delete`, reaper/act.ts --previews and the preview step; read by every
// publisher and by the reaper. A record holds no access, owner, tier or manifest field: the generator derives
// every object of a preview from the parent's current manifest plus the record. Closed shape:
//
//   { "v": 1, "app", "number", "slot": 1..5, "kind": "container" | "static",
//     "image": "<registry>/<app>-pv<slot>@sha256:<64 hex>" | null, "site": "sha256:<64 hex>" | null,
//     "updatedAt": <ISO UTC>, "deletedAt": <ISO UTC> | null, "prunedAt"?: <ISO UTC> | null,
//     "meta": { "createdAt", "tool", "reason", "source": laptop | github } }
//
// A tombstone is a record with deletedAt (and meta.reason) set: its preview is being removed and its slot is not
// free yet. prunedAt is set once a publish succeeded without the preview. Only app, number, slot, kind, image and
// updatedAt reach generated objects; meta never does.

/** The limits of previews: constants, not configuration. The sleep controller's tests read idleMinutes. */
export const PREVIEW = {
  maxPerApp: 5,
  maxTotal: 10,
  idleMinutes: 60,
  expiryDays: 14,
  tombstoneMinutes: 60,
  requestDays: 15,
  closedDays: 31,
  tarballGraceHours: 24,
  maxNumber: 999999,
  requestBytes: 4096,
  listPages: 2,
  maxParentName: 16,
  /** A slot claim naming no existing record is removed once this old, by the server's clock. */
  claimStaleMinutes: 30,
  /**
   * A new preview's writer writes its record only while its own claim is younger than
   * this, by the store's clock (slot-claims.ts claimNew, steps 4 and 5). At least PREVIEW_CLAIM_MARGIN_MINUTES less than
   * claimStaleMinutes, so a claim the stale clean-up may remove belongs to a writer that writes nothing more.
   */
  claimWriterMinutes: 20,
} as const;

/** The least gap between PREVIEW.claimWriterMinutes and PREVIEW.claimStaleMinutes: a writer's last deadline check to its step 6. */
export const PREVIEW_CLAIM_MARGIN_MINUTES = 10;

/** The problem with a writer deadline and a stale limit (minutes), or null. Checked when this file loads, below. */
export function claimTimesProblem(writer: number, stale: number): string | null {
  if (!Number.isInteger(writer) || writer < 1) return `the writer deadline (${writer} minutes) must be a whole number of minutes, at least 1`;
  if (stale - writer < PREVIEW_CLAIM_MARGIN_MINUTES)
    return `the writer deadline (${writer} minutes) must be at least ${PREVIEW_CLAIM_MARGIN_MINUTES} minutes less than the stale limit of a slot claim (${stale} minutes)`;
  return null;
}
{
  const problem = claimTimesProblem(PREVIEW.claimWriterMinutes, PREVIEW.claimStaleMinutes);
  if (problem) throw new Error(`generator/records.ts PREVIEW: ${problem}`);
}

/** A preview's number: 1 to 999999, no leading zero. */
export const PREVIEW_NUMBER = /^[1-9][0-9]{0,5}$/;
/** The folder of preview records in the manifests bucket. */
export const PREVIEWS_PREFIX = "previews";
/** The tools that write preview records. */
export const PREVIEW_TOOLS = ["offmenu-cli/1", "offmenu-previews/1"] as const;
/** Why a preview became a tombstone. */
export const PREVIEW_REASONS = ["closed", "deleted", "expired", "previews-off", "parent-gone", "parent-changed", "tier", "over-limit"] as const;
export type PreviewReason = (typeof PREVIEW_REASONS)[number];

const PARENT = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
// The slot folder and namespace form <app>-pv<k>, k 1 to 5. No app may have such a name (manifest/schema.json reserves
// -pv<digit>), so the name alone tells a slot folder from an app's.
const SLOT_NAME = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-pv([1-5])$/;

/** The namespace, object names, static folder and image path of a parent's slot: <app>-pv<slot>. */
export const previewName = (app: string, slot: number): string => `${app}-pv${slot}`;
/** A preview's host: <app>-pr-<n>.<domain>, one DNS label under the wildcard. */
export const previewHost = (app: string, number: number, config: Pick<PlatformConfig, "domain">): string => `${app}-pr-${number}.${config.domain}`;
/** { app, slot } when `name` has the slot form <app>-pv<1-5> with a parent of at most 16 characters, else null. */
export function slotOf(name: string): { app: string; slot: number } | null {
  const match = SLOT_NAME.exec(name);
  if (!match || match[1].length < 2 || match[1].length > PREVIEW.maxParentName) return null;
  return { app: match[1], slot: Number(match[2]) };
}
/** The record key the generator and the publishers use: "<app>/<n>". */
export const previewKey = (app: string, number: number): string => `${app}/${number}`;
/** The object name of a record: previews/<app>/<n>.json. */
export const previewObject = (app: string, number: number): string => `${PREVIEWS_PREFIX}/${app}/${number}.json`;

export type PreviewSource =
  | { kind: "laptop"; deployer: string; revision: string | null; dirty: boolean | null }
  | {
      kind: "github";
      repositoryId: string;
      pullRequest: number;
      sha: string;
      runId: string;
      runAttempt: string;
      authorId: string;
      request: { name: string; generation: string; timeCreated: string };
    };

/** previews/<app>/<n>.json, as checkPreviewRecord admits it. */
export interface PreviewRecord {
  v: 1;
  app: string;
  number: number;
  slot: number;
  kind: "container" | "static";
  image: string | null;
  site: string | null;
  updatedAt: string;
  deletedAt: string | null;
  prunedAt?: string | null;
  meta: { createdAt: string; tool: (typeof PREVIEW_TOOLS)[number]; reason: PreviewReason | null; source: PreviewSource };
}

const NUMERIC_ID = /^[1-9][0-9]{0,19}$/;
const isoTime = (value: unknown): value is string => typeof value === "string" && ISO_UTC.test(value) && !Number.isNaN(Date.parse(value));

/**
 * Throws unless `record` is a valid preview record for previews/<app>/<number>.json. Shared by every
 * writer, the publishers and the generator. `config` gives the registry a container preview's image must be in.
 */
/**
 * The pattern a revision stored inside a record must
 * match, by storage provider: a Cloud Storage generation, an S3 ETag. Equal to each store's guarantees.revisionPattern
 * (providers/storage/gcs.ts, s3.ts; a test holds that), here so the record checks load no provider.
 */
export const REVISION_PATTERN: Readonly<Record<PlatformConfig["providers"]["storage"], RegExp>> = Object.freeze({
  gcs: /^[0-9]{1,20}$/,
  s3: /^"[0-9a-f]{32}"$/,
});

export function checkPreviewRecord(
  app: string,
  number: number,
  record: unknown,
  config: Pick<PlatformConfig, "registry"> & { providers?: Partial<PlatformConfig["providers"]> },
): asserts record is PreviewRecord {
  const where = `preview record ${app}/${number}`;
  const fail: (message: string) => never = (message) => {
    throw new Error(`${where}: ${message}`);
  };
  if (typeof app !== "string" || !PARENT.test(app) || app.length < 2 || app.length > PREVIEW.maxParentName)
    fail("not a parent app name (at most 16 characters)");
  if (!Number.isSafeInteger(number) || !PREVIEW_NUMBER.test(String(number))) fail("not a preview number (1 to 999999)");
  if (!isPlainObject(record)) fail("must be an object");
  const keys = ["v", "app", "number", "slot", "kind", "image", "site", "updatedAt", "deletedAt", "meta"];
  for (const key of Object.keys(record))
    if (!keys.includes(key) && key !== "prunedAt") fail(`${key} is not an allowed field (allowed: ${keys.join(", ")}, prunedAt)`);
  for (const key of keys) if (!Object.hasOwn(record, key)) fail(`${key} is required`);
  if (record.v !== 1) fail("v must be 1");
  if (record.app !== app) fail(`app must be ${app} (the object's folder)`);
  if (record.number !== number) fail(`number must be ${number} (the object's name)`);
  const slot = record.slot;
  if (!Number.isInteger(slot) || (slot as number) < 1 || (slot as number) > PREVIEW.maxPerApp) fail(`slot must be 1 to ${PREVIEW.maxPerApp}`);
  if (record.kind === "container") {
    const prefix = `${config.registry}/${previewName(app, slot as number)}@sha256:`;
    if (typeof record.image !== "string" || !record.image.startsWith(prefix) || !RELEASE_DIGEST.test(record.image.slice(prefix.length)))
      fail(`a container preview's image must be ${prefix}<64 lowercase hex>`);
    if (record.site !== null) fail("a container preview has site null");
  } else if (record.kind === "static") {
    if (typeof record.site !== "string" || !/^sha256:[0-9a-f]{64}$/.test(record.site)) fail("a static preview's site must be sha256:<64 lowercase hex>");
    if (record.image !== null) fail("a static preview has image null");
  } else {
    fail("kind must be container or static");
  }
  if (!isoTime(record.updatedAt)) fail("updatedAt must be an ISO 8601 UTC time");
  if (record.deletedAt !== null && (!isoTime(record.deletedAt) || Date.parse(record.deletedAt) < Date.parse(record.updatedAt as string)))
    fail("deletedAt must be null or an ISO 8601 UTC time not before updatedAt");
  const pruned = Object.hasOwn(record, "prunedAt") ? record.prunedAt : null;
  if (pruned !== null && (record.deletedAt === null || !isoTime(pruned) || Date.parse(pruned) < Date.parse(record.deletedAt as string)))
    fail("prunedAt must be null, or an ISO 8601 UTC time not before deletedAt and only with it");
  const meta = record.meta;
  if (!isPlainObject(meta)) fail("meta must be an object");
  const metaKeys = ["createdAt", "tool", "reason", "source"];
  for (const key of Object.keys(meta)) if (!metaKeys.includes(key)) fail(`meta.${key} is not an allowed field (allowed: ${metaKeys.join(", ")})`);
  for (const key of metaKeys) if (!Object.hasOwn(meta, key)) fail(`meta.${key} is required`);
  if (!isoTime(meta.createdAt) || Date.parse(meta.createdAt) > Date.parse(record.updatedAt as string))
    fail("meta.createdAt must be an ISO 8601 UTC time not after updatedAt");
  if (!(PREVIEW_TOOLS as readonly unknown[]).includes(meta.tool)) fail(`meta.tool must be one of ${PREVIEW_TOOLS.join(", ")}`);
  if (record.deletedAt === null ? meta.reason !== null : !(PREVIEW_REASONS as readonly unknown[]).includes(meta.reason))
    fail(`meta.reason must be null on a live preview, and one of ${PREVIEW_REASONS.join(", ")} on a tombstone`);
  const source = meta.source;
  if (!isPlainObject(source)) fail("meta.source must be an object");
  const sourceKeys =
    source.kind === "laptop"
      ? ["kind", "deployer", "revision", "dirty"]
      : source.kind === "github"
        ? ["kind", "repositoryId", "pullRequest", "sha", "runId", "runAttempt", "authorId", "request"]
        : fail('meta.source.kind must be "laptop" or "github"');
  for (const key of Object.keys(source)) if (!sourceKeys.includes(key)) fail(`meta.source.${key} is not an allowed field (allowed: ${sourceKeys.join(", ")})`);
  for (const key of sourceKeys) if (!Object.hasOwn(source, key)) fail(`meta.source.${key} is required`);
  if (source.kind === "laptop") {
    if (typeof source.deployer !== "string" || source.deployer.length > 254 || !ACCOUNT.test(source.deployer))
      fail("meta.source.deployer must be the deploying account (a lowercase email address)");
    if (source.revision !== null && !(typeof source.revision === "string" && /^[0-9a-f]{40}$/.test(source.revision)))
      fail("meta.source.revision must be null (no git) or a 40-hex commit");
    if (source.revision === null ? source.dirty !== null : typeof source.dirty !== "boolean")
      fail("meta.source.dirty must be true or false with a revision, null without one");
    return;
  }
  // GitHub previews are static only in this version.
  if (record.kind !== "static") fail("a preview from GitHub is a static preview");
  for (const key of ["repositoryId", "runId", "runAttempt", "authorId"]) {
    if (typeof source[key] !== "string" || !NUMERIC_ID.test(source[key] as string)) fail(`meta.source.${key} must be a numeric string of at most 20 digits`);
  }
  if (source.pullRequest !== number) fail(`meta.source.pullRequest must be ${number}`);
  if (typeof source.sha !== "string" || !/^[0-9a-f]{40}$/.test(source.sha)) fail("meta.source.sha must be 40 lowercase hex");
  const request = source.request;
  if (!isPlainObject(request) || Object.keys(request).sort().join() !== "generation,name,timeCreated")
    fail("meta.source.request must be { name, generation, timeCreated }");
  const prefix = `preview-requests/${app}/${number}/`;
  if (
    typeof request.name !== "string" ||
    !request.name.startsWith(prefix) ||
    !/^[0-9]{1,20}-[0-9]{1,20}-(deploy|close)\.json$/.test(request.name.slice(prefix.length))
  )
    fail(`meta.source.request.name must be ${prefix}<runId>-<runAttempt>-<action>.json`);
  // The field keeps its name `generation`, so older records stay valid; its value is the store's revision.
  const revision = REVISION_PATTERN[config.providers?.storage ?? "gcs"];
  if (typeof request.generation !== "string" || !revision.test(request.generation))
    fail(`meta.source.request.generation must be a revision of the storage provider (${revision})`);
  if (!isoTime(request.timeCreated)) fail("meta.source.request.timeCreated must be an ISO 8601 UTC time");
}
