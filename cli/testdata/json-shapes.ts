// The `--json` shapes as data, and a small checker: every documented key present with its type, and no key the
// documentation does not name. A change to a shape fails cli/json.test.ts
// until this file and that page change with it. Dev-only.
export type Spec =
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "any"
  | { oneOf: Spec[] }
  | { array: Spec }
  | { object: Record<string, Spec>; optional?: string[] }
  | { enum: (string | number | boolean)[] };

export const nullable = (spec: Spec): Spec => ({ oneOf: [spec, "null"] });
const obj = (object: Record<string, Spec>): Spec => ({ object });
const arr = (array: Spec): Spec => ({ array });
const oneOf = (...values: (string | number | boolean)[]): Spec => ({ enum: values });

/** Returns what is wrong with `value` against `spec`, one string per problem; empty when it fits. */
export function check(value: unknown, spec: Spec, at = "$"): string[] {
  if (spec === "any") return [];
  if (spec === "null") return value === null ? [] : [`${at}: expected null`];
  if (spec === "string" || spec === "number" || spec === "boolean") return typeof value === spec ? [] : [`${at}: expected ${spec}, got ${JSON.stringify(value)}`];
  if ("enum" in spec) return spec.enum.includes(value as string) ? [] : [`${at}: expected one of ${spec.enum.join("|")}, got ${JSON.stringify(value)}`];
  if ("oneOf" in spec) {
    const attempts = spec.oneOf.map((option) => check(value, option, at));
    return attempts.some((problems) => problems.length === 0) ? [] : [`${at}: no alternative fits ${JSON.stringify(value)} (${attempts.map((a) => a[0]).join(" | ")})`];
  }
  if ("array" in spec) {
    if (!Array.isArray(value)) return [`${at}: expected an array`];
    return value.flatMap((item, i) => check(item, spec.array, `${at}[${i}]`));
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return [`${at}: expected an object`];
  const problems: string[] = [];
  for (const [key, inner] of Object.entries(spec.object)) {
    if (!(key in value)) {
      if (!spec.optional?.includes(key)) problems.push(`${at}.${key}: missing`);
    }
    else problems.push(...check((value as Record<string, unknown>)[key], inner, `${at}.${key}`));
  }
  for (const key of Object.keys(value)) if (!(key in spec.object)) problems.push(`${at}.${key}: not a documented key`);
  return problems;
}

const strings = arr("string");
const iso = "string";

/** The error object of a failed command: `details` only when there are details. */
export const ERROR: Spec = { object: { code: "string", message: "string", details: "any" }, optional: ["details"] };

/** The document of a command that succeeded. */
export const okDocument = (command: string, result: Spec): Spec =>
  obj({ version: oneOf(1), ok: oneOf(true), command: oneOf(command), durationSeconds: "number", warnings: strings, result, error: "null" });

/** The document of a command that failed: its partial result, or null, and the error. */
export const failedDocument = (command: string | null, result: Spec | null): Spec =>
  obj({
    version: oneOf(1),
    ok: oneOf(false),
    command: command === null ? "null" : oneOf(command),
    durationSeconds: "number",
    warnings: strings,
    result: result === null ? "null" : nullable(result),
    error: ERROR,
  });

const rollout = obj({ waited: "boolean", ok: nullable("boolean"), seconds: nullable("number"), runningImages: strings });

export const DEPLOY: Spec = {
  optional: ["preview"],
  object: {
  app: "string",
  profile: oneOf("cloud", "local"),
  type: oneOf("static", "container"),
  kind: oneOf("web", "worker"),
  mode: oneOf("dist", "from", "context", "image"),
  dryRun: "boolean",
  digest: nullable("string"),
  image: nullable("string"),
  sourceRevision: nullable("string"),
  sourceDirty: nullable("boolean"),
  newRelease: "boolean",
  publish: nullable(oneOf("uploaded", "unchanged", "skipped")),
  rollout,
  url: nullable("string"),
  deployedAt: nullable(iso),
  // Deploy --preview <n> only.
  preview: obj({
    number: "number",
    slot: "number",
    namespace: "string",
    host: "string",
    created: "boolean",
    expiresAt: iso,
    idleMinutes: "number",
  }),
  },
};

const appStatus = obj({
  name: "string",
  type: oneOf("static", "container"),
  kind: oneOf("web", "worker"),
  url: nullable("string"),
  source: oneOf("laptop", "github"),
  access: "string",
  resources: oneOf("small", "medium"),
  state: oneOf("not_deployed", "not_published", "not_applied", "rolling_out", "in_sync", "waiting_for_upload", "pod_not_running", "rejected", "catching_up"),
  stateText: "string",
  release: nullable(
    obj({
      image: "string",
      valid: "boolean",
      deployedAt: nullable(iso),
      deployedBy: nullable(oneOf("you", "another")),
      tag: nullable("string"),
      revision: nullable("string"),
      dirty: nullable("boolean"),
      previousImage: nullable("string"),
    }),
  ),
  publishedImage: nullable("string"),
  running: nullable(
    obj({
      image: nullable("string"),
      ready: "string",
      available: "boolean",
      upToDate: "boolean",
      owner: oneOf("flux", "not flux"),
      podImages: strings,
    }),
  ),
  asleep: "boolean",
  backup: nullable(obj({ verdict: nullable("string"), lines: strings })),
  pointer: nullable(obj({ digest: "string", deployedAt: nullable(iso), revision: nullable("string") })),
  serving: nullable(obj({ digest: nullable("string"), since: nullable(iso), checkedAt: nullable(iso), error: nullable("string") })),
  // Flux's last sync of the app.
  flux: nullable(
    obj({
      kustomization: "string",
      found: "boolean",
      ready: nullable("boolean"),
      reason: nullable("string"),
      message: nullable("string"),
      appliedRevision: nullable("string"),
      attemptedRevision: nullable("string"),
      lastReconciled: nullable(iso),
      suspended: "boolean",
    }),
  ),
});

export const STATUS = obj({ apps: arr(appStatus), orphanReleases: strings });

export const LOG = obj({
  app: "string",
  bucket: "string",
  total: "number",
  shown: "number",
  entries: arr(
    obj({
      created: nullable(iso),
      object: "string",
      time: nullable(iso),
      kind: nullable(oneOf("container", "static")),
      digest: nullable("string"),
      revision: nullable("string"),
      source: nullable(oneOf("laptop", "github", "recipe", "preview")),
      deployerKind: nullable(oneOf("you", "another", "github")),
      deployer: nullable("string"),
      problems: strings,
    }),
  ),
});

const plan = obj({
  appsAdded: strings,
  appsChanged: strings,
  appsRemoved: strings,
  deploymentsRemoved: strings,
  archived: strings,
  files: obj({ added: strings, changed: strings, removed: strings }),
  unchanged: "boolean",
});
export const PLAN = plan;

// Preview list and preview delete.
export const PREVIEW_LIST = obj({
  previews: arr(
    obj({
      app: "string",
      number: "number",
      slot: "number",
      namespace: "string",
      state: oneOf("live", "deleting"),
      url: "string",
      kind: oneOf("container", "static"),
      updatedAt: iso,
      expiresAt: iso,
      deletedAt: nullable(iso),
      prunedAt: nullable(iso),
      freeFrom: nullable(iso),
      reason: nullable("string"),
      source: { oneOf: [obj({ kind: oneOf("laptop"), you: "boolean" }), obj({ kind: oneOf("github"), repositoryId: "string", pullRequest: "number", sha: "string" })] },
      awake: nullable("boolean"),
    }),
  ),
  unreadable: strings,
});
export const PREVIEW_DELETE = obj({
  app: "string",
  number: "number",
  slot: "number",
  namespace: "string",
  steps: obj({
    tombstone: "boolean",
    published: "boolean",
    namespaceGone: nullable("boolean"),
    content: oneOf("deleted", "none", "kept"),
    image: oneOf("deleted", "none", "kept"),
    record: "string",
  }),
});

export const PUBLISH = obj({
  dryRun: "boolean",
  target: "string",
  plan,
  uploaded: "boolean",
  publishedAt: nullable(iso),
  portalIndex: nullable(oneOf("unchanged", "written")),
  fluxAsked: "boolean",
  rollouts: arr(obj({ app: "string", ok: "boolean", seconds: "number" })),
});

export const INIT = obj({
  app: "string",
  dryRun: "boolean",
  file: "string",
  written: "boolean",
  repositoryId: "string",
  branch: "string",
  workflow: nullable("string"),
  previewFiles: arr("string"),
});

export const SECRET_SET = obj({ action: oneOf("set"), app: "string", name: "string", secretId: "string", bytes: "number", dryRun: "boolean", versionAdded: "boolean" });
export const SECRET_LIST = obj({
  action: oneOf("list"),
  app: "string",
  secrets: arr(obj({ name: "string", secretId: "string", state: oneOf("set", "no_value", "no_secret"), version: nullable("string"), addedAt: nullable(iso) })),
});

export const UP = obj({
  configPath: "string",
  stateDir: "string",
  kubeconfig: "string",
  installationId: "string",
  resumed: "boolean",
  steps: arr(obj({ n: "number", key: "string", title: "string", detail: "string", seconds: "number" })),
  urls: obj({ identity: "string", portal: "string", apps: "string" }),
  totalSeconds: "number",
});

/** What a failed `up` carries: the steps that finished, and where the installation's files are. */
export const UP_PARTIAL = obj({
  steps: arr(obj({ n: "number", key: "string", title: "string", detail: "string", seconds: "number" })),
  stateDir: "string",
  configPath: "string",
});

export const DOWN = obj({
  installationId: nullable("string"),
  nothingToRemove: "boolean",
  actions: arr(obj({ what: "string", ok: "boolean", seconds: nullable("number"), error: nullable("string") })),
  problems: strings,
  leftInPlace: strings,
});

export const VALIDATE = obj({
  target: "string",
  kind: oneOf("file", "folder"),
  crossChecked: "boolean",
  valid: "boolean",
  manifests: arr(obj({ name: "string", file: "string", type: "string", kind: "string", tier: "number" })),
  errorCount: "number",
});

export const SCHEMA = obj({
  config: obj({ path: "string", domain: "string", ownerEmailDomain: "string" }),
  schema: "any",
  fields: arr(obj({ name: "string", required: "boolean", default: "any", allowed: "string", description: "string" })),
  rules: strings,
});

export const DOCTOR = obj({
  profile: nullable(oneOf("cloud", "local")),
  config: obj({ path: "string", found: "boolean", valid: "boolean" }),
  online: "boolean",
  findings: arr(obj({ id: "string", level: oneOf("ok", "warning", "problem"), message: "string", fix: nullable("string") })),
  summary: obj({ ok: "number", warnings: "number", problems: "number" }),
});

export const NEW = obj({
  name: "string",
  template: "string",
  kind: oneOf("static", "container"),
  owner: "string",
  dir: "string",
  manifestFile: "string",
  files: strings,
  url: "string",
  nextSteps: strings,
});

export const TEMPLATES = obj({
  templates: arr(obj({ name: "string", kind: oneOf("static", "container"), description: "string", keepsData: "boolean", files: strings })),
});

export const INSTALL = obj({
  recipe: "string",
  version: "number",
  name: "string",
  tier: "number",
  stage: nullable(oneOf("pull_request", "already_installed", "deployed", "dry_run")),
  dryRun: "boolean",
  manifestFile: "string",
  manifestWritten: "boolean",
  upstream: obj({ repository: "string", tag: "string", digest: "string", platform: nullable(oneOf("linux/amd64", "linux/arm64")) }),
  image: nullable("string"),
  secrets: arr(obj({ name: "string", from: oneOf("generate", "person"), state: oneOf("set", "generated", "missing") })),
  publish: nullable(oneOf("uploaded", "unchanged")),
  deploy: nullable(DEPLOY),
  url: "string",
  nextSteps: strings,
});

export const INSTALL_LIST = obj({
  recipes: arr(obj({ name: "string", title: "string", summary: "string", version: "number", tier: "number", platforms: strings, cloudOnly: "boolean" })),
});

const param = {
  object: { description: "string", type: oneOf("enum", "integer", "email", "host", "url", "string"), values: strings, pattern: "string", default: "string", required: oneOf(true) },
  optional: ["values", "pattern", "default", "required"],
} as Spec;

export const INSTALL_HELP = obj({
  recipe: obj({
    name: "string",
    title: "string",
    summary: "string",
    version: "number",
    tier: "number",
    kind: oneOf("web", "worker"),
    license: "string",
    homepage: "string",
    source: "string",
    image: obj({ repository: "string", tag: "string", digest: "string", platforms: strings }),
    signIn: obj({ mode: oneOf("header", "none"), headers: strings, localLogin: nullable(oneOf("off", "none")) }),
    needs: obj({
      database: "string",
      services: "any",
      bucket: "boolean",
      identity: obj({ id: "boolean", groups: "boolean" }),
      egressHosts: strings,
      secrets: arr(obj({ name: "string", from: oneOf("generate", "person"), if: nullable("string"), description: "string" })),
    }),
    cloudOnly: "boolean",
    access: { object: { requireGroup: oneOf(true) }, optional: ["requireGroup"] },
    parameters: "any",
    afterInstall: "boolean",
    template: "string",
  }),
});
export const PARAMETER = param;
