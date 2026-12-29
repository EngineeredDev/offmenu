// Pure parts of `offmenu deploy`: option checks, the static image build context, the
// secret-file screen, source tags and the release record. No docker, gcloud or kubectl here, so
// cli/offmenu.test.ts covers them directly.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";

import { checkRelease, RELEASE_TOOL } from "../../generator/generate.ts";
import type { PlatformConfig, ReleaseMeta, ReleaseRecord, ReleaseSource } from "../../generator/records.ts";
import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import { looksLikeSecretName, secretValueReason } from "../../manifest/validate.ts";

export const APP_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

// Limits for what a laptop may push. Generous for internal tools, small enough to catch a build
// that swept in node_modules or a data folder.
export const LIMITS = {
  staticBytes: 256 * 1024 * 1024,
  staticFiles: 20_000,
  imageBytes: 1024 * 1024 * 1024,
  imageWarnBytes: 300 * 1024 * 1024,
};

// ---------------------------------------------------------------------------------------------
// Options.

/**
 * A refusal before anything changed (exit code 2): bad arguments, or something the command will not act on. `code` is
 * the stable string `--json` reports (cli/lib/json.ts); without one it is "usage".
 */
export class UsageError extends Error {
  declare code: string | undefined;
  declare details: Record<string, unknown> | undefined;
  constructor(message: string, { code, details }: { code?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** The deploy options checkDeployOptions reads (cli/offmenu.ts passes its parsed values). */
export interface DeployOptions {
  apps?: string;
  dist?: string;
  from?: string;
  build?: string;
  out?: string;
  context?: string;
  dockerfile?: string;
  image?: string;
  "build-arg"?: string[];
  "allow-path"?: string[];
}

/** checkDeployOptions' result: how the deploy gets its content, and the container options. */
export type DeployMode =
  | { mode: "dist" | "from"; buildArgs?: undefined; allowPaths?: undefined }
  | { mode: "context" | "image"; buildArgs: [string, string][]; allowPaths: string[] };

const STATIC_FLAGS: (keyof DeployOptions)[] = ["dist", "from", "build", "out"];
const CONTAINER_FLAGS: (keyof DeployOptions)[] = ["context", "dockerfile", "image", "build-arg", "allow-path"];

/**
 * Checks deploy options against the app's normalized manifest. Returns { mode } where mode is
 * "dist", "from", "context" or "image". Throws UsageError with a message that says what to do
 * instead. No platform setting matters here: static apps upload their site and build no image.
 */
export function checkDeployOptions(app: string, manifest: NormalizedManifest | undefined, options: DeployOptions): DeployMode {
  const given = (names: (keyof DeployOptions)[]) => names.filter((name) => options[name] !== undefined);
  if (!manifest) {
    throw new UsageError(`unknown app ${app}: no valid ${app}.yaml in ${options.apps}. Register the app first (a manifest change).`, { code: "unknown_app" });
  }
  if (manifest.source.laptop !== true) {
    throw new UsageError(
      `${app} is built from GitHub repository ${manifest.source.githubRepositoryId}; it deploys through its workflow (offmenu init), not from a laptop`,
    );
  }
  if (manifest.type === "static") {
    // Static apps upload their site; no image is built or pushed.
    const wrong = given(CONTAINER_FLAGS);
    if (wrong.length) throw new UsageError(`${app} is type: static; --${wrong.join(", --")} are for container apps`);
    if (options.dist !== undefined && options.from !== undefined) throw new UsageError("give --dist or --from, not both");
    if (options.dist === undefined && options.from === undefined) {
      throw new UsageError(`${app} is type: static: give --dist <built folder>, or --from <source> --build "<command>" --out <folder>`);
    }
    if (options.dist !== undefined && (options.build !== undefined || options.out !== undefined)) {
      throw new UsageError("--build and --out go with --from, not with --dist");
    }
    if (options.from !== undefined) {
      if (!options.build) throw new UsageError('--from needs --build "<command>" (run in a copy of the source)');
      if (!options.out) throw new UsageError("--from needs --out <folder the build writes, relative to the source>");
      checkRelativeOut(options.out);
    }
    return { mode: options.dist !== undefined ? "dist" : "from" };
  }
  const wrong = given(STATIC_FLAGS);
  if (wrong.length) throw new UsageError(`${app} is type: container; --${wrong.join(", --")} are for static apps`);
  if (options.context !== undefined && options.image !== undefined) throw new UsageError("give --context or --image, not both");
  if (options.context === undefined && options.image === undefined) {
    throw new UsageError(`${app} is type: container: give --context <dir> [--dockerfile <file>], or --image <local image>`);
  }
  if (options.dockerfile !== undefined && options.context === undefined) throw new UsageError("--dockerfile goes with --context");
  if (options["build-arg"] !== undefined && options.context === undefined) throw new UsageError("--build-arg goes with --context");
  const buildArgs = parseBuildArgs(options["build-arg"] ?? []);
  const allowPaths = parseAllowPaths(options["allow-path"] ?? []);
  return { mode: options.context !== undefined ? "context" : "image", buildArgs, allowPaths };
}

/**
 * --build-arg NAME=VALUE (repeatable), passed to the build. A build argument is kept in the
 * image's history, readable by anyone who can pull the image, so a name or value that looks like a
 * secret is refused: a build secret belongs in the build's own secret mounts, never here.
 */
export function parseBuildArgs(list: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (const item of list) {
    const at = item.indexOf("=");
    const name = at > 0 ? item.slice(0, at) : item;
    const value = at > 0 ? item.slice(at + 1) : null;
    if (value === null || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name))
      throw new UsageError(`--build-arg ${JSON.stringify(item)}: NAME=VALUE expected (NAME: letters, digits, _)`);
    if (looksLikeSecretName(name.toUpperCase())) throw new UsageError(`--build-arg ${name}: looks like a secret; build arguments stay in the image's history`);
    const reason = secretValueReason(value);
    if (reason) throw new UsageError(`--build-arg ${name}: the value looks like a secret (${reason}); build arguments stay in the image's history`);
    if (/[\x00-\x1f\x7f]/.test(value) || value.length > 1024)
      throw new UsageError(`--build-arg ${name}: the value must be one line of at most 1024 characters`);
    if (out.some(([n]) => n === name)) throw new UsageError(`--build-arg ${name}: given twice`);
    out.push([name, value]);
  }
  return out;
}

/**
 * --allow-path <path in the image> (repeatable): a file the image check flags as
 * secret-looking that the deployer has looked at and accepts (a public CA bundle, an empty .npmrc
 * from the base image). Exact paths only, as the check prints them; each must be flagged, or the
 * deploy stops (a stale allowance hides nothing).
 */
export function parseAllowPaths(list: string[]): string[] {
  for (const path of list) {
    if (!/^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/.test(path) || path.split("/").includes("..")) {
      throw new UsageError(`--allow-path ${JSON.stringify(path)}: a path inside the image as the check prints it (no leading /, no ..)`);
    }
  }
  return [...new Set(list)];
}

/** --out must stay inside the copied source: relative, no "..", not the source root itself. */
export function checkRelativeOut(out: string): string {
  const clean = normalize(out);
  if (isAbsolute(out) || clean === "." || clean === ".." || clean.startsWith(`..${sep}`) || clean.split(sep).includes("..")) {
    throw new UsageError(`--out must be a folder inside the source, relative to it (got ${out})`);
  }
  return clean.replace(/\/+$/, "");
}

/** True when `inner` is `outer` or below it. Both must be real (resolved) paths. */
export const isWithin = (inner: string, outer: string): boolean => {
  const rel = relative(outer, inner);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

// ---------------------------------------------------------------------------------------------
// Secret-looking files. A static folder is checked strictly; an image's file list is checked
// with the system certificate folders allowed (every base image carries CA bundles), and
// certificate-shaped files inside node_modules allowed (packages ship test fixtures).

const CREDENTIAL_NAMES: [RegExp, string][] = [
  [/^\.npmrc$/i, "npm registry config (may hold a token)"],
  [/^\.yarnrc(\.yml)?$/i, "yarn config (may hold a token)"],
  [/^\.env(\..+)?$/i, "environment file"],
  [/^id_(rsa|dsa|ecdsa|ed25519)$/i, "SSH private key"],
  [/^\.netrc$/i, "netrc credentials"],
  [/^\.git-credentials$/i, "git credentials"],
  [/^\.pgpass$/i, "Postgres password file"],
  [/^\.pypirc$/i, "PyPI credentials"],
  [/^\.dockercfg$/i, "Docker credentials"],
  [/^\.htpasswd$/i, "password file"],
  [/\.tfstate(\.backup)?$/i, "Terraform state"],
];
const KEY_NAMES: [RegExp, string][] = [
  [/\.pem$/i, "PEM key or certificate"],
  [/\.key$/i, "private key"],
  [/\.(p12|pfx|jks|keystore)$/i, "key store"],
];
const CREDENTIAL_PATHS: [RegExp, string][] = [
  [/(^|\/)\.docker\/config\.json$/, "Docker credentials"],
  [/(^|\/)\.aws\/credentials$/, "AWS credentials"],
  [/(^|\/)\.config\/gcloud\//, "gcloud credentials"],
  [/(^|\/)\.ssh\//, "SSH folder"],
  [/(^|\/)\.git(\/|$)/, "git metadata (may hold remote credentials)"],
];
const SYSTEM_CERT_DIRS = /^\/?(etc\/ssl[0-9.]*|etc\/pki|etc\/ca-certificates|usr\/share\/ca-certificates|usr\/local\/share\/ca-certificates|usr\/lib\/ssl)\//;

/**
 * Returns why `path` (slash-separated, relative to the folder or image root) looks like a secret,
 * or null. `image: true` relaxes certificate-shaped names in system certificate folders and
 * node_modules, nothing else.
 */
export function secretReason(path: string, { image = false }: { image?: boolean } = {}): string | null {
  const clean = path.replace(/^\.\//, "");
  const name = clean.split("/").filter(Boolean).pop() ?? "";
  for (const [pattern, reason] of CREDENTIAL_PATHS) if (pattern.test(clean)) return reason;
  for (const [pattern, reason] of CREDENTIAL_NAMES) if (pattern.test(name)) return reason;
  const relaxed = image && (SYSTEM_CERT_DIRS.test(clean) || clean.includes("/node_modules/") || clean.startsWith("node_modules/"));
  if (!relaxed) for (const [pattern, reason] of KEY_NAMES) if (pattern.test(name)) return reason;
  return null;
}

/** A checked static folder: its files (relative, sorted), their total size and a content hash. */
export interface StaticFolder {
  files: string[];
  bytes: number;
  contentHash: string;
}

/**
 * Walks a built static folder and refuses anything that must not be served: symlinks, devices
 * and other special files, secret-looking files, a missing index.html, or too much. Returns
 * { files: [relative paths], bytes, contentHash } with a deterministic sha256 over paths and
 * contents.
 */
export function checkStaticFolder(dir: string): StaticFolder {
  const problems: string[] = [];
  const files: string[] = [];
  let bytes = 0;
  const walk = (abs: string, rel: string) => {
    for (const entry of readdirSync(abs).sort()) {
      const childAbs = join(abs, entry);
      const childRel = rel ? `${rel}/${entry}` : entry;
      const stat = lstatSync(childAbs);
      const reason = secretReason(stat.isDirectory() ? `${childRel}/` : childRel);
      if (reason) {
        problems.push(`${childRel}: ${reason}`);
        continue;
      }
      if (stat.isSymbolicLink()) problems.push(`${childRel}: a symbolic link (copy the file itself)`);
      else if (stat.isDirectory()) walk(childAbs, childRel);
      else if (stat.isFile()) {
        files.push(childRel);
        bytes += stat.size;
      } else problems.push(`${childRel}: not a regular file`);
    }
  };
  walk(dir, "");
  if (!files.includes("index.html")) problems.push("index.html: missing at the top of the folder (the server falls back to it)");
  if (bytes > LIMITS.staticBytes) problems.push(`${bytes} bytes: more than ${LIMITS.staticBytes}`);
  if (files.length > LIMITS.staticFiles) problems.push(`${files.length} files: more than ${LIMITS.staticFiles}`);
  if (problems.length) {
    throw new Error(`refusing the static folder ${dir}:\n  ${problems.join("\n  ")}`);
  }
  const hash = createHash("sha256");
  for (const file of files) {
    const content = readFileSync(join(dir, file));
    hash.update(`${file}\0${createHash("sha256").update(content).digest("hex")}\n`);
  }
  return { files, bytes, contentHash: `sha256:${hash.digest("hex")}` };
}

/** The Dockerfile of a static app image. Values are JSON-quoted (Dockerfile accepts that form). */
export function staticDockerfile({ app, baseRef, revision, dirty }: { app: string; baseRef: string; revision: string | null; dirty: boolean | null }): string {
  const label = (key: string, value: string | boolean) => `      ${key}=${JSON.stringify(String(value))}`;
  return [
    `# Generated by cli/offmenu.ts deploy for ${app}. The build context holds only this file and`,
    "# site/ (the checked static folder): no source, package manager config or credentials.",
    `FROM ${baseRef}`,
    "COPY site/ /usr/share/nginx/html/",
    "LABEL \\",
    [
      label("org.opencontainers.image.title", app),
      label("org.opencontainers.image.revision", revision ?? "none"),
      label("org.opencontainers.image.base.name", baseRef),
      label("dev.offmenu.app", app),
      label("dev.offmenu.source-dirty", dirty ?? "unknown"),
    ].join(" \\\n"),
    "",
  ].join("\n");
}

/**
 * Writes the static image build context: <contextDir>/Dockerfile and <contextDir>/site/ (a copy of
 * the checked files, directories 0755 and files 0644 so any non-root uid can read them). Returns
 * the sorted list of every path in the context.
 */
export function writeStaticContext({
  siteDir,
  files,
  contextDir,
  dockerfile,
}: {
  siteDir: string;
  files: string[];
  contextDir: string;
  dockerfile: string;
}): string[] {
  mkdirSync(join(contextDir, "site"), { recursive: true });
  chmodSync(contextDir, 0o755);
  chmodSync(join(contextDir, "site"), 0o755);
  for (const file of files) {
    const target = join(contextDir, "site", file);
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dir = join(contextDir, "site", ...parts.slice(0, i));
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o755);
    }
    copyFileSync(join(siteDir, file), target);
    chmodSync(target, 0o644);
  }
  writeFileSync(join(contextDir, "Dockerfile"), dockerfile, { mode: 0o644 });
  chmodSync(join(contextDir, "Dockerfile"), 0o644);
  return listTree(contextDir);
}

/** Every file and folder under `dir`, relative, sorted; folders end with "/". */
export function listTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string) => {
    for (const entry of readdirSync(abs).sort()) {
      const childRel = rel ? `${rel}/${entry}` : entry;
      const stat = lstatSync(join(abs, entry));
      if (stat.isDirectory()) {
        out.push(`${childRel}/`);
        walk(join(abs, entry), childRel);
      } else out.push(childRel);
    }
  };
  walk(dir, "");
  return out.sort();
}

// The source copy for --from: everything except dependency folders, build output and git
// metadata (the build script did the same with rsync). `out` (the build output folder) is
// excluded at the top as well, so a stale build in the source cannot be served.
export const COPY_EXCLUDES = ["node_modules", "dist", ".git"];
export const copyFilter =
  (sourceRoot: string, out?: string) =>
  (src: string): boolean => {
    const rel = relative(sourceRoot, src);
    if (rel === "") return true;
    const parts = rel.split(sep);
    if (parts.some((part) => COPY_EXCLUDES.includes(part))) return false;
    return !(out && (rel === out || rel.startsWith(`${out}${sep}`)));
  };

// ---------------------------------------------------------------------------------------------
// Tags and the release record.

/**
 * The image tag: the source's short commit, "-dirty" when the tree has uncommitted changes; or,
 * without git, "c-" and 12 hex of the content hash. The digest is what deploys; the tag only
 * helps people find the image in the registry.
 */
/** Where deployed content came from: the git commit and whether the tree was dirty (null without git), and its content hash. */
export interface SourceInfo {
  revision: string | null;
  dirty: boolean | null;
  contentHash: string;
}

export function sourceTag({ revision, dirty, contentHash }: SourceInfo): string {
  const tag = revision ? `${revision.slice(0, 7)}${dirty ? "-dirty" : ""}` : `c-${contentHash.replace(/^sha256:/, "").slice(0, 12)}`;
  if (!TAG.test(tag)) throw new Error(`bad tag ${tag}`);
  return tag;
}

type LaptopSource = Extract<ReleaseSource, { kind: "laptop" }>;
type RecipeSource = Extract<ReleaseSource, { kind: "recipe" }>;
/** A release record written by a laptop deploy: always with `meta`. */
export type LaptopRelease<S extends ReleaseSource = ReleaseSource> = ReleaseRecord & { meta: ReleaseMeta & { source: S } };

/** makeRelease's fields; `source` is a build or a local image, or a recipe's upstream image. */
interface ReleaseFields {
  app: string;
  registry: string;
  digest: string;
  deployedAt: string;
  deployer: string;
  source: (SourceInfo & { tag: string }) | RecipeSource;
  previousImage?: string | null;
  platform: PlatformConfig;
}

/**
 * The release record (generator/generate.ts checkRelease): `image` by digest, and `meta`, the
 * deploy log entry. `deployer` is the gcloud account: a personal identifier, stored in the
 * private bucket for the deploy log, never written to a cluster object, never printed by
 * `offmenu status` except to that same account.
 */
export function makeRelease(fields: ReleaseFields & { source: SourceInfo & { tag: string } }): LaptopRelease<LaptopSource>;
export function makeRelease(fields: ReleaseFields & { source: RecipeSource }): LaptopRelease<RecipeSource>;
export function makeRelease(fields: ReleaseFields): LaptopRelease;
export function makeRelease({ app, registry, digest, deployedAt, deployer, source, previousImage, platform }: ReleaseFields): LaptopRelease {
  const record: LaptopRelease = {
    image: `${registry}/${app}@${digest}`,
    meta: {
      deployedAt,
      deployer,
      source:
        "kind" in source
          ? { ...source }
          : {
              kind: "laptop",
              revision: source.revision ?? null,
              dirty: source.revision ? Boolean(source.dirty) : null,
              contentHash: source.contentHash,
              tag: source.tag,
            },
      tool: RELEASE_TOOL,
      previousImage: previousImage ?? null,
    },
  };
  checkRelease(app, record, platform);
  return record;
}

/** Previous image for the record: the current release's image if it is a valid one, else null. */
export function previousImageOf(app: string, current: { image: string } | null, platform: PlatformConfig): string | null {
  if (!current) return null;
  try {
    checkRelease(app, { image: current.image }, platform);
    return current.image;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// What `offmenu install` hands the deploy path for a recipe's upstream image.

/** A recipe's image, as the deploy path takes it: pulled by digest, screened with the recipe's limits, recorded as a recipe. */
export interface RecipeImage {
  recipe: string;
  version: number;
  /** `<registry host>/<path>`, no tag. */
  repository: string;
  /** The index digest the recipe pins: the only thing pulled. */
  digest: string;
  platforms: string[];
  allowPaths: string[];
  sizeLimitBytes: number;
  smokeTest: boolean;
}

/** The tag a recipe's image gets in the platform registry: r<recipe version>-<12 hex of the upstream digest>. */
export const recipeTag = (image: Pick<RecipeImage, "version" | "digest">): string =>
  `r${image.version}-${image.digest.slice("sha256:".length, "sha256:".length + 12)}`;
