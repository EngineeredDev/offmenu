// Fills the installation's values into the platform files.
// Every `<file>.tmpl` under platform/ is the source of `<file>` beside it; the
// checked-in `<file>` is the template rendered with today's configuration (generator/platform.json),
// so what is applied stays readable and reviewable, as with flux/install/rendered.yaml.
//
//   node platform/render.ts [--config <file>] --check       exit 1 if a checked-in file differs from its template's render
//   node platform/render.ts [--config <file>] --write       rewrite every checked-in file from its template
//   node platform/render.ts [--config <file>] --out <dir>   write the whole platform tree, rendered, into <dir>
//   node platform/render.ts [--config <file>] --get <key>   print one value (for shell scripts)
//
// The configuration is --config, else $OFFMENU_CONFIG, else generator/platform.json (config/load.ts).
// A placeholder is `{{<key>}}`: a configuration key or a form in FORMS. `{{`
// followed by a space is left alone (Helm and Go templates such as `{{ jwt }}`); any other `{{` that
// is not a known placeholder is an error naming the file, the line and the key.
//
// A cloud render
// never reads platform/local/. A local render lays platform/local/ over the tree (a file there takes
// the place of the file at the same path without `local/`, or is added), except platform/local/parts/,
// which holds the text of each `{{local:<name>}}`: that placeholder is the file local/parts/<name>,
// rendered, in a local render, and nothing in a cloud render.
//
// `{{provider:identity:<name>}}`
// is the file providers/identity/parts/<provider>/<name> beside the provider modules, rendered, for the
// identity provider the configuration chooses (providers/identity/index.ts).
// A part the provider lacks is an error, as for storage and secrets, unless the template marks it optional
// (`{{provider:identity:<name>?}}`), so no provider can leave a rule half written. The claim names and the gateway
// peers are forms computed from the module.
//
// `{{provider:storage:<name>}}` is the file
// providers/storage/parts/<provider>/<profile>/<name>, else providers/storage/parts/<provider>/<name>, rendered,
// for the storage provider the configuration chooses (providers/storage/pod/index.ts), and nothing when neither
// exists. The text of each gcs part is cut out of the templates exactly, so today's render is unchanged.
//
// `{{provider:secrets:<name>}}` is the file
// providers/secrets/parts/<provider>/<profile>/<name>, else providers/secrets/parts/<provider>/<name>, as for storage,
// for the secrets provider the configuration chooses (providers/secrets/index.ts). The secret-manager parts are cut
// out of the admission policy exactly, so today's cloud render keeps those lines.
//
// `{{layout:<name>}}` is the file
// platform/flux/layouts/<flux.layout>/<name>, rendered, for the layout the configuration chooses (`single` or `per-app`). Every
// part must exist for the chosen layout. The `single` parts are cut out of the templates exactly, so a single render is
// byte for byte what it was. platform/flux/layouts/ is never part of the rendered tree.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { DEFAULT_CONFIG, configPath, loadConfig } from "../config/load.ts";
import { YAML_NOT_TEXT, fluxLayout, gcpLabelText, litestreamKeyOf } from "../generator/records.ts";
import type { PlatformConfig } from "../config/load.ts";
import { checkedGatewayPeers, identityProvider } from "../providers/identity/index.ts";
import type { IdentityProvider } from "../providers/identity/index.ts";
import { storageProvider } from "../providers/storage/pod/index.ts";
import { audienceOf, fluxSourceLines } from "../providers/storage/pod/s3.ts";
import { secretsProvider } from "../providers/secrets/index.ts";

export const PLATFORM = fileURLToPath(new URL(".", import.meta.url)).replace(/\/$/, "");
export const SUFFIX = ".tmpl";
/** The local profile's folder under platform/, and the folder of its parts inside it. */
export const LOCAL_DIR = "local";
export const PARTS_DIR = "local/parts";
/** The folder of the identity providers' parts: <folder>/<provider>/<name>. */
export const IDENTITY_PARTS = fileURLToPath(new URL("../providers/identity/parts", import.meta.url));
/** The folder of the storage providers' parts: <folder>/<provider>/[<profile>/]<name>. */
export const STORAGE_PARTS = fileURLToPath(new URL("../providers/storage/parts", import.meta.url));
/** The folder of the secrets providers' parts: <folder>/<provider>/[<profile>/]<name>. */
export const SECRETS_PARTS = fileURLToPath(new URL("../providers/secrets/parts", import.meta.url));
/** The Flux layouts' parts, under platform/: <folder>/<layout>/<name>. */
export const LAYOUT_DIR = "flux/layouts";

const KEY = "[A-Za-z][A-Za-z0-9]*(?:\\.[A-Za-z][A-Za-z0-9]*)*";
const PLACEHOLDER = new RegExp(`\\{\\{(${KEY})\\}\\}`, "g");
const PART_NAME = "[a-z0-9]+(?:-[a-z0-9]+)*";
const PART = new RegExp(`\\{\\{local:(${PART_NAME})\\}\\}`, "g");
// A storage part ending in "?" is optional; any other storage part must exist
// for the chosen provider and profile, so a missing file is an error, never an empty rule. The
// same for secrets parts.
const PROVIDER_PART = new RegExp(`\\{\\{provider:(identity|storage|secrets):(${PART_NAME})(\\?)?\\}\\}`, "g");
const LAYOUT_PART = new RegExp(`\\{\\{layout:(${PART_NAME})\\}\\}`, "g");
// Every `{{` not followed by a space must start a placeholder.
const OPENING = /\{\{(?! )/g;

const ipNumber = (ip: string) => ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
const ipText = (n: number) => [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join(".");

/** The `from` list of the NetworkPolicy that lets the identity gateway's pods reach Envoy's proxy port (its only ingress). */
function gatewayPeersYaml(provider: IdentityProvider, config: PlatformConfig): string {
  return checkedGatewayPeers(provider, config)
    .map((peer) =>
      [
        "        - namespaceSelector:",
        "            matchLabels:",
        `              kubernetes.io/metadata.name: ${peer.namespace}`,
        "          podSelector:",
        "            matchLabels:",
        ...Object.entries(peer.podLabels).map(([key, value]) => `              ${key}: ${value}`),
      ].join("\n"),
    )
    .join("\n");
}

/** A YAML plain scalar that reads back as this same text: no leading indicator, no `: ` or ` #`, not a number, boolean or null. */
const PLAIN = /^(?:[A-Za-z0-9_./]|-(?![ ]|$))[A-Za-z0-9_./=,+ :-]*$/;
const plainText = (value: string) => PLAIN.test(value) && !/: | #|:$| $/.test(value) && !YAML_NOT_TEXT.test(value);

/**
 * The `parameters:` block of a VolumeSnapshotClass: each key and each value as plain text when YAML reads it back as the
 * same text, else quoted (a key such as `true`, `null`, `on`, `y` or `1e3` would otherwise change type).
 */
export function snapshotParametersYaml(parameters: Record<string, string>): string {
  const entries = Object.entries(parameters);
  if (!entries.length) return "parameters: {}";
  return [
    "parameters:",
    ...entries.map(([key, value]) => `  ${plainText(key) ? key : JSON.stringify(key)}: ${plainText(value) ? value : JSON.stringify(value)}`),
  ].join("\n");
}

/** Values that are not configuration keys but follow from them; each is named `render.<name>`. */
export const FORMS: Record<string, (config: PlatformConfig, provider: IdentityProvider) => string | undefined> = {
  // Compute Engine label syntax, for the snapshot classes' `labels` parameter. Absent without the gcp
  // group, so a template that names it fails for such a configuration.
  "render.gcpLabels": (c) => (c.gcp ? gcpLabelText(c.gcp.labels) : undefined),
  // The manifests bucket as an address of its provider (gs:// or s3://), for comments.
  "render.manifestsUrl": (c) => `${c.providers.storage === "s3" ? "s3" : "gs"}://${c.manifests.bucket}/`,
  // The node subnet's name and a space, before the node range in a comment; empty without the gcp group.
  "render.nodeSubnet": (c) => (c.gcp ? `${c.gcp.vpc.subnet} ` : ""),
  // The `parameters` of both snapshot classes, from
  // snapshots.classParameters, in its order; `{}` when it has none.
  "render.snapshotParameters": (c) => snapshotParametersYaml(c.snapshots.classParameters),
  // The `kubernetes` Service: the first address of the service range.
  "render.kubernetesServiceIP": (c) => ipText(ipNumber(c.cluster.serviceRange.split("/")[0]) + 1),
  // Litestream's key pair on the local profile's S3 server.
  "render.litestreamKeyId": (c) => (c.profile === "local" ? litestreamKeyOf(c).accessKeyId : undefined),
  "render.litestreamKeySecret": (c) => (c.profile === "local" ? litestreamKeyOf(c).secretAccessKey : undefined),
  // The host and port of `storage.endpoint`, which STORAGE_EMULATOR_HOST takes (local profile parts).
  "render.storageHost": (c) => new URL(c.storage.endpoint).host,
  // The smallest range that holds the node, pod and service ranges.
  "render.clusterRanges": (c) => {
    const ranges = [c.cluster.nodeRange, c.cluster.podRange, c.cluster.serviceRange].map((cidr) => {
      const [ip, bits] = cidr.split("/");
      return { first: ipNumber(ip), last: ipNumber(ip) + 2 ** (32 - Number(bits)) - 1 };
    });
    const first = Math.min(...ranges.map((r) => r.first));
    const last = Math.max(...ranges.map((r) => r.last));
    let bits = 0;
    while (bits < 32 && Math.floor(first / 2 ** (31 - bits)) === Math.floor(last / 2 ** (31 - bits))) bits++;
    return `${ipText(first - (first % 2 ** (32 - bits)))}/${bits}`;
  },
  // The identity provider's claim names ([policy-jwt] of the admission policy) and the
  // access log's metadata path of the username claim (user.username is user:username).
  "render.claimUsername": (_, provider) => provider.claims.username,
  "render.claimId": (_, provider) => provider.claims.id,
  "render.claimGroups": (_, provider) => provider.claims.groups,
  "render.accessLogUser": (_, provider) => provider.claims.username.replaceAll(".", ":"),
  "render.gatewayPeers": (config, provider) => gatewayPeersYaml(provider, config),
  // Values of the s3 storage parts that follow from the s3 group (empty without it): the pods'
  // token audience (defaulted), the fetcher's fourth argument, and the Bucket source's provider and credential lines.
  "render.s3Audience": (c) => (c.s3 ? audienceOf(c.s3) : ""),
  "render.s3FetchMode": (c) => (c.s3 ? (c.s3.pathStyle ? "s3" : "s3-vhost") : ""),
  "render.s3FluxSource": (c) => (c.s3 && c.providers.storage === "s3" ? fluxSourceLines(c) : ""),
};

/** Every value a template may name: each configuration key that holds a string, number or boolean, and FORMS. */
export function templateValues(config: PlatformConfig, provider: IdentityProvider = identityProvider(config)): Map<string, string> {
  const values = new Map<string, string>();
  const visit = (value: unknown, key: string) => {
    if (value === null || typeof value !== "object") values.set(key, String(value));
    else if (!Array.isArray(value)) for (const [name, sub] of Object.entries(value)) visit(sub, key ? `${key}.${name}` : name);
  };
  visit(config, "");
  for (const [name, form] of Object.entries(FORMS)) {
    const value = form(config, provider);
    if (value !== undefined) values.set(name, value);
  }
  return values;
}

/**
 * The text of one template with its placeholders filled. `parts`: the text of each `{{local:<name>}}`
 * (a local render), or null (a cloud render: each is the empty string). Throws one line per problem,
 * `<file>:<line>: <problem>`.
 */
export function renderText(
  text: string,
  values: Map<string, string>,
  file: string,
  parts: Map<string, string> | null = null,
  providerParts: Map<string, string> = new Map(),
  storageParts: Map<string, string> | null = null,
  storageWhere = "",
  secretsParts: Map<string, string> | null = null,
  secretsWhere = "",
  identityWhere = "",
  layoutTexts: Map<string, string> | null = null,
  layoutWhere = "",
): string {
  const problems: string[] = [];
  const lineOf = (index: number) => text.slice(0, index).split("\n").length;
  for (const match of text.matchAll(OPENING)) {
    const rest = text.slice(match.index);
    // A layout part must exist for the chosen layout.
    const layoutPart = new RegExp(`^\\{\\{layout:(${PART_NAME})\\}\\}`).exec(rest);
    if (layoutPart) {
      if (layoutTexts && !layoutTexts.has(layoutPart[1]))
        problems.push(`${file}:${lineOf(match.index)}: {{layout:${layoutPart[1]}}}: no part ${layoutWhere}${layoutPart[1]}`);
      continue;
    }
    const part = new RegExp(`^\\{\\{local:(${PART_NAME})\\}\\}`).exec(rest);
    const providerPart = new RegExp(`^\\{\\{provider:(identity|storage|secrets):(${PART_NAME})(\\?)?\\}\\}`).exec(rest);
    const [kindParts, kindWhere] =
      providerPart?.[1] === "secrets"
        ? [secretsParts, secretsWhere]
        : providerPart?.[1] === "identity"
          ? [providerParts, identityWhere]
          : [storageParts, storageWhere];
    if (providerPart && !providerPart[3] && kindParts && !kindParts.has(providerPart[2]))
      problems.push(
        `${file}:${lineOf(match.index)}: {{provider:${providerPart[1]}:${providerPart[2]}}}: no part ${kindWhere}${providerPart[2]} (mark it {{provider:${providerPart[1]}:${providerPart[2]}?}} if a provider may have none)`,
      );
    const placeholder = new RegExp(`^\\{\\{(${KEY})\\}\\}`).exec(rest);
    if (providerPart) continue;
    if (part) {
      if (parts && !parts.has(part[1])) problems.push(`${file}:${lineOf(match.index)}: {{local:${part[1]}}}: no file platform/${PARTS_DIR}/${part[1]}`);
    } else if (!placeholder)
      problems.push(`${file}:${lineOf(match.index)}: "${rest.slice(0, 40).split("\n")[0]}": not a placeholder ({{<key>}} or {{local:<name>}})`);
    else if (!values.has(placeholder[1])) problems.push(`${file}:${lineOf(match.index)}: {{${placeholder[1]}}}: not a configuration key`);
  }
  if (
    !problems.length &&
    !PLACEHOLDER.test(text) &&
    !new RegExp(PART.source).test(text) &&
    !new RegExp(PROVIDER_PART.source).test(text) &&
    !new RegExp(LAYOUT_PART.source).test(text)
  )
    problems.push(`${file}: names no configuration key, so it need not be a template`);
  PLACEHOLDER.lastIndex = 0;
  if (problems.length) throw new Error(problems.join("\n"));
  return text
    .replace(LAYOUT_PART, (_, name: string) => layoutTexts?.get(name) ?? "")
    .replace(
      PROVIDER_PART,
      (_, kind: string, name: string) => (kind === "identity" ? providerParts : kind === "secrets" ? secretsParts : storageParts)?.get(name) ?? "",
    )
    .replace(PART, (_, name: string) => parts?.get(name) ?? "")
    .replace(PLACEHOLDER, (_, key: string) => values.get(key)!);
}

function walk(root: string, dir: string = root): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? walk(root, join(dir, entry.name)) : [relative(root, join(dir, entry.name))]))
    .sort();
}

const isLocal = (config: Pick<PlatformConfig, "profile">) => config.profile === "local";
const under = (path: string, dir: string) => path.startsWith(`${dir}/`);

/**
 * The tree a render of `profile` reads: each path in the output (a template keeps its `.tmpl`) and
 * the file under `root` it comes from, sorted. Cloud: everything outside platform/local/. Local: the
 * same, with each file of platform/local/ (but its parts) in place of the file at its path without
 * `local/`; an overlaid `<file>.tmpl` also hides a checked-in `<file>`, and an overlaid `<file>` a `<file>.tmpl`.
 */
/** Folders that only a configuration with the twingate group renders (their templates name it). */
export const TWINGATE_ONLY = ["twingate", "envoy/echo"];

export function sources(profile: PlatformConfig["profile"], root: string = PLATFORM, { twingate = true }: { twingate?: boolean } = {}): Map<string, string> {
  const all = walk(root).filter((path) => !under(path, LAYOUT_DIR) && (twingate || !TWINGATE_ONLY.some((dir) => under(path, dir))));
  const tree = new Map(all.filter((path) => !under(path, LOCAL_DIR)).map((path) => [path, path]));
  if (profile === "local") {
    for (const path of all.filter((p) => under(p, LOCAL_DIR) && !under(p, PARTS_DIR))) {
      const at = path.slice(LOCAL_DIR.length + 1);
      tree.delete(at.endsWith(SUFFIX) ? at.slice(0, -SUFFIX.length) : `${at}${SUFFIX}`);
      tree.set(at, path);
    }
  }
  return new Map([...tree].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The parts a local render fills `{{local:<name>}}` with, rendered with `values`. */
function localParts(values: Map<string, string>, root: string): Map<string, string> {
  const parts = new Map<string, string>();
  const dir = join(root, PARTS_DIR);
  if (!existsSync(dir)) return parts;
  for (const name of walk(dir)) {
    if (!new RegExp(`^${PART_NAME}$`).test(name)) throw new Error(`platform/${PARTS_DIR}/${name}: a part's name is lowercase words joined by -`);
    const text = readFileSync(join(dir, name), "utf8");
    if (new RegExp(PART.source).test(text)) throw new Error(`platform/${PARTS_DIR}/${name}: a part does not hold another part`);
    for (const [, key] of text.matchAll(PLACEHOLDER)) {
      if (!values.has(key)) throw new Error(`platform/${PARTS_DIR}/${name}: {{${key}}}: not a configuration key`);
    }
    parts.set(
      name,
      text.replace(PLACEHOLDER, (_, key: string) => values.get(key)!),
    );
  }
  return parts;
}

/** The parts `provider` fills `{{provider:identity:<name>}}` with: the files of <dir>/<provider>/, rendered with `values`. */
function identityParts(provider: IdentityProvider, values: Map<string, string>, dir: string = IDENTITY_PARTS): Map<string, string> {
  const parts = new Map<string, string>();
  const folder = join(dir, provider.name);
  if (!existsSync(folder)) return parts;
  for (const name of walk(folder)) {
    const where = `providers/identity/parts/${provider.name}/${name}`;
    if (!new RegExp(`^${PART_NAME}$`).test(name)) throw new Error(`${where}: a part's name is lowercase words joined by -`);
    const text = readFileSync(join(folder, name), "utf8");
    if (new RegExp(PART.source).test(text) || new RegExp(PROVIDER_PART.source).test(text)) throw new Error(`${where}: a part does not hold another part`);
    for (const [, key] of text.matchAll(PLACEHOLDER)) {
      if (!values.has(key)) throw new Error(`${where}: {{${key}}}: not a configuration key`);
    }
    parts.set(
      name,
      text.replace(PLACEHOLDER, (_, key: string) => values.get(key)!),
    );
  }
  return parts;
}

/**
 * The parts a provider fills `{{provider:<kind>:<name>}}` with (storage, secrets): each file of <dir>/<provider>/ and of
 * <dir>/<provider>/<profile>/ (which wins), rendered with `values`.
 */
function profileParts(kind: "storage" | "secrets", provider: string, config: PlatformConfig, values: Map<string, string>, dir: string): Map<string, string> {
  const parts = new Map<string, string>();
  for (const folder of [join(dir, provider), join(dir, provider, config.profile)]) {
    if (!existsSync(folder)) continue;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!["cloud", "local"].includes(entry.name)) throw new Error(`providers/${kind}/parts/${provider}/${entry.name}: a folder of parts is a profile`);
        continue;
      }
      const where = `${relative(dir, folder)}/${entry.name}`;
      if (!new RegExp(`^${PART_NAME}$`).test(entry.name)) throw new Error(`providers/${kind}/parts/${where}: a part's name is lowercase words joined by -`);
      const text = readFileSync(join(folder, entry.name), "utf8");
      if (new RegExp(PART.source).test(text) || new RegExp(PROVIDER_PART.source).test(text))
        throw new Error(`providers/${kind}/parts/${where}: a part does not hold another part`);
      for (const [, key] of text.matchAll(PLACEHOLDER)) {
        if (!values.has(key)) throw new Error(`providers/${kind}/parts/${where}: {{${key}}}: not a configuration key`);
      }
      parts.set(
        entry.name,
        text.replace(PLACEHOLDER, (_, key: string) => values.get(key)!),
      );
    }
  }
  return parts;
}

/** The storage provider's parts (`{{provider:storage:<name>}}`). */
const storageParts = (config: PlatformConfig, values: Map<string, string>, dir: string = STORAGE_PARTS) =>
  profileParts("storage", storageProvider(config).name, config, values, dir);

/** The secrets provider's parts (`{{provider:secrets:<name>}}`). */
const secretsParts = (config: PlatformConfig, values: Map<string, string>, dir: string = SECRETS_PARTS) =>
  profileParts("secrets", secretsProvider(config).name, config, values, dir);

/**
 * The parts `{{layout:<name>}}` is filled with, the files of platform/flux/layouts/<flux.layout>/, rendered
 * with `values`. A part holds no other part.
 */
export function layoutParts(config: PlatformConfig, values: Map<string, string>, root: string = PLATFORM): Map<string, string> {
  const parts = new Map<string, string>();
  const folder = join(root, LAYOUT_DIR, fluxLayout(config));
  if (!existsSync(folder)) return parts;
  for (const name of walk(folder)) {
    const where = `platform/${LAYOUT_DIR}/${fluxLayout(config)}/${name}`;
    if (!new RegExp(`^${PART_NAME}$`).test(name)) throw new Error(`${where}: a part's name is lowercase words joined by -`);
    const text = readFileSync(join(folder, name), "utf8");
    if (new RegExp(PART.source).test(text) || new RegExp(PROVIDER_PART.source).test(text) || new RegExp(LAYOUT_PART.source).test(text))
      throw new Error(`${where}: a part does not hold another part`);
    for (const [, key] of text.matchAll(PLACEHOLDER)) {
      if (!values.has(key)) throw new Error(`${where}: {{${key}}}: not a configuration key`);
    }
    parts.set(
      name,
      text.replace(PLACEHOLDER, (_, key: string) => values.get(key)!),
    );
  }
  return parts;
}

/** Where the storage parts of `config` are, for messages: providers/storage/parts/<provider>/[<profile>/]. */
const storageWhereOf = (config: PlatformConfig) => `providers/storage/parts/${storageProvider(config).name}/[${config.profile}/]`;
/** Where the secrets parts of `config` are, for messages. */
const secretsWhereOf = (config: PlatformConfig) => `providers/secrets/parts/${secretsProvider(config).name}/[${config.profile}/]`;

/** The templates under `root` a render of `profile` reads, as their output-tree paths (see sources), sorted. Cloud by default. */
export function templates(root: string = PLATFORM, profile: PlatformConfig["profile"] = "cloud"): string[] {
  return [...sources(profile, root).keys()].filter((path) => path.endsWith(SUFFIX));
}

/** Each template's output path (relative to `root`) and rendered text, sorted by path. */
export function render(config: PlatformConfig, root: string = PLATFORM): Map<string, string> {
  return renderWith(identityProvider(config), config, root);
}

/**
 * Test-only: render() for an identity provider given, such as
 * the OIDC fixture; render() passes the configuration's. No tool calls it (generator/identity.test.ts holds that).
 */
export function renderWith(
  provider: IdentityProvider,
  config: PlatformConfig,
  root: string = PLATFORM,
  partsDir: string = IDENTITY_PARTS,
): Map<string, string> {
  if (!provider.profiles.includes(config.profile)) throw new Error(`the ${provider.name} identity provider never runs in the ${config.profile} profile`);
  // The provider's own jwt rules, as generate() runs them, so the render never pins a key set the generator refuses.
  const jwtProblems = provider.jwtProblems(config.jwt, config);
  if (jwtProblems.length) throw new Error(jwtProblems.join("\n"));
  const values = templateValues(config, provider);
  const tree = sources(config.profile, root, { twingate: config.twingate !== undefined });
  const parts = isLocal(config) ? localParts(values, root) : null;
  const providerParts = identityParts(provider, values, partsDir);
  const storage = storageParts(config, values);
  const secrets = secretsParts(config, values);
  const layout = layoutParts(config, values, root);
  const out = new Map<string, string>();
  const problems: string[] = [];
  for (const [path, from] of tree) {
    if (!path.endsWith(SUFFIX)) continue;
    try {
      out.set(
        path.slice(0, -SUFFIX.length),
        renderText(
          readFileSync(join(root, from), "utf8"),
          values,
          `platform/${from}`,
          parts,
          providerParts,
          storage,
          storageWhereOf(config),
          secrets,
          secretsWhereOf(config),
          `providers/identity/parts/${provider.name}/`,
          layout,
          `platform/${LAYOUT_DIR}/${fluxLayout(config)}/`,
        ),
      );
    } catch (error) {
      problems.push(error.message);
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
  return out;
}

/** The checked-in files that differ from their template's render, one line each. */
export function check(config: PlatformConfig, root: string = PLATFORM): string[] {
  const differences: string[] = [];
  for (const [path, text] of render(config, root)) {
    const file = join(root, path);
    if (!existsSync(file)) differences.push(`platform/${path}: missing (render it with --write)`);
    else if (readFileSync(file, "utf8") !== text) differences.push(`platform/${path}: differs from platform/${path}${SUFFIX} rendered`);
  }
  return differences;
}

/**
 * Writes the whole tree under `root` into `out`: rendered files in place of their checked-in copies,
 * no templates. A cloud configuration writes nothing from platform/local/; a local one writes the
 * tree with platform/local/ laid over it (sources).
 */
export function writeTree(config: PlatformConfig, out: string, root: string = PLATFORM): Map<string, string> {
  const rendered = render(config, root);
  for (const [path, from] of sources(config.profile, root, { twingate: config.twingate !== undefined })) {
    if (path.endsWith(SUFFIX) || rendered.has(path)) continue;
    mkdirSync(dirname(join(out, path)), { recursive: true });
    cpSync(join(root, from), join(out, path), { preserveTimestamps: false });
  }
  for (const [path, text] of rendered) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), text);
  }
  return rendered;
}

const USAGE = "usage: node platform/render.ts [--config <file>] --check | --write | --out <dir> | --get <key>";

export function main(argv: string[], print: (line: string) => void = console.log, printError: (line: string) => void = console.error): number {
  let values: { config?: string; check?: boolean; write?: boolean; out?: string; get?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { config: { type: "string" }, check: { type: "boolean" }, write: { type: "boolean" }, out: { type: "string" }, get: { type: "string" } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    printError(`${error.message}\n${USAGE}`);
    return 2;
  }
  if ([values.check, values.write, values.out, values.get].filter((v) => v !== undefined).length !== 1) {
    printError(USAGE);
    return 2;
  }
  try {
    const config = loadConfig({ path: values.config });
    if (values.get !== undefined) {
      const value = templateValues(config).get(values.get);
      if (value === undefined) throw new Error(`${values.get}: not a configuration key`);
      print(value);
      return 0;
    }
    if (values.check) {
      if (isLocal(config))
        throw new Error("--check compares the checked-in files, which are a cloud configuration's; render the local profile with --out <dir>");
      const differences = check(config);
      for (const line of differences) printError(line);
      if (differences.length) return 1;
      print(`${templates().length} templates: up to date`);
      return 0;
    }
    if (values.write) {
      // The checked-in files are always today's configuration's: another one renders with --out.
      if (configPath({ path: values.config }) !== DEFAULT_CONFIG)
        throw new Error(`--write renders only ${relative(process.cwd(), DEFAULT_CONFIG)}; use --out <dir> for another configuration`);
      const rendered = render(config);
      for (const [path, text] of rendered) writeFileSync(join(PLATFORM, path), text);
      print(`wrote ${rendered.size} files`);
      return 0;
    }
    const rendered = writeTree(config, values.out!);
    print(`wrote ${values.out} (${rendered.size} rendered files)`);
    return 0;
  } catch (error) {
    printError(error.message);
    return 1;
  }
}

if (process.argv[1]?.endsWith("/platform/render.ts")) process.exitCode = main(process.argv.slice(2));
