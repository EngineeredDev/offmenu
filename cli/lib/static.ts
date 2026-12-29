// Static apps deploy by upload.
// Pure parts: the tarball, the pointer, object names, the GitHub workflow `offmenu init` writes,
// and the fetcher's status. No gcloud, kubectl or docker here, so cli/static.test.ts covers them.
//
// Layout in the static bucket (infra/terraform/main/static.tf), one managed folder per app:
//   <app>/releases/<sha256 of the tarball>.tar.gz   the site, written first
//   <app>/release-log/<time>-<digest12>.json        a create-only copy of every pointer written
//                                                   (the rollback source; the repository can
//                                                   change it, so it is not the audit record)
//   <app>/current.json                              the pointer, written last: what the pod serves
// The pod's `fetch` sidecar (platform/static-base/offmenu-fetch) polls the pointer about every
// 30 s, checks the tarball's sha256 against it, checks the archive and switches atomically.
// The audit record of each deploy goes to the deploy log bucket (
// infra/scripts/deploy-log.ts), before the pointer.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export const POINTER = "current.json";
export const STATIC_TOOL = "offmenu-cli/1";
// Must match MAX_TARBALL in platform/static-base/offmenu-fetch; the fetcher also caps the
// unpacked size at 256 MiB, which checkStaticFolder (LIMITS.staticBytes) already enforces.
export const MAX_TARBALL = 128 * 1024 * 1024;
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const HEX64 = /^[0-9a-f]{64}$/;

export const releaseObject = (app: string, digest: string): string => `${app}/releases/${digest}.tar.gz`;
export const pointerObject = (app: string): string => `${app}/${POINTER}`;
export function releaseLogObject(app: string, pointer: { deployedAt: string; digest: string }): string {
  const time = pointer.deployedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${app}/release-log/${time}-${pointer.digest.slice(0, 12)}.json`;
}

// ---------------------------------------------------------------------------------------------
// tar (ustar) + gzip, deterministic: sorted entries, folders before their files, mtime 0, owner
// 0:0, modes 0755 and 0644, no links. The same files give the same bytes and so the same digest.

const BLOCK = 512;

const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, "0")}\0`;

function splitName(name: string): { name: string; prefix: string } {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: "" };
  for (let i = name.lastIndexOf("/"); i > 0; i = name.lastIndexOf("/", i - 1)) {
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100 && rest) return { name: rest, prefix };
  }
  throw new Error(`${name}: path too long for a tar header (255 bytes)`);
}

/** One archive entry, as tarEntry takes it. */
export interface TarEntry {
  name: string;
  type?: string;
  data?: Buffer;
  mode?: number;
  linkname?: string;
}

/**
 * One ustar header plus content. `type`: "0" file, "5" folder, or anything else for tests that
 * need hostile archives ("1" hard link, "2" symlink, "3"/"4" devices, "6" fifo).
 */
export function tarEntry({ name, type = "0", data = Buffer.alloc(0), mode, linkname = "" }: TarEntry): Buffer {
  const header = Buffer.alloc(BLOCK, 0);
  const parts = splitName(name);
  header.write(parts.name, 0, 100, "utf8");
  header.write(octal(mode ?? (type === "5" ? 0o755 : 0o644), 8), 100, "ascii");
  header.write(octal(0, 8), 108, "ascii");
  header.write(octal(0, 8), 116, "ascii");
  header.write(octal(type === "0" ? data.length : 0, 12), 124, "ascii");
  header.write(octal(0, 12), 136, "ascii");
  header.write("        ", 148, "ascii");
  header.write(type, 156, "ascii");
  header.write(linkname, 157, 100, "utf8");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  header.write(parts.prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  const body = type === "0" ? data : Buffer.alloc(0);
  return Buffer.concat([header, body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK, 0)]);
}

/** A .tar.gz from entries (tarEntry arguments), with the two zero blocks at the end. */
export function tarGz(entries: TarEntry[]): Buffer {
  return gzipSync(Buffer.concat([...entries.map(tarEntry), Buffer.alloc(BLOCK * 2, 0)]), { level: 9 });
}

/**
 * The release tarball of a checked static folder (checkStaticFolder's `files`): every folder and
 * file at the archive root (no leading "./"), sorted. Returns { tarball, digest, bytes }.
 */
export function siteTarball(siteDir: string, files: string[]): { tarball: Buffer; digest: string; bytes: number } {
  const entries: TarEntry[] = [];
  const dirs = new Set();
  for (const file of [...files].sort()) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dir = `${parts.slice(0, i).join("/")}/`;
      if (!dirs.has(dir)) {
        dirs.add(dir);
        entries.push({ name: dir, type: "5" });
      }
    }
    entries.push({ name: file, data: readFileSync(join(siteDir, file)) });
  }
  const tarball = tarGz(entries);
  if (tarball.length > MAX_TARBALL) throw new Error(`the tarball is ${tarball.length} bytes, more than ${MAX_TARBALL}`);
  return { tarball, digest: createHash("sha256").update(tarball).digest("hex"), bytes: tarball.length };
}

// ---------------------------------------------------------------------------------------------
// The pointer: what the pod serves. Only `digest` drives the pod; the rest is the deploy log.

/** The pointer a laptop deploy writes (<app>/current.json). */
export interface Pointer {
  digest: string;
  deployedAt: string;
  deployer: string;
  revision: string | null;
  source: { kind: "laptop"; dirty: boolean | null; contentHash: string };
  tool: string;
}

export function makePointer({
  digest,
  deployedAt,
  deployer,
  revision,
  dirty,
  contentHash,
}: {
  digest: string;
  deployedAt: string;
  deployer: string;
  revision?: string | null;
  dirty?: boolean | null;
  contentHash: string;
}): Pointer {
  if (!HEX64.test(digest)) throw new Error("digest must be 64 lowercase hex");
  if (Number.isNaN(Date.parse(deployedAt))) throw new Error("deployedAt must be a time");
  return {
    digest,
    deployedAt,
    deployer,
    revision: revision ?? null,
    source: { kind: "laptop", dirty: revision ? Boolean(dirty) : null, contentHash },
    tool: STATIC_TOOL,
  };
}

/** What readPointer keeps of a pointer. */
export interface PointerSummary {
  digest: string;
  deployedAt: string | null;
  deployer: string | null;
  revision: string | null;
}

/** Reads a pointer (laptop or workflow): { digest, deployedAt, deployer, revision } or throws. */
export function readPointer(text: string): PointerSummary {
  const pointer = JSON.parse(text) as Record<string, unknown> | null;
  if (!pointer || typeof pointer !== "object" || typeof pointer.digest !== "string" || !HEX64.test(pointer.digest))
    throw new Error("not a pointer: no digest of 64 lowercase hex");
  const str = (value: unknown) => (typeof value === "string" ? value : null);
  return { digest: pointer.digest, deployedAt: str(pointer.deployedAt), deployer: str(pointer.deployer), revision: str(pointer.revision) };
}

// ---------------------------------------------------------------------------------------------
// What the fetcher reports (/site/status.json in the pod, read with kubectl exec).

/**
 * The fields read here of /site/status.json, as platform/static-base/offmenu-fetch writes it (it
 * also writes app and pointer). Every field is a string, "" when unset.
 */
export interface FetchStatus {
  served: string;
  servedSince: string;
  rejected: string;
  checkedAt: string;
  error: string;
}

export function describeServing({
  pointer,
  status,
}: {
  pointer: Pick<PointerSummary, "digest" | "deployedAt" | "revision"> | null;
  status: FetchStatus | null;
}): { lines: string[]; verdict: string; state: string } {
  const lines: string[] = [];
  const short = (digest: string) => `${digest.slice(0, 12)}…`;
  lines.push(
    `  pointer:   ${pointer ? `${short(pointer.digest)} deployed ${pointer.deployedAt ?? "?"}${pointer.revision ? `, revision ${pointer.revision.slice(0, 12)}` : ""}` : "none (nothing uploaded yet)"}`,
  );
  if (!status) {
    lines.push("  serving:   unknown (no running fetch container to ask)");
  } else {
    lines.push(`  serving:   ${status.served ? `${short(status.served)} since ${status.servedSince}` : "nothing yet"} (checked ${status.checkedAt})`);
    if (status.error) lines.push(`  fetcher:   ${status.error}`);
  }
  let verdict: string;
  let state: string;
  if (!pointer) [state, verdict] = ["waiting_for_upload", "waiting for the first upload"];
  else if (!status) [state, verdict] = ["pod_not_running", "pod not running"];
  else if (status.served === pointer.digest) [state, verdict] = ["in_sync", "in sync: serving the pointer's release"];
  else if (status.rejected === pointer.digest) [state, verdict] = ["rejected", "REJECTED: the pointer's release failed the checks (see fetcher)"];
  else [state, verdict] = ["catching_up", "not yet: the pod picks up the pointer within about 30 s"];
  return { lines, verdict, state };
}

// ---------------------------------------------------------------------------------------------
// The GitHub workflow `offmenu init` writes. Pinned by commit SHA (checked with git ls-remote on
// 2026-11-12): actions/checkout v7.0.1, google-github-actions/auth v3.0.0.

export const ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  auth: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0",
};
export const WORKFLOW_PATH = ".github/workflows/offmenu-deploy.yml";

/**
 * The workflow text. `build` runs in the repository (any one-line shell command, "true" for a
 * committed site); `out` is the folder it leaves the site in, never the repository root. The
 * tarball is made before the login step, so the credential file google-github-actions/auth writes
 * into the workspace can never be in it. Upload order: tarball, then the create-only log entry,
 * then the pointer, so the pod never sees a pointer to a missing tarball. The deploy record
 * is created in `logBucket` right after the tarball and
 * before anything the pod reads: if it cannot be written, the job fails and nothing goes live.
 */
export function workflow({
  app,
  domain,
  branch,
  bucket,
  logBucket,
  provider,
  build,
  out,
}: {
  app: string;
  /** platform.json `domain`: the app is https://<app>.<domain>. */
  domain: string;
  /** platform.json `github.deployBranch`: the only branch the identity provider lets deploy. */
  branch: string;
  bucket: string;
  logBucket?: string;
  provider: string;
  build: string;
  out: string;
}): string {
  if (!APP.test(app)) throw new Error(`not an app name: ${app}`);
  if (!/^([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) throw new Error("bad domain");
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error("bad branch");
  if (!/^offmenu-[a-z0-9-]+$/.test(bucket)) throw new Error("bucket must be a offmenu bucket");
  if (!/^offmenu-[a-z0-9-]+$/.test(logBucket ?? "")) throw new Error("logBucket must be a offmenu bucket");
  if (!/^projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/.test(provider)) throw new Error("bad provider");
  if (typeof build !== "string" || /[\n\r]/.test(build) || !build.trim()) throw new Error("--build must be one line");
  const parts = String(out).replace(/\/+$/, "").split("/");
  if (!/^[A-Za-z0-9._/-]+$/.test(out) || out.startsWith("/") || parts.some((p) => p === ".." || p === "." || p === "")) {
    throw new Error("--out must be a folder inside the repository, not its root (for example dist or site)");
  }
  return `# Written by offmenu init: deploys ${app} (https://${app}.${domain}) on every push to ${branch}.
name: offmenu deploy
on: { push: { branches: [${branch}] }, workflow_dispatch: {} }
permissions: { contents: read, id-token: write }
concurrency: { group: offmenu-deploy, cancel-in-progress: false }
jobs:
  deploy:
    runs-on: ubuntu-24.04
    steps:
      - uses: ${ACTIONS.checkout}
        with: { persist-credentials: false }
      - run: ${build}
      - run: tar -czf "$RUNNER_TEMP/site.tar.gz" -C ${JSON.stringify(out)} .
      - uses: ${ACTIONS.auth}
        with: { workload_identity_provider: ${provider} }
      - run: |
          d=$(sha256sum "$RUNNER_TEMP/site.tar.gz" | cut -d' ' -f1); t=$(date -u +%Y-%m-%dT%H:%M:%SZ); b=gs://${bucket}/${app}
          printf '{"digest":"%s","deployedAt":"%s","deployer":"github:%s/actions/runs/%s","revision":"%s"}\\n' "$d" "$t" "$GITHUB_REPOSITORY" "$GITHUB_RUN_ID" "$GITHUB_SHA" > "$RUNNER_TEMP/current.json"
          printf '{"v":1,"app":"${app}","kind":"static","digest":"sha256:%s","revision":"%s","time":"%s","deployer":"github:%s/actions/runs/%s","source":"github"}\\n' "$d" "$GITHUB_SHA" "$t" "$GITHUB_REPOSITORY" "$GITHUB_RUN_ID" > "$RUNNER_TEMP/log.json"
          gcloud storage cp "$RUNNER_TEMP/site.tar.gz" "$b/releases/$d.tar.gz"
          curl -sS --fail-with-body -o /dev/null -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" -H "Content-Type: application/json" --data-binary "@$RUNNER_TEMP/log.json" "https://storage.googleapis.com/upload/storage/v1/b/${logBucket}/o?uploadType=media&ifGenerationMatch=0&name=${app}/\${t//[-:]/}-\${d:0:12}.json" # create-only: gcloud storage cp needs read access
          gcloud storage cp "$RUNNER_TEMP/current.json" "$b/release-log/\${t//[-:]/}-\${d:0:12}.json" --if-generation-match=0
          gcloud storage cp "$RUNNER_TEMP/current.json" "$b/current.json" --cache-control=no-store
`;
}

// ---------------------------------------------------------------------------------------------
// The two preview workflows `offmenu init` writes for a
// static app with previews: true. Built as data (previewWorkflows), written as YAML by workflowYaml, so a test can
// parse the text back and check the data, not match strings.
//
// - The caller, PREVIEW_CALLER_PATH: every pull request runs its own copy and may change it; it only calls the
//   trusted workflow as it is on the deploy branch, by its full path, so the identity token's job_workflow_ref names
//   that file at refs/heads/<deploy branch>, which the provider `previews` pins (infra/terraform/main/previews.tf).
// - The trusted workflow, PREVIEW_TRUSTED_PATH, three jobs: `decide` reads only the event and GitHub's API (fixed
//   words out); `build` runs the pull request's code with no identity token and hands over one artifact; `upload` runs
//   no pull-request code, checks the artifact, signs in and creates the site and the request in
//   preview-requests/<app>/<n>/. No `run:` script in `decide` or `upload` holds a ${{ }} expression: values reach the
//   scripts as environment variables, and each is checked before use.

/** The pinned actions of the preview workflows, each by full commit (the version beside it, for people). */
export const PREVIEW_ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  auth: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093",
  uploadArtifact: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
  // GHSA-cxww-7g56-2vh6 (CVE-2024-42471, arbitrary file write on extraction) affects >= 4.0.0, < 4.1.3.
  downloadArtifact: "actions/download-artifact@fa0a91b85d4f404e444e00e005971372dc801d16",
} as const;
export const PREVIEW_ACTION_VERSIONS: Record<string, string> = {
  [PREVIEW_ACTIONS.checkout]: "v7.0.1",
  [PREVIEW_ACTIONS.auth]: "v3.0.0",
  [PREVIEW_ACTIONS.uploadArtifact]: "v4.6.2",
  [PREVIEW_ACTIONS.downloadArtifact]: "v4.1.8",
};
export const PREVIEW_CALLER_PATH = ".github/workflows/offmenu-preview-pr.yml";
export const PREVIEW_TRUSTED_PATH = ".github/workflows/offmenu-preview.yml";
/** The one artifact the build job hands to the upload job, and the one file in it. */
export const PREVIEW_ARTIFACT = "offmenu-site";
export const PREVIEW_COMMENT_MARKER = "<!-- offmenu-preview -->";

/** A workflow as data: mappings, lists, strings, numbers, booleans. */
export type WorkflowValue = string | number | boolean | WorkflowValue[] | WorkflowMap;
export interface WorkflowMap {
  [key: string]: WorkflowValue;
}

const PLAIN = /^[A-Za-z_./][A-Za-z0-9_./@-]*$/;
const YAML_WORDS = /^(true|false|null|yes|no|on|off|y|n|~)$/i;

function scalar(value: string | number | boolean): string {
  if (typeof value !== "string") return String(value);
  if (PLAIN.test(value) && !YAML_WORDS.test(value)) return value;
  return JSON.stringify(value);
}

/**
 * YAML for a workflow value: block mappings and lists, plain or double-quoted (JSON) one-line strings, `|` blocks for
 * scripts. A pinned action gets its version as a comment. `header` lines become comments at the top.
 */
export function workflowYaml(value: { [key: string]: WorkflowValue }, header: string[] = []): string {
  const lines = header.map((line) => (line ? `# ${line}` : "#"));
  const isMap = (v: WorkflowValue): v is { [key: string]: WorkflowValue } => typeof v === "object" && !Array.isArray(v);
  const inline = (v: WorkflowValue): string | null => {
    if (Array.isArray(v)) return v.length ? null : "[]";
    if (isMap(v)) return Object.keys(v).length ? null : "{}";
    if (typeof v === "string" && v.includes("\n")) return null;
    const version = typeof v === "string" ? PREVIEW_ACTION_VERSIONS[v] : undefined;
    return version ? `${scalar(v)} # ${version}` : scalar(v);
  };
  const block = (text: string, indent: string) => {
    if (!text.endsWith("\n") || text.endsWith("\n\n")) throw new Error("a script ends with exactly one newline");
    lines.push(
      ...text
        .slice(0, -1)
        .split("\n")
        .map((line) => (line ? `${indent}${line}` : "")),
    );
  };
  const map = (m: { [key: string]: WorkflowValue }, indent: string, first?: string) => {
    Object.entries(m).forEach(([key, v], i) => {
      const lead = i === 0 && first !== undefined ? first : indent;
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) throw new Error(`not a workflow key: ${key}`);
      const one = inline(v);
      if (one !== null) lines.push(`${lead}${key}: ${one}`);
      else if (typeof v === "string") {
        lines.push(`${lead}${key}: |`);
        block(v, `${indent}  `);
      } else if (Array.isArray(v)) {
        lines.push(`${lead}${key}:`);
        list(v, `${indent}  `);
      } else {
        lines.push(`${lead}${key}:`);
        map(v as WorkflowMap, `${indent}  `);
      }
    });
  };
  const list = (items: WorkflowValue[], indent: string) => {
    for (const item of items) {
      const one = inline(item);
      if (one !== null) lines.push(`${indent}- ${one}`);
      else if (isMap(item)) map(item as WorkflowMap, `${indent}  `, `${indent}- `);
      else throw new Error("a list item is a mapping or one line");
    }
  };
  map(value, "");
  return `${lines.join("\n")}\n`;
}

/** previewWorkflows()'s arguments: the parent, the installation's values and the repository's build. */
export interface PreviewWorkflowOptions {
  app: string;
  /** platform.json `domain`: previews are https://<app>-pr-<n>.<domain>. */
  domain: string;
  /** platform.json `github.deployBranch`: the trusted workflow is used as it is on this branch only. */
  branch: string;
  /** The app repository, <owner>/<name>: the caller names the trusted workflow by its full path. */
  repository: string;
  /** The manifests bucket, where requests go. */
  bucket: string;
  /** The provider `previews` (infra/terraform/main/previews.tf). */
  provider: string;
  build: string;
  out: string;
  /** platform.json `previews.stepMinutes`, for the comment's wording. */
  stepMinutes: number;
  /** The interval in words (generator/records.ts previewStepWords). */
  stepWords: string;
}

const SHELL_ENV = /^[A-Z_][A-Z0-9_]*$/;

/** The two preview workflows as data, checked inputs only. */
export function previewWorkflows(o: PreviewWorkflowOptions): { caller: { [key: string]: WorkflowValue }; trusted: { [key: string]: WorkflowValue } } {
  if (!APP.test(o.app)) throw new Error(`not an app name: ${o.app}`);
  if (!/^([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(o.domain)) throw new Error("bad domain");
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(o.branch)) throw new Error("bad branch");
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(o.repository)) throw new Error("--github-repository must be <owner>/<name>");
  if (!/^offmenu-[a-z0-9-]+$/.test(o.bucket)) throw new Error("bucket must be a offmenu bucket");
  if (!/^projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+-previews\/providers\/previews$/.test(o.provider)) throw new Error("bad provider");
  if (typeof o.build !== "string" || /[\n\r]/.test(o.build) || !o.build.trim()) throw new Error("--build must be one line");
  const parts = String(o.out).replace(/\/+$/, "").split("/");
  if (!/^[A-Za-z0-9._/-]+$/.test(o.out) || o.out.startsWith("/") || parts.some((p) => p === ".." || p === "." || p === "")) {
    throw new Error("--out must be a folder inside the repository, not its root (for example dist or site)");
  }
  if (!/^about [a-z0-9 ]+$/.test(o.stepWords)) throw new Error("bad interval words");
  const env = (vars: Record<string, string>) => {
    for (const name of Object.keys(vars)) if (!SHELL_ENV.test(name)) throw new Error(`bad variable ${name}`);
    return vars;
  };
  const deploy = "needs.decide.outputs.action == 'deploy'";
  const api = 'curl -sS --fail --max-time 30 -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json"';
  const host = `${o.app}-pr-$NUMBER.${o.domain}`;
  const caller: WorkflowMap = {
    name: "offmenu preview",
    on: { pull_request: { types: ["opened", "synchronize", "reopened", "closed"], branches: [o.branch] } },
    permissions: {},
    jobs: {
      preview: {
        permissions: { actions: "read", contents: "read", "id-token": "write", "pull-requests": "write" },
        uses: `${o.repository}/${PREVIEW_TRUSTED_PATH}@${o.branch}`,
      },
    },
  };
  const decideScript = `set -euo pipefail
out() { printf 'action=%s\\nevent=%s\\nnumber=%s\\n' "$1" "$2" "$3" >> "$GITHUB_OUTPUT"; echo "decision: $1 $2"; exit 0; }
[ "$GITHUB_EVENT_NAME" = pull_request ] || out none none 0
[[ "$NUMBER" =~ ^[1-9][0-9]{0,5}$ ]] || out none none 0
pull() { ${api} "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/pulls/$NUMBER"; }
case "$(jq -r '.action // ""' "$GITHUB_EVENT_PATH")" in
  closed)
    # A close only narrows, so no fork, author or head check; but a re-run or replay of an old close must not remove
    # the preview of a pull request that is open again.
    state=$(pull | jq -r '.state // ""') || state=""
    [ "$state" = open ] && out none closed "$NUMBER"
    out close closed "$NUMBER"
    ;;
  opened | synchronize | reopened)
    event=$(jq -r '.action' "$GITHUB_EVENT_PATH")
    # No forks (head and base repository the same), no bots, only pull requests into ${o.branch}.
    jq -e --arg branch ${JSON.stringify(o.branch)} '.pull_request.base.ref == $branch and (.pull_request.head.repo.id // null) != null and .pull_request.head.repo.id == .repository.id and .pull_request.user.type == "User"' "$GITHUB_EVENT_PATH" > /dev/null || out none "$event" "$NUMBER"
    [[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]] || out none "$event" "$NUMBER"
    # Open now, at this event's head: a re-run of an old run deploys nothing.
    pull | jq -e --arg sha "$HEAD_SHA" '.state == "open" and .head.sha == $sha' > /dev/null || out none "$event" "$NUMBER"
    out deploy "$event" "$NUMBER"
    ;;
  *) out none none 0 ;;
esac
`;
  const listScript = `set -euo pipefail
${api} "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts?per_page=100" | jq -e '.total_count == 1 and (.artifacts | length) == 1 and .artifacts[0].name == "${PREVIEW_ARTIFACT}"' > /dev/null || { echo "the run must have exactly one artifact, ${PREVIEW_ARTIFACT}"; exit 1; }
`;
  const checkScript = `set -euo pipefail
dir="$RUNNER_TEMP/${PREVIEW_ARTIFACT}"
if [ "$(find "$dir" -mindepth 1 | wc -l)" -ne 1 ] || [ ! -f "$dir/site.tar.gz" ] || [ -L "$dir/site.tar.gz" ]; then
  echo "the artifact must hold exactly one regular file, site.tar.gz"
  exit 1
fi
[ "$(stat -c %s "$dir/site.tar.gz")" -le ${MAX_TARBALL} ] || { echo "site.tar.gz is more than ${MAX_TARBALL} bytes"; exit 1; }
`;
  const requestScript = `set -euo pipefail
case "$ACTION/$EVENT" in deploy/opened | deploy/synchronize | deploy/reopened | close/closed) ;; *) echo "not a decision: $ACTION/$EVENT"; exit 1 ;; esac
[[ "$NUMBER" =~ ^[1-9][0-9]{0,5}$ ]] || exit 1
repo="$GITHUB_REPOSITORY_ID"; run="$GITHUB_RUN_ID"; attempt="$GITHUB_RUN_ATTEMPT"
for v in "$repo" "$run" "$attempt"; do [[ "$v" =~ ^[1-9][0-9]{0,19}$ ]] || exit 1; done
# Create-only (ifGenerationMatch=0): this identity can create objects in preview-requests/${o.app}/ and nothing else.
put() {
  code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: $2" --data-binary "@$1" "https://storage.googleapis.com/upload/storage/v1/b/${o.bucket}/o?uploadType=media&ifGenerationMatch=0&name=preview-requests%2F${o.app}%2F$NUMBER%2F$3")
  [ "$code" = 200 ] || { [ "$4" = site ] && [ "$code" = 412 ]; } || { echo "creating $3 failed: HTTP $code"; exit 1; }
}
if [ "$ACTION" = deploy ]; then
  site="$RUNNER_TEMP/${PREVIEW_ARTIFACT}/site.tar.gz"
  d=$(sha256sum "$site" | cut -d' ' -f1)
  head=$(jq -r '.pull_request.head.repo.id' "$GITHUB_EVENT_PATH"); sha=$(jq -r '.pull_request.head.sha' "$GITHUB_EVENT_PATH"); author=$(jq -r '.pull_request.user.id' "$GITHUB_EVENT_PATH")
  [[ "$d" =~ ^[0-9a-f]{64}$ && "$head" =~ ^[1-9][0-9]{0,19}$ && "$author" =~ ^[1-9][0-9]{0,19}$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 1
  put "$site" application/gzip "$d.tar.gz" site
  # Still open at this head, just before the request: a slow build of a reopened pull request that closed meanwhile asks
  # for nothing. A deploy only widens, so an API failure asks for nothing too.
  pr=$(${api} "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/pulls/$NUMBER") || { echo "the pull request could not be checked: no deploy request"; exit 1; }
  printf '%s' "$pr" | jq -e --arg sha "$sha" '.state == "open" and .head.sha == $sha' > /dev/null || { echo "the pull request is no longer open at this head: no deploy request"; exit 0; }
  printf '{"v":1,"action":"deploy","event":"%s","site":"sha256:%s","repositoryId":"%s","headRepositoryId":"%s","sha":"%s","runId":"%s","runAttempt":"%s","authorId":"%s"}\\n' "$EVENT" "$d" "$repo" "$head" "$sha" "$run" "$attempt" "$author" > "$RUNNER_TEMP/request.json"
else
  printf '{"v":1,"action":"close","event":"closed","repositoryId":"%s","runId":"%s","runAttempt":"%s"}\\n' "$repo" "$run" "$attempt" > "$RUNNER_TEMP/request.json"
fi
put "$RUNNER_TEMP/request.json" application/json "$run-$attempt-$ACTION.json" request
echo "requested: $ACTION of preview $NUMBER"
`;
  const commentScript = `set -euo pipefail
[[ "$NUMBER" =~ ^[1-9][0-9]{0,5}$ ]] || exit 1
comments="$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/issues/$NUMBER/comments"
if ${api} "$comments?per_page=100" | jq -e 'any(.[]; (.body // "") | startswith("${PREVIEW_COMMENT_MARKER}"))' > /dev/null; then echo "already commented"; exit 0; fi
body="${PREVIEW_COMMENT_MARKER} Preview: https://${host}/ (same access as ${o.app}, live within ${o.stepWords}). Removed when this pull request closes, or 14 days after its last push."
jq -n --arg body "$body" '{body: $body}' | ${api} -X POST --data-binary @- "$comments" > /dev/null
`;
  const trusted: WorkflowMap = {
    name: "offmenu preview (trusted)",
    on: { workflow_call: {} },
    permissions: {},
    jobs: {
      decide: {
        "runs-on": "ubuntu-24.04",
        "timeout-minutes": 5,
        permissions: { "pull-requests": "read" },
        outputs: {
          action: "${{ steps.decide.outputs.action }}",
          event: "${{ steps.decide.outputs.event }}",
          number: "${{ steps.decide.outputs.number }}",
        },
        steps: [
          {
            id: "decide",
            env: env({ GH_TOKEN: "${{ github.token }}", NUMBER: "${{ github.event.number }}", HEAD_SHA: "${{ github.event.pull_request.head.sha }}" }),
            run: decideScript,
          },
        ],
      },
      build: {
        needs: ["decide"],
        if: deploy,
        "runs-on": "ubuntu-24.04",
        "timeout-minutes": 30,
        permissions: { contents: "read" },
        steps: [
          { uses: PREVIEW_ACTIONS.checkout, with: { ref: "${{ github.sha }}", "persist-credentials": false } },
          { name: "Build", run: `${o.build}\n` },
          { name: "Pack", run: `tar -czf "$RUNNER_TEMP/site.tar.gz" -C ${JSON.stringify(o.out)} .\n` },
          {
            uses: PREVIEW_ACTIONS.uploadArtifact,
            with: { name: PREVIEW_ARTIFACT, path: "${{ runner.temp }}/site.tar.gz", "retention-days": 1, "if-no-files-found": "error", "compression-level": 0 },
          },
        ],
      },
      upload: {
        needs: ["decide", "build"],
        if: "${{ !cancelled() && (needs.decide.outputs.action == 'close' || (needs.decide.outputs.action == 'deploy' && needs.build.result == 'success')) }}",
        "runs-on": "ubuntu-24.04",
        "timeout-minutes": 15,
        permissions: { actions: "read", "id-token": "write", "pull-requests": "write" },
        steps: [
          { name: "Exactly one artifact", if: deploy, env: env({ GH_TOKEN: "${{ github.token }}" }), run: listScript },
          { uses: PREVIEW_ACTIONS.downloadArtifact, if: deploy, with: { name: PREVIEW_ARTIFACT, path: `\${{ runner.temp }}/${PREVIEW_ARTIFACT}` } },
          { name: "One file, at most 128 MiB", if: deploy, run: checkScript },
          {
            id: "auth",
            uses: PREVIEW_ACTIONS.auth,
            with: { workload_identity_provider: o.provider, create_credentials_file: false, export_environment_variables: false },
          },
          {
            name: "Request",
            env: env({
              GH_TOKEN: "${{ github.token }}",
              TOKEN: "${{ steps.auth.outputs.auth_token }}",
              ACTION: "${{ needs.decide.outputs.action }}",
              EVENT: "${{ needs.decide.outputs.event }}",
              NUMBER: "${{ needs.decide.outputs.number }}",
            }),
            run: requestScript,
          },
          {
            name: "Comment the address once",
            if: "needs.decide.outputs.action == 'deploy' && needs.decide.outputs.event == 'opened'",
            env: env({ GH_TOKEN: "${{ github.token }}", NUMBER: "${{ needs.decide.outputs.number }}" }),
            run: commentScript,
          },
        ],
      },
    },
  };
  return { caller, trusted };
}

/** The two files' text, with their headers. */
export function previewWorkflowFiles(o: PreviewWorkflowOptions): { caller: string; trusted: string } {
  const { caller, trusted } = previewWorkflows(o);
  return {
    caller: workflowYaml(caller, [
      `Written by offmenu init: asks for a preview of ${o.app} (https://${o.app}-pr-<n>.${o.domain}) for each pull request into ${o.branch}.`,
      "Every pull request runs its own copy of this file; nothing depends on it. The work is done by the trusted",
      `workflow ${PREVIEW_TRUSTED_PATH} as it is on ${o.branch}, the only file the platform gives an identity to.`,
    ]),
    trusted: workflowYaml(trusted, [
      `Written by offmenu init: the trusted preview workflow of ${o.app}. The platform admits an identity token only from this`,
      `file as it is on ${o.branch}. Change it only`,
      "with offmenu init: its checks are what keep forks, bots and old runs from deploying.",
      `Previews go live within ${o.stepWords} (every ${o.stepMinutes} minutes) and go when the pull request closes.`,
    ]),
  };
}
