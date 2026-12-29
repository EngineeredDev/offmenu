// The generator: a pure function from normalized app manifests, the platform
// configuration and per-app release files to Kubernetes objects, one JSON document per file.
// No I/O, clock, randomness or environment: the same input gives byte-identical output.
// The CLI (cli.ts) does the reading and writing.
import { SERVICE_NAMES, envOf, serviceImage, servicesOf } from "../manifest/services.ts";
import { settingsFrom } from "../manifest/settings.ts";
import {
  RESERVED_ENV,
  RESERVED_PROCESS_NAMES,
  RESOURCES,
  formatError,
  normalize,
  previewParentProblem,
  slotNameProblem,
  validateManifest,
} from "../manifest/validate.ts";
import {
  ISO_UTC,
  LOCAL,
  PREVIEW,
  PREVIEW_NUMBER,
  SQLITE,
  USER_HEADER,
  checkArchiveRecord,
  checkPlatformConfig,
  checkPreviewRecord,
  checkRelease,
  checkSleepRecord,
  cloudKeySetProblem,
  isPlainObject,
  previewHost,
  previewKey,
  previewName,
  slotOf,
  withDefaults,
  backupLabelOf,
  fluxLayout,
} from "./records.ts";
import { holdersOf } from "./slots.ts";
import { adminGroupProblems, identityProvider, identityProviders } from "../providers/identity/index.ts";
import { GCS_POD, gcpCredentials, gcpVolume, hasGoogleIdentity, stsAudience, storageEmulatorHost } from "../providers/storage/pod/gcs.ts";
import { LOCAL_STORAGE, storageEgressPolicy } from "../providers/storage/pod/local-egress.ts";
import { storageProvider } from "../providers/storage/pod/index.ts";
import { secretsProvider } from "../providers/secrets/index.ts";
import { SECRET_MANAGER, secretId } from "../providers/secrets/secret-manager.ts";
import { S3_ACCOUNTS, S3_APP_ENV_REFUSED } from "../providers/storage/pod/s3.ts";
import type { PodAccount } from "../providers/storage/pod/index.ts";
import { CONTAINER_SECURITY, PLATFORM_DIR, annotationKey, appMetadata, emit, hostFor, sortKeys } from "./objects.ts";
import { checkKustomizations, fluxFiles } from "./flux.ts";
import type { Manifest, NormalizedManifest } from "../manifest/manifest-types.ts";
import type { ServiceName, ServiceUse } from "../manifest/services.ts";
import type { AccessInput, AccessOutput, IdentityProvider } from "../providers/identity/index.ts";
import type { ArchiveRecord, DnsForwarderConfig, PlatformConfig, PreviewRecord, ReleaseRecord, SleepRecord } from "./records.ts";
import type {
  AuthorizationRule,
  Container,
  DeploymentSpec,
  DeploymentStrategy,
  EnvVar,
  IdentityClaim,
  InvariantEntry,
  KubeObject,
  KubeSpec,
  MetadataInput,
  PodDns,
  PodSecurityContext,
  PodSpec,
  SecurityPolicySpec,
  Volume,
  WakePolicySpec,
} from "./objects.ts";

// The record checks live in records.ts (cleanup C5); exported here too, as before.
export { RELEASE_TOOL, checkArchiveRecord, checkPlatformConfig, checkPreviewRecord, checkRelease, checkSleepRecord } from "./records.ts";
export { previewParentProblem } from "../manifest/validate.ts";
// The shared object helpers live in objects.ts; exported here too, as before.
export { ANNOTATIONS, PLATFORM_DIR, annotationKey, emit, groupSlug, hostFor } from "./objects.ts";
// Twingate's names and claim live in its provider module; exported here too, as before.
export { SERVICE_ACCOUNT_CLAIM, appAccessName, appResourceName, wildcardAccessName } from "../providers/identity/twingate.ts";
// Secret Manager's fetcher lives in its provider module; exported here too, as before.
export { SECRETS_SCRIPT, secretId, secretsContainer } from "../providers/secrets/secret-manager.ts";
export type {
  AnnotationName,
  AppObjectMeta,
  AuthorizationRule,
  Container,
  ContainerSecurityContext,
  DeploymentSpec,
  DeploymentStrategy,
  EnvVar,
  IdentityClaim,
  InvariantEntry,
  JwtProvider,
  KubeObject,
  KubeSpec,
  ObjectMeta,
  PodDns,
  PodSecurityContext,
  PodSpec,
  PodTemplate,
  Probe,
  Resources,
  SecurityPolicySpec,
  Volume,
  VolumeMount,
  WakePolicySpec,
} from "./objects.ts";

// ---------------------------------------------------------------------------------------------
// Types of the generator's own results (the object types are in objects.ts).

/** What identityClaims() reads of a manifest: only whether each opt-in is set. */
type IdentityInput = { identity?: { id?: boolean; groups?: boolean }; platform?: { visitorGroups?: boolean } };

/** The Envoy bootstrap of a tier 1 app's proxy (egressProxyConfig): JSON for a pod annotation. */
export interface EnvoyBootstrap {
  node: { id: string; cluster: string };
  bootstrap_extensions: unknown[];
  static_resources: { listeners: unknown[]; clusters: unknown[] };
}

export interface AppSummary {
  name: string;
  deployment: boolean;
  archived?: boolean;
  /** Set only for a preview, whose `name` is its slot <app>-pv<k>. */
  preview?: { app: string; number: number; host: string };
  notes: string[];
}

/** What generate() generated and what it deliberately did not (cli.ts formatSummary). */
export interface GenerateSummary {
  operatorMode: boolean;
  apps: AppSummary[];
  wildcardGroups: string[];
  releasesWithoutManifest: string[];
  sleepWithoutManifest?: string[];
  archiveWithoutManifest?: string[];
  /** Preview records the generator left out (a limit, a second record on one slot), only when there is one. */
  previewsIgnored?: string[];
  /** Set only in the local profile, whose summary names no wildcard grants (cli.ts formatSummary). */
  local?: true;
}

export interface GenerateResult {
  /** Every app's, slot's and the platform's objects, by `<folder>/<file>`. */
  files: Map<string, string>;
  /**
   * The folder flux/ of the per-app layout, its
   * marker and one Kustomization per folder of `files`; empty in the single layout. Writers write both (outputFiles).
   */
  flux: Map<string, string>;
  summary: GenerateSummary;
}

/** What a writer puts in the output folder (besides the root marker): `files` and `flux`, sorted by path. */
export function outputFiles(result: Pick<GenerateResult, "files" | "flux">): Map<string, string> {
  return new Map([...result.files, ...result.flux].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// ---------------------------------------------------------------------------------------------
// Fixed values that are not platform configuration: the contract between the generator and the
// images it runs. None of them can come from a manifest.

// Static apps: no app image. Every static pod runs the platform's static image
// (platform/static-base, version 2; platform.json `static.image`) twice: `web` is unprivileged
// nginx serving /site/current on 8080, ready (GET /healthz) only once content is there, alive
// (GET /livez) always; `fetch` is a native sidecar running offmenu-fetch, which polls the app's
// folder gs://<static.bucket>/<app>/ and unpacks the newest release onto the shared emptyDir
// /site. Google access as for Litestream (LITESTREAM below): ServiceAccount `fetcher`, the same
// projected `gcp` volume and credential annotation, mounted only in `fetch`. A content deploy
// changes no Kubernetes object.
export const STATIC = {
  uid: 10001,
  port: 8080,
  readyPath: "/healthz",
  livePath: "/livez",
  tmpSize: "32Mi",
  serviceAccount: "fetcher",
  container: "fetch",
  command: ["/usr/local/bin/offmenu-fetch"],
  siteVolume: "site",
  siteMount: "/site",
  // Two unpacked releases of at most 256 MiB each (the fetcher's cap) plus a download.
  siteSize: "640Mi",
  fetchTmpVolume: "fetch-tmp",
  fetchTmpSize: "16Mi",
  resources: {
    requests: { cpu: "10m", memory: "32Mi", "ephemeral-storage": "64Mi" },
    limits: { cpu: "100m", memory: "64Mi", "ephemeral-storage": "1Gi" },
  },
};
// Container apps run as this uid/gid whatever their image's USER says, so the kubelet can always
// verify runAsNonRoot (a named USER such as "node" cannot be verified and the pod would not start).
const CONTAINER = { uid: 10001, tmpSize: "128Mi" };

// Litestream beside every `database: sqlite` app. Three
// containers from one platform image: two init containers (`backup-check` proves the bucket grant
// works, `restore` fills an empty volume from the replica) and a native sidecar (`litestream`,
// an init container with restartPolicy Always) that replicates. Kubernetes starts the sidecar
// after the restore and before the app, and stops it after the app, so the app never opens the
// database before a restore and the sidecar flushes what the app wrote last.
//
// Google credentials without a key and without the metadata server: a projected token of the
// ServiceAccount `litestream` (audience: the cluster's workload pool) plus an `external_account`
// credential file, both in the projected volume `gcp`, mounted ONLY in the Litestream containers.
// The Google client exchanges the token at sts.googleapis.com and calls storage.googleapis.com
// over public HTTPS, which the baseline allows. The credential file comes from a pod annotation
// through the downward API, so no ConfigMap kind is needed.
export const LITESTREAM = {
  serviceAccount: "litestream",
  containers: ["backup-check", "restore", "litestream"],
  gcpVolume: GCS_POD.volume,
  gcpMount: GCS_POD.mount,
  tokenSeconds: GCS_POD.tokenSeconds,
  tmpVolume: "litestream-tmp",
  tmpSize: "64Mi",
  // Per Litestream container. One sqlite pod (app + sidecar) fits the baseline quota for both app
  // sizes; sqlite apps use Recreate, so two pods never run together (deploymentStrategy).
  resources: {
    requests: { cpu: "50m", memory: "64Mi", "ephemeral-storage": "64Mi" },
    limits: { cpu: "250m", memory: "256Mi", "ephemeral-storage": "256Mi" },
  },
  // The app gets SIGTERM first; the sidecar only after the app has exited, and Litestream's own
  // shutdown sync gives up after 30 s (DefaultShutdownSyncTimeout, v0.5.18 db.go).
  terminationGracePeriodSeconds: 45,
};

/** Litestream's replica URL of one app (the storage provider's; gs://<bucket>/<app>/app.db for gcs). */
export const replicaUrl = (name: string, config: PlatformConfig): string => storageProvider(config).replicaUrl(name, config);

// With `dnsForwarder.enabled`, app pods resolve only through
// the platform's forwarder (its Service's fixed ClusterIP), and the namespace's DNS policy opens the
// forwarder's pods instead of kube-dns. The search list and ndots are Kubernetes' ClusterFirst
// values, so names resolve as before; the node's GCE search domains are left out.
export const DNS_FORWARDER = { podLabels: { "app.kubernetes.io/name": "offmenu-dns" } };

export const dnsForwarderPod = (namespace: string, forwarder: DnsForwarderConfig): PodDns => ({
  dnsPolicy: "None",
  dnsConfig: {
    nameservers: [forwarder.clusterIP],
    searches: [`${namespace}.svc.cluster.local`, "svc.cluster.local", "cluster.local"],
    options: [{ name: "ndots", value: "5" }],
  },
});

// The storage pod side moved to providers/storage/pod/ (gcs.ts holds the Google
// credential, the emulator host and the gcp volume; local-egress.ts the local profile's storage egress).
// These names stay exported from here for their callers.
export { LOCAL_STORAGE, gcpCredentials, gcpVolume, hasGoogleIdentity, storageEgressPolicy, storageEmulatorHost, stsAudience };

/**
 * Whether an app's own pod reaches storage: Litestream (sqlite), the static fetcher, the platform
 * reader (the portal).
 */
export const usesStorage = (manifest: Pick<Manifest, "database" | "type" | "platform">): boolean =>
  manifest.database === "sqlite" || manifest.type === "static" || Boolean(manifest.platform?.read);

/** The Litestream containers' whole environment, as generated (litestreamContainers) and as checkInvariants requires it. */
export const litestreamEnv = (config: PlatformConfig, app = ""): EnvVar[] => storageProvider(config).litestreamEnv(config, app);

/** The fetch container's arguments (the storage provider's: for gcs the static bucket, the app and, locally, the storage endpoint). */
export const fetchArgs = (name: string, config: PlatformConfig): string[] => storageProvider(config).fetchArgs(name, config);

// Sleep and wake. An app
// with a sleep record (gs://<manifests bucket>/sleep/<app>.json, written by reaper/act.ts) gets
// two changes and nothing else:
// - its Deployment states no `replicas` and carries the annotation `asleepSince` (ANNOTATIONS).
//   Flux applies with server-side apply and so no longer owns the field; the sleep controller
//   (platform/sleep) owns it and sets 0 (asleep) or 1 (woken), and records a wake in `wokenAt`, a
//   field Flux never sends. A wake therefore needs no publish, and the next publish does not undo it;
// - a BackendTrafficPolicy on its route turns Envoy's own 503 (no endpoints: Envoy Gateway v1.10
//   answers a route without ready endpoints with a direct 503, after the JWT and RBAC filters) into
//   the waking page below, with Retry-After. Only replies Envoy makes itself (`source: Local`): the
//   app's own 503 responses pass unchanged. 401 and 403 are not touched, so only visitors the app's
//   SecurityPolicy admits ever see the page (and only they wake the app).
// Apps without a record are generated exactly as before (golden files proxy/, operator/, forwarder/).
export const SLEEP = {
  retryAfterSeconds: "5",
  // Change platform/flux/admission/policy.yaml `wakePage` with it: the policy pins it byte for byte.
  page:
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="refresh" content="5"><title>Waking up</title></head>' +
    '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">' +
    "<h1>Waking up</h1><p>This app was asleep because nobody used it for a while. Your visit is waking it; " +
    "its data is kept.</p><p>This page reloads every 5 seconds and shows the app as soon as it is ready, " +
    "usually in under a minute.</p></body></html>",
};

// archive. An app with a current archive
// record (gs://<manifests bucket>/archive/<app>.json, written by reaper/act.ts, no `restoredAt`)
// keeps its namespace, baseline, Service, route, SecurityPolicy and Twingate objects, so its name
// and URL stay claimed and its access rules still apply, and loses everything that runs or holds
// data: Deployment, PersistentVolumeClaim and the pod ServiceAccounts. Flux prunes the Deployment
// and the ServiceAccounts; it never prunes the claim (PRUNE_ANNOTATION), which act.ts deletes only
// after its volume snapshot is ready. A permitted visitor gets Envoy's own 503 (no endpoints), which
// a BackendTrafficPolicy replaces with the page below; 401 and 403 are unchanged.
export const ARCHIVE = {
  // Change platform/flux/admission/policy.yaml `archivedPage` with it: the policy pins it byte for byte.
  page:
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Archived</title></head>' +
    '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">' +
    "<h1>Archived</h1><p>This app was archived because nobody used it for a long time. It is not running, " +
    "and its data is kept for a year.</p><p>Its owner can ask the platform team to restore it; the portal " +
    "shows who owns it.</p></body></html>",
};

// A preview is one running copy of a parent app for
// one number (a pull request, or a number chosen on a laptop), from a preview record (records.ts PREVIEW). The
// generator builds a derived manifest from the parent's current manifest and runs the app code on it, with these
// differences only:
// - every object is named, and lives in the namespace, <app>-pv<slot> (previewName); the route's host is
//   <app>-pr-<n>.<domain> (previewHost). The access, identity headers, owners and size are the parent's;
// - the Namespace carries `previewOf` (ANNOTATIONS) naming the parent, and never Flux's prune: disabled, so removing
//   the record deletes the namespace and everything in it;
// - the Deployment states no replicas and carries `asleepSince` (the record's updatedAt) and `idleMinutes`
//   (PREVIEW.idleMinutes): the sleep controller wakes it on a permitted visit and puts it to sleep after that many
//   idle minutes; the waking page is always there;
// - no Litestream, backup label, snapshot or restore: a fresh claim `data`, never pruned-protected;
// - no Twingate object of its own (it stays on the wildcard resource, like an app without groups).
// A tier 1, worker, portal or archived parent never has previews (previewParentProblem). Apps without preview records
// are generated exactly as before.

// Declared platform access.
// - platform.read: the pod runs as the ServiceAccount `platform-reader` with the same projected `gcp`
//   volume and credential annotation as Litestream, mounted read-only in the app container itself
//   (the app's own code reads the data). Terraform grants that identity read on exactly what `read`
//   lists (infra/scripts/platform-readers.ts); nothing here names a bucket.
// - platform.visitorGroups: the SecurityPolicy also copies the token's groups claim to `groupsHeader`
//   (Envoy serialises an array claim as base64 of its JSON). The Gateway's ClientTrafficPolicy
//   removes any client-sent copy before routing (platform/envoy/gateway.yaml), as for X-User.
// Only `apps` may have it: the schema allows the field for the portal only; checkManifests and
// checkInvariants check it again, and so does the admission policy (namespace portal only).
export const PLATFORM_READ = {
  apps: ["portal"],
  serviceAccount: "platform-reader",
  groupsHeader: "X-User-Groups",
};

// What an app learns about the request besides the body.
// - forwardedProto: every route sets it. The Twingate Gateway ends the browser's TLS and reaches
//   Envoy in plain HTTP, so Envoy would tell every app `http`; `set` replaces any client value.
//   The value is platform.json `forwardedProto` (forwardedProtoHeader): `https` as here in the cloud
//   profile, `http` in the local profile, which serves plain HTTP on the laptop.
// - claimToHeaders: jwt.userHeader (X-User) always; with identity.id, X-User-Id; with identity.groups
//   (or the portal's platform.visitorGroups), X-User-Groups. Always in this order. Which claim fills
//   each is the identity provider's claim map (providers/identity/: for twingate
//   and dev user.username, user.id, user.groups). The Gateway's ClientTrafficPolicy removes a
//   client's copy of each header before routing (platform/envoy/gateway.yaml), so only Envoy can set them.
export const IDENTITY = {
  forwardedProto: { name: "X-Forwarded-Proto", value: "https" },
  id: { header: "X-User-Id" },
  groups: { header: PLATFORM_READ.groupsHeader },
};

/** The scheme header every route sets: platform.json `forwardedProto` (https in the cloud profile, http in the local one). */
export const forwardedProtoHeader = (config: Pick<PlatformConfig, "forwardedProto">): EnvVar => ({
  name: IDENTITY.forwardedProto.name,
  value: config.forwardedProto,
});

/** The identity headers a SecurityPolicy may copy from the token, in order (IDENTITY), from the provider's claims. */
export function identityClaims(
  manifest: IdentityInput,
  config: Pick<PlatformConfig, "jwt" | "profile"> & Partial<Pick<PlatformConfig, "providers">>,
  provider: IdentityProvider = identityProvider(config),
): IdentityClaim[] {
  const { claims } = provider;
  return [
    { header: config.jwt.userHeader, claim: claims.username },
    ...(manifest.identity?.id ? [{ header: IDENTITY.id.header, claim: claims.id }] : []),
    ...(manifest.identity?.groups || manifest.platform?.visitorGroups ? [{ header: IDENTITY.groups.header, claim: claims.groups }] : []),
  ];
}

// Tier 1, an app that holds a credential. A tier 1 app's
// namespace differs from tier 0 in exactly these ways, and a tier 0 app's output is unchanged:
// - the Namespace carries the label `tier` (ANNOTATIONS) with the value "1", which the admission
//   policy reads;
// - no `allow-public-egress`: the app's pod reaches only DNS and its own forward proxy;
// - the proxy: Deployment and Service `proxy.name` (an Envoy, platform.json `tier1.proxyImage`),
//   configured by egressProxyConfig() through a pod annotation (downward API, no ConfigMap kind),
//   and three NetworkPolicies (`proxy.policies`): app to proxy, proxy from app, proxy to public
//   TCP 443 with the baseline's private-range exceptions;
// - the app container gets HTTPS_PROXY and the other variables in `proxyEnv`;
// - with `secrets`: the ServiceAccount `secrets.serviceAccount`, the pod runs as it, and an init
//   container (the static image's BusyBox, SECRETS_SCRIPT) exchanges its projected token at STS and
//   reads each secret from Secret Manager, both through the proxy's `google` listener, into the
//   memory-backed emptyDir `secrets.volume`, mounted read-only in the app at `secrets.mount`. The
//   token never reaches the app container; the app pod never reaches Google directly.
export const TIER1 = {
  proxy: {
    name: "offmenu-egress-proxy",
    podLabels: { "app.kubernetes.io/name": "offmenu-egress-proxy", "app.kubernetes.io/part-of": "offmenu" },
    container: "envoy",
    connectPort: 3128,
    googlePort: 3129,
    configVolume: "config",
    configMount: "/etc/offmenu-egress",
    policies: { app: "allow-egress-proxy", ingress: "egress-proxy-ingress", public: "egress-proxy-public" },
    resources: {
      requests: { cpu: "25m", memory: "64Mi", "ephemeral-storage": "32Mi" },
      limits: { cpu: "250m", memory: "192Mi", "ephemeral-storage": "128Mi" },
    },
    // Public HTTPS through Google's front ends for the secrets fetch only (never through CONNECT).
    google: { sts: "sts.googleapis.com", secretmanager: "secretmanager.googleapis.com" },
    caFile: "/etc/ssl/certs/ca-certificates.crt",
    logType: "offmenu-egress",
  },
  // The secret-manager provider's fetcher (providers/secrets/secret-manager.ts).
  secrets: SECRET_MANAGER,
};

// What an app's own containers may be beyond the one app
// container. All run the app's own image, as the app's uid, with the app's environment, secrets
// mount and its own /tmp; none has a port, a probe or a Google credential.
// - processes: more containers in the same pod (a worker beside a web server), named by the
//   manifest; they share the pod's services and its secrets.
// - release: one init container `release`, after every service sidecar answers (Kubernetes starts a
//   regular init container only once the sidecars before it are started), before the processes:
//   a migration. It runs at every pod start; a failure stops the pod there.
// - secretsEnv: every app container's command is wrapped by SECRETS_ENV_SCRIPT, which exports each
//   file in the secrets volume as a variable of the same name and then runs the command, so the
//   value never enters the pod spec.
// - wide quota: an app with processes has more containers than the baseline quota holds; its
//   namespace gets WIDE_QUOTA (fixed, and the schema bounds the pod so its worst case fits).
export const APP_PROCESSES = {
  releaseContainer: "release",
  tmpVolume: (name: string) => `tmp-${name}`,
  wideQuota: {
    "requests.cpu": "2",
    "requests.memory": "4Gi",
    "requests.ephemeral-storage": "4Gi",
    "limits.cpu": "6",
    "limits.memory": "6Gi",
    "limits.ephemeral-storage": "8Gi",
  },
};

// Run as `sh -c SECRETS_ENV_SCRIPT offmenu-env <command>...`: each secret
// file becomes a variable of the same name (trailing newlines kept), then the command replaces the
// shell. Names are re-checked; the fetcher's temporary `.NAME.new` files are skipped. Needs /bin/sh
// in the app's image. It never prints a name or a value.
export const SECRETS_ENV_SCRIPT = String.raw`set -eu
for file in /var/run/offmenu/secrets/*; do
  [ -f "$file" ] || continue
  name=${"$"}{file##*/}
  case "$name" in [A-Z]*) ;; *) continue ;; esac
  case "$name" in *[!A-Z0-9_]*) continue ;; esac
  value=$(cat "$file"; printf .)
  export "$name=${"$"}{value%.}"
done
exec "$@"`;

/** The app's bucket and its HMAC identity (manifest `bucket`; infra/terraform/main/tier1.tf). */
export const appBucket = (app: string, config: PlatformConfig): string => `offmenu-files-${app}-${config.tier1.secretsProject}`;
export const appBucketAccount = (app: string, config: PlatformConfig): string => `offmenu-f-${app}@${config.tier1.secretsProject}.iam.gserviceaccount.com`;

/** The proxy's address as the app's pod sees it. */
export const proxyHost = (app: string): string => `${TIER1.proxy.name}.${app}.svc.cluster.local`;

/** The variables the app container of a tier 1 app gets: every common client honours one of them. */
export const proxyEnv = (app: string): EnvVar[] => {
  const url = `http://${proxyHost(app)}:${TIER1.proxy.connectPort}`;
  return [
    { name: "HTTPS_PROXY", value: url },
    { name: "HTTP_PROXY", value: url },
    { name: "https_proxy", value: url },
    { name: "http_proxy", value: url },
    { name: "NO_PROXY", value: "localhost,127.0.0.1" },
    { name: "no_proxy", value: "localhost,127.0.0.1" },
    // Node 24+ fetch and http(s) honour the variables above only with this set.
    { name: "NODE_USE_ENV_PROXY", value: "1" },
    { name: "OFFMENU_SECRETS_DIR", value: TIER1.secrets.mount },
  ];
};

const typed = (type: string, rest: object = {}) => ({ "@type": `type.googleapis.com/${type}`, ...rest });
const ROUTER = { name: "envoy.filters.http.router", typed_config: typed("envoy.extensions.filters.http.router.v3.Router") };

/**
 * One JSON access log line per connection or request, with the app's name, for
 * platform/tier1/connections.sh and Cloud Logging (the proxy writes to stdout). `fields` are
 * literals or Envoy command operators. Never a header value, a query string or a body.
 */
function egressLog(app: string, listener: string, fields: Record<string, string>, onlyFlags: string[] | null = null) {
  return [
    {
      name: "envoy.access_loggers.stdout",
      ...(onlyFlags ? { filter: { response_flag_filter: { flags: onlyFlags } } } : {}),
      typed_config: typed("envoy.extensions.access_loggers.stream.v3.StdoutAccessLog", {
        log_format: {
          json_format: {
            log_type: TIER1.proxy.logType,
            app,
            listener,
            start_time: "%START_TIME%",
            client: "%DOWNSTREAM_REMOTE_ADDRESS_WITHOUT_PORT%",
            response_flags: "%RESPONSE_FLAGS%",
            upstream_host: "%UPSTREAM_HOST%",
            bytes_sent: "%BYTES_SENT%",
            bytes_received: "%BYTES_RECEIVED%",
            duration_ms: "%DURATION%",
            ...fields,
          },
        },
      }),
    },
  ];
}

const logicalDns = (name: string, host: string, extra: object = {}) => ({
  name,
  type: "LOGICAL_DNS",
  dns_lookup_family: "V4_ONLY",
  connect_timeout: "10s",
  load_assignment: { cluster_name: name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: host, port_value: 443 } } } }] }] },
  ...extra,
});

/**
 * The forward proxy's whole Envoy bootstrap for one tier 1 app.
 * Two listeners and nothing else (no admin interface, no dynamic configuration):
 *
 * `connect` (connectPort, the app's HTTPS_PROXY): HTTP/1.1 CONNECT only, to `<host>:443` for an
 *   allowed host, matched exactly. Anything else gets 403 from Envoy itself: another host, an IP
 *   address, another port, a plain-HTTP request. An allowed CONNECT is not sent out directly: it
 *   goes to an internal listener `tls-<i>` that reads the TLS ClientHello and accepts it only if
 *   its server name (SNI) is that same host; any other SNI, no SNI or not TLS is closed before a
 *   byte leaves the pod. The accepted connection goes to the host's own DNS answer on 443.
 * `google` (googlePort, the secrets init container only needs it): plain HTTP, two kinds of exact
 *   request, re-sent over verified TLS: POST /sts/v1/token (the token exchange) and GET of the
 *   latest version of each of this app's declared secrets. Everything else gets 403.
 * Every decision is one JSON line on stdout (egressLog), with `decision`.
 */
export function egressProxyConfig(app: string, hosts: string[], secretNames: string[], config: PlatformConfig): EnvoyBootstrap {
  const { proxy } = TIER1;
  // The `google` listener only for the secrets provider whose fetcher needs it (secret-manager).
  const withGoogle = secretsProvider(config).proxyListener === "google";
  const project = config.tier1.secretsProject;
  const listen = (port: number) => ({ socket_address: { address: "0.0.0.0", port_value: port } });
  const hcm = (stat: string, listener: string, routeConfig: object, extra: object = {}) => ({
    name: "envoy.filters.network.http_connection_manager",
    typed_config: typed("envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager", {
      stat_prefix: stat,
      codec_type: "HTTP1",
      access_log: egressLog(app, listener, {
        decision: "%ROUTE_NAME%",
        method: "%REQ(:METHOD)%",
        authority: "%REQ(:AUTHORITY)%",
        status: "%RESPONSE_CODE%",
        ...(listener === "google" ? { path: "%REQ(:PATH)%" } : {}),
      }),
      http_filters: [ROUTER],
      route_config: routeConfig,
      ...extra,
    }),
  });
  const refuse = (name: string) => ({ name, match: { prefix: "/" }, direct_response: { status: 403 } });
  const refuseConnect = (name: string) => ({ name, match: { connect_matcher: {} }, direct_response: { status: 403 } });

  const allowed = hosts.map((host, i) => ({ host, i, inner: `tls-${i}`, out: `out-${i}` }));
  const connect = {
    name: "connect",
    address: listen(proxy.connectPort),
    filter_chains: [
      {
        filters: [
          hcm(
            "connect",
            "connect",
            {
              name: "allowlist",
              virtual_hosts: [
                ...allowed.map(({ host, i, inner }) => ({
                  name: `allow-${i}`,
                  domains: [`${host}:443`],
                  routes: [
                    {
                      name: "allow",
                      match: { connect_matcher: {} },
                      route: { cluster: inner, upgrade_configs: [{ upgrade_type: "CONNECT", connect_config: {} }] },
                    },
                    refuse("refuse-not-connect"),
                  ],
                })),
                { name: "refuse", domains: ["*"], routes: [refuseConnect("refuse-host"), refuse("refuse-not-connect")] },
              ],
            },
            { upgrade_configs: [{ upgrade_type: "CONNECT" }] },
          ),
        ],
      },
    ],
  };
  // One internal listener per allowed host: SNI must be exactly that host.
  const inner = allowed.map(({ host, inner: name, out }) => ({
    name,
    internal_listener: {},
    listener_filters: [
      { name: "envoy.filters.listener.tls_inspector", typed_config: typed("envoy.extensions.filters.listener.tls_inspector.v3.TlsInspector") },
    ],
    listener_filters_timeout: "10s",
    // A listener's own log line is written for every connection; keep only "no filter chain
    // matched" (NR), which is the refusal: wrong SNI, no SNI, or not TLS.
    access_log: egressLog(app, "tls", { decision: "refuse-sni", authority: `${host}:443`, sni: "%REQUESTED_SERVER_NAME%" }, ["NR"]),
    filter_chains: [
      {
        filter_chain_match: { server_names: [host] },
        filters: [
          {
            name: "envoy.filters.network.tcp_proxy",
            typed_config: typed("envoy.extensions.filters.network.tcp_proxy.v3.TcpProxy", {
              stat_prefix: out,
              cluster: out,
              access_log: egressLog(app, "tls", { decision: "allow", authority: `${host}:443`, sni: "%REQUESTED_SERVER_NAME%" }),
            }),
          },
        ],
      },
    ],
  }));
  const method = (value: string) => [{ name: ":method", string_match: { exact: value } }];
  const google = {
    name: "google",
    address: listen(proxy.googlePort),
    filter_chains: [
      {
        filters: [
          hcm("google", "google", {
            name: "google",
            virtual_hosts: [
              {
                name: "google",
                domains: ["*"],
                routes: [
                  {
                    name: "allow-sts",
                    match: { path: "/sts/v1/token", headers: method("POST") },
                    route: { cluster: "sts", prefix_rewrite: "/v1/token", host_rewrite_literal: proxy.google.sts, timeout: "20s" },
                  },
                  ...secretNames.map((name) => {
                    const path = `/v1/projects/${project}/secrets/${secretId(app, name)}/versions/latest:access`;
                    return {
                      name: "allow-secret",
                      match: { path: `/secretmanager${path}`, headers: method("GET") },
                      route: { cluster: "secretmanager", prefix_rewrite: path, host_rewrite_literal: proxy.google.secretmanager, timeout: "20s" },
                    };
                  }),
                  refuse("refuse-google"),
                ],
              },
            ],
          }),
        ],
      },
    ],
  };
  const verifiedTls = (host: string) => ({
    transport_socket: {
      name: "envoy.transport_sockets.tls",
      typed_config: typed("envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext", {
        sni: host,
        common_tls_context: {
          validation_context: {
            trusted_ca: { filename: proxy.caFile },
            match_typed_subject_alt_names: [{ san_type: "DNS", matcher: { exact: host } }],
          },
        },
      }),
    },
  });
  return {
    node: { id: proxy.name, cluster: app },
    bootstrap_extensions: [
      { name: "envoy.bootstrap.internal_listener", typed_config: typed("envoy.extensions.bootstrap.internal_listener.v3.InternalListener") },
    ],
    static_resources: {
      listeners: [connect, ...(withGoogle ? [google] : []), ...inner],
      clusters: [
        ...allowed.flatMap(({ host, inner: name, out }) => [
          {
            name,
            connect_timeout: "5s",
            load_assignment: {
              cluster_name: name,
              endpoints: [{ lb_endpoints: [{ endpoint: { address: { envoy_internal_address: { server_listener_name: name } } } }] }],
            },
          },
          logicalDns(out, host),
        ]),
        ...(withGoogle
          ? [
              logicalDns("sts", proxy.google.sts, verifiedTls(proxy.google.sts)),
              logicalDns("secretmanager", proxy.google.secretmanager, verifiedTls(proxy.google.secretmanager)),
            ]
          : []),
      ],
    },
  };
}

// Backing services.
// Each service is a native sidecar (an init container with restartPolicy Always) in the app's own
// pod, from the catalog's image for the manifest's major, listening on 127.0.0.1 only: nothing
// outside the pod can reach it, whatever the NetworkPolicies say, so no password is set (the only
// client that can connect is the app itself; RabbitMQ's built-in guest account is accepted from
// loopback only). Kubernetes starts each sidecar in order and starts the app only once every
// sidecar's startup probe passes; at a stop (a rollout, a sleep, an archive) it stops the app
// first and the sidecars after it, in reverse order, each with its own clean shutdown.
// - Data: the claim `data` (SERVICES.claimSize, labelled for the daily snapshot) mounted at
//   SERVICES.mount in each sidecar, one directory per service (postgres/<major>, redis, rabbitmq).
//   The app container does not mount it: it reaches its data through the service only.
// - The app container gets one URL per service (SERVICES.<service>.url) and nothing else of them.
// - The pod uses Recreate (deploymentStrategy), fsGroup like a sqlite pod, and a longer grace
//   period so every sidecar can stop cleanly.
// - Postgres keeps each major in its own directory. POSTGRES_SCRIPT refuses to start an empty
//   database while another major's data exists without a finished upgrade, so a merged major
//   change waits for the platform's upgrade (platform/services/act.ts) instead of serving an
//   empty database. platform/flux/admission/policy.yaml pins the scripts byte for byte.
export const SERVICES = {
  mount: "/var/lib/offmenu",
  claimSize: "2Gi",
  terminationGracePeriodSeconds: 60,
  postgres: {
    url: "postgresql://app@127.0.0.1:5432/app",
    runVolume: "postgres-run",
    runMount: "/var/run/postgresql",
    tmpVolume: "postgres-tmp",
    resources: {
      requests: { cpu: "50m", memory: "96Mi", "ephemeral-storage": "32Mi" },
      limits: { cpu: "250m", memory: "192Mi", "ephemeral-storage": "128Mi" },
    },
  },
  redis: {
    url: "redis://127.0.0.1:6379/0",
    resources: {
      requests: { cpu: "25m", memory: "32Mi", "ephemeral-storage": "32Mi" },
      limits: { cpu: "50m", memory: "96Mi", "ephemeral-storage": "128Mi" },
    },
  },
  rabbitmq: {
    url: "amqp://guest:guest@127.0.0.1:5672",
    tmpVolume: "rabbitmq-tmp",
    resources: {
      requests: { cpu: "50m", memory: "160Mi", "ephemeral-storage": "32Mi" },
      limits: { cpu: "200m", memory: "320Mi", "ephemeral-storage": "128Mi" },
    },
  },
  tmpSize: "64Mi",
  runSize: "1Mi",
};

// Run as `sh -c POSTGRES_SCRIPT offmenu-postgres <major>` in the catalog's Postgres image, with
// PGDATA=<mount>/postgres/<major>. Starts only if no other major's data exists, or this major's
// does and every other one carries the done marker of the upgrade that copied it here.
export const POSTGRES_SCRIPT = String.raw`set -eu
MAJOR=$1
BASE=/var/lib/offmenu/postgres
for v in "$BASE"/*/PG_VERSION; do
  [ -f "$v" ] || continue
  other=$(basename "$(dirname "$v")")
  [ "$other" = "$MAJOR" ] && continue
  if [ -s "$PGDATA/PG_VERSION" ] && [ -f "$BASE/upgrade-$other-to-$MAJOR/done" ]; then continue; fi
  echo "offmenu-postgres: $BASE/$other holds the data of Postgres $other and this pod runs Postgres $MAJOR without a finished upgrade from it. Refusing to start: run the platform's upgrade or rollback." >&2
  exit 1
done
exec docker-entrypoint.sh postgres -c listen_addresses=127.0.0.1 -c port=5432 -c shared_buffers=32MB -c max_connections=20 -c max_wal_size=256MB -c min_wal_size=32MB`;

// Run as `sh -c REDIS_SCRIPT offmenu-redis` in the catalog's Redis image: loopback only, the data
// in an append-only file on the volume, protected configs and dangerous commands off (the
// defaults since Redis 7, stated), a memory cap below the container's limit.
export const REDIS_SCRIPT = String.raw`set -eu
mkdir -p /var/lib/offmenu/redis
exec redis-server --bind 127.0.0.1 --port 6379 --protected-mode yes --dir /var/lib/offmenu/redis --appendonly yes --appendfsync everysec --maxmemory 64mb --enable-protected-configs no --enable-debug-command no --enable-module-command no`;

// Run as `sh -c RABBITMQ_SCRIPT offmenu-rabbitmq` in the catalog's RabbitMQ image, with the
// environment in serviceContainer(): a fixed node name (the data directory is named after it, and
// a pod's host name changes), every listener on loopback, no plugin (the image enables the
// Prometheus one, which would listen on every address), guest accepted from loopback only.
export const RABBITMQ_SCRIPT = String.raw`set -eu
mkdir -p "$HOME"
echo '[].' >"$RABBITMQ_ENABLED_PLUGINS_FILE"
exec docker-entrypoint.sh rabbitmq-server`;

const SERVICE_SCRIPTS = { postgres: POSTGRES_SCRIPT, redis: REDIS_SCRIPT, rabbitmq: RABBITMQ_SCRIPT };
const RABBITMQ_ERL_ARGS = '-rabbit tcp_listeners [{"127.0.0.1",5672}] -rabbit loopback_users [<<"guest">>] -kernel inet_dist_use_interface {127,0,0,1}';

/** The native sidecar of one service at one major (SERVICES). */
export function serviceContainer(service: ServiceName, major: number): Container {
  const image = serviceImage(service, major);
  if (!image) throw new Error(`no catalog image for ${service} ${major}`);
  const { mount } = SERVICES;
  const probe = (command: string[]) => ({ exec: { command }, periodSeconds: 2, timeoutSeconds: 5, failureThreshold: 150 });
  const container: Container = {
    name: service,
    image,
    imagePullPolicy: "IfNotPresent",
    command: ["/bin/sh", "-c", SERVICE_SCRIPTS[service], `offmenu-${service}`],
    restartPolicy: "Always",
    resources: structuredClone(SERVICES[service].resources),
    securityContext: CONTAINER_SECURITY(),
    volumeMounts: [{ name: "data", mountPath: mount }],
  };
  if (service === "postgres") {
    container.args = [String(major)];
    container.env = [
      { name: "PGDATA", value: `${mount}/postgres/${major}` },
      { name: "POSTGRES_USER", value: "app" },
      { name: "POSTGRES_DB", value: "app" },
      // Only for "host" lines in pg_hba.conf; the server listens on 127.0.0.1 only.
      { name: "POSTGRES_HOST_AUTH_METHOD", value: "trust" },
    ];
    container.startupProbe = probe(["pg_isready", "-q", "-h", "127.0.0.1", "-p", "5432", "-U", "app", "-d", "app"]);
    container.volumeMounts.push(
      { name: SERVICES.postgres.runVolume, mountPath: SERVICES.postgres.runMount },
      { name: SERVICES.postgres.tmpVolume, mountPath: "/tmp" },
    );
  } else if (service === "redis") {
    container.startupProbe = probe(["/bin/sh", "-c", "redis-cli -h 127.0.0.1 -p 6379 ping | grep -qx PONG"]);
  } else {
    container.env = [
      { name: "HOME", value: `${mount}/rabbitmq` },
      { name: "RABBITMQ_MNESIA_BASE", value: `${mount}/rabbitmq/mnesia` },
      { name: "RABBITMQ_ENABLED_PLUGINS_FILE", value: `${mount}/rabbitmq/enabled_plugins` },
      { name: "RABBITMQ_NODENAME", value: "rabbit@localhost" },
      { name: "RABBITMQ_LOGS", value: "-" },
      { name: "RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS", value: RABBITMQ_ERL_ARGS },
      { name: "ERL_EPMD_ADDRESS", value: "127.0.0.1" },
      { name: "ERL_CRASH_DUMP", value: "/tmp/erl_crash.dump" },
    ];
    container.startupProbe = probe(["nc", "-z", "127.0.0.1", "5672"]);
    container.volumeMounts.push({ name: SERVICES.rabbitmq.tmpVolume, mountPath: "/tmp" });
  }
  return container;
}

/** The emptyDir volumes the sidecars of these services need beside the claim. */
export function serviceVolumes(services: ServiceUse[]): Volume[] {
  const names = new Set(services.map((s) => s.service));
  const out: Volume[] = [];
  if (names.has("postgres")) {
    out.push(
      { name: SERVICES.postgres.runVolume, emptyDir: { sizeLimit: SERVICES.runSize } },
      { name: SERVICES.postgres.tmpVolume, emptyDir: { sizeLimit: SERVICES.tmpSize } },
    );
  }
  if (names.has("rabbitmq")) out.push({ name: SERVICES.rabbitmq.tmpVolume, emptyDir: { sizeLimit: SERVICES.tmpSize } });
  return out;
}

/** The app container's variables for these services, in sidecar order. */
export const servicesEnv = (services: { service: ServiceName }[]): EnvVar[] =>
  services.map(({ service }) => ({ name: envOf(service), value: SERVICES[service].url }));

/** True for an app that keeps data on the claim `data`: sqlite, or any service. */
export const hasVolume = (manifest: Manifest): boolean => manifest.database === "sqlite" || servicesOf(manifest).length > 0;

// Flux never deletes an object carrying this, even when it leaves the output. Set on the
// Namespace and the volume of every app that holds data, so removing a manifest by mistake cannot
// delete a database; the archive flow deletes the claim itself
// after its snapshot is ready.
export const PRUNE_ANNOTATION = "kustomize.toolkit.fluxcd.io/prune";
const PRUNE_DISABLED = "disabled";

const APP_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

// Every kind the generator itself may emit, with its apiVersion. The identity provider adds its
// access kinds; checkInvariants rejects anything else.
const PLATFORM_KINDS: Record<string, string> = {
  Namespace: "v1",
  ServiceAccount: "v1",
  ResourceQuota: "v1",
  LimitRange: "v1",
  NetworkPolicy: "networking.k8s.io/v1",
  Deployment: "apps/v1",
  Service: "v1",
  PersistentVolumeClaim: "v1",
  HTTPRoute: "gateway.networking.k8s.io/v1",
  SecurityPolicy: "gateway.envoyproxy.io/v1alpha1",
  // The waking page of a sleeping app only (wakePolicy).
  BackendTrafficPolicy: "gateway.envoyproxy.io/v1alpha1",
};
const allowedKinds = (provider: IdentityProvider): Record<string, string> => ({ ...PLATFORM_KINDS, ...provider.accessKinds });
/** Every kind any identity provider of the tables (providers/identity/index.ts) lets the generator emit. */
export const ALLOWED_KINDS: Readonly<Record<string, string>> = Object.freeze(Object.assign({}, ...identityProviders().map(allowedKinds)));

// ---------------------------------------------------------------------------------------------
// Sleeping and archived apps: each record is checked by records.ts (shapes documented there).

function checkSleeping(sleeping: unknown): asserts sleeping is Record<string, SleepRecord> {
  if (!isPlainObject(sleeping)) throw new Error("sleeping must be a plain object { <app name>: sleep record }");
  for (const [name, record] of Object.entries(sleeping)) {
    if (!APP_NAME.test(name)) throw new Error(`sleep record ${JSON.stringify(name)}: not an app name`);
    checkSleepRecord(name, record);
  }
}

/** True when the record (checked) means the app is archived now: not restored. */
export const isArchived = (record: ArchiveRecord | null | undefined): boolean => Boolean(record) && record!.restoredAt === null;

function checkArchived(archived: unknown): asserts archived is Record<string, ArchiveRecord> {
  if (!isPlainObject(archived)) throw new Error("archived must be a plain object { <app name>: archive record }");
  for (const [name, record] of Object.entries(archived)) {
    if (!APP_NAME.test(name)) throw new Error(`archive record ${JSON.stringify(name)}: not an app name`);
    checkArchiveRecord(name, record);
  }
}

/** The preview records, { "<app>/<n>": record }, each checked by records.ts checkPreviewRecord. */
/** { "<app>/<n>": the store's creation time of its record } for keys of `previews` only. */
function checkPreviewCreated(created: unknown, previews: Record<string, PreviewRecord>): asserts created is Record<string, string> {
  if (!isPlainObject(created)) throw new Error("previewCreated must be an object { <app>/<n>: <time> }");
  for (const [key, time] of Object.entries(created)) {
    if (!Object.hasOwn(previews, key)) throw new Error(`previewCreated: ${key} is not a preview record passed to generate()`);
    if (typeof time !== "string" || time.length > 40 || !Number.isFinite(Date.parse(time))) throw new Error(`previewCreated: ${key} is not a time`);
  }
}

function checkPreviews(previews: unknown, config: PlatformConfig): asserts previews is Record<string, PreviewRecord> {
  if (!isPlainObject(previews)) throw new Error('previews must be a plain object { "<app>/<n>": preview record }');
  for (const [key, record] of Object.entries(previews)) {
    const match = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/([1-9][0-9]{0,5})$/.exec(key);
    if (!match) throw new Error(`preview record ${JSON.stringify(key)}: not <app>/<number>`);
    checkPreviewRecord(match[1], Number(match[2]), record, config);
    // The publishers pass live records only; a tombstone's preview is being removed.
    if (record.deletedAt !== null) throw new Error(`preview record ${key}: a tombstone (deletedAt set) never reaches the generator`);
  }
}

// ---------------------------------------------------------------------------------------------
// Naming.

// ---------------------------------------------------------------------------------------------
// Namespace baseline. Re-declared here, not read from platform/baseline/base at run
// time, so the generator stays pure and needs neither kubectl nor a YAML parser. The test renders
// `kubectl kustomize` of the base for a sample namespace and requires deep equality, so any
// change to the base fails the test until this function matches it.

function networkPolicy(namespace: string, name: string, spec: KubeSpec): KubeObject {
  return { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, namespace }, spec };
}

/** Any public address (PUBLIC_EXCEPT below), as a NetworkPolicy peer. */
const publicPeer = () => ({ ipBlock: { cidr: "0.0.0.0/0", except: [...PUBLIC_EXCEPT] } });

/**
 * The baseline of one namespace. `config` gives the DNS forwarder (when enabled) and the tier
 * label's prefix; with no config the forwarder is off and only tier 0 is possible.
 */
export function baselineObjects(
  namespace: string,
  config: Pick<PlatformConfig, "annotationPrefix" | "dnsForwarder"> | null = null,
  tier = 0,
  wide = false,
): KubeObject[] {
  const dnsForwarder = config?.dnsForwarder.enabled ? config.dnsForwarder : null;
  const meta = (name: string) => ({ name, namespace });
  const allNamespaces = { podSelector: {} };
  // With the forwarder on, DNS may go to its pods only (not to kube-dns, so an app cannot
  // skip the log and the blocklist by asking kube-dns's address directly).
  const dnsPeer = dnsForwarder
    ? {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": dnsForwarder.namespace } },
        podSelector: { matchLabels: { ...DNS_FORWARDER.podLabels } },
      }
    : {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
        podSelector: {
          matchExpressions: [{ key: "k8s-app", operator: "In", values: ["kube-dns", "node-local-dns"] }],
        },
      };
  const objects: KubeObject[] = [
    {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name: namespace,
        labels: {
          "app.kubernetes.io/part-of": "offmenu",
          "pod-security.kubernetes.io/enforce": "restricted",
          "pod-security.kubernetes.io/enforce-version": "v1.36",
          "pod-security.kubernetes.io/audit": "restricted",
          "pod-security.kubernetes.io/audit-version": "latest",
          "pod-security.kubernetes.io/warn": "restricted",
          "pod-security.kubernetes.io/warn-version": "latest",
        },
      },
    },
    {
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: meta("default"),
      automountServiceAccountToken: false,
    },
    {
      apiVersion: "v1",
      kind: "ResourceQuota",
      metadata: meta("baseline"),
      spec: {
        hard: {
          "requests.cpu": "1",
          "requests.memory": "1Gi",
          "requests.ephemeral-storage": "2Gi",
          "limits.cpu": "2",
          "limits.memory": "2Gi",
          "limits.ephemeral-storage": "4Gi",
          pods: "10",
          persistentvolumeclaims: "2",
          "requests.storage": "10Gi",
          services: "5",
          "services.loadbalancers": "0",
          "services.nodeports": "0",
          configmaps: "20",
          secrets: "20",
        },
      },
    },
    {
      apiVersion: "v1",
      kind: "LimitRange",
      metadata: meta("baseline"),
      spec: {
        limits: [
          {
            type: "Container",
            defaultRequest: { cpu: "50m", memory: "128Mi", "ephemeral-storage": "100Mi" },
            default: { cpu: "500m", memory: "256Mi", "ephemeral-storage": "1Gi" },
            max: { cpu: "1", memory: "1Gi", "ephemeral-storage": "2Gi" },
          },
        ],
      },
    },
    networkPolicy(namespace, "default-deny", { ...allNamespaces, policyTypes: ["Ingress", "Egress"] }),
    networkPolicy(namespace, "allow-dns-egress", {
      ...allNamespaces,
      policyTypes: ["Egress"],
      egress: [
        {
          to: [dnsPeer],
          ports: [
            { protocol: "UDP", port: 53 },
            { protocol: "TCP", port: 53 },
          ],
        },
      ],
    }),
    networkPolicy(namespace, "allow-public-egress", { ...allNamespaces, policyTypes: ["Egress"], egress: [{ to: [publicPeer()] }] }),
    networkPolicy(namespace, "allow-ingress-from-envoy", {
      ...allNamespaces,
      policyTypes: ["Ingress"],
      ingress: [
        {
          from: [
            {
              namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "envoy-gateway-system" } },
              podSelector: {
                matchLabels: {
                  "app.kubernetes.io/name": "envoy",
                  "app.kubernetes.io/component": "proxy",
                  "app.kubernetes.io/managed-by": "envoy-gateway",
                },
              },
            },
          ],
        },
      ],
    }),
  ];
  // A tier 1 namespace is marked, and its pods get no public egress at all: only the
  // egress proxy does (tier1Objects).
  // An app with processes gets the wide quota (APP_PROCESSES.wideQuota); every other
  // field of the quota, and the LimitRange, stay the baseline's.
  if (wide) Object.assign(objects.find((o) => o.kind === "ResourceQuota")!.spec!.hard as Record<string, string>, APP_PROCESSES.wideQuota);
  if (tier === 1) {
    if (!config) throw new Error("generator bug: a tier 1 baseline needs the platform configuration");
    objects[0].metadata.labels![annotationKey(config, "tier")] = "1";
    return objects.filter((o) => !(o.kind === "NetworkPolicy" && o.metadata.name === "allow-public-egress"));
  }
  return objects;
}

/** True for an app whose namespace gets the wide quota. */
export const hasWideQuota = (manifest: Manifest): boolean => Boolean(manifest.processes);

// Public addresses only: every private, shared, loopback, link-local (the metadata server),
// documentation, multicast and reserved range is excepted. Pods and Services are in 10.0.0.0/8.
const PUBLIC_EXCEPT = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

// ---------------------------------------------------------------------------------------------
// Per-app objects.

/** The platform configuration as the object builders read it for annotation and label keys. */
type Prefix = Pick<PlatformConfig, "annotationPrefix">;

/** The three Litestream containers of a sqlite app (see LITESTREAM). All are init containers. */
function litestreamContainers(name: string, config: PlatformConfig): Container[] {
  const storage = storageProvider(config);
  const url = storage.replicaUrl(name, config);
  const credential = storage.podCredential(config, "litestream", name);
  const env = storage.litestreamEnv(config, name);
  const container = (containerName: string, args: string[]): Container => ({
    name: containerName,
    image: config.sqlite.litestreamImage,
    imagePullPolicy: "IfNotPresent",
    args,
    ...(env.length ? { env: structuredClone(env) } : {}),
    resources: structuredClone(LITESTREAM.resources),
    securityContext: CONTAINER_SECURITY(),
    volumeMounts: [
      { name: "data", mountPath: SQLITE.mountPath },
      ...(credential ? [{ ...credential.mount }] : []),
      { name: LITESTREAM.tmpVolume, mountPath: "/tmp" },
    ],
  });
  // Lists the snapshot level: fails (403) until the app's grant is applied, so a pod without
  // working backup never starts, even when the volume already holds a database and `restore`
  // would not contact the bucket at all.
  const check = container("backup-check", ["ltx", "-level", "9", url]);
  // Empty volume and a replica: restore it. Database present, or no replica yet: do nothing.
  const restore = container("restore", ["restore", "-if-db-not-exists", "-if-replica-exists", "-integrity-check", "quick", "-o", SQLITE.file, url]);
  const sidecar = { ...container("litestream", ["replicate", SQLITE.file, url]), restartPolicy: "Always" };
  return [check, restore, sidecar];
}

/**
 * The `fetch` sidecar of a static app (see STATIC). A static preview's fetcher is pinned to the
 * site digest its record names (`site`, sha256:<64 hex>, offmenu-fetch's last argument): it serves that upload and
 * no other, whatever else reaches its slot folder, so no preview host can serve another record's upload.
 */
function fetchContainer(name: string, config: PlatformConfig, site: string | null = null): Container {
  const storage = storageProvider(config);
  const credential = storage.podCredential(config, "fetcher", name);
  const env = storage.fetchEnv(config, name);
  return {
    name: STATIC.container,
    image: config.static.image,
    imagePullPolicy: "IfNotPresent",
    command: [...STATIC.command],
    args: [...storage.fetchArgs(name, config), ...(site ? [site] : [])],
    ...(env.length ? { env } : {}),
    restartPolicy: "Always",
    resources: structuredClone(STATIC.resources),
    securityContext: CONTAINER_SECURITY(),
    volumeMounts: [
      { name: STATIC.siteVolume, mountPath: STATIC.siteMount },
      ...(credential ? [{ ...credential.mount }] : []),
      { name: STATIC.fetchTmpVolume, mountPath: "/tmp" },
    ],
  };
}

const podSecurity = (uid: number): PodSecurityContext => ({ runAsNonRoot: true, runAsUser: uid, runAsGroup: uid, seccompProfile: { type: "RuntimeDefault" } });

/** The forward proxy of a tier 1 app (TIER1, egressProxyConfig). */
export function egressProxyDeployment(
  manifest: MetadataInput & Pick<Manifest, "tier" | "egress" | "secrets">,
  config: PlatformConfig,
): KubeObject & { spec: DeploymentSpec } {
  const { name } = manifest;
  const { proxy } = TIER1;
  const envoy = egressProxyConfig(name, manifest.egress?.hosts ?? [], manifest.secrets ?? [], config);
  return {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: appMetadata(manifest, config, proxy.name),
    spec: {
      replicas: 1,
      revisionHistoryLimit: 3,
      selector: { matchLabels: { "app.kubernetes.io/name": proxy.name } },
      strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      template: {
        metadata: {
          labels: { ...proxy.podLabels },
          annotations: { [annotationKey(config, "egressProxyConfig")]: JSON.stringify(sortKeys(envoy)) },
        },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          terminationGracePeriodSeconds: 10,
          securityContext: podSecurity(CONTAINER.uid),
          containers: [
            {
              name: proxy.container,
              image: config.tier1.proxyImage,
              imagePullPolicy: "IfNotPresent",
              command: ["/usr/local/bin/envoy"],
              args: ["--config-path", `${proxy.configMount}/envoy.json`, "--disable-hot-restart", "--log-level", "warning"],
              ports: [
                { name: "connect", containerPort: proxy.connectPort },
                ...(secretsProvider(config).proxyListener === "google" ? [{ name: "google", containerPort: proxy.googlePort }] : []),
              ],
              readinessProbe: { tcpSocket: { port: "connect" }, periodSeconds: 5 },
              resources: structuredClone(proxy.resources),
              securityContext: CONTAINER_SECURITY(),
              volumeMounts: [{ name: proxy.configVolume, mountPath: proxy.configMount, readOnly: true }],
            },
          ],
          volumes: [
            {
              name: proxy.configVolume,
              downwardAPI: {
                items: [{ path: "envoy.json", fieldRef: { fieldPath: `metadata.annotations['${annotationKey(config, "egressProxyConfig")}']` } }],
              },
            },
          ],
          ...(config.dnsForwarder.enabled ? dnsForwarderPod(name, config.dnsForwarder) : {}),
        },
      },
    },
  };
}

/**
 * Everything a tier 1 app has beyond its tier 0 shape, except what its own Deployment
 * carries: the proxy's Deployment and Service, the three NetworkPolicies that make the proxy the
 * app pod's only way out, and the secrets fetcher's ServiceAccount.
 */
export function tier1Objects(manifest: Manifest, config: PlatformConfig): KubeObject[] {
  const { name } = manifest;
  const { proxy } = TIER1;
  const appPods = { matchLabels: { "app.kubernetes.io/name": name } };
  const proxyPods = { matchLabels: { "app.kubernetes.io/name": proxy.name } };
  // The `google` port only for the secrets provider whose fetcher needs it (secret-manager).
  const secrets = secretsProvider(config);
  const withGoogle = secrets.proxyListener === "google";
  const proxyPorts = [{ protocol: "TCP", port: proxy.connectPort }, ...(withGoogle ? [{ protocol: "TCP", port: proxy.googlePort }] : [])];
  const objects: KubeObject[] = [
    egressProxyDeployment(manifest, config),
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: appMetadata(manifest, config, proxy.name),
      spec: {
        type: "ClusterIP",
        selector: { "app.kubernetes.io/name": proxy.name },
        ports: [
          { name: "connect", port: proxy.connectPort, targetPort: "connect" },
          ...(withGoogle ? [{ name: "google", port: proxy.googlePort, targetPort: "google" }] : []),
        ],
      },
    },
    networkPolicy(name, proxy.policies.app, {
      podSelector: appPods,
      policyTypes: ["Egress"],
      egress: [{ to: [{ podSelector: proxyPods }], ports: proxyPorts }],
    }),
    networkPolicy(name, proxy.policies.ingress, {
      podSelector: proxyPods,
      policyTypes: ["Ingress"],
      ingress: [{ from: [{ podSelector: appPods }], ports: proxyPorts }],
    }),
    networkPolicy(name, proxy.policies.public, {
      podSelector: proxyPods,
      policyTypes: ["Egress"],
      egress: [{ to: [publicPeer()], ports: [{ protocol: "TCP", port: 443 }] }],
    }),
  ];
  if (manifest.secrets && secrets.serviceAccount) objects.push(podServiceAccount(manifest, secrets.serviceAccount, config));
  return objects;
}

/**
 * Flux applies with server-side apply, which keeps a field the applier never set. The API
 * server defaults `rollingUpdate` (25%/25%) under RollingUpdate and rejects it under Recreate,
 * so a manifest change that flips the type is refused and stops every app's sync. Two rules
 * prevent that (generate.test.ts):
 * - Only the data fields decide the type: `database: sqlite` or any of `services`.
 *   Every other field, `resources` included, keeps it.
 * - A RollingUpdate states both `rollingUpdate` fields, so Flux owns them and drops them itself
 *   if `database: sqlite` or a service is added later (server-side apply removes a field that its only
 *   owner stops sending).
 */
export function deploymentStrategy(manifest: NormalizedManifest): DeploymentStrategy {
  // One writer on a ReadWriteOnce volume: Recreate starts the new pod only when the old one has
  // exited. A rolling update starts it as soon as the old one is terminating, and on the same
  // node both would mount the volume and run two Litestream replicators on one replica, or
  // two Postgres servers on one data directory. So the data fields (database: sqlite, or
  // any service) decide the type, and nothing else does.
  if (hasVolume(manifest)) return { type: "Recreate" };
  // A static medium pod leaves no room in the baseline quota for a second one, so the old pod
  // is stopped first; so does a tier 1 medium pod, whose egress proxy takes the rest of the CPU
  // limit. Every other pod surges: the new one is ready before the old one stops.
  // A pod with processes is several containers big; it replaces as well.
  const surge = ((manifest.type === "static" || manifest.tier === 1) && manifest.resources !== "small") || manifest.processes ? 0 : 1;
  return { type: "RollingUpdate", rollingUpdate: { maxSurge: surge, maxUnavailable: 1 - surge } };
}

/** A command from the manifest, wrapped by SECRETS_ENV_SCRIPT when the app asks for secretsEnv. */
export const appCommand = (manifest: Manifest, command: string[]): string[] =>
  manifest.secretsEnv ? ["/bin/sh", "-c", SECRETS_ENV_SCRIPT, "offmenu-env", ...command] : [...command];

/** The manifest's env as container variables, sorted by name (after the platform's). */
export const manifestEnv = (manifest: Manifest): EnvVar[] =>
  Object.keys(manifest.env ?? {})
    .sort(byCodeUnit)
    .map((name) => ({ name, value: manifest.env![name] }));

/**
 * Applies command and env to the app container, then adds one container
 * per process and the init container `release`, each a copy of the app container's image,
 * environment and mounts (its secrets, never a Google credential) with its own /tmp, command and size.
 */
function appProcesses(manifest: NormalizedManifest, container: Container, pod: PodSpec): void {
  const env = manifestEnv(manifest);
  if (env.length) container.env = [...(container.env ?? []), ...env];
  if (manifest.command) container.command = appCommand(manifest, manifest.command);
  const copy = (name: string, command: string[], size: "small" | "medium"): Container => ({
    name,
    image: container.image,
    imagePullPolicy: "IfNotPresent",
    command: appCommand(manifest, command),
    ...(container.env ? { env: structuredClone(container.env) } : {}),
    resources: structuredClone(RESOURCES[size]),
    securityContext: CONTAINER_SECURITY(),
    volumeMounts: [
      { name: APP_PROCESSES.tmpVolume(name), mountPath: "/tmp" },
      ...container.volumeMounts.filter((m) => m.name !== "tmp").map((m) => structuredClone(m)),
    ],
  });
  const tmp = (name: string): Volume => ({ name: APP_PROCESSES.tmpVolume(name), emptyDir: { sizeLimit: CONTAINER.tmpSize } });
  for (const name of Object.keys(manifest.processes ?? {}).sort(byCodeUnit)) {
    const process = manifest.processes![name];
    pod.containers.push(copy(name, process.command, process.resources ?? "small"));
    pod.volumes.push(tmp(name));
  }
  if (manifest.release) {
    const name = APP_PROCESSES.releaseContainer;
    pod.initContainers = [...(pod.initContainers ?? []), copy(name, manifest.release.command, manifest.resources)];
    pod.volumes.push(tmp(name));
  }
}

function deployment(
  manifest: NormalizedManifest,
  release: ReleaseRecord | null,
  config: PlatformConfig,
  sleep: Pick<SleepRecord, "asleepSince"> | null = null,
  preview = false,
  previewSite: string | null = null,
): KubeObject {
  const { name } = manifest;
  const isStatic = manifest.type === "static";
  const isWeb = manifest.kind === "web";
  const sqlite = manifest.database === "sqlite";
  const uid = isStatic ? STATIC.uid : CONTAINER.uid;

  const container: Container = {
    name: isWeb ? "web" : "worker",
    image: isStatic ? config.static.image : release!.image,
    imagePullPolicy: "IfNotPresent",
    resources: structuredClone(RESOURCES[manifest.resources]),
    securityContext: CONTAINER_SECURITY(),
    volumeMounts: [{ name: "tmp", mountPath: "/tmp" }],
  };
  if (isWeb) {
    container.ports = [{ name: "http", containerPort: isStatic ? STATIC.port : manifest.port! }];
    if (isStatic) {
      container.readinessProbe = { httpGet: { path: STATIC.readyPath, port: "http" }, periodSeconds: 5 };
      container.livenessProbe = {
        httpGet: { path: STATIC.livePath, port: "http" },
        periodSeconds: 20,
        failureThreshold: 3,
      };
    } else {
      // No assumption about an HTTP path: ready once the declared port accepts connections.
      container.readinessProbe = { tcpSocket: { port: "http" }, periodSeconds: 5 };
    }
  }

  const podSecurityContext = podSecurity(uid);
  const volumes: Volume[] = [{ name: "tmp", emptyDir: { sizeLimit: isStatic ? STATIC.tmpSize : CONTAINER.tmpSize } }];
  const spec: DeploymentSpec = {
    replicas: 1,
    revisionHistoryLimit: 3,
    selector: { matchLabels: { "app.kubernetes.io/name": name } },
    strategy: deploymentStrategy(manifest),
    template: {
      metadata: { labels: { "app.kubernetes.io/name": name, "app.kubernetes.io/part-of": "offmenu" } },
      spec: {
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        terminationGracePeriodSeconds: 10,
        securityContext: podSecurityContext,
        containers: [container],
        volumes,
        ...(config.dnsForwarder.enabled ? dnsForwarderPod(name, config.dnsForwarder) : {}),
      },
    },
  };
  // The pod's storage identity (the storage provider's pod credential): its ServiceAccount,
  // the projected volume and any pod annotation (gcs: the `gcp` volume and the credential file). In the local
  // profile only the ServiceAccount: the pod runs as the same identity, with no token.
  const storage = storageProvider(config);
  const useGcp = (account: PodAccount) => {
    spec.template.spec.serviceAccountName = account;
    const credential = storage.podCredential(config, account, name);
    if (!credential) return;
    volumes.push(credential.volume);
    if (Object.keys(credential.annotations).length) spec.template.metadata.annotations = { ...credential.annotations };
  };

  if (isStatic) {
    // The fetcher's token and credential file reach only `fetch`; nginx reads /site read-only.
    container.volumeMounts.push({ name: STATIC.siteVolume, mountPath: STATIC.siteMount, readOnly: true });
    spec.template.spec.initContainers = [fetchContainer(name, config, preview ? previewSite : null)];
    volumes.push({ name: STATIC.siteVolume, emptyDir: { sizeLimit: STATIC.siteSize } });
    useGcp("fetcher");
    volumes.push({ name: STATIC.fetchTmpVolume, emptyDir: { sizeLimit: STATIC.fetchTmpSize } });
  }

  if (manifest.platform?.read) {
    // The app itself reads platform data, so the credential file and the
    // token reach the app container, read-only. No GOOGLE_* variable: the app knows the fixed path.
    const reader = storage.podCredential(config, "platform-reader", name);
    if (reader) container.volumeMounts.push({ ...reader.mount });
    useGcp("platform-reader");
  }

  if (manifest.tier === 1) {
    // Out only through the proxy; secrets in memory, read-only for the app.
    container.env = proxyEnv(name);
    if (manifest.secrets) {
      // What the secrets provider gives the pod (secret-manager: the fetcher, its memory volume
      // and the secrets ServiceAccount; kubernetes: the one Secret volume and fsGroup), always mounted read-only.
      const parts = secretsProvider(config).podParts(name, manifest.secrets, config);
      if (parts.initContainers.length) spec.template.spec.initContainers = [...parts.initContainers];
      container.volumeMounts.push({ ...parts.appMount });
      volumes.push(...parts.volumes);
      if (parts.serviceAccount) useGcp(parts.serviceAccount);
      if (parts.fsGroup) {
        podSecurityContext.fsGroup = uid;
        podSecurityContext.fsGroupChangePolicy = "OnRootMismatch";
      }
    }
  }

  const services = servicesOf(manifest);
  if (services.length) {
    // One native sidecar per service after any secrets fetcher, the claim
    // only in the sidecars, the URLs in the app's environment (after the proxy variables of a
    // tier 1 app).
    const pod = spec.template.spec;
    podSecurityContext.fsGroup = uid;
    podSecurityContext.fsGroupChangePolicy = "OnRootMismatch";
    pod.terminationGracePeriodSeconds = SERVICES.terminationGracePeriodSeconds;
    pod.initContainers = [...(pod.initContainers ?? []), ...services.map(({ service, major }) => serviceContainer(service, major))];
    container.env = [...(container.env ?? []), ...servicesEnv(services)];
    volumes.push({ name: "data", persistentVolumeClaim: { claimName: SQLITE.claimName } }, ...serviceVolumes(services));
  }

  if (sqlite) {
    podSecurityContext.fsGroup = uid;
    podSecurityContext.fsGroupChangePolicy = "OnRootMismatch";
    container.env = [
      { name: "DATABASE_URL", value: `file:${SQLITE.file}` },
      { name: "DATABASE_PATH", value: SQLITE.file },
    ];
    container.volumeMounts.push({ name: "data", mountPath: SQLITE.mountPath });
    volumes.push({ name: "data", persistentVolumeClaim: { claimName: SQLITE.claimName } });
    // Litestream (LITESTREAM above). The app container gets neither the token nor the
    // credential file; automountServiceAccountToken stays false for the whole pod. A
    // preview gets none of it: no backup, no restore, no Google identity.
    if (!preview) {
      const pod = spec.template.spec;
      pod.terminationGracePeriodSeconds = LITESTREAM.terminationGracePeriodSeconds;
      pod.initContainers = litestreamContainers(manifest.name, config);
      useGcp("litestream");
      volumes.push({ name: LITESTREAM.tmpVolume, emptyDir: { sizeLimit: LITESTREAM.tmpSize } });
    }
  }

  // Command, env, processes, release, secretsEnv (APP_PROCESSES). Last, so every
  // container copies the app container's final environment and mounts.
  if (!isStatic) appProcesses(manifest, container, spec.template.spec);

  const metadata = appMetadata(manifest, config);
  if (sleep) {
    // The sleep controller owns replicas from here on (SLEEP above); the pod template is unchanged,
    // so publishing a sleep record restarts nothing.
    delete spec.replicas;
    metadata.annotations[annotationKey(config, "asleepSince")] = sleep.asleepSince;
  }
  // A preview sleeps after PREVIEW.idleMinutes without a permitted visit (platform/sleep).
  if (preview) metadata.annotations[annotationKey(config, "idleMinutes")] = String(PREVIEW.idleMinutes);
  return { apiVersion: "apps/v1", kind: "Deployment", metadata, spec };
}

/** The waking page of a sleeping web app (SLEEP above): Envoy's own 503 on its route, replaced. */
export function wakePolicy(manifest: MetadataInput, config: Prefix): KubeObject & { spec: WakePolicySpec } {
  return {
    apiVersion: "gateway.envoyproxy.io/v1alpha1",
    kind: "BackendTrafficPolicy",
    metadata: appMetadata(manifest, config),
    spec: {
      targetRefs: [{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: manifest.name }],
      responseOverride: [
        {
          match: { statusCodes: [{ type: "Value", value: 503 }] },
          source: "Local",
          response: {
            statusCode: 503,
            contentType: "text/html; charset=utf-8",
            header: {
              set: [
                { name: "Retry-After", value: SLEEP.retryAfterSeconds },
                { name: "Cache-Control", value: "no-store" },
              ],
            },
            body: { type: "Inline", inline: SLEEP.page },
          },
        },
      ],
    },
  };
}

/**
 * The archived page of an archived web app (ARCHIVE above). Like wakePolicy, but no
 * Retry-After (nothing will come up by itself) and the archived page.
 */
export function archivedPolicy(manifest: MetadataInput, config: Prefix): KubeObject & { spec: WakePolicySpec } {
  const policy = wakePolicy(manifest, config);
  const response = policy.spec.responseOverride[0].response;
  response.header.set = [{ name: "Cache-Control", value: "no-store" }];
  response.body.inline = ARCHIVE.page;
  return policy;
}

/** The identity of the Litestream or fetch containers: its projected token is the only one in the pod. */
function podServiceAccount(manifest: MetadataInput, name: string, config: Prefix): KubeObject {
  return {
    apiVersion: "v1",
    kind: "ServiceAccount",
    metadata: appMetadata(manifest, config, name),
    automountServiceAccountToken: false,
  };
}

/** The claim `data` of a sqlite app. Exported for reaper/act.ts: a restore from an archive snapshot creates exactly this claim (plus its data source) before Flux applies it. */
export function persistentVolumeClaim(
  manifest: Manifest,
  config: Pick<PlatformConfig, "annotationPrefix" | "snapshots">,
  { preview = false }: { preview?: boolean } = {},
): KubeObject {
  const metadata = appMetadata(manifest, config, SQLITE.claimName);
  // A preview's claim holds test data of a short-lived copy: removed with its record, never snapshotted.
  if (!preview) metadata.annotations[PRUNE_ANNOTATION] = PRUNE_DISABLED;
  // The claim of an app with services is larger (a database, its write-ahead log, a
  // queue), carries the daily snapshot's label, and is ReadWriteOncePod: a deleted or evicted pod's
  // replacement waits until the old pod has released the volume. With ReadWriteOnce both pods would
  // mount it on the same node, and the new Postgres would take the old one's lock file for stale
  // (each server is PID 1 of its own container) and start a second server on the same data. A
  // rollout is Recreate anyway; this covers every other way a pod is replaced. A sqlite app's claim
  // is as before (a claim's access modes cannot change).
  const services = servicesOf(manifest).length > 0;
  // The label is snapshots.backupLabel (today `<annotationPrefix>backup: daily`); the daily snapshot
  // job (platform/services/backup) takes exactly the claims that carry it.
  const backup = backupLabelOf(config);
  if (services && !preview) metadata.labels[backup.key] = backup.value;
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata,
    spec: {
      accessModes: [services ? "ReadWriteOncePod" : "ReadWriteOnce"],
      resources: { requests: { storage: services ? SERVICES.claimSize : SQLITE.storage } },
    },
  };
}

function service(manifest: NormalizedManifest, config: Prefix): KubeObject {
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: appMetadata(manifest, config),
    spec: {
      type: "ClusterIP",
      selector: { "app.kubernetes.io/name": manifest.name },
      ports: [{ name: "http", port: 80, targetPort: "http" }],
    },
  };
}

function httpRoute(manifest: NormalizedManifest, config: PlatformConfig, host: string = hostFor(manifest.name, config)): KubeObject {
  return {
    apiVersion: "gateway.networking.k8s.io/v1",
    kind: "HTTPRoute",
    metadata: appMetadata(manifest, config),
    spec: {
      parentRefs: [structuredClone(config.gatewayParentRef)],
      hostnames: [host],
      rules: [
        {
          matches: [{ path: { type: "PathPrefix", value: "/" } }],
          // Envoy removes the token after the SecurityPolicy's JWT and RBAC filters have run, so
          // the app never sees it (platform/envoy/echo/httproute.yaml), and tells the app the scheme
          // the browser used (IDENTITY.forwardedProto).
          filters: [
            {
              type: "RequestHeaderModifier",
              requestHeaderModifier: { set: [forwardedProtoHeader(config)], remove: [config.jwt.tokenHeader] },
            },
          ],
          backendRefs: [{ kind: "Service", name: manifest.name, port: 80 }],
        },
      ],
    },
  };
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function securityPolicy(manifest: NormalizedManifest, config: PlatformConfig, provider: IdentityProvider = identityProvider(config)): KubeObject {
  const { jwt } = config;
  const { claims } = provider;
  const spec: SecurityPolicySpec = {
    targetRefs: [{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: manifest.name }],
    jwt: {
      providers: [
        {
          name: jwt.provider,
          issuer: jwt.issuer,
          audiences: [jwt.audience],
          extractFrom: { headers: [{ name: jwt.tokenHeader }] },
          remoteJWKS: {
            uri: jwt.jwksUri,
            cacheDuration: jwt.cacheDuration,
            failedRefetchDuration: jwt.failedRefetchDuration,
          },
          claimToHeaders: identityClaims(manifest, config, provider),
        },
      ],
    },
  };
  // A web app always has access (manifest/schema.json), and only a web app gets a SecurityPolicy.
  const { access } = manifest as { access: NonNullable<Manifest["access"]> };
  // everyone: true has no authorization block. The JWT requirement alone admits any token that
  // verifies (signature, issuer, audience, expiry) and rejects a missing or bad one with 401. An
  // Allow rule whose principal is the provider with no claims is NOT equivalent: Envoy Gateway
  // v1.10.0 builds no predicate for it and the RBAC config fails validation.
  if (!access.everyone) {
    const allow = (name: string, claim: { name: string; valueType: string }, values: string[]): AuthorizationRule => ({
      name,
      action: "Allow",
      principal: { jwt: { provider: jwt.provider, claims: [{ ...claim, values: [...values].sort(byCodeUnit) }] } },
    });
    const rules: AuthorizationRule[] = [];
    if (access.groups) rules.push(allow("allow-groups", { name: claims.groups, valueType: "StringArray" }, access.groups));
    if (access.users) rules.push(allow("allow-users", { name: claims.username, valueType: "String" }, access.users));
    if (access.serviceAccounts) {
      if (!claims.serviceAccount) throw new Error(`${manifest.name}: access.serviceAccounts: the ${provider.name} identity provider has no service accounts`);
      rules.push(allow("allow-service-accounts", { name: claims.serviceAccount.claim, valueType: claims.serviceAccount.valueType }, access.serviceAccounts));
    }
    spec.authorization = { defaultAction: "Deny", rules };
  }
  return {
    apiVersion: "gateway.envoyproxy.io/v1alpha1",
    kind: "SecurityPolicy",
    metadata: appMetadata(manifest, config),
    spec,
  };
}

// ---------------------------------------------------------------------------------------------
// Input checks. generate() trusts nothing: each manifest must be valid AND already normalized.

function checkManifests(manifests: unknown, config: PlatformConfig, provider: IdentityProvider): asserts manifests is NormalizedManifest[] {
  if (!Array.isArray(manifests)) {
    throw new Error("manifests must be an array of normalized manifests");
  }
  const names = new Set();
  // settingsFrom has no tier rule; generate() refuses tier 1 itself, with the secrets provider's own line.
  const settings = settingsFrom(config, provider);
  for (const [i, manifest] of manifests.entries()) {
    const errors = validateManifest(manifest, { settings });
    if (errors.length) {
      throw new Error(`manifest ${i}: invalid:\n  ${errors.map(formatError).join("\n  ")}`);
    }
    if (JSON.stringify(manifest) !== JSON.stringify(normalize(manifest, { settings }))) {
      throw new Error(`manifest ${manifest.name}: not normalized; pass it through normalize() first`);
    }
    // validateManifest above holds the reserved names and platform access (the schema).
    const { name } = manifest;
    if (names.has(name)) {
      throw new Error(`manifest ${name}: two manifests have this name`);
    }
    names.add(name);
  }
}

function checkReleases(releases: unknown, config: PlatformConfig): asserts releases is Record<string, ReleaseRecord> {
  if (!releases || typeof releases !== "object" || Array.isArray(releases)) {
    throw new Error("releases must be a plain object { <app name>: { image } }");
  }
  for (const [name, release] of Object.entries(releases)) {
    if (!APP_NAME.test(name)) {
      throw new Error(`release ${JSON.stringify(name)}: not an app name`);
    }
    checkRelease(name, release, config);
  }
}

// ---------------------------------------------------------------------------------------------
// Invariants over the whole output, checked before generate() returns, and by the tests.

// A process container's name (manifest/schema.json `processes`).
const PROCESS_NAME = /^(?=.{1,20}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
// A secret name (manifest/schema.json `secrets`), and the shape of a variable name in an app's env.
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * An app container's environment is the platform's variables for the pod (`want`, in
 * order), then only plain NAME=value pairs the platform does not set (the manifest's env).
 */
function appEnvOk(env: EnvVar[] | undefined, want: EnvVar[]): boolean {
  const list = env ?? [];
  if (emit(list.slice(0, want.length)) !== emit(want)) return false;
  return list
    .slice(want.length)
    .every(
      (e) =>
        Object.keys(e).sort().join() === "name,value" &&
        typeof e.value === "string" &&
        ENV_NAME.test(e.name) &&
        !RESERVED_ENV.has(e.name) &&
        !/^(OFFMENU_|GOOGLE_|KUBERNETES_|CLOUDSDK_)/.test(e.name),
    );
}

// imagePullSecrets too, for every secrets provider (pulls are the nodes' job; no credential in an app namespace).
const forbiddenPodField = (spec: PodSpec) =>
  ["hostNetwork", "hostPID", "hostIPC", "hostUsers", "shareProcessNamespace", "nodeName", "imagePullSecrets"].find((k) => k in spec);

/** A preview's folder (its slot, <app>-pv<k>) and what it is a preview of. */
export interface PreviewFolder {
  app: string;
  number: number;
  /** The record's site digest (a static preview's), which its fetcher is pinned to; absent: any pin of that shape. */
  site?: string | null;
}

/**
 * Throws if any object breaks a platform rule. `objects` is [{ dir, object }], dir being the app
 * name or PLATFORM_DIR. `storageApps`: the apps whose pod reaches storage (usesStorage); in the local
 * profile exactly these have `allow-storage-egress`. `previews`: the folders that are
 * previews, { <app>-pv<k>: { app, number } }; every other folder is an app's.
 */
export function checkInvariants(
  entries: InvariantEntry[],
  config: PlatformConfig,
  appNames: Set<string>,
  storageApps: Set<string> = new Set(),
  previews: Map<string, PreviewFolder> = new Map(),
): void {
  checkInvariantsWith(identityProvider(config), entries, config, appNames, storageApps, previews);
}

/**
 * checkInvariants with an identity provider given: the configuration's (checkInvariants), or a test-only
 * provider (generateWith; like it, no tool calls this). The SecurityPolicy rules, and "the cloud profile never trusts the local
 * stand-in", hold whatever the provider.
 */
export function checkInvariantsWith(
  provider: IdentityProvider,
  entries: InvariantEntry[],
  config: PlatformConfig,
  appNames: Set<string>,
  storageApps: Set<string>,
  previews: Map<string, PreviewFolder>,
): void {
  const fail: (entry: InvariantEntry, message: string) => never = (entry, message) => {
    const { kind, metadata } = entry.object;
    throw new Error(`invariant: ${entry.dir}/${kind}/${metadata?.namespace ?? ""}/${metadata?.name}: ${message}`);
  };
  if (!provider.profiles.includes(config.profile))
    throw new Error(`invariant: the ${provider.name} identity provider never runs in the ${config.profile} profile`);
  checkAccessKinds(provider);
  const kinds = allowedKinds(provider);
  // A kind of another identity provider never appears (the local profile has no Twingate objects).
  const foreign = new Map<string, IdentityProvider>();
  for (const other of identityProviders()) {
    for (const kind of Object.keys(other.accessKinds)) if (!Object.hasOwn(provider.accessKinds, kind)) foreign.set(kind, other);
  }
  const { claims } = provider;
  const local = config.profile === "local";
  // The storage provider's pod side (providers/storage/), which the pods below must match.
  const storage = storageProvider(config);
  // The secrets provider's pod side (providers/secrets/), likewise.
  const secrets = secretsProvider(config);
  const asleepKey = annotationKey(config, "asleepSince");
  const proxyConfigKey = annotationKey(config, "egressProxyConfig");
  const credentialsKey = annotationKey(config, "gcpCredentials");
  const previewOfKey = annotationKey(config, "previewOf");
  const idleKey = annotationKey(config, "idleMinutes");
  const backupKey = backupLabelOf(config).key;
  const seen = new Set();
  // The previews as a whole. Each folder is its
  // parent's slot <app>-pv<1-5>, the parent is an app of this output, no two previews share a host or a slot, at
  // most PREVIEW.maxPerApp per parent and PREVIEW.maxTotal in all.
  const hosts = new Set<string>();
  const perParent = new Map<string, number>();
  for (const [dir, { app, number }] of previews) {
    const slot = slotOf(dir);
    if (!slot || slot.app !== app || dir !== previewName(app, slot.slot))
      throw new Error(`invariant: preview ${dir}: its folder is not a slot <app>-pv<1-5> of ${app}`);
    // The admission policy's appNameOk holds for every namespace: a slot must pass it too (reserved names and prefixes).
    const nameProblem = slotNameProblem(dir);
    if (nameProblem) throw new Error(`invariant: preview ${dir}: not a namespace the admission policy admits: ${nameProblem}`);
    if (!appNames.has(app) || previews.has(app)) throw new Error(`invariant: preview ${dir}: its parent ${app} is not an app of this output`);
    if (!Number.isSafeInteger(number) || !PREVIEW_NUMBER.test(String(number))) throw new Error(`invariant: preview ${dir}: number ${number}`);
    const host = previewHost(app, number, config);
    if (hosts.has(host)) throw new Error(`invariant: preview ${dir}: two previews share the host ${host}`);
    hosts.add(host);
    perParent.set(app, (perParent.get(app) ?? 0) + 1);
  }
  for (const [app, count] of perParent) {
    if (count > PREVIEW.maxPerApp) throw new Error(`invariant: ${app} has ${count} previews, more than ${PREVIEW.maxPerApp}`);
  }
  if (previews.size > PREVIEW.maxTotal) throw new Error(`invariant: ${previews.size} previews, more than ${PREVIEW.maxTotal}`);
  // The apps whose Deployment is marked asleep (SLEEP); only they may have a waking page.
  const asleepApps = new Set(
    entries.filter(({ object }) => object.kind === "Deployment" && Object.hasOwn(object.metadata?.annotations ?? {}, asleepKey)).map(({ dir }) => dir),
  );
  const deployedApps = new Set(
    entries.filter(({ object }) => object.kind === "Deployment" && object.metadata?.name === object.metadata?.namespace).map(({ dir: d }) => d),
  );
  // The tier 1 apps, by their Namespace's mark (the label `tier`).
  const tier1Apps = new Set(
    entries.filter(({ object }) => object.kind === "Namespace" && object.metadata?.labels?.[annotationKey(config, "tier")] === "1").map(({ dir: d }) => d),
  );
  // Tier 1 only with a secrets provider that holds tier 1 apps (not `none`).
  const tier1 = entries.find(({ dir, object }) => object.kind === "Namespace" && tier1Apps.has(dir));
  if (tier1 && !secrets.tier1) fail(tier1, local ? "the local profile has no tier 1 apps" : "providers.secrets none has no tier 1 apps");
  if (local) {
    for (const app of storageApps) {
      const namespace = entries.find(({ dir, object }) => dir === app && object.kind === "Namespace");
      if (namespace && !entries.some(({ dir, object }) => dir === app && object.kind === "NetworkPolicy" && object.metadata.name === LOCAL_STORAGE.policy))
        fail(namespace, `an app whose pod reaches storage (usesStorage) has ${LOCAL_STORAGE.policy}`);
    }
  }
  for (const entry of entries) {
    const { dir, object } = entry;
    const { kind, apiVersion, metadata } = object;
    const owner = foreign.get(kind);
    if (owner) fail(entry, `the ${config.profile} profile has no ${owner.label} objects (identity provider ${provider.name})`);
    if (!Object.hasOwn(kinds, kind) || kinds[kind] !== apiVersion) {
      fail(entry, `kind ${apiVersion} ${kind} is not allowed`);
    }
    const key = `${kind}/${metadata.namespace ?? ""}/${metadata.name}`;
    if (seen.has(key)) fail(entry, "two objects with the same kind, namespace and name");
    seen.add(key);

    const isPlatform = dir === PLATFORM_DIR;
    if (!isPlatform && !appNames.has(dir)) fail(entry, "unknown output folder");
    // A preview stays on the wildcard resource, like an app without groups.
    if (previews.has(dir) && Object.hasOwn(provider.accessKinds, kind)) fail(entry, `a preview has no ${provider.label} object of its own`);
    if (Object.hasOwn(provider.accessKinds, kind)) {
      provider.checkAccessObject(entry, config, (message) => fail(entry, message));
      continue;
    }
    if (isPlatform) fail(entry, `the platform folder holds ${provider.label} access objects only`);
    if (kind === "Namespace") {
      if (metadata.name !== dir || "namespace" in metadata) fail(entry, "namespace name");
      // A slot namespace names its parent and is pruned with its record; no other namespace says
      // preview-of, and the names previews never use are never generated (the schema reserves them for apps too).
      const previewOf = metadata.annotations?.[previewOfKey];
      const folder = previews.get(dir);
      if (/-pv[06-9]$|-pr-[0-9]+$/.test(metadata.name)) fail(entry, "a namespace ending in -pv0, -pv6 to -pv9 or -pr-<digits> is never generated");
      if (folder) {
        if (previewOf !== folder.app) fail(entry, `a preview namespace carries ${previewOfKey}: ${folder.app}`);
        if (Object.hasOwn(metadata.labels ?? {}, annotationKey(config, "tier"))) fail(entry, "a preview namespace has no tier label");
        if (Object.hasOwn(metadata.annotations ?? {}, PRUNE_ANNOTATION)) fail(entry, "a preview namespace is pruned with its record (no prune: disabled)");
      } else {
        if (previewOf !== undefined) fail(entry, `only a preview namespace carries ${previewOfKey}`);
        if (slotOf(metadata.name)) fail(entry, "a namespace of the slot form <app>-pv<1-5> is a preview's");
      }
    } else if (metadata.namespace !== dir) {
      fail(entry, `namespace must be ${dir}`);
    }
    if (kind === "NetworkPolicy" && Object.values(TIER1.proxy.policies).includes(metadata.name)) {
      if (!tier1Apps.has(dir)) fail(entry, "the egress proxy's NetworkPolicies only in a tier 1 namespace");
    }
    if (kind === "NetworkPolicy" && metadata.name === LOCAL_STORAGE.policy) {
      if (!local) fail(entry, `${LOCAL_STORAGE.policy} only in the local profile`);
      if (!storageApps.has(dir)) fail(entry, `${LOCAL_STORAGE.policy} only for an app whose pod reaches storage (usesStorage)`);
      if (emit(object) !== emit(storageEgressPolicy(dir, config))) fail(entry, `${LOCAL_STORAGE.policy} is exactly the platform's (storageEgressPolicy)`);
    }
    if (kind === "NetworkPolicy" && metadata.name === "allow-public-egress" && tier1Apps.has(dir)) {
      fail(entry, "a tier 1 namespace has no allow-public-egress: its app reaches out only through its proxy");
    }
    if (kind === "Service" && metadata.name === TIER1.proxy.name) {
      if (!tier1Apps.has(dir)) fail(entry, "the egress proxy's Service only in a tier 1 namespace");
    }
    if (kind === "Service" && object.spec!.type !== "ClusterIP") fail(entry, "Service type must be ClusterIP");
    if (kind === "Service" && ("externalIPs" in object.spec! || "externalName" in object.spec!)) fail(entry, "external Service");
    if (kind === "HTTPRoute") {
      const folder = previews.get(dir);
      const host = folder ? previewHost(folder.app, folder.number, config) : hostFor(dir, config);
      if (JSON.stringify(object.spec!.hostnames) !== JSON.stringify([host])) fail(entry, `hostnames must be [${host}]`);
      if (JSON.stringify(object.spec!.parentRefs) !== JSON.stringify([config.gatewayParentRef])) fail(entry, "parentRefs");
      // The token removed and the scheme set, and no other header added or changed.
      const scheme = forwardedProtoHeader(config);
      const filters = { type: "RequestHeaderModifier", requestHeaderModifier: { set: [scheme], remove: [config.jwt.tokenHeader] } };
      if (!(object.spec!.rules ?? []).every((r) => emit(r.filters) === emit([filters]))) {
        fail(entry, `every rule's only filter sets ${scheme.name}: ${scheme.value} and removes ${config.jwt.tokenHeader}`);
      }
    }
    if (kind === "SecurityPolicy") {
      const providers = object.spec!.jwt?.providers ?? [];
      if (providers.length !== 1 || providers[0].remoteJWKS?.uri !== config.jwt.jwksUri || providers[0].issuer !== config.jwt.issuer) {
        fail(entry, "JWT provider must be the platform's");
      }
      // Invariant 7: whatever the configuration says, a cloud installation never trusts the local stand-in.
      if (!local && (providers[0].issuer === LOCAL.issuer || cloudKeySetProblem(providers[0].remoteJWKS?.uri ?? ""))) {
        fail(entry, `the cloud profile never trusts the local stand-in: issuer not ${LOCAL.issuer}, key set https:// outside the cluster`);
      }
      if (object.spec!.authorization && object.spec!.authorization.defaultAction !== "Deny") fail(entry, "default Deny");
      // X-User always, then optionally the ID, then optionally the groups (IDENTITY).
      // Which app may have which is the manifest's (identity, platform.visitorGroups), held by the
      // schema and the gate; here only the shape.
      // The username header is USER_HEADER whatever the configuration says (the Gateway removes a client's copy of exactly that one).
      const fixed = { ...config, jwt: { ...config.jwt, userHeader: USER_HEADER } };
      const allowed = [{}, { id: true }, { groups: true }, { id: true, groups: true }].map((identity) => emit(identityClaims({ identity }, fixed, provider)));
      if (!allowed.includes(emit(providers[0]?.claimToHeaders ?? null))) {
        fail(
          entry,
          `claimToHeaders must be ${claims.username} to ${USER_HEADER}, optionally followed by ${claims.id} to ${IDENTITY.id.header}, then optionally ${claims.groups} to ${IDENTITY.groups.header}`,
        );
      }
      // Allow rules name only the platform's token and the provider's claims, each with its type.
      const ruleClaims: [string, string][] = [
        [claims.groups, "StringArray"],
        [claims.username, "String"],
        ...(claims.serviceAccount ? [[claims.serviceAccount.claim, claims.serviceAccount.valueType] as [string, string]] : []),
      ];
      const claimKey = (name: unknown, valueType: unknown) => JSON.stringify([name ?? null, valueType ?? null]);
      const known = new Set(ruleClaims.map(([name, valueType]) => claimKey(name, valueType)));
      for (const rule of (object.spec!.authorization?.rules ?? []) as Partial<AuthorizationRule>[]) {
        const jwt = rule?.principal?.jwt;
        if (rule?.action !== "Allow" || jwt?.provider !== config.jwt.provider || !Array.isArray(jwt.claims) || !jwt.claims.length)
          fail(entry, `every authorization rule allows on the platform token ${config.jwt.provider}'s claims`);
        for (const claim of jwt!.claims) {
          if (!known.has(claimKey(claim?.name, claim?.valueType)))
            fail(
              entry,
              `an Allow rule matches only the ${provider.name} identity provider's claims: ${ruleClaims.map(([name, valueType]) => `${name} (${valueType})`).join(", ")}`,
            );
        }
      }
    }
    if (kind === "BackendTrafficPolicy") {
      // The archived page only for an app with no Deployment at all (an archived app).
      const archivedSpec = archivedPolicy({ name: dir, owner: "-" }, config).spec;
      if (metadata.name === dir && emit(object.spec) === emit(archivedSpec)) {
        if (deployedApps.has(dir)) fail(entry, "the archived page only for an app with no Deployment");
      } else {
        if (!asleepApps.has(dir)) fail(entry, "a BackendTrafficPolicy only for an app whose Deployment is asleep");
        if (metadata.name !== dir) fail(entry, "the only BackendTrafficPolicy is the platform's waking page on the app's own route");
      }
    }
    if (kind === "ServiceAccount" && previews.has(dir) && ![`default`, STATIC.serviceAccount].includes(metadata.name)) {
      fail(entry, `a preview's only ServiceAccounts are default and ${STATIC.serviceAccount} (no Litestream, platform reader or secrets identity)`);
    }
    if (kind === "PersistentVolumeClaim" && previews.has(dir)) {
      const pvc = object as KubeObject & { spec?: { dataSource?: unknown; dataSourceRef?: unknown } };
      if (Object.hasOwn(metadata.labels ?? {}, backupKey)) fail(entry, "a preview's claim is never snapshotted (no backup label)");
      if (Object.hasOwn(metadata.annotations ?? {}, PRUNE_ANNOTATION)) fail(entry, "a preview's claim is pruned with its record (no prune: disabled)");
      if (pvc.spec?.dataSource !== undefined || pvc.spec?.dataSourceRef !== undefined) fail(entry, "a preview's claim starts empty (no data source)");
    }
    if (kind === "ServiceAccount") {
      const reader = PLATFORM_READ.apps.includes(dir) ? [PLATFORM_READ.serviceAccount] : [];
      const secretsAccount = tier1Apps.has(dir) && secrets.serviceAccount ? [secrets.serviceAccount] : [];
      if (
        !["default", LITESTREAM.serviceAccount, STATIC.serviceAccount, ...reader, ...secretsAccount].includes(metadata.name) ||
        object.automountServiceAccountToken !== false
      ) {
        fail(
          entry,
          `ServiceAccounts are default, ${LITESTREAM.serviceAccount} and ${STATIC.serviceAccount} only (and ${PLATFORM_READ.serviceAccount} in ${PLATFORM_READ.apps.join(", ")}), with automountServiceAccountToken: false`,
        );
      }
    }
    if (kind === "Deployment" && metadata.name === TIER1.proxy.name) {
      // The proxy is the platform's Deployment exactly; only its Envoy configuration
      // (the annotation) depends on the manifest, and it must name this app.
      if (!tier1Apps.has(dir)) fail(entry, "the egress proxy only in a tier 1 namespace");
      const text = object.spec?.template?.metadata?.annotations?.[proxyConfigKey];
      let envoy = null;
      // No annotation (undefined) fails to parse as well.
      try {
        envoy = JSON.parse(text as string);
      } catch {
        fail(entry, "the egress proxy's configuration annotation is not JSON");
      }
      if (envoy?.node?.cluster !== dir) fail(entry, "the egress proxy's configuration names another app");
      const want = egressProxyDeployment({ name: dir, owner: "-", tier: 1 }, config).spec;
      want.template.metadata.annotations![proxyConfigKey] = text as string;
      if (emit(object.spec) !== emit(want)) fail(entry, "the egress proxy Deployment is exactly the platform's (egressProxyDeployment)");
      continue;
    }
    if (kind === "Deployment") {
      const deploymentAnnotations = metadata.annotations ?? {};
      const isPreview = previews.has(dir);
      for (const key of Object.keys(deploymentAnnotations)) {
        if (![annotationKey(config, "owner"), annotationKey(config, "coOwner"), asleepKey, ...(isPreview ? [idleKey] : [])].includes(key))
          fail(entry, `Deployment annotation ${key}`);
      }
      // A preview sleeps after the fixed idle time, which nothing else may set.
      if (isPreview && (deploymentAnnotations[idleKey] !== String(PREVIEW.idleMinutes) || !Object.hasOwn(deploymentAnnotations, asleepKey)))
        fail(entry, `a preview's Deployment carries ${asleepKey} and ${idleKey}: "${PREVIEW.idleMinutes}"`);
      if (Object.hasOwn(deploymentAnnotations, asleepKey)) {
        // Replicas belong to the sleep controller; Flux must not send them.
        if ("replicas" in object.spec!) fail(entry, "an asleep Deployment states no replicas (the sleep controller owns them)");
        if (!ISO_UTC.test(deploymentAnnotations[asleepKey])) fail(entry, `${asleepKey} must be an ISO UTC time`);
      } else if (object.spec!.replicas !== 1) {
        fail(entry, "replicas must be 1");
      }
      const pod = object.spec!.template!.spec;
      const bad = forbiddenPodField(pod);
      if (bad) fail(entry, `pod spec sets ${bad}`);
      if (pod.automountServiceAccountToken !== false || pod.securityContext?.runAsNonRoot !== true) fail(entry, "pod security");
      if (!(pod.securityContext.runAsUser > 0)) fail(entry, "runAsUser");
      if (pod.securityContext?.seccompProfile?.type !== "RuntimeDefault") fail(entry, "seccomp");
      // No resolver of the app's choosing; the forwarder's exactly when it is on.
      const dns = Object.fromEntries(["dnsPolicy", "dnsConfig"].filter((k) => k in pod).map((k) => [k, pod[k as keyof PodDns]]));
      const wantDns = config.dnsForwarder.enabled ? dnsForwarderPod(dir, config.dnsForwarder) : {};
      if (emit(dns) !== emit(wantDns)) fail(entry, "dnsPolicy and dnsConfig must be the platform's");
      const { type, rollingUpdate, ...rest } = object.spec!.strategy ?? {};
      const stated =
        type === "Recreate"
          ? rollingUpdate === undefined
          : type === "RollingUpdate" && Number.isInteger(rollingUpdate?.maxSurge) && Number.isInteger(rollingUpdate?.maxUnavailable);
      if (!stated || Object.keys(rest).length)
        fail(entry, "strategy must be Recreate alone, or RollingUpdate with maxSurge and maxUnavailable (deploymentStrategy)");
      // The one projected volume allowed is the storage provider's credential volume (gcs: `gcp`, the
      // token for the workload pool and the credential file; s3: `aws`, the token for the pinned audience), exactly
      // as generated, and only in a pod that runs as an account with that credential.
      const gcp = (pod.volumes ?? []).filter((v) => "projected" in v);
      const credentialVolume = storage.podCredential(config, "fetcher", dir)?.volume ?? null;
      if (local) {
        if (gcp.length) fail(entry, "the local profile has no Google identity: no projected volume");
        if (Object.keys(object.spec!.template!.metadata?.annotations ?? {}).length) fail(entry, "the local profile has no Google identity: no pod annotation");
        for (const c of [...(pod.initContainers ?? []), ...pod.containers]) {
          if ((c.env ?? []).some((e) => e.name.startsWith("GOOGLE_"))) fail(entry, "the local profile has no Google identity: no GOOGLE_* variable");
          const mount = (c.volumeMounts ?? []).find((m) => m.name === LITESTREAM.gcpVolume || m.name === storage.credentialVolume);
          if (mount) fail(entry, `the local profile has no Google identity: no ${mount.name} mount`);
        }
      }
      if (storage.name === "s3") {
        // Threat T12: no static key in an app namespace. The local profile's Litestream
        // placeholder (litestreamEnv) is checked whole below; the web-identity names only where generated.
        for (const c of [...(pod.initContainers ?? []), ...pod.containers]) {
          const generated = LITESTREAM.containers.includes(c.name) || c.name === STATIC.container;
          for (const e of c.env ?? []) {
            if (!generated && new RegExp(S3_APP_ENV_REFUSED).test(e.name))
              fail(entry, `${e.name} only in the Litestream and fetch containers, as generated: no static key and no S3 credential in an app's container`);
          }
        }
      }
      for (const volume of pod.volumes ?? []) {
        const types = Object.keys(volume).filter((k) => k !== "name");
        // A Secret volume only with the kubernetes secrets provider, whose checkPod pins it.
        const allowedTypes = ["emptyDir", "persistentVolumeClaim", "projected", ...(secrets.volumeType ? [secrets.volumeType] : [])];
        if (types.length !== 1 || !allowedTypes.includes(types[0])) {
          fail(entry, `volume type ${types.join(",")} is not allowed`);
        }
        if (types[0] === "projected" && (credentialVolume === null || emit(volume) !== emit(credentialVolume))) {
          fail(
            entry,
            storage.name === "gcs"
              ? "the only projected volume is gcp: the litestream token for the workload pool and the credential file"
              : `the only projected volume is ${storage.credentialVolume}: the pod's token for the pinned audience, at most an hour`,
          );
        }
      }
      const isFetch = (c: Container) => c.name === STATIC.container;
      const isStaticPod = (pod.initContainers ?? []).some(isFetch);
      // The secrets fetcher (secret-manager's init container), checked whole by the provider below.
      const isSecrets = (c: Container) => secrets.fetcher !== null && c.name === secrets.fetcher;
      const isSecretsPod = (pod.initContainers ?? []).some(isSecrets);
      // The service sidecars (SERVICES).
      // includes() is the membership test that tells a service sidecar from any other container name.
      const isService = (c: Container) => (SERVICE_NAMES as string[]).includes(c.name);
      // The release init container, last of all, run once (APP_PROCESSES).
      const isRelease = (c: Container) => c.name === APP_PROCESSES.releaseContainer;
      const inits = pod.initContainers ?? [];
      const releaseAt = inits.findIndex(isRelease);
      if (releaseAt !== -1 && (releaseAt !== inits.length - 1 || inits.filter(isRelease).length !== 1))
        fail(entry, "the release init container is the last init container, once");
      if (releaseAt !== -1 && inits.some((c) => LITESTREAM.containers.includes(c.name) || c.name === STATIC.container))
        fail(entry, "a release command does not mix with Litestream or the static fetcher");
      const beforeRelease = (c: Container) => !isRelease(c);
      const podServices: { service: ServiceName }[] = [];
      for (const c of (pod.initContainers ?? []).filter(isService)) podServices.push({ service: c.name as ServiceName });
      if (podServices.length) {
        const order = podServices.map((s) => SERVICE_NAMES.indexOf(s.service));
        if (order.some((n, i) => i > 0 && n <= order[i - 1])) fail(entry, "each service at most once, in the platform's order");
        const first = (pod.initContainers ?? []).findIndex(isService);
        if (
          (pod.initContainers ?? [])
            .slice(first)
            .filter(beforeRelease)
            .some((c) => !isService(c))
        )
          fail(entry, "the service sidecars come last among the init containers (before a release init container)");
        if ((pod.initContainers ?? []).some((c) => LITESTREAM.containers.includes(c.name) || c.name === STATIC.container))
          fail(entry, "services do not mix with Litestream or the static fetcher");
        const claim = (pod.volumes ?? []).filter((v) => "persistentVolumeClaim" in v);
        if (emit(claim) !== emit([{ name: "data", persistentVolumeClaim: { claimName: SQLITE.claimName } }]))
          fail(entry, "a pod with services has the one claim data");
        for (const c of [...pod.containers, ...inits.filter(isRelease)]) {
          if ((c.volumeMounts ?? []).some((m) => m.name === "data"))
            fail(entry, "the app container of a pod with services does not mount the services' volume");
          const want = [...(tier1Apps.has(dir) ? proxyEnv(dir) : []), ...servicesEnv(podServices)];
          if (!appEnvOk(c.env, want))
            fail(
              entry,
              "the app's environment with services is exactly their URLs (after the proxy variables of a tier 1 app), then only the manifest's plain env",
            );
        }
      }
      // The secrets provider's share (secret-manager: the fetcher's pod; kubernetes: the Secret volume).
      secrets.checkPod({ dir, deployment: metadata.name, tier1: tier1Apps.has(dir), pod, config, isService, isRelease }, (message) => fail(entry, message));
      // The platform reader's pod (PLATFORM_READ): only in an app that may have it, with
      // no init container, so the gcp volume serves the app container alone.
      const isReaderPod = pod.serviceAccountName === PLATFORM_READ.serviceAccount;
      if (isReaderPod && (!PLATFORM_READ.apps.includes(dir) || (pod.initContainers ?? []).length)) {
        fail(entry, `only ${PLATFORM_READ.apps.join(", ")} runs as ${PLATFORM_READ.serviceAccount}, with no init container`);
      }
      const podAccount = isStaticPod
        ? STATIC.serviceAccount
        : isReaderPod
          ? PLATFORM_READ.serviceAccount
          : isSecretsPod && secrets.serviceAccount
            ? secrets.serviceAccount
            : LITESTREAM.serviceAccount;
      if ("serviceAccountName" in pod && pod.serviceAccountName !== podAccount) fail(entry, "serviceAccountName");
      const annotations = object.spec!.template!.metadata?.annotations ?? {};
      if (storage.name === "gcs") {
        for (const key of Object.keys(annotations)) {
          if (key !== credentialsKey || annotations[key] !== gcpCredentials(config)) {
            fail(entry, `pod annotation ${key} is not the platform's credential file`);
          }
        }
        if (gcp.length && (pod.serviceAccountName !== podAccount || !(credentialsKey in annotations))) {
          fail(entry, "the gcp volume needs the litestream, fetcher, platform-reader or secrets ServiceAccount and the credential annotation");
        }
      } else {
        for (const key of Object.keys(annotations)) fail(entry, `pod annotation ${key}: an s3 pod has no pod annotation`);
        if (gcp.length && (pod.serviceAccountName !== podAccount || !(S3_ACCOUNTS as string[]).includes(podAccount)))
          fail(entry, `the ${storage.credentialVolume} volume needs the ${S3_ACCOUNTS.join(" or ")} ServiceAccount`);
      }
      const appPrefix = `${config.registry}/${dir}@sha256:`;
      const isLitestream = (c: Container) => LITESTREAM.containers.includes(c.name);
      // In a preview no Litestream, no gcp volume but the static fetcher's, no identity
      // but the fetcher's; elsewhere an app container that mounts the claim data at /data (a sqlite pod) keeps its three
      // Litestream containers, so a real app can never lose its backup this way.
      const mountsData = pod.containers.some((c) => (c.volumeMounts ?? []).some((m) => m.name === "data" && m.mountPath === SQLITE.mountPath));
      if (isPreview) {
        if ((pod.initContainers ?? []).some(isLitestream)) fail(entry, "a preview has no Litestream container");
        if (gcp.length && !isStaticPod) fail(entry, "a preview's only gcp volume is the static fetcher's");
        if ("serviceAccountName" in pod && pod.serviceAccountName !== STATIC.serviceAccount)
          fail(entry, `a preview pod runs as ${STATIC.serviceAccount} or no ServiceAccount`);
      } else if (mountsData && !podServices.length && !LITESTREAM.containers.every((n) => (pod.initContainers ?? []).some((c) => c.name === n))) {
        fail(entry, "an app container that mounts data at /data has the three Litestream containers beside it (only a preview has none)");
      }
      // The app container is web or worker; any other is one of the manifest's processes.
      pod.containers.forEach((container, i) => {
        const process = i > 0 && PROCESS_NAME.test(container.name) && !RESERVED_PROCESS_NAMES.has(container.name) && container.name !== pod.containers[0].name;
        if (!(i === 0 ? ["web", "worker"].includes(container.name) : process)) fail(entry, `container name ${container.name}`);
      });
      for (const container of pod.initContainers ?? []) {
        if (!isLitestream(container) && !isFetch(container) && !isSecrets(container) && !isService(container) && !isRelease(container))
          fail(entry, `init container ${container.name} is not a Litestream, fetch, secrets, service or release container`);
        if (
          "restartPolicy" in container &&
          !(["litestream", STATIC.container, ...SERVICE_NAMES].includes(container.name) && container.restartPolicy === "Always")
        ) {
          fail(entry, "only the litestream, fetch and service sidecars have a restartPolicy");
        }
        if (isFetch(container) && pod.initContainers!.length !== 1) fail(entry, "a static pod has only the fetch sidecar");
      }
      const containers = [...(pod.initContainers ?? []), ...pod.containers];
      for (const container of containers) {
        const sc = container.securityContext ?? {};
        if (sc.privileged || sc.allowPrivilegeEscalation !== false || sc.readOnlyRootFilesystem !== true) {
          fail(entry, "container security");
        }
        if (JSON.stringify(sc.capabilities) !== JSON.stringify({ drop: ["ALL"] })) fail(entry, "capabilities");
        if (isLitestream(container)) {
          if (container.image !== config.sqlite.litestreamImage) fail(entry, `image must be ${config.sqlite.litestreamImage}`);
          // The environment is exactly the platform's (litestreamEnv): the Google credential
          // file in the cloud profile, the emulator's host and port in the local one, never both.
          const wantEnv = storage.litestreamEnv(config, dir);
          if (emit(container.env ?? []) !== emit(wantEnv))
            fail(entry, `a Litestream container's environment is exactly ${JSON.stringify(wantEnv)} (litestreamEnv)`);
          // The replica URL (s3: with the configured endpoint) and the mounts are exactly the platform's.
          const want = litestreamContainers(dir, config).find((c) => c.name === container.name)!;
          if (emit(container.args ?? null) !== emit(want.args)) fail(entry, `a Litestream container's arguments are exactly ${JSON.stringify(want.args)}`);
          if (emit(container.volumeMounts) !== emit(want.volumeMounts))
            fail(entry, "a Litestream container's mounts are exactly the platform's (litestreamContainers)");
        } else if (isFetch(container) || isSecrets(container) || isService(container)) {
          // The platform's own containers (fetchContainer, secretsContainer, serviceContainer).
          // The fetch sidecar's arguments are exactly fetchArgs (the storage endpoint only in the local profile), with no environment.
          // The storage provider's arguments and environment (s3 cloud: the fetcher's role and token file), and its mounts.
          if (isFetch(container)) {
            // A static preview's fetcher ends with the pin of its record's site (any sha256:<64 hex>
            // when the caller names no site); no other fetcher has one.
            const folder = previews.get(dir);
            const last = (container.args ?? []).at(-1) ?? "";
            const pin = folder ? (folder.site ?? (/^sha256:[0-9a-f]{64}$/.test(last) ? last : "sha256:<64 hex>")) : null;
            const want = fetchContainer(dir, config, pin);
            if (emit(container.args ?? []) !== emit(want.args) || emit(container.env ?? null) !== emit(want.env ?? null))
              fail(
                entry,
                want.env
                  ? `the fetch sidecar's arguments are exactly ${JSON.stringify(want.args)} (fetchArgs), with exactly the environment ${JSON.stringify(want.env)}`
                  : `the fetch sidecar's arguments are exactly ${JSON.stringify(want.args)} (fetchArgs), with no environment`,
              );
            if (emit(container.volumeMounts) !== emit(want.volumeMounts)) fail(entry, "the fetch sidecar's mounts are exactly the platform's (fetchContainer)");
          }
        } else {
          const staticWeb = isStaticPod && container.name === "web" && container.image === config.static.image;
          if (!staticWeb && (!container.image.startsWith(appPrefix) || !/^[0-9a-f]{64}$/.test(container.image.slice(appPrefix.length)))) {
            fail(entry, `image must be ${appPrefix}<digest>`);
          }
          // The app never sees the Google credentials, except the platform reader, read-only.
          for (const mount of (container.volumeMounts ?? []).filter((m) => gcp.some((v) => v.name === m.name))) {
            const readerMount = { mountPath: LITESTREAM.gcpMount, name: LITESTREAM.gcpVolume, readOnly: true };
            if (!isReaderPod || emit(mount) !== emit(readerMount))
              fail(entry, "the gcp volume is mounted only in the Litestream and fetch containers, or read-only in the platform reader's app container");
          }
          if ((container.env ?? []).some((e) => e.name.startsWith("GOOGLE_") || "valueFrom" in e)) fail(entry, "app env");
          // A tier 1 app's container gets the proxy variables, exactly; its secrets read-only.
          if (tier1Apps.has(dir) && !podServices.length && !appEnvOk(container.env, proxyEnv(dir)))
            fail(entry, "a tier 1 app's environment is exactly the proxy variables (proxyEnv), then only the manifest's plain env");
          for (const mount of (container.volumeMounts ?? []).filter((m) => m.name === TIER1.secrets.volume)) {
            if (emit(mount) !== emit({ mountPath: TIER1.secrets.mount, name: TIER1.secrets.volume, readOnly: true }))
              fail(entry, "the secrets volume is mounted read-only at its fixed path in the app");
          }
        }
        if ((container.ports ?? []).some((p) => "hostPort" in p)) fail(entry, "hostPort");
        if (!container.resources?.requests || !container.resources?.limits) fail(entry, "resources");
      }
      // Whatever the secrets provider,
      // no container takes a value from a Secret or a ConfigMap. Last, so the narrower rules above name their own problem first.
      for (const c of [...(pod.initContainers ?? []), ...pod.containers]) {
        if ("envFrom" in c || (c.env ?? []).some((e) => "valueFrom" in e)) fail(entry, `container ${c.name}: no envFrom and no env valueFrom`);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------

/**
 * An identity provider adds only objects of its own access kinds, each with
 * its apiVersion, and only for the apps it was given. Anything else makes generate() throw.
 */
/**
 * An access kind is a custom resource of its own group: never a platform kind, never a built-in Kubernetes kind
 * (a Secret, a role, a workload), so no provider can widen what the applier writes into app namespaces, and no
 * object escapes the platform's rules by being handed to the provider's own check (checkInvariantsWith).
 */
function checkAccessKinds(provider: IdentityProvider): void {
  for (const [kind, apiVersion] of Object.entries(provider.accessKinds)) {
    const group = typeof apiVersion === "string" && apiVersion.includes("/") ? apiVersion.split("/")[0] : "";
    if (Object.hasOwn(PLATFORM_KINDS, kind) || !group.includes(".") || group.endsWith(".k8s.io") || group.endsWith(".envoyproxy.io"))
      throw new Error(`identity provider ${provider.name}: access kind ${apiVersion} ${kind} is a platform or built-in kind`);
  }
}

function checkAccessOutput(provider: IdentityProvider, access: AccessOutput, inputs: AccessInput[]): void {
  checkAccessKinds(provider);
  const names = new Set(inputs.map((input) => input.name));
  const objects: [string, KubeObject][] = [
    ...[...access.perApp].flatMap(([app, list]) => list.map((object): [string, KubeObject] => [app, object])),
    ...access.platform.map((object): [string, KubeObject] => [PLATFORM_DIR, object]),
  ];
  for (const [dir, object] of objects) {
    const kind = object?.kind;
    if (typeof kind !== "string" || !Object.hasOwn(provider.accessKinds, kind) || provider.accessKinds[kind] !== object.apiVersion)
      throw new Error(`identity provider ${provider.name}: ${dir}: ${object?.apiVersion} ${kind} is not one of its access kinds`);
  }
  for (const app of [...access.perApp.keys(), ...access.notes.keys()]) {
    if (!names.has(app)) throw new Error(`identity provider ${provider.name}: ${app} is not a web app of this output`);
  }
}

const fileName = (object: KubeObject) => `${object.kind.toLowerCase()}-${object.metadata.name}.yaml`;

/**
 * The objects of every preview (the comment above PLATFORM_READ), added to `entries` and
 * `summary`. A record whose parent may not have previews is refused (previewParentProblem). A second record on one
 * slot, and every record after the first PREVIEW.maxTotal by (app, slot), is left out with a summary line.
 * Returns the preview folders for checkInvariants.
 */
function generatePreviews(
  previews: Record<string, PreviewRecord>,
  created: Record<string, string>,
  manifests: NormalizedManifest[],
  archived: Record<string, ArchiveRecord>,
  config: PlatformConfig,
  entries: InvariantEntry[],
  summary: GenerateSummary,
): Map<string, PreviewFolder> {
  const folders = new Map<string, PreviewFolder>();
  const byName = new Map(manifests.map((m) => [m.name, m]));
  const records = Object.values(previews).sort((a, b) => byCodeUnit(a.app, b.app) || a.slot - b.slot || a.number - b.number);
  // The publishers pass only the record that holds each slot (generator/slots.ts slotHolders, from
  // the slot claims); this second check, by the same function without claims, never fires.
  const holders = holdersOf(previews, [], created);
  const ignored: string[] = [];
  for (const record of records) {
    const { app, number, slot } = record;
    const parent = byName.get(app);
    const problem = previewParentProblem(record, parent, archived);
    if (problem) throw new Error(`preview record ${previewKey(app, number)}: ${problem.message}; the publishers leave such a record out`);
    const name = previewName(app, slot);
    if (holders.get(name) !== previewKey(app, number)) {
      ignored.push(`${previewKey(app, number)}: slot ${slot} is held by ${holders.get(name)}`);
      continue;
    }
    if (folders.size >= PREVIEW.maxTotal) {
      ignored.push(`${previewKey(app, number)}: over the limit of ${PREVIEW.maxTotal} previews in all`);
      continue;
    }
    if (byName.has(name)) throw new Error(`preview record ${previewKey(app, number)}: ${name} is an app's name`);
    folders.set(name, { app, number, site: record.site });
    // The derived manifest: the parent's, under the slot's name, without the fields previews never use.
    const derived = { ...structuredClone(parent!), name } as NormalizedManifest;
    delete derived.previews;
    const host = previewHost(app, number, config);
    const add = (object: KubeObject) => entries.push({ dir: name, object });
    const notes: string[] = [];
    const baseline = baselineObjects(name, config, 0, hasWideQuota(derived));
    baseline.find((o) => o.kind === "Namespace")!.metadata.annotations = { [annotationKey(config, "previewOf")]: app };
    const storageEgress = derived.type === "static" ? storageProvider(config).egressPolicy(name, config) : null;
    if (storageEgress) baseline.push(storageEgress);
    baseline.forEach(add);
    const sleep = { asleepSince: record.updatedAt };
    let deployed = false;
    if (derived.type === "static") {
      add(podServiceAccount(derived, STATIC.serviceAccount, config));
      if (config.static.imageIsPlaceholder) {
        notes.push("static: the static image is not published yet (platform.json static.imageIsPlaceholder): no Deployment");
      } else {
        add(deployment(derived, null, config, sleep, true, record.site));
        deployed = true;
      }
    } else {
      add(deployment(derived, { image: record.image! }, config, sleep, true));
      deployed = true;
    }
    if (hasVolume(derived)) add(persistentVolumeClaim(derived, config, { preview: true }));
    add(service(derived, config));
    add(httpRoute(derived, config, host));
    add(securityPolicy(derived, config));
    if (deployed) add(wakePolicy(derived, config));
    notes.push(
      `preview of ${app} #${number} at ${host}: ${app}'s access; ` +
        (derived.type === "static" ? `serves the newest upload in ${storeUrl(config, config.static.bucket, `${name}/`)}` : `image ${record.image}`) +
        (hasVolume(derived) ? "; a fresh volume, no backup, no snapshot" : "") +
        `; sleeps after ${PREVIEW.idleMinutes} idle minutes, a permitted visit wakes it; removed with its record`,
    );
    summary.apps.push({ name, deployment: deployed, preview: { app, number, host }, notes });
  }
  if (ignored.length) summary.previewsIgnored = ignored;
  return folders;
}

/**
 * generate(manifests, platformConfig, releases, sleeping) -> { files, summary }
 *
 * manifests: normalized manifests (normalize() or validateAll()), each valid on its own.
 * platformConfig: generator/platform.json.
 * releases: { <app name>: { image, meta? } } (checkRelease); an app without one gets every
 *   object except its Deployment. Only `image` reaches the output.
 * sleeping: { <app name>: sleep record } (checkSleepRecord); optional. A web app with one
 *   is generated asleep (SLEEP); every other app exactly as without it.
 * archived: { <app name>: archive record } (checkArchiveRecord); optional.
 * previews: { "<app>/<n>": live preview record } (checkPreviewRecord); optional. Each is
 *   generated from its parent's manifest (the comment above PLATFORM_READ); every app is generated exactly as
 *   without them. The publishers pass only records whose parent may have them (previewParentProblem); any other
 *   record is refused here.
 * previewCreated: { "<app>/<n>": the store's creation time of its record }; optional. The
 *   publishers pass only the record that holds each slot (generator/slots.ts slotHolders); were two records on one
 *   slot passed, the one slotHolders names without a claim is generated and the other left out with a summary line.
 * files: Map of "<app>/<file>.yaml" and "platform/<file>.yaml" to file content, sorted by path.
 * summary: what was generated and what was deliberately not.
 */
export function generate(
  manifestsIn: unknown,
  platformConfigIn: unknown,
  releasesIn: unknown = {},
  sleepingIn: unknown = {},
  archivedIn: unknown = {},
  previewsIn: unknown = {},
  previewCreatedIn: unknown = {},
): GenerateResult {
  return generateWith(null, manifestsIn, platformConfigIn, releasesIn, sleepingIn, archivedIn, previewsIn, previewCreatedIn);
}

/**
 * Test-only: generate() with an identity provider that is
 * not in providers/identity/index.ts, such as the OIDC fixture; null is the configuration's provider,
 * which is what generate() passes. No tool calls it (a test holds that). The provider must be one of
 * the profile's, its jwtProblems must pass, and checkInvariants runs in full, so even a test cannot
 * pass the stand-in's issuer or key set through it in a cloud configuration. Previews use the
 * configuration's provider.
 */
export function generateWith(
  providerIn: IdentityProvider | null,
  manifestsIn: unknown,
  platformConfigIn: unknown,
  releasesIn: unknown = {},
  sleepingIn: unknown = {},
  archivedIn: unknown = {},
  previewsIn: unknown = {},
  previewCreatedIn: unknown = {},
): GenerateResult {
  // Work on plain-data copies, so a getter or a caller's later mutation cannot change a value
  // between the check and its use.
  const copy = (value: unknown): unknown => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
  const manifests = copy(manifestsIn);
  const checked = copy(platformConfigIn);
  const releases = copy(releasesIn);
  const sleeping = copy(sleepingIn);
  const archived = copy(archivedIn);
  const previews = copy(previewsIn);
  const previewCreated = copy(previewCreatedIn);
  checkPlatformConfig(checked);
  // The defaulted keys (providers) count as their defaults.
  const config = withDefaults(checked);
  return generateChecked(providerIn, manifests, config, releases, sleeping, archived, previews, previewCreated);
}

/**
 * An object's address in the summary, in its store's own form (gs:// or s3://).
 */
const storeUrl = (config: PlatformConfig, bucket: string, key: string): string => `${config.providers.storage === "s3" ? "s3" : "gs"}://${bucket}/${key}`;

/**
 * The summary's note of what an app's storage access needs: Cloud Storage's Terraform grant (`google`, today's text), the
 * role the installation makes on S3 in the cloud profile, nothing in the local profile.
 */
function grantNote(config: PlatformConfig, google: string, app: string, account: "fetcher" | "litestream" | "platform-reader"): string {
  if (config.profile === "local") return "";
  if (config.providers.storage === "gcs") return google;
  return ` (needs the role ${config.s3?.roleArnPrefix ?? ""}${app}-${account})`;
}

function generateChecked(
  providerIn: IdentityProvider | null,
  manifests: unknown,
  config: PlatformConfig,
  releases: unknown,
  sleeping: unknown,
  archived: unknown,
  previews: unknown,
  previewCreated: unknown,
): GenerateResult {
  // The storage provider's own rules, before any object is built.
  storageProvider(config);
  const provider = providerIn ?? identityProvider(config);
  if (!provider.profiles.includes(config.profile)) throw new Error(`the ${provider.name} identity provider never runs in the ${config.profile} profile`);
  const jwtProblems = provider.jwtProblems(config.jwt, config);
  if (jwtProblems.length) throw new Error(jwtProblems.map((problem) => `platformConfig.${problem}`).join("\n"));
  const adminProblems = adminGroupProblems(config, provider);
  if (adminProblems.length) throw new Error(adminProblems.map((problem) => `platformConfig.${problem}`).join("\n"));
  checkManifests(manifests, config, provider);
  checkReleases(releases, config);
  checkSleeping(sleeping);
  checkArchived(archived);
  checkPreviews(previews, config);
  checkPreviewCreated(previewCreated, previews);
  const local = config.profile === "local";
  // The secrets provider's own rules, and tier 1 only with a provider that holds tier 1 apps.
  const secrets = secretsProvider(config);
  // A tier 1 app's own bucket is a Google bucket with a Google
  // service account, so it needs Cloud Storage; on S3 it is refused until it is designed.
  if (config.providers.storage !== "gcs") {
    for (const manifest of manifests) {
      if (manifest.bucket)
        throw new Error(
          `${manifest.name}: bucket: true needs providers.storage gcs (a Cloud Storage bucket); with ${config.providers.storage} it is refused until it is designed`,
        );
    }
  }
  if (!secrets.tier1) {
    for (const manifest of manifests) {
      if (manifest.tier === 1) throw new Error(secrets.tier1Refusal(manifest.name, config));
    }
  }

  const sorted = [...manifests].sort((a, b) => byCodeUnit(a.name, b.name));
  const appNames = new Set(sorted.map((m) => m.name));
  const entries: InvariantEntry[] = [];
  // The identity provider's access objects (Twingate's grants and resources), for every
  // web app, archived or not; a preview is never an input.
  const accessInputs: AccessInput[] = sorted
    .filter((m) => m.kind === "web")
    .map((m) => ({
      name: m.name,
      owner: m.owner,
      ...(m.coOwner ? { coOwner: m.coOwner } : {}),
      groups: m.access!.groups ?? null,
      users: m.access!.users ?? null,
      archived: Object.hasOwn(archived, m.name) && isArchived(archived[m.name]),
    }));
  const access = provider.accessObjects(accessInputs, config);
  checkAccessOutput(provider, access, accessInputs);
  const summary: GenerateSummary = {
    operatorMode: access.summary.operatorMode ?? false,
    apps: [],
    wildcardGroups: [...(access.summary.wildcardGroups ?? [])],
    releasesWithoutManifest: Object.keys(releases)
      .filter((n) => !appNames.has(n))
      .sort(byCodeUnit),
    ...(local ? { local: true as const } : {}),
  };
  // Only when there is one, so summaries without sleep records stay as they were.
  const sleepWithoutManifest = Object.keys(sleeping)
    .filter((n) => !appNames.has(n))
    .sort(byCodeUnit);
  if (sleepWithoutManifest.length) summary.sleepWithoutManifest = sleepWithoutManifest;
  // Likewise only when there is one.
  const archiveWithoutManifest = Object.keys(archived)
    .filter((n) => !appNames.has(n) && isArchived(archived[n]))
    .sort(byCodeUnit);
  if (archiveWithoutManifest.length) summary.archiveWithoutManifest = archiveWithoutManifest;

  for (const manifest of sorted) {
    const { name } = manifest;
    const add = (object: KubeObject) => entries.push({ dir: name, object });
    const notes: string[] = [];
    const baseline = baselineObjects(name, config, manifest.tier, hasWideQuota(manifest));
    if (config.dnsForwarder.enabled) {
      notes.push(`dns: resolves through ${config.dnsForwarder.clusterIP} (${config.dnsForwarder.namespace}: logged, tunnel zones blocked)`);
    }
    if (hasVolume(manifest)) {
      // Deleting the namespace would delete the volume with it.
      baseline.find((o) => o.kind === "Namespace")!.metadata.annotations = { [PRUNE_ANNOTATION]: PRUNE_DISABLED };
    }
    const storageEgress = usesStorage(manifest) ? storageProvider(config).egressPolicy(name, config) : null;
    if (storageEgress) baseline.push(storageEgress);
    baseline.forEach(add);

    // An archived app keeps its claim on the name and URL and nothing that runs or holds
    // data (ARCHIVE above).
    if (Object.hasOwn(archived, name) && isArchived(archived[name])) {
      const record = archived[name];
      notes.push(
        `archived since ${record.archivedAt}${record.reason === "test" ? " (TEST: safeguards overridden)" : ""}: no Deployment, ` +
          "volume or pod identity; name, URL and access kept" +
          (manifest.kind === "web" ? "; archived page on Envoy's own 503" : ""),
      );
      if (Object.hasOwn(sleeping, name)) notes.push("sleep record ignored: archived");
      if (manifest.kind === "web") {
        add(service(manifest, config));
        add(httpRoute(manifest, config));
        add(securityPolicy(manifest, config, provider));
        add(archivedPolicy(manifest, config));
        (access.perApp.get(name) ?? []).forEach(add);
      }
      summary.apps.push({ name, deployment: false, archived: true, notes });
      continue;
    }

    const release = Object.hasOwn(releases, name) ? releases[name] : null;
    const isStatic = manifest.type === "static";
    let deployed = false;
    // Only a web app can sleep (a worker is never visited, so nothing would wake it).
    const sleepRecord = Object.hasOwn(sleeping, name) ? sleeping[name] : null;
    const sleep = sleepRecord && manifest.kind === "web" ? sleepRecord : null;
    if (sleepRecord && !sleep) notes.push("sleep record ignored: only web apps sleep");
    if (isStatic) {
      // A static app's Deployment does not depend on a release: the pod serves whatever its
      // folder's pointer names (and is not ready until there is one).
      add(podServiceAccount(manifest, STATIC.serviceAccount, config));
      if (config.static.imageIsPlaceholder) {
        notes.push("static: the static image is not published yet (platform.json static.imageIsPlaceholder): no Deployment");
      } else {
        add(deployment(manifest, null, config, sleep));
        deployed = true;
        notes.push(
          `static: serves the newest upload in ${storeUrl(config, config.static.bucket, `${name}/`)}` +
            grantNote(config, " (needs its folder grant: infra/terraform/main/static-apps.auto.tfvars.json)", name, "fetcher") +
            (release ? "; its old image release record is ignored" : ""),
        );
      }
    } else if (release) {
      add(deployment(manifest, release, config, sleep));
      deployed = true;
    } else {
      notes.push("no release yet: everything except the Deployment");
    }
    if (manifest.tier === 1) {
      // The proxy runs whether or not the app has a release, so its first pod finds it.
      tier1Objects(manifest, config).forEach(add);
      const hosts = manifest.egress?.hosts ?? [];
      notes.push(
        `tier 1: no direct egress; through ${TIER1.proxy.name} only to ${hosts.length ? hosts.map((h) => `${h}:443`).join(", ") : "nothing"}` +
          (manifest.secrets
            ? secrets.name === "secret-manager"
              ? `; secrets ${manifest.secrets.join(", ")} from Secret Manager (${manifest.secrets.map((s) => secretId(name, s)).join(", ")}) ` +
                "into memory at " +
                TIER1.secrets.mount +
                " (needs their grants: infra/terraform/main/tier1-apps.auto.tfvars.json, and each value set)"
              : `; secrets ${manifest.secrets.join(", ")} from ${secrets.store} at ${TIER1.secrets.mount}, read-only ` +
                `(each value set with offmenu secret set ${name} <NAME>; the pod starts once every one has a value)`
            : ""),
      );
    }
    if (manifest.platform?.read) {
      add(podServiceAccount(manifest, PLATFORM_READ.serviceAccount, config));
      notes.push(
        `platform: reads ${manifest.platform.read.join(", ")} as ${name}/${PLATFORM_READ.serviceAccount}` +
          grantNote(config, " (needs its grants: infra/terraform/main/platform-readers.auto.tfvars.json)", name, "platform-reader"),
      );
    }
    if (manifest.platform?.visitorGroups) notes.push(`platform: the visitor's groups in ${PLATFORM_READ.groupsHeader}`);
    if (manifest.identity) {
      const sent = identityClaims(manifest, config, provider)
        .slice(1)
        .map((c) => `${c.header} (${c.claim})`);
      notes.push(`identity: the visitor's ${sent.join(" and ")}`);
    }
    const services = servicesOf(manifest);
    if (services.length) {
      add(persistentVolumeClaim(manifest, config));
      notes.push(
        `services: ${services.map(({ service, major }) => `${service} ${major}`).join(", ")} beside the app on 127.0.0.1 ` +
          `(${servicesEnv(services)
            .map((e) => e.name)
            .join(", ")}); data on the ${SERVICES.claimSize} volume \`data\`, snapshotted daily ` +
          "(platform/services/backup); Flux never prunes its namespace or volume",
      );
    }
    if (manifest.database === "sqlite") {
      add(persistentVolumeClaim(manifest, config));
      add(podServiceAccount(manifest, LITESTREAM.serviceAccount, config));
      notes.push(
        `sqlite: volume, Litestream backup to ${replicaUrl(name, config)}` +
          grantNote(
            config,
            " (the pod starts only once the app's bucket grant is applied: infra/terraform/main/sqlite-apps.auto.tfvars.json)",
            name,
            "litestream",
          ) +
          "; Flux never prunes its namespace or volume",
      );
    }
    if (manifest.kind === "web") {
      add(service(manifest, config));
      add(httpRoute(manifest, config));
      add(securityPolicy(manifest, config, provider));
      if (sleep && deployed) {
        add(wakePolicy(manifest, config));
        notes.push(
          `asleep since ${sleep.asleepSince}${sleep.reason === "test" ? " (TEST: safeguards overridden)" : ""}: replicas left to the ` +
            "sleep controller (platform/sleep), waking page on Envoy's own 503; a permitted visit wakes it",
        );
      } else if (sleep) {
        notes.push("sleep record ignored: no Deployment");
      }
      // Only when set, so every other app's summary is as before.
      if (manifest.access!.serviceAccounts) {
        notes.push(
          `service accounts: ${manifest.access!.serviceAccounts.length} by ID in ${provider.claims.serviceAccount?.claim} (each needs its own grant ` +
            `on *.${config.domain}: infra/scripts/twingate/service-account.ts)`,
        );
      }
      (access.perApp.get(name) ?? []).forEach(add);
      notes.push(...(access.notes.get(name) ?? []));
    }
    // Only when set, so every other app's summary is as before.
    if (manifest.processes) {
      notes.push(
        `processes: ${Object.keys(manifest.processes).sort(byCodeUnit).join(", ")} beside the app container in one pod (same image, environment and services); ` +
          "the namespace has the wide quota",
      );
    }
    if (manifest.release) notes.push("release: runs before the processes at every pod start, after the services answer");
    if (manifest.env) notes.push(`env: ${Object.keys(manifest.env).length} plain variable(s)`);
    if (manifest.secretsEnv) notes.push("secretsEnv: each secret is also exported as a variable by a /bin/sh wrapper before the command");
    if (manifest.bucket) {
      notes.push(
        `bucket: gs://${appBucket(name, config)}/ with ${appBucketAccount(name, config)} (needs its Terraform plan: ` +
          "infra/terraform/main/tier1-apps.auto.tfvars.json, and an HMAC key stored as secrets)",
      );
    }
    summary.apps.push({ name, deployment: deployed, notes });
  }

  // The previews, after every app, only when there is a record.
  const previewFolders = generatePreviews(previews, previewCreated, sorted, archived, config, entries, summary);

  // The identity provider's platform objects (Twingate's wildcard grants; none for the stand-in).
  for (const object of access.platform) entries.push({ dir: PLATFORM_DIR, object });

  const storageApps = new Set(sorted.filter(usesStorage).map((m) => m.name));
  // A preview's pod reaches storage only through the static fetcher: a sqlite preview has no Litestream.
  for (const [dir, { app }] of previewFolders) if (sorted.find((m) => m.name === app)!.type === "static") storageApps.add(dir);
  checkInvariantsWith(provider, entries, config, new Set([...appNames, ...previewFolders.keys()]), storageApps, previewFolders);

  const files = new Map<string, string>();
  const paths = entries.map((entry): [string, KubeObject] => [`${entry.dir}/${fileName(entry.object)}`, entry.object]);
  paths.sort((a, b) => byCodeUnit(a[0], b[0]));
  for (const [path, object] of paths) {
    if (files.has(path)) {
      throw new Error(`generator bug: two objects map to ${path}`);
    }
    files.set(path, emit(object));
  }
  // The per-app layout adds flux/, one
  // Kustomization per folder; the single layout writes exactly what it wrote before.
  const flux = fluxLayout(config) === "per-app" ? fluxFiles(new Set(entries.map((entry) => entry.dir))) : new Map<string, string>();
  checkKustomizations(outputFiles({ files, flux }), config);
  return { files, flux, summary };
}
