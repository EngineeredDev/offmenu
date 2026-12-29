// The `oci` registry provider: any registry that
// speaks the OCI distribution API, and the local profile's registry container.
//
// The HTTP client here talks only to the configured registry: https://<host[:port]> in the cloud profile (TLS verified
// by Node), http://127.0.0.1:<local.registryPort> in the local profile (the laptop's port of the registry container).
// It follows no redirect: any 3xx is an error, so no Authorization header ever leaves for another host. A token
// service (the `realm` of a Bearer challenge) is used only on the registry's own origin. An answer that is an error is
// data: at most ERROR_TEXT characters of printable text from its body, never a header.
//
// registryAuth docker: the person's own Docker credential for the one configured host, read from their Docker config
// (a credential helper `docker-credential-<name> get`, or an inline `auths` entry). The HTTP client holds it in memory
// for the requests to that host. A login names the helper for that host in the session's temporary Docker config, so
// Docker asks the helper itself; only an inline entry, already on disk in the person's config, is copied there. Never an
// argument, a log line or an error message.
import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { slotOf } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { APP_NAME, DIGEST, RegistryError } from "./types.ts";
import type { RegistryCredential, RegistryProvider, RegistrySession, RegistryTools, Tool } from "./types.ts";

/** The manifest media types digestOf asks for: OCI and Docker, image and index. */
export const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
] as const;

/** A credential helper's name: lower-case words joined by `-`. No path, no dot, nothing a shell would read. */
export const HELPER_NAME = /^[a-z0-9]{1,32}(-[a-z0-9]{1,32}){0,3}$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const PATH_COMPONENT = /^[a-z0-9]+([._-][a-z0-9]+)*$/;
const TOKEN = /^[A-Za-z0-9._~+/=-]{1,8192}$/;
const NO_CONTROL = /^[^\x00-\x1f\x7f]*$/;
/** How much of an error body an error message may carry, and how much of any body is read at all. */
export const ERROR_TEXT = 300;
const ERROR_BYTES = 4096;
const TOKEN_BYTES = 65_536;
const CONFIG_BYTES = 1_048_576;
const HELPER_BYTES = 65_536;
const TIMEOUT_MS = 30_000;
const DELETE_TIMEOUT_MS = 120_000;

/** The person's Docker config folder: $DOCKER_CONFIG, else ~/.docker. Only callers that run for a person use it. */
export const personDockerConfig = (env: NodeJS.ProcessEnv = process.env): string => env.DOCKER_CONFIG || join(homedir(), ".docker");

/** The registry's host as configured, with its port when it has one. */
export const registryHost = (config: Pick<PlatformConfig, "registry">): string => config.registry.split("/")[0];
const hostname = (host: string) => host.replace(/:[0-9]+$/, "");

/** Where the client sends its requests, and the registry's path prefix. Throws for a configuration that would not be safe. */
export function endpointOf(config: Pick<PlatformConfig, "registry" | "profile" | "local">): { origin: string; path: string } {
  const host = registryHost(config);
  const path = config.registry.split("/").slice(1).join("/");
  if (config.profile === "local") {
    // Plain http only here: the registry container on this laptop's loopback, which the cluster reads as a .localhost host.
    if (!hostname(host).endsWith(".localhost")) throw new RegistryError(`registry ${config.registry}: the local profile's registry is a host under .localhost`);
    const port = config.local?.registryPort;
    if (!Number.isInteger(port)) throw new RegistryError("the local profile has no local.registryPort");
    return { origin: `http://127.0.0.1:${port}`, path };
  }
  if (hostname(host).endsWith(".localhost")) throw new RegistryError(`registry ${config.registry}: a host under .localhost is the local profile's`);
  return { origin: `https://${host}`, path };
}

/** The repository path (below the registry's host) and the tag or digest of a reference in the configured registry. */
export function parseReference(reference: string, config: Pick<PlatformConfig, "registry">): { repository: string; ref: string } {
  const prefix = `${config.registry}/`;
  if (!reference.startsWith(prefix)) throw new RegistryError(`${reference} is not in the registry ${config.registry}`);
  const rest = reference.slice(prefix.length);
  const at = rest.indexOf("@");
  const colon = rest.lastIndexOf(":");
  const [name, ref] = at >= 0 ? [rest.slice(0, at), rest.slice(at + 1)] : colon >= 0 ? [rest.slice(0, colon), rest.slice(colon + 1)] : [rest, ""];
  if (at >= 0 ? !DIGEST.test(ref) : !TAG.test(ref)) throw new RegistryError(`${reference}: needs a tag or a sha256 digest`);
  if (!name.split("/").every((part) => PATH_COMPONENT.test(part))) throw new RegistryError(`${reference}: not an image path`);
  return { repository: `${config.registry.split("/").slice(1).join("/")}/${name}`, ref };
}

/** Printable text from a body, at most ERROR_TEXT characters. */
const printable = (text: string) =>
  text
    .replace(/[^\x20-\x7e]+/g, " ")
    .trim()
    .slice(0, ERROR_TEXT);

/** Reads at most `cap` bytes of a body, then stops reading; "" when the answer has no readable body. */
async function readCapped(response: Response, cap: number): Promise<{ text: string; over: boolean }> {
  const reader = response.body?.getReader?.();
  if (!reader) return { text: "", over: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let over = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = cap - size;
    if (value.length > room) {
      chunks.push(value.subarray(0, room));
      size = cap;
      over = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), over };
}

/** One challenge of a WWW-Authenticate header: its scheme and parameters. */
function parseChallenge(header: string | null): { scheme: string; params: Record<string, string> } | null {
  const match = /^\s*([A-Za-z]+)\s*(.*)$/.exec(header ?? "");
  if (!match) return null;
  const params: Record<string, string> = {};
  for (const [, key, quoted, bare] of match[2].matchAll(/([A-Za-z_]+)\s*=\s*(?:"([^"]*)"|([^\s,]*))/g)) params[key.toLowerCase()] = quoted ?? bare;
  return { scheme: match[1].toLowerCase(), params };
}

/**
 * A client for one provider call: the configured origin only, no redirect, the credential (when registryAuth is docker)
 * fetched once and sent only to that origin. Exported for the tests.
 */
export function registryClient(config: PlatformConfig, tools: RegistryTools) {
  // The URL standard's form of the origin (no default port), so it compares equal to a token service's URL origin.
  const origin = new URL(endpointOf(config).origin).origin;
  const fetchImpl = tools.fetch ?? fetch;
  let credential: RegistryCredential | null | undefined;
  let authorization: string | null = null;
  const credentialOnce = async () => {
    if (credential === undefined) credential = config.registryAuth === "docker" ? await dockerCredential(registryHost(config), tools) : null;
    return credential;
  };

  const raw = async (method: string, url: string, headers: Record<string, string>, timeout: number, body?: string) => {
    let response: Response;
    try {
      response = await fetchImpl(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(timeout) });
    } catch (error) {
      throw new RegistryError(`${method} ${new URL(url).pathname}: the registry did not answer (${printable(String(error?.message ?? error))})`, {
        cause: error,
      });
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      throw new RegistryError(`${method} ${new URL(url).pathname}: the registry answered a redirect (${response.status}); not followed`, {
        status: response.status,
      });
    }
    return response;
  };

  /** A token from the registry's own token service for this challenge. */
  const bearer = async (params: Record<string, string>): Promise<string> => {
    let realm: URL;
    try {
      realm = new URL(params.realm ?? "");
    } catch {
      throw new RegistryError("the registry's Bearer challenge names no token service");
    }
    if (realm.origin !== origin)
      throw new RegistryError(`the registry's token service is not on ${origin}: refused (the client sends a credential to the registry's own host only)`);
    const query = new URLSearchParams();
    if (params.service) query.set("service", params.service);
    if (params.scope) query.set("scope", params.scope);
    const cred = await credentialOnce();
    let response: Response;
    if (cred?.identityToken) {
      const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: cred.secret, client_id: "offmenu" });
      if (params.service) form.set("service", params.service);
      if (params.scope) form.set("scope", params.scope);
      response = await raw("POST", `${realm.origin}${realm.pathname}`, { "content-type": "application/x-www-form-urlencoded" }, TIMEOUT_MS, form.toString());
    } else {
      const headers: Record<string, string> = cred ? { authorization: `Basic ${Buffer.from(`${cred.username}:${cred.secret}`).toString("base64")}` } : {};
      const search = new URLSearchParams(realm.search);
      for (const [key, value] of query) search.set(key, value);
      response = await raw("GET", `${realm.origin}${realm.pathname}${search.size ? `?${search}` : ""}`, headers, TIMEOUT_MS);
    }
    const { text, over } = await readCapped(response, TOKEN_BYTES);
    if (!response.ok)
      throw new RegistryError(`the registry's token service refused (${response.status})`, { status: response.status, detail: printable(text) });
    if (over) throw new RegistryError("the registry's token answer is too large");
    let token: unknown;
    try {
      const parsed = JSON.parse(text);
      token = parsed?.token ?? parsed?.access_token;
    } catch {
      token = undefined;
    }
    if (typeof token !== "string" || !TOKEN.test(token)) throw new RegistryError("the registry's token service answered no usable token");
    return token;
  };

  /** One request to `<origin>/v2/<path>`, signing in once when the registry asks (401). */
  const request = async (method: "HEAD" | "DELETE", path: string, { accept, timeout = TIMEOUT_MS }: { accept?: string; timeout?: number } = {}) => {
    const url = `${origin}/v2/${path}`;
    const headers = (): Record<string, string> => ({ ...(accept ? { accept } : {}), ...(authorization ? { authorization } : {}) });
    let response = await raw(method, url, headers(), timeout);
    if (response.status === 401) {
      const challenge = parseChallenge(response.headers.get("www-authenticate"));
      await response.body?.cancel?.().catch(() => {});
      const cred = await credentialOnce();
      if (challenge?.scheme === "bearer") authorization = `Bearer ${await bearer(challenge.params)}`;
      else if (challenge?.scheme === "basic" && cred && !cred.identityToken)
        authorization = `Basic ${Buffer.from(`${cred.username}:${cred.secret}`).toString("base64")}`;
      else
        throw new RegistryError(`${method} /v2/${path}: the registry asks for a sign-in this client cannot give (registryAuth ${config.registryAuth})`, {
          status: 401,
        });
      response = await raw(method, url, headers(), timeout);
    }
    return response;
  };

  /** The error for an answer that is not what was expected: its status and capped printable text of its body. */
  const failure = async (method: string, path: string, response: Response) => {
    const { text } = await readCapped(response, ERROR_BYTES);
    return new RegistryError(`${method} /v2/${path}: the registry answered ${response.status}`, { status: response.status, detail: printable(text) });
  };

  return { origin, request, failure };
}

/** The digest of a manifest answer; throws when the answer is not one of MANIFEST_TYPES or names no digest. */
function manifestDigest(response: Response, ref: string): string {
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim();
  // Distribution always names the type; an answer without one is read by its digest alone.
  if (type && !(MANIFEST_TYPES as readonly string[]).includes(type)) throw new RegistryError(`the registry answered a manifest type that was not asked for`);
  const digest = response.headers.get("docker-content-digest") ?? "";
  if (!DIGEST.test(digest)) throw new RegistryError("the registry's answer names no sha256 digest");
  if (DIGEST.test(ref) && digest !== ref) throw new RegistryError(`the registry answered another digest for ${ref}`);
  return digest;
}

// ---------------------------------------------------------------------------------------------
// registryAuth docker: one host's credential from the person's Docker config.

/** The executable `docker-credential-<name>` in `searchPath`, or null. The name is checked first: no path can reach here. */
export function findHelper(name: string, searchPath: string): string | null {
  if (!HELPER_NAME.test(name)) throw new RegistryError(`the Docker config names a credential helper that is not a plain name: refused`);
  for (const dir of searchPath.split(delimiter)) {
    if (!dir.startsWith("/")) continue;
    const file = join(dir, `docker-credential-${name}`);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      continue;
    }
  }
  return null;
}

/** Runs `<helper> get` with the host on standard input; its output (a secret) is returned, never logged. No shell. */
function runHelper(file: string, host: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, ["get"], { stdio: ["pipe", "pipe", "ignore"], shell: false, timeout: TIMEOUT_MS });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > HELPER_BYTES) child.kill();
      else chunks.push(chunk);
    });
    child.on("error", () => reject(new RegistryError("the Docker credential helper could not be run")));
    child.on("close", (code) => resolvePromise({ code: size > HELPER_BYTES ? null : code, stdout: Buffer.concat(chunks).toString("utf8") }));
    // A helper that exits without reading its input closes the pipe; the write's EPIPE is not a
    // crash, the run's result (no credential) is.
    child.stdin.on("error", () => {});
    child.stdin.end(host);
  });
}

/** A credential's fields, checked: one line each, the user name without a colon. */
function credentialOf(username: unknown, secret: unknown, host: string): RegistryCredential {
  if (typeof secret !== "string" || !secret || secret.length > 16_384 || !NO_CONTROL.test(secret))
    throw new RegistryError(`the Docker credential for ${host} is not usable`);
  const identityToken = username === "<token>";
  if (typeof username !== "string" || username.length > 512 || !NO_CONTROL.test(username) || (!identityToken && (username === "" || username.includes(":"))))
    throw new RegistryError(`the Docker credential for ${host} is not usable`);
  return { username, secret, identityToken };
}

/**
 * Where the person's Docker credential for `host` comes from: a credential helper (its checked name and its path), or an
 * inline `auths` entry for exactly that host, only when no helper is named for it. A RegistryError says how to get one.
 */
export function dockerCredentialSource(
  host: string,
  tools: Pick<RegistryTools, "dockerConfig" | "helperPath">,
): { helper: string; file: string } | { inline: RegistryCredential } {
  if (!tools.dockerConfig) throw new RegistryError("registryAuth docker needs the Docker config folder");
  const missing = new RegistryError(`no Docker credential for ${host}: run docker login ${host}`);
  const file = join(tools.dockerConfig, "config.json");
  if (!existsSync(file) || statSync(file).size > CONFIG_BYTES) throw missing;
  let config: { credHelpers?: Record<string, unknown>; credsStore?: unknown; auths?: Record<string, { auth?: unknown; identitytoken?: unknown }> };
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new RegistryError(`the Docker config ${file} is not JSON`);
  }
  const helper = (config.credHelpers && Object.hasOwn(config.credHelpers, host) ? config.credHelpers[host] : undefined) ?? config.credsStore;
  if (typeof helper === "string" && helper) {
    const found = findHelper(helper, tools.helperPath ?? process.env.PATH ?? "");
    if (!found) throw new RegistryError(`the Docker credential helper docker-credential-${helper} is not on the PATH`);
    return { helper, file: found };
  }
  const entry = config.auths?.[host] ?? config.auths?.[`https://${host}`];
  if (entry && typeof entry.identitytoken === "string" && entry.identitytoken) return { inline: credentialOf("<token>", entry.identitytoken, host) };
  if (entry && typeof entry.auth === "string" && entry.auth) {
    const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon <= 0) throw new RegistryError(`the Docker credential for ${host} is not usable`);
    return { inline: credentialOf(decoded.slice(0, colon), decoded.slice(colon + 1), host) };
  }
  throw missing;
}

/** The person's Docker credential for `host` only, in memory (the HTTP client's), or a RegistryError that says how to get one. */
export async function dockerCredential(host: string, tools: Pick<RegistryTools, "dockerConfig" | "helperPath">): Promise<RegistryCredential> {
  const source = dockerCredentialSource(host, tools);
  if ("inline" in source) return source.inline;
  const result = await runHelper(source.file, host);
  if (result.code !== 0) throw new RegistryError(`no Docker credential for ${host}: run docker login ${host}`);
  let answer: { Username?: unknown; Secret?: unknown };
  try {
    answer = JSON.parse(result.stdout);
  } catch {
    throw new RegistryError(`the Docker credential helper docker-credential-${source.helper} answered no credential`);
  }
  return credentialOf(answer.Username, answer.Secret, host);
}

/**
 * Makes the session's temporary Docker config (0600) sign in to `host`, beside what is already
 * there. With a helper it names the helper for that one host (`credHelpers`), so Docker and buildx ask the helper
 * themselves and no secret reaches the disk; the helper is not run here. Only an inline entry, already on disk in the
 * person's own config, is copied.
 */
function writeSessionCredential(session: RegistrySession, host: string, source: ReturnType<typeof dockerCredentialSource>): void {
  const file = join(session.config, "config.json");
  let current: { auths?: Record<string, unknown>; credHelpers?: Record<string, string> } = {};
  if (existsSync(file)) current = JSON.parse(readFileSync(file, "utf8"));
  if ("helper" in source) current.credHelpers = { ...current.credHelpers, [host]: source.helper };
  else {
    const credential = source.inline;
    const entry = credential.identityToken
      ? { identitytoken: credential.secret }
      : { auth: Buffer.from(`${credential.username}:${credential.secret}`).toString("base64") };
    current.auths = { ...current.auths, [host]: entry };
  }
  writeFileSync(file, JSON.stringify(current), { mode: 0o600 });
  chmodSync(file, 0o600);
}

// ---------------------------------------------------------------------------------------------
// The local profile's registry container (distribution's filesystem driver), as preview clean-up did before this step.

/** The folder the local registry keeps a repository in. */
const localRepositoryDir = (config: Pick<PlatformConfig, "registry">, folder: string) =>
  `/var/lib/registry/docker/registry/v2/repositories/${config.registry.split("/").slice(1).join("/")}/${folder}`;

function dockerOf(tools: RegistryTools): Tool {
  if (!tools.docker) throw new Error("no docker for the local registry container");
  return tools.docker;
}

async function localSlotPresent(slot: string, config: PlatformConfig, tools: RegistryTools): Promise<boolean | null> {
  if (!tools.registryContainer) return null;
  const result = await dockerOf(tools)(["exec", tools.registryContainer, "test", "-d", localRepositoryDir(config, slot)], { allowFailure: true });
  return result.code === 0;
}

const lastLine = (text: string) => text.trim().split("\n").pop() ?? "";
const slotOrThrow = (slot: string) => {
  if (!slotOf(slot)) throw new Error(`${slot} is not a preview's slot folder <app>-pv<1-5>`);
};

export const oci: RegistryProvider = {
  name: "oci",
  deletesByDigest: true,

  configProblems(config) {
    const problems: string[] = [];
    const auth = config.registryAuth ?? (config.profile === "local" ? "none" : "docker");
    if (config.profile === "local" ? auth !== "none" : auth !== "docker")
      problems.push(
        `registryAuth: must be ${config.profile === "local" ? '"none"' : '"docker"'} with providers.registry "oci" in the ${config.profile} profile`,
      );
    try {
      endpointOf(config);
    } catch (error) {
      problems.push(error.message);
    }
    return problems;
  },

  async login(session, host, config, tools) {
    if (host !== registryHost(config)) throw new Error(`docker login: ${host} is not the configured registry's host`);
    if (config.registryAuth !== "docker") return false;
    writeSessionCredential(session, host, dockerCredentialSource(host, tools));
    return true;
  },

  async digestOf(reference, config, tools) {
    const { repository, ref } = parseReference(reference, config);
    const client = registryClient(config, tools);
    const path = `${repository}/manifests/${ref}`;
    const response = await client.request("HEAD", path, { accept: MANIFEST_TYPES.join(", ") });
    if (response.status === 404) return null;
    if (response.status !== 200) throw await client.failure("HEAD", path, response);
    return manifestDigest(response, ref);
  },

  imagesLabel(app, config) {
    return `the images of ${config.registry}/${app} that its release log names (one DELETE per digest; the registry's garbage collection frees the layers)`;
  },

  async deleteImages(app, digests, config, tools) {
    if (!APP_NAME.test(app) || slotOf(app)) throw new Error(`${app} is not an app name`);
    if (!tools.releaseLog) throw new Error(`deleting ${app}'s images needs its release log`);
    const logged = new Set(await tools.releaseLog(app));
    const wanted = [...new Set(digests)];
    const refused = wanted.flatMap((digest) =>
      !DIGEST.test(digest)
        ? [`${JSON.stringify(digest).slice(0, 80)}: not a sha256 digest; nothing deleted`]
        : !logged.has(digest)
          ? [`${digest}: not in ${app}'s release log; refused, nothing deleted`]
          : [],
    );
    if (refused.length) return { deleted: [], problems: refused };
    const client = registryClient(config, tools);
    const { path } = endpointOf(config);
    const deleted: string[] = [];
    const problems: string[] = [];
    for (const digest of wanted) {
      const target = `${path}/${app}/manifests/${digest}`;
      const response = await client.request("DELETE", target, { timeout: DELETE_TIMEOUT_MS });
      if (response.status === 202 || response.status === 200) deleted.push(digest);
      else if (response.status === 404) continue;
      else {
        const error = await client.failure("DELETE", target, response);
        problems.push(
          response.status === 405
            ? `DELETE ${digest}: the registry does not allow deletes (405)`
            : `${error.message}${error.detail ? `: ${error.detail}` : ""}`,
        );
      }
    }
    return { deleted, problems };
  },

  async slotImagesPresent(slot, digests, config, tools) {
    slotOrThrow(slot);
    if (config.profile === "local") return localSlotPresent(slot, config, tools);
    if (!digests.length) return false;
    const client = registryClient(config, tools);
    const { path } = endpointOf(config);
    let present = false;
    for (const digest of digests) {
      if (!DIGEST.test(digest)) return null;
      const response = await client.request("HEAD", `${path}/${slot}/manifests/${digest}`, { accept: MANIFEST_TYPES.join(", ") }).catch(() => null);
      if (!response) return null;
      if (response.status === 200) present = true;
      else if (response.status !== 404) return null;
    }
    return present;
  },

  async deleteSlotImages(slot, digests, config, tools) {
    slotOrThrow(slot);
    if (config.profile === "local") {
      if (!tools.registryContainer) throw new Error("the local registry container is not known");
      if (!(await localSlotPresent(slot, config, tools))) return "none";
      const result = await dockerOf(tools)(["exec", tools.registryContainer, "rm", "-rf", localRepositoryDir(config, slot)], { allowFailure: true });
      if (result.code !== 0) throw new Error(`deleting ${slot} from the local registry failed: ${lastLine(result.stderr)}`);
      return "deleted";
    }
    const client = registryClient(config, tools);
    const { path } = endpointOf(config);
    let deleted = false;
    for (const digest of new Set(digests)) {
      if (!DIGEST.test(digest)) throw new Error(`${slot}: ${JSON.stringify(digest).slice(0, 80)} is not a sha256 digest`);
      const target = `${path}/${slot}/manifests/${digest}`;
      const response = await client.request("DELETE", target, { timeout: DELETE_TIMEOUT_MS });
      if (response.status === 202 || response.status === 200) deleted = true;
      else if (response.status !== 404) {
        const error = await client.failure("DELETE", target, response);
        throw new RegistryError(response.status === 405 ? `deleting ${slot}: the registry does not allow deletes (405)` : error.message, {
          status: response.status,
          detail: error.detail,
        });
      }
    }
    return deleted ? "deleted" : "none";
  },

  // A path no app can own: app names never start with `offmenu` (manifest/schema.json), so <registry>/offmenu-ci/<app>
  // is never an app's repository. The guide says which registries can limit a push to one path.
  ciInbox(app, config) {
    if (!APP_NAME.test(app)) throw new Error(`${app} is not an app name`);
    return `${config.registry}/offmenu-ci/${app}`;
  },
};
