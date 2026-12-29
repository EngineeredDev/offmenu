// The registry interface: how the laptop and the CI
// sign in to the image registry, read a digest back, and delete an app's or a preview slot's images. Types only.
// providers/registry/index.ts is the only way to get a provider.
import type { PlatformConfig } from "../../generator/records.ts";

/** An image digest, the only form a delete accepts. */
export const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** An app's name (manifest/schema.json appName, at most 20 characters). */
export const APP_NAME = /^(?=.{1,20}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** What one run of a tool returns. */
export interface ToolResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Options of one run: a secret only ever goes on `input`, and `sensitive` keeps a failure's output out of the error. */
export interface ToolOptions {
  input?: Buffer | string;
  sensitive?: boolean;
  allowFailure?: boolean;
  timeout?: number;
}

/** Runs one tool with these arguments. */
export type Tool = (args: string[], options?: ToolOptions) => Promise<ToolResult>;

/** The Docker session a login writes into (cli/lib/docker.ts openDocker): its docker runner and its temporary config folder. */
export interface RegistrySession {
  docker: Tool;
  /** The session's own DOCKER_CONFIG, created empty and removed at the end. The only place a registry credential is written. */
  config: string;
}

/** One credential for one registry host, from the person's Docker configuration. Held in memory only; never printed. */
export interface RegistryCredential {
  username: string;
  secret: string;
  /** The secret is an identity token (Docker's `<token>` user name), not a password. */
  identityToken: boolean;
}

/**
 * What a caller gives a provider. Each provider reads only its own: `gcloud`, `token` and `accessTokenFile`
 * (artifact-registry); `fetch`, `dockerConfig`, `helperPath`, `docker` and `registryContainer` (oci). `releaseLog` is
 * required by every `deleteImages` of `oci`.
 */
export interface RegistryTools {
  /** gcloud with the configuration's project. */
  gcloud?: Tool;
  /** Artifact Registry: the token a login uses, in place of `gcloud auth print-access-token` (the deploy action's federated token). */
  token?: () => Promise<string>;
  /** Artifact Registry: a 0600 file holding that token, which gcloud reads with --access-token-file (the deploy action). */
  accessTokenFile?: string;
  /** oci: the HTTP client (tests pass a fake); global fetch by default. */
  fetch?: typeof fetch;
  /** oci with registryAuth docker: the person's Docker config folder ($DOCKER_CONFIG or ~/.docker), read for one host only. */
  dockerConfig?: string;
  /** oci with registryAuth docker: the folders searched for `docker-credential-<helper>` (the PATH by default). */
  helperPath?: string;
  /** oci, local profile: runs docker on the laptop (for the registry container). */
  docker?: Tool;
  /** oci, local profile: the registry container `offmenu up` made. */
  registryContainer?: string;
  /** The digests the app's release log names in `<registry>/<app>` (infra/scripts/release-log.ts). */
  releaseLog?: (app: string) => Promise<string[]>;
}

/** An error the registry or its tool answered: `detail` is capped text from it, never a header or a credential. */
export class RegistryError extends Error {
  detail: string;
  status: number | null;
  constructor(message: string, { detail = "", status = null, cause }: { detail?: string; status?: number | null; cause?: unknown } = {}) {
    super(message, { cause });
    this.detail = detail;
    this.status = status;
  }
}

export interface RegistryProvider {
  readonly name: "artifact-registry" | "oci";
  /** deleteImages acts on the digests given, so the caller reads the app's release log (oci); false: it deletes the app's package as a whole. */
  readonly deletesByDigest: boolean;
  /** Problems with the configuration for this provider, one line each, naming the key. */
  configProblems(config: PlatformConfig): string[];
  /**
   * Puts a credential for `host` into the session's temporary Docker config, or nothing (registryAuth none). Returns
   * whether it logged in. Never writes a credential anywhere else.
   */
  login(session: RegistrySession, host: string, config: PlatformConfig, tools: RegistryTools): Promise<boolean>;
  /**
   * The digest the registry holds for `reference` (`<registry>/<path>:<tag>` or `@<digest>`); null when it holds none.
   * Throws RegistryError when the registry cannot be asked. artifact-registry returns gcloud's printed value as it is;
   * every caller compares it with the digest it expects.
   */
  digestOf(reference: string, config: PlatformConfig, tools: RegistryTools): Promise<string | null>;
  /** A line naming what deleteImages acts on, for "would delete …" and "delete …". */
  imagesLabel(app: string, config: PlatformConfig): string;
  /**
   * CHANGES STATE. Deletes the app's images: oci deletes exactly `digests`, each in its release log, in `<registry>/<app>`
   * only, and refuses the whole call before any request when one is not; artifact-registry deletes the package named
   * for the app (every digest).
   */
  deleteImages(app: string, digests: string[], config: PlatformConfig, tools: RegistryTools): Promise<{ deleted: string[]; problems: string[] }>;
  /** Whether a preview slot's images are there: true, false, or null when this provider cannot tell. */
  slotImagesPresent(slot: string, digests: string[], config: PlatformConfig, tools: RegistryTools): Promise<boolean | null>;
  /**
   * CHANGES STATE. Deletes a preview slot's images, `<registry>/<app>-pv<k>`. The caller (infra/scripts/preview-cleanup.ts,
   * from reaper/previews-act.ts and `offmenu preview delete`) calls it only when no other live preview holds the slot;
   * `digests` are those of the slot's preview records, live and tombstones.
   */
  deleteSlotImages(slot: string, digests: string[], config: PlatformConfig, tools: RegistryTools): Promise<"deleted" | "none">;
  /** Where CI pushes an app's image before the trusted promote step (deploy-action, infra/scripts/ci-releases.ts). */
  ciInbox(app: string, config: PlatformConfig): string;
}
