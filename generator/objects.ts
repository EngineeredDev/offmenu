// Shared object helpers: the types of the
// objects the generator writes, the platform's annotation keys, names and the deterministic output.
// The generator and the identity providers (providers/identity/) both build objects with them; here, not
// in generate.ts, so a provider never imports the generator. generate.ts re-exports every name.
import { createHash } from "node:crypto";

import type { Manifest } from "../manifest/manifest-types.ts";
import { ANNOTATIONS } from "./records.ts";
import type { PlatformConfig } from "./records.ts";

// ---------------------------------------------------------------------------------------------
// Types. A Kubernetes object is a minimal structural type: the fields the builders write and
// checkInvariants reads, nothing more.

/** What appMetadata() reads of a manifest. */
export type MetadataInput = Pick<Manifest, "name" | "owner" | "coOwner">;

export interface ObjectMeta {
  name: string;
  namespace?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

/** appMetadata(): an app object's metadata always has a namespace, labels and annotations. */
export interface AppObjectMeta extends ObjectMeta {
  namespace: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
}

export interface EnvVar {
  name: string;
  value: string;
}

export interface VolumeMount {
  name: string;
  mountPath: string;
  readOnly?: boolean;
}

export interface Resources {
  requests: Record<string, string>;
  limits: Record<string, string>;
}

export interface ContainerSecurityContext {
  allowPrivilegeEscalation: boolean;
  readOnlyRootFilesystem: boolean;
  capabilities: { drop: string[] };
  privileged?: boolean;
}

export interface Probe {
  exec?: { command: string[] };
  httpGet?: { path: string; port: string };
  // The generator names the port; Kubernetes also takes its number.
  tcpSocket?: { port: number | string };
  periodSeconds: number;
  timeoutSeconds?: number;
  failureThreshold?: number;
}

export interface Container {
  name: string;
  image: string;
  imagePullPolicy: string;
  command?: string[];
  args?: string[];
  env?: EnvVar[];
  // The generator names every port; Kubernetes does not require a name.
  ports?: { name?: string; containerPort: number; hostPort?: number }[];
  readinessProbe?: Probe;
  livenessProbe?: Probe;
  startupProbe?: Probe;
  restartPolicy?: string;
  resources: Resources;
  securityContext: ContainerSecurityContext;
  volumeMounts: VolumeMount[];
}

export interface Volume {
  name: string;
  emptyDir?: { sizeLimit: string; medium?: string };
  persistentVolumeClaim?: { claimName: string };
  projected?: { sources: unknown[] };
  downwardAPI?: { items: { path: string; fieldRef: { fieldPath: string } }[] };
  /** The `kubernetes` secrets provider's one Secret volume (providers/secrets/kubernetes.ts). */
  secret?: { secretName: string; items: { key: string; path: string }[]; defaultMode: number; optional: boolean };
}

/** Every container the platform writes: no privilege, no escalation, a read-only root filesystem, no capability. */
export const CONTAINER_SECURITY = (): ContainerSecurityContext => ({
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  capabilities: { drop: ["ALL"] },
});

export interface PodSecurityContext {
  runAsNonRoot: boolean;
  runAsUser: number;
  runAsGroup: number;
  seccompProfile: { type: string };
  fsGroup?: number;
  fsGroupChangePolicy?: string;
}

/** dnsForwarderPod(): the DNS fields of a pod whose namespace resolves through the forwarder. */
export interface PodDns {
  dnsPolicy: string;
  dnsConfig: { nameservers: string[]; searches: string[]; options: { name: string; value: string }[] };
}

export interface PodSpec extends Partial<PodDns> {
  automountServiceAccountToken: boolean;
  enableServiceLinks: boolean;
  terminationGracePeriodSeconds: number;
  securityContext: PodSecurityContext;
  serviceAccountName?: string;
  initContainers?: Container[];
  containers: Container[];
  volumes: Volume[];
}

export interface DeploymentStrategy {
  type: "Recreate" | "RollingUpdate";
  rollingUpdate?: { maxSurge: number; maxUnavailable: number };
}

export interface PodTemplate {
  metadata: { labels: Record<string, string>; annotations?: Record<string, string> };
  spec: PodSpec;
}

// A type alias, not an interface, so that it is assignable to KubeSpec's index signature.
export type DeploymentSpec = {
  replicas?: number;
  revisionHistoryLimit: number;
  selector: { matchLabels: Record<string, string> };
  strategy: DeploymentStrategy;
  template: PodTemplate;
};

export interface IdentityClaim {
  header: string;
  claim: string;
}

export interface JwtProvider {
  name: string;
  issuer: string;
  audiences: string[];
  extractFrom: { headers: { name: string }[] };
  remoteJWKS: { uri: string; cacheDuration: string; failedRefetchDuration: string };
  claimToHeaders: IdentityClaim[];
}

export interface AuthorizationRule {
  name: string;
  action: string;
  principal: { jwt: { provider: string; claims: { name: string; valueType: string; values: string[] }[] } };
}

export type SecurityPolicySpec = {
  targetRefs: { group: string; kind: string; name: string }[];
  jwt: { providers: JwtProvider[] };
  authorization?: { defaultAction: string; rules: AuthorizationRule[] };
};

/** wakePolicy(), archivedPolicy(): a BackendTrafficPolicy that replaces Envoy's own 503. */
export type WakePolicySpec = {
  targetRefs: { group: string; kind: string; name: string }[];
  responseOverride: {
    match: { statusCodes: { type: string; value: number }[] };
    source: string;
    response: {
      statusCode: number;
      contentType: string;
      header: { set: { name: string; value: string }[] };
      body: { type: string; inline: string };
    };
  }[];
};

/**
 * Any kind's spec, as checkInvariants reads it: the fields it reads are named, each optional; the
 * others are loose. checkInvariants also reads objects it did not build (the tests tamper with them).
 */
export interface KubeSpec {
  [field: string]: unknown;
  replicas?: number;
  strategy?: DeploymentStrategy;
  template?: PodTemplate;
  type?: string;
  hostnames?: string[];
  parentRefs?: unknown[];
  rules?: Record<string, unknown>[];
  jwt?: { providers?: JwtProvider[] };
  authorization?: { defaultAction: string; rules: unknown[] };
  address?: string;
  gatewayRef?: unknown;
  resourceRef?: unknown;
  principalExternalRef?: { type: string; name: string };
  isBrowserShortcutEnabled?: boolean;
}

/** Any object generate() emits (ALLOWED_KINDS). */
export interface KubeObject {
  apiVersion: string;
  kind: string;
  metadata: ObjectMeta;
  spec?: KubeSpec;
  automountServiceAccountToken?: boolean;
}

/** One object of the output and its folder: an app's name or PLATFORM_DIR (checkInvariants). */
export interface InvariantEntry {
  dir: string;
  object: KubeObject;
}

// ---------------------------------------------------------------------------------------------
// Every annotation and label the platform writes is platform.json
// `annotationPrefix` followed by one of these names. The admission policy, the sleep controller
// and the maintenance commands read the same keys; changing the prefix on a live installation is a
// migration.

// The list lives in records.ts, whose configuration check refuses a backup label equal
// to any of these keys; re-exported here for every caller.
export { ANNOTATIONS } from "./records.ts";
export type AnnotationName = keyof typeof ANNOTATIONS;

/** The full key of a platform annotation or label: `<annotationPrefix><name>`. */
export const annotationKey = (config: Pick<PlatformConfig, "annotationPrefix">, name: AnnotationName): string =>
  `${config.annotationPrefix}${ANNOTATIONS[name]}`;

// ---------------------------------------------------------------------------------------------
// Deterministic output: keys sorted at every level, arrays kept in order, two-space JSON, one
// trailing newline. JSON is valid YAML, so the files are named .yaml and kubectl, kustomize and
// Flux read them as is. undefined is a bug, never silently dropped.

export function sortKeys(value: unknown, path = "$"): unknown {
  if (value === undefined) {
    throw new Error(`generator bug: undefined at ${path}`);
  }
  if (Array.isArray(value)) {
    return value.map((item, i) => sortKeys(item, `${path}[${i}]`));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key], `${path}.${key}`);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new Error(`generator bug: non-integer number at ${path}`);
  }
  return value;
}

export function emit(object: unknown): string {
  return `${JSON.stringify(sortKeys(object), null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Naming.

// Written into every output folder. --clean deletes only a folder that holds it (or nothing), so
// a mistyped --out cannot wipe an unrelated folder. Also flux/ in the per-app layout.
export const MARKER = ".offmenu-generated";
export const MARKER_TEXT = "Generated by generator/cli.ts. Do not edit; regenerate.\n";

// Platform folder name in the output. "platform" is a reserved app name, so no app folder can
// collide with it; generate() checks that again (validateManifest, in checkManifests).
export const PLATFORM_DIR = "platform";

const sha8 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);

/** DNS-safe slug of a group name plus a short hash of `hashInput`, so distinct names never meet. */
export function groupSlug(group: string, hashInput: string = group): string {
  const slug =
    group
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "group";
  return `${slug}-${sha8(hashInput)}`;
}

export const hostFor = (name: string, config: Pick<PlatformConfig, "domain">): string => `${name}.${config.domain}`;

/** The metadata of an object in an app's namespace: the app's labels and its owners' annotations. */
export function appMetadata(
  manifest: MetadataInput,
  config: Pick<PlatformConfig, "annotationPrefix">,
  name: string = manifest.name,
  namespace: string = manifest.name,
): AppObjectMeta {
  const annotations: Record<string, string> = { [annotationKey(config, "owner")]: manifest.owner };
  if (manifest.coOwner) {
    annotations[annotationKey(config, "coOwner")] = manifest.coOwner;
  }
  return {
    name,
    namespace,
    labels: { "app.kubernetes.io/name": manifest.name, "app.kubernetes.io/part-of": "offmenu" },
    annotations,
  };
}
