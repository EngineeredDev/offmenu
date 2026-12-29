// The secrets interface: where a tier 1
// app's secret values live, how its pod gets them, and how `offmenu secret set|list|delete` reaches
// them. Types only. providers/secrets/index.ts is the only way to get a provider.
import type { Container, PodSpec, Volume, VolumeMount } from "../../generator/objects.ts";
import type { PlatformConfig } from "../../generator/records.ts";

/** The secrets volume's name and the one path an app reads its secrets at, the same for every provider. */
export const SECRETS_MOUNT = {
  volume: "secrets",
  path: "/var/run/offmenu/secrets",
} as const;

/** A secret's name (manifest/schema.json `secrets`). */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** What a tier 1 app's pod gets for its declared secrets. */
export interface SecretsPodParts {
  /** Init containers, first in the pod (secret-manager: the fetcher; kubernetes: none). */
  initContainers: Container[];
  /** secret-manager: the memory emptyDir; kubernetes: the one Secret volume. */
  volumes: Volume[];
  /** The app's mount: always read-only at SECRETS_MOUNT.path. */
  appMount: VolumeMount;
  /** The pod's ServiceAccount, whose storage credential the pod gets (secret-manager: "secrets"); null: none. */
  serviceAccount: "secrets" | null;
  /** The pod's fsGroup is the app's uid, so the app's user can read files the kubelet writes as root (kubernetes). */
  fsGroup: boolean;
}

/** What a provider's share of checkInvariants sees of one Deployment's pod. */
export interface PodCheck {
  /** The output folder: the app, or a preview's slot. */
  dir: string;
  /** The Deployment's name. */
  deployment: string;
  /** The namespace carries the tier 1 label. */
  tier1: boolean;
  pod: PodSpec;
  config: PlatformConfig;
  /** A service sidecar (postgres, redis, rabbitmq). */
  isService: (container: Container) => boolean;
  /** The release init container. */
  isRelease: (container: Container) => boolean;
}

/** What one run of a tool returns. */
export interface ToolResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Options of one run: the value only ever goes on `input`, and `sensitive` keeps a failure's output out of the error. */
export interface ToolOptions {
  input?: Buffer | string;
  sensitive?: boolean;
  allowFailure?: boolean;
  timeout?: number;
}

/** Runs one tool with these arguments. */
export type Tool = (args: string[], options?: ToolOptions) => Promise<ToolResult>;

/**
 * What `offmenu secret` gives a provider: `gcloud` (secret-manager; the arguments name the project) or `kubectl`
 * (kubernetes; already bound to the installation's kubeconfig and context, so a provider never reads a default
 * kubeconfig).
 */
export interface SecretsTools {
  gcloud?: Tool;
  kubectl?: Tool;
}

/** One declared secret as `list` reports it. Never a value. */
export interface SecretState {
  name: string;
  /** Where the value lives: a Secret Manager secret ID, or `<Secret name>/<key>`. */
  secretId: string;
  /** set; no_value: the store has no value; no_secret: the store has no entry for it yet (secret-manager before Terraform). */
  state: "set" | "no_value" | "no_secret";
  /** secret-manager: the newest enabled version; kubernetes: null. */
  version: string | null;
  /** secret-manager: when that version was added; kubernetes: null. */
  addedAt: string | null;
}

/** What `list` reads: each declared secret's state, and keys the store holds that the manifest does not declare. */
export interface SecretListing {
  secrets: SecretState[];
  undeclared: string[];
}

export interface SecretsProvider {
  readonly name: "secret-manager" | "kubernetes" | "none";
  /** false: tier 1 is refused (the validator, the gate, generate()). */
  readonly tier1: boolean;
  /** The init container that fills the secrets volume, or null (no such container may exist). */
  readonly fetcher: "secrets" | null;
  /** The ServiceAccount the pod of an app with secrets runs as, or null (no such account may exist). */
  readonly serviceAccount: "secrets" | null;
  /** A volume type its pods use beyond the platform's own (kubernetes: `secret`, checked by checkPod), or null. */
  readonly volumeType: "secret" | null;
  /** The egress proxy's listener for the fetcher (secret-manager: `google`, port 3129), or null: the CONNECT port only. */
  readonly proxyListener: "google" | null;
  /** Where a value lives, for messages. */
  readonly store: string;
  /** Problems with the configuration for this provider, one line each, naming the key. */
  configProblems(config: PlatformConfig): string[];
  /** The one line that refuses a tier 1 app when `tier1` is false. */
  tier1Refusal(app: string, config: PlatformConfig): string;
  podParts(app: string, names: string[], config: PlatformConfig): SecretsPodParts;
  /** Its share of checkInvariants for one Deployment's pod. */
  checkPod(check: PodCheck, fail: (message: string) => never): void;
  /** Where `set` writes the value of `name` (a Secret Manager secret ID, or `<Secret name>/<key>`). */
  secretId(app: string, name: string): string;
  /** CHANGES STATE. Stores the value of `name`; the value goes only on the tool's standard input. */
  set(app: string, name: string, value: Buffer, config: PlatformConfig, tools: SecretsTools): Promise<void>;
  /** Read-only: which declared secrets have a value. Never reads or prints a value. */
  list(app: string, names: string[], config: PlatformConfig, tools: SecretsTools): Promise<SecretListing>;
  /** CHANGES STATE. Removes the value of `name` only. Returns false when it had none. */
  remove(app: string, name: string, config: PlatformConfig, tools: SecretsTools): Promise<boolean>;
}
