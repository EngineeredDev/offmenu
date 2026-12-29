// What infra/scripts/oss-check.ts lets through. The check applies every row of
// config/example-values.json (config/assumptions.ts) to everything the tools write or generate for the
// made-up company (examples/config/acme.json). A row that matches is a finding, unless it is allowed
// here. Each allowance is named once, with its reason and the stages where it is needed; `node
// infra/scripts/oss-check.ts --allowances` prints the list. platform/render.test.ts reads its
// allowances from here too. Dev-only; node: imports only, and no configuration is read when it loads.
import { OUTPUT_ROWS, SHARED_ROWS } from "../../config/assumptions.ts";
import { LOCAL_PINNED } from "../../generator/records.ts";

export const STAGES = {
  configuration: "the configuration file and its loaded form",
  validate: "the manifest validator's lines for the acme manifests",
  generate: "every generated file and the summary, in each mode",
  render: "the platform/ tree rendered with the acme configuration",
  export: "the manifest repository export built for acme",
  reports: "reports, records, pages, the CLI and the deploy action's writes",
  "local-configuration": "the local template (examples/config/local.json) and its loaded form",
  "local-validate": "the manifest validator's lines for the local test manifests",
  "local-generate": "every generated file and the summary for the local test manifests, in each mode",
  "local-render": "the platform/ tree rendered with the local template",
  "s3-configuration": "the S3 example (examples/config/acme-s3.json) and its loaded form",
  "s3-generate": "every generated file and the summary for the acme test manifests with the S3 example",
  "s3-render": "the platform/ tree rendered with the S3 example",
  live: "the live installation behaves as before (no inventory rows)",
} as const;
export type Stage = keyof typeof STAGES;

/** An inventory row that may match, in some stages, in one output (or any), and why. */
export interface Allowance {
  row: string;
  stages: Stage[];
  /** The output it applies to: `platform/<path>` for the render, the name the check prints elsewhere. Any, when left out. */
  output?: string;
  reason: string;
  /**
   * Only this value is allowed: the row is checked again on the text with every copy of it removed,
   * so a row whose pattern is wider than the live value (F5, A6) still finds the live value beside it.
   */
  value?: string;
}

const each = (list: Record<string, string>, stages: Stage[], output?: string): Allowance[] =>
  Object.entries(list).map(([row, reason]) => ({ row, stages, output, reason }));
/** The rows `stages` lists, each with its reason from `reasons`, in the stages where it is needed and no more. */
const where = (reasons: Record<string, string>, stages: Record<string, Stage[]>): Allowance[] =>
  Object.entries(stages).map(([row, list]) => ({ row, stages: list, reason: reasons[row] }));

/** Rows every installation on these providers shares (SHARED_ROWS), in the stages where they appear. */
const SHARED_WHERE: Record<string, Stage[]> = {
  A5: ["configuration", "generate", "export", "render", "reports"],
  A7: ["configuration", "generate", "export", "render"],
  A16: ["configuration", "export", "render"],
  B10: ["configuration", "generate", "export", "render"],
  C4: ["configuration", "generate", "export", "render"],
  C8: ["configuration", "export", "render"],
};

/**
 * What the tools write may also match these rows of OUTPUT_ROWS (provider hosts, `gs://`, GitHub's fixed paths), in
 * the stages where they appear. The render has its own list below. Not allowed: D4, the branch `main` (the check runs
 * acme with the branches `trunk` and `release`, so a literal `main` shows), and D9, GitHub's token issuer, which
 * appears nowhere.
 */
const OUTPUT_WHERE: Record<string, Stage[]> = {
  B8: ["configuration", "export", "reports"],
  B9: ["generate", "export"],
  B13: ["generate", "export", "reports"],
  D5: ["export", "reports"],
  D6: ["export"],
  D7: ["export"],
  D8: ["export"],
};

/** More rows for what the tools write, with their own reasons. */
const OUTPUT_EXTRA: Allowance[] = [
  ...each({ B11: "Google's OAuth scope URL in the tier 1 secrets fetcher, in the generated script and in the code that writes it" }, ["generate", "export"]),
  ...each({ B14: "Google's own sign-in action, google-github-actions/auth, which the workflows and the init command's workflow use" }, ["export", "reports"]),
  ...each({ E2: "the example's point is an owner from another company's domain; the error line repeats it" }, ["validate"], "manifest/examples/acme/invalid"),
  // Code of the exported tree that derives names or states a provider's own fact.
  ...each(
    {
      B1: "DERIVED: offmenu-manifests-<gcp.project>, the rule itself",
      B2: "DERIVED: offmenu-static-<gcp.project>, the rule itself",
      B3: "DERIVED: offmenu-deploy-log-<gcp.project>, the rule itself",
      B4: "DERIVED: offmenu-sqlite-backups-<gcp.project>, the rule itself",
      B5: "DERIVED: offmenu-access-log-<gcp.project>, the rule itself",
      B6: "DERIVED: offmenu-tfstate-<gcp.project>, the rule itself",
      C14: "Twingate's built-in group Everyone, refused as the platform group",
    },
    ["export"],
    "platform/generator/records.ts",
  ),
  ...each({ D4: "an example command line in a comment: --base origin/main" }, ["export"], "platform/manifest/run-checks.ts"),
  ...each({ C14: "the schema's description of Twingate's built-in group Everyone" }, ["export"], "platform/manifest/schema.json"),
  // The twingate identity provider module states the same two facts of the provider.
  ...each(
    {
      C14: "Twingate's built-in group Everyone, the twingate provider's reserved group",
      C15: "the prefix of a Twingate service account ID, the twingate provider's pattern",
    },
    ["export"],
    "platform/providers/identity/twingate.ts",
  ),
];

/** Rows every installation on Google Cloud and Twingate shares, in the platform render. */
const RENDER_ROWS: Record<string, string> = {
  B8: "Cloud Storage's host, storage.googleapis.com (Flux's Bucket endpoint, network policy comments)",
  B9: "Google's token exchange, sts.googleapis.com (the credential file in the admission policy, comments)",
  B11: "Google's OAuth scope URL in the tier 1 secrets fetcher the admission policy pins",
  B12: "the metadata server addresses, a fixed block list",
  B13: "the Cloud Storage URL scheme gs://",
  C18: "Envoy's proxy Service envoy-offmenu, named by the platform's own EnvoyProxy object in every installation",
  D8: "GitHub's API host, api.github.com, a public name the egress and baseline tests look up",
};

/** Lines of the render that match a row but name no installation value, by file under platform/. */
const RENDER_FILES: Record<string, Record<string, string>> = {
  "envoy/echo/securitypolicy.yaml": { C2: "a comment on Twingate's Gateway source, which gets the issuer from the tenant's domain" },
  "twingate/values-gateway.yaml": {
    C2: "the same comment on Twingate's Gateway source",
  },
  "twingate/values-operator.yaml": { A14: "the Twingate resource tag deployment: offmenu names the product, not the installation" },
  "twingate/gateway.yaml": { C12: "<Gateway name>-ca, the operator object's name; the row's pattern gateway-ca is wider than its value" },
  "sleep/test/local-kind.sh": { F6: "helm's --kube-context flag" },
  "services/act.ts": { F6: "the command's own --kube-context flag" },
  "flux/install/rendered.yaml": { D4: "an example ref in Flux's upstream CRD text" },
  "flux/install/upstream.yaml": { D4: "the same upstream text" },
  // The backup job's namespace, ClusterRole and policy are named offmenu-backup in every
  // installation, like offmenu-sleep; the row also matches the snapshot class of today's name.
  ...Object.fromEntries(
    ["admission.yaml", "cronjob.yaml", "kustomization.yaml", "namespace.yaml", "networkpolicies.yaml", "rbac.yaml"].map((file) => [
      `services/backup/${file}`,
      { F7: "the backup job's own namespace and objects, offmenu-backup in every installation" },
    ]),
  ),
};

/**
 * Files of platform/ the render check does not read, each group with its reason.
 * FIXTURES stay as they are: test data and test code that pin the default configuration, like the
 * generator's golden files. Shell scripts are never fixtures: they read the configuration.
 */
export const FIXTURES: RegExp[] = [/^(?!.*\.sh$)(.*\/)?test\//, /^(?!.*\.sh$)services\/acceptance\//, /\.test\.ts$/];
/** Not checked: Markdown (READMEs name the example installation only as marked examples) and the layout migration. */
export const OWNED_ELSEWHERE: RegExp[] = [/\.md$/, /^flux\/migration\//];
/**
 * Left on purpose: the two in-cluster programs whose change would change an image or a ConfigMap.
 */
export const DEFERRED: RegExp[] = [/^sleep\/controller\/sleep\.ts$/, /^services\/backup\/backup\.ts$/];
export const NOT_TEMPLATED: RegExp[] = [...FIXTURES, ...OWNED_ELSEWHERE, ...DEFERRED];

/**
 * Values every local installation shares,
 * in the local-* stages; besides these, a local-* stage
 * has its cloud stage's allowances (CLOUD_STAGE_OF).
 */
const LOCAL_REASONS: Record<string, string> = {
  C6: "the local profile keeps the Twingate Gateway's token header, X-Twingate-GAT, so Envoy's objects are the production ones (the stand-in sends it)",
  C7: "the local profile keeps the token provider's name, twingate-gat, for the same reason",
  F5: "the local profile's state folder, offmenu-local under the same parent as the live one, the same in every local installation; the row's pattern is wider than the live folder",
};
/** The one value each narrowed local allowance lets through (Allowance.value). */
const LOCAL_VALUES: Record<string, string | undefined> = {
  F5: String(LOCAL_PINNED["cluster.stateDir"]),
};
const LOCAL_WHERE: Record<string, Stage[]> = {
  C6: ["local-configuration", "local-generate", "local-render"],
  C7: ["local-configuration", "local-generate", "local-render"],
  F5: ["local-configuration"],
};

export const ALLOWANCES: Allowance[] = [
  ...where(LOCAL_REASONS, LOCAL_WHERE).map((a) => ({ ...a, value: LOCAL_VALUES[a.row] })),
  {
    row: "F5",
    stages: ["export"],
    output: "platform/generator/records.ts",
    reason: "LOCAL_PINNED: the local profile's state folder, which a local configuration must name",
    value: LOCAL_VALUES.F5,
  },
  ...each({ C17: "the key set rule's private top-level label corp (cloudKeySetProblem), not a tenant" }, ["export"], "platform/generator/records.ts"),
  ...where(SHARED_ROWS, SHARED_WHERE),
  ...where(OUTPUT_ROWS, OUTPUT_WHERE),
  ...OUTPUT_EXTRA,
  ...each(RENDER_ROWS, ["render"]),
  ...Object.entries(RENDER_FILES).flatMap(([file, rows]) => each(rows, ["render"], `platform/${file}`)),
];

/**
 * A local-* stage runs the local template through the same tool as its cloud
 * stage, so it has that stage's allowances as well as its own.
 */
export const CLOUD_STAGE_OF: Partial<Record<Stage, Stage>> = {
  "local-configuration": "configuration",
  "local-validate": "validate",
  "local-generate": "generate",
  "local-render": "render",
  // The S3 example through the same tools; what remains beyond the cloud stage's allowances is S3_ALLOWED.
  "s3-configuration": "configuration",
  "s3-generate": "generate",
  "s3-render": "render",
};

const applies = (a: Allowance, stage: Stage, output?: string) => {
  const stages = [stage, CLOUD_STAGE_OF[stage]].filter((s) => s !== undefined);
  return a.stages.some((s) => stages.includes(s)) && (a.output === undefined || a.output === output);
};

/** The rows allowed in `stage` for the output named `output`, whatever value matches them. */
export function allowedRows(stage: Stage, output?: string): Set<string> {
  return new Set(ALLOWANCES.filter((a) => a.value === undefined && applies(a, stage, output)).map((a) => a.row));
}

/** The rows allowed in `stage` for `output` only for one value each (Allowance.value): row -> values. */
export function allowedValues(stage: Stage, output?: string): Map<string, string[]> {
  const values = new Map<string, string[]>();
  for (const a of ALLOWANCES.filter((x) => x.value !== undefined && applies(x, stage, output))) values.set(a.row, [...(values.get(a.row) ?? []), a.value!]);
  return values;
}

/** The render's allowances in the form platform/render.test.ts uses: rows for the whole tree, and rows by file under platform/. */
export const ALLOWED_ROWS: Record<string, string> = Object.fromEntries(
  ALLOWANCES.filter((a) => a.stages.includes("render") && a.output === undefined).map((a) => [a.row, a.reason]),
);
export const ALLOWED_IN_FILE: Record<string, Record<string, string>> = RENDER_FILES;

/** One line per allowance, for `--allowances`. */
export function allowanceLines(): string[] {
  return ALLOWANCES.map(
    (a) => `${a.row.padEnd(4)} ${a.stages.join(",").padEnd(46)} ${a.output ?? "anywhere"}: ${a.reason}${a.value ? ` (only ${a.value})` : ""}`,
  );
}
