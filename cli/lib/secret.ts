// `offmenu secret set|list`, a tier 1 app's secret values;
// `delete`, and the secrets provider decides where a value lives
// (providers/secrets/: Secret Manager, or a Kubernetes Secret in the local profile). The value goes
// from this command's stdin straight to the tool's stdin: never an argument, a file, a log line, the
// manifest repository, Terraform or the bucket Flux reads. Nothing here prints a value, and `list`
// reads metadata only, never a value. The checks and the formats are here; the tools' argument
// lists are the provider's.
import { secretId } from "../../generator/generate.ts";
import { run } from "../../infra/scripts/lib.ts";
import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import { addVersion, listVersions, secretStates } from "../../providers/secrets/secret-manager.ts";
import type { SecretVersion } from "../../providers/secrets/secret-manager.ts";
import type { SecretState, Tool } from "../../providers/secrets/types.ts";
import { UsageError } from "./deploy.ts";

/** Secret Manager's limit for one version's payload, and the platform's for every provider. */
export const MAX_SECRET_BYTES = 64 * 1024;
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export { secretStates };
export type { SecretVersion };

/** A secret of an app: where its value lives (secretId by default: the Secret Manager id), the app and the declared name. */
export interface SecretTarget {
  id: string;
  app: string;
  name: string;
}

/** What readStdin uses of process.stdin: isTTY, and the chunks when it is not a terminal. */
export type StdinLike = { isTTY: true } | (AsyncIterable<Buffer> & { isTTY?: boolean });

/** The secret a `set` writes: the app must be tier 1 and declare the name. Throws UsageError. */
export function secretTarget(
  manifests: Map<string, NormalizedManifest>,
  app: string,
  name: string,
  idOf: (app: string, name: string) => string = secretId,
): SecretTarget {
  if (!NAME.test(name ?? "")) throw new UsageError(`not a secret name: ${name ?? "(none)"} (A-Z, 0-9 and _, starting with a letter)`);
  const manifest = manifests.get(app);
  if (!manifest) throw new UsageError(`no app named ${app} in the manifests`);
  if (manifest.tier !== 1) throw new UsageError(`${app} is tier ${manifest.tier}: only a tier 1 app holds secrets`);
  if (!(manifest.secrets ?? []).includes(name)) {
    throw new UsageError(
      `${app} does not declare ${name} (it declares ${(manifest.secrets ?? []).join(", ") || "no secret"}); add it to apps/${app}.yaml first`,
    );
  }
  return { id: idOf(app, name), app, name };
}

/** Whether the app is tier 1 and declares the name. */
export const declaredName = (manifests: Map<string, NormalizedManifest>, app: string, name: string): boolean => {
  const manifest = manifests.get(app);
  return manifest?.tier === 1 && (manifest.secrets ?? []).includes(name);
};

/**
 * The secret a `delete` removes (Kubernetes Secrets only): a declared one, as for
 * `set`, or a key the app's Secret holds (`held`) that the manifest does not declare (any more), which `list` warns
 * about. The app must have a manifest; `held` (the Secret's keys) is read only for a valid name of such an app that the
 * manifest does not declare. Throws UsageError.
 */
export async function removalTarget(
  manifests: Map<string, NormalizedManifest>,
  app: string,
  name: string,
  held: () => Promise<string[]>,
  idOf: (app: string, name: string) => string = secretId,
): Promise<SecretTarget> {
  if (!NAME.test(name ?? "")) throw new UsageError(`not a secret name: ${name ?? "(none)"} (A-Z, 0-9 and _, starting with a letter)`);
  if (!manifests.has(app)) throw new UsageError(`no app named ${app} in the manifests`);
  if (declaredName(manifests, app, name) || (await held()).includes(name)) return { id: idOf(app, name), app, name };
  throw new UsageError(`${app} does not declare ${name}, and its Secret holds no key ${name}: nothing to remove`);
}

/** Checks a value read from stdin. Returns the bytes to send. Throws UsageError. */
export function checkValue(bytes: Buffer): Buffer {
  if (!bytes.length) throw new UsageError("no value on stdin: pipe it in, for example: pbpaste | offmenu secret set <app> <NAME>");
  if (bytes.length > MAX_SECRET_BYTES) throw new UsageError(`the value is ${bytes.length} bytes; Secret Manager takes at most ${MAX_SECRET_BYTES}`);
  return bytes;
}

/** Reads all of stdin, refusing a terminal (typing a value there would echo it). */
export async function readStdin(stdin: StdinLike = process.stdin): Promise<Buffer> {
  if (stdin.isTTY) throw new UsageError("refusing to read a secret from a terminal (it would echo); pipe it in: pbpaste | offmenu secret set <app> <NAME>");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    size += chunk.length;
    if (size > MAX_SECRET_BYTES) throw new UsageError(`the value is over ${MAX_SECRET_BYTES} bytes; Secret Manager takes at most ${MAX_SECRET_BYTES}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** One line per declared secret: whether it has a value and, in Secret Manager, which version was added when. */
export function formatSecretStates(app: string, states: SecretState[]): string {
  const lines = [`${app}: ${states.length} declared secret(s)`];
  for (const { name, secretId: id, state, version, addedAt } of states) {
    const where = `  ${name.padEnd(24)} ${id}`;
    if (state === "no_secret") lines.push(`${where}: no secret yet (its Terraform plan is not applied)`);
    else if (state === "no_value") lines.push(`${where}: NO VALUE: offmenu secret set ${app} ${name}`);
    else lines.push(version === null ? `${where}: set` : `${where}: set, version ${version} added ${addedAt}`);
  }
  return lines.join("\n");
}

/** The Secret Manager list: one line per declared secret, from each secret's versions. */
export function formatSecretList(app: string, declared: string[], versionsById: Map<string, SecretVersion[] | null>): string {
  return formatSecretStates(app, secretStates(app, declared, versionsById));
}

/** gcloud as the secret-manager provider runs it: the arguments name the project; nothing else is added. */
export const gcloudTool: Tool = (args, options) => run("gcloud", args, options);

/** Read-only: a secret's versions (metadata, never a value), or null when the secret does not exist. */
export async function listSecretVersions(project: string, id: string): Promise<SecretVersion[] | null> {
  return listVersions(gcloudTool, project, id);
}

/**
 * CHANGES STATE. Adds a version of secret `id`: the value goes to gcloud's standard input (`--data-file=-`), never an
 * argument, a file or a log line. `offmenu secret set` and `offmenu install` (a generated secret) both use this.
 */
export async function addSecretVersion(project: string, id: string, value: Buffer): Promise<void> {
  await addVersion(gcloudTool, project, id, value);
}
