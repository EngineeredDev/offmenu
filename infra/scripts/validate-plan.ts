// Plan validator.
// Input: `terraform show -json <saved plan>`. Every violation is collected, then one error lists
// them all. Usage: node validate-plan.ts bootstrap|main <plan.json>
import { readFile } from "node:fs/promises";

import { cloudProfileRefusal, loadConfig } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { GITHUB_PROVIDER_ID } from "./github-provider.ts";
import { checkAgreement } from "./terraform-agreement.ts";
import { gcpGroup } from "../../generator/records.ts";

// `terraform show -json` output, only the fields the rules below read. Terraform writes null for an
// unset attribute, and a resource may lack any of them; every other field is `unknown`. Nothing
// checks this shape before the rules run: a plan without these fields throws, which also refuses it.
/** A nested block: Terraform renders each block of a resource as a list of objects. */
type Blocks<T> = T[] | null;
/** One lifecycle_rule condition of a bucket. */
export interface LifecycleCondition {
  age?: number | string | null;
  matches_prefix?: string[] | null;
  num_newer_versions?: number | null;
  days_since_noncurrent_time?: number | string | null;
  days_since_custom_time?: number | null;
  noncurrent_time_before?: string | null;
  custom_time_before?: string | null;
  created_before?: string | null;
  matches_storage_class?: string[] | null;
  matches_suffix?: string[] | null;
  size_above_bytes?: number | null;
  size_below_bytes?: number | null;
  with_state?: string;
}
/** A resource's planned attribute values (`change.after`): the attributes the rules read, of every type they check. */
export interface ResourceValues {
  [attribute: string]: unknown;
  project?: string | null;
  name?: string | null;
  account_id?: string | null;
  workload_identity_pool_id?: string | null;
  workload_identity_pool_provider_id?: string | null;
  secret_id?: string | null;
  terraform_labels?: Record<string, string> | null;
  member?: string | null;
  role?: string | null;
  condition?: unknown[] | null;
  address_type?: string | null;
  network_interface?: Blocks<{ access_config?: unknown[] | null; ipv6_access_config?: unknown[] | null }>;
  nat_ip_allocate_option?: string | null;
  nat_ips?: unknown[] | null;
  enable_autopilot?: boolean | null;
  private_cluster_config?: Blocks<{ enable_private_nodes?: boolean | null; enable_private_endpoint?: boolean | null }>;
  control_plane_endpoints_config?: Blocks<{
    ip_endpoints_config?: Blocks<{ enabled?: boolean | null }>;
    dns_endpoint_config?: Blocks<{ allow_external_traffic?: boolean | null }>;
  }>;
  master_authorized_networks_config?: Blocks<{ gcp_public_cidrs_access_enabled?: boolean | null }>;
  network_config?: Blocks<{ enable_private_nodes?: boolean | null }>;
  node_config?: Blocks<{ resource_labels?: Record<string, string> | null; machine_type?: string | null }>;
  node_pool?: unknown[] | null;
  node_count?: number | null;
  initial_node_count?: number | null;
  autoscaling?: Blocks<{ max_node_count?: number | null; total_max_node_count?: number | null }>;
  load_balancing_scheme?: string | null;
  direction?: string | null;
  allow?: unknown[] | null;
  action?: string | null;
  public_access_prevention?: string | null;
  uniform_bucket_level_access?: boolean | null;
  force_destroy?: boolean | null;
  deletion_policy?: string | null;
  versioning?: Blocks<{ enabled?: boolean | null }>;
  retention_policy?: Blocks<{ retention_period?: number | string | null; is_locked?: boolean | null }>;
  lifecycle_rule?: Blocks<{ action?: Blocks<{ type?: string | null }>; condition?: Blocks<LifecycleCondition> }>;
  bucket?: string | null;
  managed_folder?: string | null;
  repository?: string | null;
  oidc?: Blocks<{ issuer_uri?: string | null; jwks_json?: string | null; allowed_audiences?: string[] | null }>;
  aws?: unknown[] | null;
  saml?: unknown[] | null;
  x509?: unknown[] | null;
  attribute_mapping?: Record<string, string> | null;
  attribute_condition?: string | null;
  deletion_protection?: boolean | null;
  ttl?: string | null;
  expire_time?: string | null;
  topics?: unknown[] | null;
  rotation?: unknown[] | null;
  replication?: Blocks<{ auto?: unknown[] | null; user_managed?: Blocks<{ replicas?: Blocks<{ location?: string | null }> }> }>;
}
/** One entry of resource_changes. `after` is null for a delete. */
export interface ResourceChange {
  address: string;
  mode?: string;
  type: string;
  change: {
    actions: string[];
    before?: unknown;
    after: ResourceValues | null;
    /** true for an attribute (or block) whose value is known only after apply. */
    after_unknown?: Record<string, unknown>;
    importing?: unknown;
  };
}
/** A change whose `after` is set: what checkResource() judges. */
type LiveResourceChange = ResourceChange & { change: { after: ResourceValues } };
/** `terraform show -json` of a saved plan, as validatePlan() reads it. */
export interface Plan {
  variables?: Record<string, { value?: unknown } | undefined>;
  configuration?: {
    provider_config?: Record<string, { expressions?: { project?: { constant_value?: unknown; references?: string[] } } }>;
    root_module?: { resources?: { address: string; expressions?: Record<string, unknown> }[] };
  };
  resource_changes?: ResourceChange[];
}
/** What validatePlan() returns for a plan it accepts: every change that is not a no-op, and the allowances used. */
export interface PlanResult {
  changes: { address: string; type: string; actions: string[] }[];
  allowances: string[];
}
type Fail = (address: string, message: string) => void;

// Anything not listed here is rejected, so a new resource type is a reviewed change to this file.
export const ALLOWED_TYPES: Readonly<Record<string, ReadonlySet<string> | undefined>> = {
  bootstrap: new Set(["google_storage_bucket"]),
  main: new Set([
    "google_compute_network",
    "google_compute_subnetwork",
    "google_compute_router",
    "google_compute_router_nat",
    "google_service_account",
    "google_project_iam_member",
    "google_artifact_registry_repository",
    "google_artifact_registry_repository_iam_member",
    "google_container_cluster",
    "google_container_node_pool",
    // The manifests bucket Flux reads, and read grants on it (checked below).
    "google_storage_bucket",
    "google_storage_bucket_iam_member",
    // One managed folder per sqlite app in the backup bucket, and its one grant.
    "google_storage_managed_folder",
    "google_storage_managed_folder_iam_member",
    // The GitHub pool and provider, used by static apps (static.tf). The
    // parked per-app inbox repositories, request folders and their grants use the types above;
    // each is checked below.
    "google_iam_workload_identity_pool",
    "google_iam_workload_identity_pool_provider",
    // One secret per declared tier 1 secret and its one grant. Never a
    // google_secret_manager_secret_version: a value never passes through Terraform.
    "google_secret_manager_secret",
    "google_secret_manager_secret_iam_member",
  ]),
};

// Resources that hold data (or, for the cluster and registry, everything the apps run on).
// Deleting or replacing one needs the user, never the validator.
// A deleted workload identity pool keeps its ID for 30 days, so deleting one is not undone by
// re-creating it.
const PROTECTED_TYPES =
  /^(google_compute_(region_)?disk|google_storage_bucket(_object)?|google_storage_managed_folder|google_secret_manager_(regional_)?secret(_version)?|google_container_cluster|google_artifact_registry_repository|google_iam_workload_identity_pool|twingate_.+)$/;

const AUTHORITATIVE_IAM = /(_iam_policy|_iam_binding|^google_(org_policy_policy|project_organization_policy|folder_organization_policy|organization_policy))$/;

const INTERNAL_SCHEMES: ReadonlySet<unknown> = new Set(["INTERNAL", "INTERNAL_MANAGED", "INTERNAL_SELF_MANAGED"]);

const PUBLIC_MEMBERS = /\b(allUsers|allAuthenticatedUsers)\b/;
const BROAD_ROLES = /^roles\/(owner|editor|viewer|.*[Aa]dmin)$/;
// Bucket grants: only Flux's controllers in flux-system, as Kubernetes ServiceAccounts of this
// project's Workload Identity pool (no Google service account, no principalSet), read-only
// (FLUX_PRINCIPAL in installationRules).
const BUCKET_READ_ROLES: ReadonlySet<unknown> = new Set(["roles/storage.objectViewer", "roles/storage.bucketViewer"]);
// Backup folders. Each grant goes to one app's Kubernetes ServiceAccount `litestream`
// in the app's own namespace, on that app's folder `<app>/` only, in the backup bucket only.
const APP_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const SQLITE_FOLDER_ROLE = "roles/storage.objectUser";
// Bucket IAM resources read back from the API name the bucket as `b/<name>` (seen on the first
// main plan after The existing Flux grants are no-ops with bucket "b/offmenu-manifests-…"),
// while planned creates carry the plain name. Both mean the same bucket.
const bucketName = <T>(bucket: T): T | string => (typeof bucket === "string" ? bucket.replace(/^b\//, "") : bucket);
const appFolder = (name: unknown): string | null => {
  const app = typeof name === "string" && name.endsWith("/") ? name.slice(0, -1) : null;
  return app && app.length <= 20 && APP_NAME.test(app) ? app : null;
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Everything the rules below compare a plan with that comes from the installation: the project and
 * its number, the labels every resource must carry, the bucket names, the workload identity pool,
 * the manifest repository and its workflow references. Built from the loaded platform configuration.
 * validatePlan() takes it as its third argument; with today's configuration it
 * gives exactly the values this file used to hold as constants.
 */
export function installationRules(config: PlatformConfig) {
  const PROJECT = gcpGroup(config, "the plan validator").project;
  const PROJECT_NUMBER = gcpGroup(config, "the plan validator").projectNumber;
  const REQUIRED_LABELS: Readonly<Record<string, string>> = gcpGroup(config, "the plan validator").labels;
  const WORKLOAD_POOL = `${PROJECT}.svc.id.goog`;
  const project = escapeRegExp(PROJECT);
  const pool = escapeRegExp(WORKLOAD_POOL);
  const projectNumber = escapeRegExp(PROJECT_NUMBER);
  // A Kubernetes ServiceAccount of the project's workload pool, in a namespace and by name.
  const principal = (namespace: string, account: string) =>
    new RegExp(
      `^principal://iam\\.googleapis\\.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${pool}/subject/ns/${namespace}/sa/${account}$`,
    );
  const MANIFESTS_BUCKET = config.manifests.bucket;
  const STATIC_BUCKET = config.static.bucket;
  const DEPLOY_LOG_BUCKET = config.deployLog.bucket;
  const ACCESS_LOG_BUCKET = config.accessLog.bucket;
  const SQLITE_BACKUP_BUCKET = config.sqlite.backupBucket;
  const GITHUB_POOL_ID = config.github.workloadIdentityPool;
  const GITHUB_POOL = `projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${GITHUB_POOL_ID}`;
  const MANIFESTS_REPOSITORY_ID = config.manifests.repositoryId;
  // The previews pool, a pool of its own beside the GitHub pool.
  const PREVIEWS_POOL_ID = `${GITHUB_POOL_ID}-previews`;
  const PREVIEWS_POOL = `projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${PREVIEWS_POOL_ID}`;
  const workflowRef = (file: string) => `${config.manifests.repository}/.github/workflows/${file}@refs/heads/${config.manifests.branch}`;
  const MANIFESTS_PUBLISH_REF = workflowRef("manifest-publish.yml");
  const REAPER_REPORT_REF = workflowRef("reaper-report.yml");
  const manifestsRef = `assertion.ref == "refs/heads/${config.manifests.branch}"`;
  const tier1FilesSuffix = `-${PROJECT}`;
  return {
    PROJECT,
    PROJECT_NUMBER,
    REQUIRED_LABELS,
    OWNED_SERVICE_ACCOUNT: new RegExp(`^serviceAccount:offmenu-[a-z0-9-]+@${project}\\.iam\\.gserviceaccount\\.com$`),
    FLUX_PRINCIPAL: principal("flux-system", "[a-z0-9]([-a-z0-9]*[a-z0-9])?"),
    LITESTREAM_PRINCIPAL: principal("([a-z][a-z0-9]*(?:-[a-z0-9]+)*)", "litestream"),
    PLATFORM_READER_PRINCIPAL: principal("([a-z][a-z0-9]*(?:-[a-z0-9]+)*)", "platform-reader"),
    SECRETS_PRINCIPAL: principal("([a-z][a-z0-9]*(?:-[a-z0-9]+)*)", "secrets"),
    FETCHER_PRINCIPAL: principal("([a-z][a-z0-9]*(?:-[a-z0-9]+)*)", "fetcher"),
    SQLITE_BACKUP_BUCKET,
    MANIFESTS_BUCKET,
    STATIC_BUCKET,
    DEPLOY_LOG_BUCKET,
    ACCESS_LOG_BUCKET,
    ACCESS_LOG_COLLECTOR: `principal://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${WORKLOAD_POOL}/subject/ns/offmenu-access-log/sa/collector`,
    // The three platform reads (PLATFORM_READ_APPS), each exactly one grant.
    PLATFORM_READ_GRANTS: {
      apps: { bucket: MANIFESTS_BUCKET, folder: "portal/", role: "roles/storage.objectViewer" },
      deploys: { bucket: DEPLOY_LOG_BUCKET, folder: null, role: "roles/storage.legacyBucketReader" },
      visits: { bucket: ACCESS_LOG_BUCKET, folder: "state/", role: "roles/storage.objectViewer" },
      // The reaper's warning records; var.portal_reads_warnings must be true.
      warnings: { bucket: MANIFESTS_BUCKET, folder: "warnings/", role: "roles/storage.objectViewer" },
    } as Record<string, { bucket: string; folder: string | null; role: string }>,
    GITHUB_POOL_ID,
    githubMember: (repositoryId: string): string => `principalSet://iam.googleapis.com/${GITHUB_POOL}/attribute.repository_id/${repositoryId}`,
    GITHUB_POOL_MEMBERS: `principalSet://iam.googleapis.com/${GITHUB_POOL}/*`,
    /** The attribute condition github.tf must produce for these apps (a map or a list of IDs; sorted, distinct). */
    githubCondition(githubApps: Record<string, string> | string[]): string {
      const ids = [...new Set(Array.isArray(githubApps) ? githubApps : Object.values(githubApps))].sort();
      return [
        'assertion.event_name in ["push", "workflow_dispatch"]',
        `assertion.ref == "refs/heads/${config.github.deployBranch}"`,
        'assertion.runner_environment == "github-hosted"',
        `assertion.repository_id in ${JSON.stringify(ids)}`,
      ].join(" && ");
    },
    PREVIEWS_POOL_ID,
    previewMember: (repositoryId: string): string => `principalSet://iam.googleapis.com/${PREVIEWS_POOL}/attribute.preview_repository_id/${repositoryId}`,
    PREVIEWS_POOL_MEMBERS: `principalSet://iam.googleapis.com/${PREVIEWS_POOL}/*`,
    /** The attribute condition previews.tf must produce for these repositories (sorted, distinct). */
    previewsCondition(repositories: Record<string, string> | string[]): string {
      const ids = [...new Set(Array.isArray(repositories) ? repositories : Object.values(repositories))].sort();
      return [
        'assertion.event_name == "pull_request"',
        `assertion.base_ref == "${config.github.deployBranch}"`,
        'assertion.runner_environment == "github-hosted"',
        `assertion.repository_id in ${JSON.stringify(ids)}`,
        `assertion.job_workflow_ref == assertion.repository + "/.github/workflows/offmenu-preview.yml@refs/heads/${config.github.deployBranch}"`,
      ].join(" && ");
    },
    MANIFESTS_REPOSITORY_ID,
    MANIFESTS_PUBLISH_REF,
    MANIFESTS_CONDITION: [
      `assertion.repository_id == "${MANIFESTS_REPOSITORY_ID}"`,
      manifestsRef,
      `assertion.workflow_ref == "${MANIFESTS_PUBLISH_REF}"`,
      `assertion.job_workflow_ref == "${MANIFESTS_PUBLISH_REF}"`,
      'assertion.event_name in ["push", "workflow_run", "workflow_dispatch", "schedule"]',
      'assertion.runner_environment == "github-hosted"',
    ].join(" && "),
    MANIFESTS_PUBLISHER: `principalSet://iam.googleapis.com/${GITHUB_POOL}/attribute.publisher/offmenu-manifests`,
    REAPER_REPORT_REF,
    REAPER_CONDITION: [
      `assertion.repository_id == "${MANIFESTS_REPOSITORY_ID}"`,
      manifestsRef,
      `assertion.workflow_ref == "${REAPER_REPORT_REF}"`,
      `assertion.job_workflow_ref == "${REAPER_REPORT_REF}"`,
      'assertion.event_name in ["schedule", "workflow_dispatch"]',
      'assertion.runner_environment == "github-hosted"',
    ].join(" && "),
    REAPER_READER: `principalSet://iam.googleapis.com/${GITHUB_POOL}/attribute.reader/offmenu-reaper`,
    TIER1_SECRET_LOCATION: gcpGroup(config, "the plan validator").region,
    // The node pool's service account, and the registry repository it reads (iam.tf).
    NODE_SERVICE_ACCOUNT: gcpGroup(config, "the plan validator").nodeServiceAccount,
    NODE_MEMBER: `serviceAccount:${gcpGroup(config, "the plan validator").nodeServiceAccount}@${PROJECT}.iam.gserviceaccount.com`,
    REGISTRY_REPOSITORY: config.registry.slice(config.registry.lastIndexOf("/") + 1),
    /** The app of a bucket name offmenu-files-<app>-<project>, or null. */
    tier1FilesApp(bucket: unknown): string | null {
      const name = bucketName(bucket);
      if (typeof name !== "string" || !name.startsWith("offmenu-files-") || !name.endsWith(tier1FilesSuffix)) return null;
      const app = name.slice("offmenu-files-".length, -tier1FilesSuffix.length);
      return APP_NAME.test(app) && app.length <= 20 ? app : null;
    },
    tier1FilesMember: (app: string): string => `serviceAccount:offmenu-f-${app}@${PROJECT}.iam.gserviceaccount.com`,
  };
}
/** What the rules compare a plan with, for one installation (installationRules). */
export type InstallationRules = ReturnType<typeof installationRules>;

/** The installation the loader finds: today's, unless OFFMENU_CONFIG says otherwise. */
// A local configuration has no gcp group, so it is refused here, before any rule reads one.
const DEFAULT_RULES = installationRules(
  ((config) => {
    // Not requireCloudProfile: the rules are only computed here, and importing this file must work with the example.
    if (config.profile !== "cloud") throw new Error(cloudProfileRefusal("validate-plan", config.profile));
    return config;
  })(loadConfig()),
);
export const {
  REQUIRED_LABELS,
  SQLITE_BACKUP_BUCKET,
  MANIFESTS_BUCKET,
  STATIC_BUCKET,
  DEPLOY_LOG_BUCKET,
  ACCESS_LOG_BUCKET,
  ACCESS_LOG_COLLECTOR,
  PLATFORM_READ_GRANTS,
  GITHUB_POOL_ID,
  githubMember,
  GITHUB_POOL_MEMBERS,
  githubCondition,
  PREVIEWS_POOL_ID,
  previewMember,
  PREVIEWS_POOL_MEMBERS,
  previewsCondition,
  MANIFESTS_REPOSITORY_ID,
  MANIFESTS_PUBLISH_REF,
  MANIFESTS_CONDITION,
  MANIFESTS_PUBLISHER,
  REAPER_REPORT_REF,
  REAPER_CONDITION,
  REAPER_READER,
  TIER1_SECRET_LOCATION,
  tier1FilesApp,
  tier1FilesMember,
} = DEFAULT_RULES;

// The GitHub pool admits only the repositories in var.github_apps; each
// repository writes only its own app's inbox repository and request folder. Everything is
// rebuilt here from the plan's own variables and compared exactly.
export { GITHUB_PROVIDER_ID };
export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_MAPPING = {
  "google.subject": '"repository_id/" + assertion.repository_id + "/run/" + assertion.run_id',
  "attribute.repository_id": "assertion.repository_id",
};
const REPOSITORY_ID = /^[1-9][0-9]{0,19}$/;
// Publish on merge (manifest-publish.tf): a second provider in the same pool admits exactly one
// workflow file on main of the manifest repository, and maps only a constant attribute.publisher,
// so the publisher is one principalSet that no other token (of either provider) can be part of.
// It holds exactly two grants, both on managed folders of the manifests bucket: write on offmenu/
// (what Flux reads) and read on releases/. Rebuilt here from constants and compared exactly.
export const MANIFESTS_PROVIDER_ID = "manifests";
export const MANIFESTS_MAPPING = {
  "google.subject": GITHUB_MAPPING["google.subject"],
  "attribute.publisher": '"offmenu-manifests"',
};
// portal/ is the portal's app index, written by the publisher like offmenu/.
export const PUBLISH_FOLDERS = {
  "offmenu/": "roles/storage.objectUser",
  "releases/": "roles/storage.objectViewer",
  "sleep/": "roles/storage.objectViewer",
  "portal/": "roles/storage.objectUser",
  // Archive records; every publish reads them (an archived app loses its Deployment).
  "archive/": "roles/storage.objectViewer",
  // The preview step, which runs as the publisher, writes preview records and closed markers.
  "previews/": "roles/storage.objectUser",
  "preview-closed/": "roles/storage.objectUser",
  // The slot claims; the preview step creates and deletes them, every publish reads them.
  "preview-slots/": "roles/storage.objectUser",
};
// Folders of the manifests bucket that hold records no publisher reads (the reaper's
// warnings; the portal may be granted read later). A managed folder only, never a publisher grant.
export const RECORD_FOLDERS = ["warnings/"];
// The reaper's scheduled report, a third provider in the same pool that
// admits exactly one workflow file on main of the manifest repository on schedule or by hand, and
// maps only a constant attribute.reader. Its principalSet reads: state/ of the access log,
// releases/ and sleep/ of the manifests bucket (objectViewer), and lists the deploy log
// (legacyBucketReader: objects.list without objects.get). Nothing else, never a write.
export const REAPER_PROVIDER_ID = "reaper";
export const REAPER_MAPPING = {
  "google.subject": GITHUB_MAPPING["google.subject"],
  "attribute.reader": '"offmenu-reaper"',
};
export const REAPER_FOLDER_ROLE = "roles/storage.objectViewer";
export const REAPER_MANIFESTS_FOLDERS = ["releases/", "sleep/", "archive/", "warnings/", "previews/", "preview-slots/"];
export const REAPER_ACCESS_LOG_FOLDERS = ["state/"];
export const REAPER_DEPLOY_LOG_ROLE = "roles/storage.legacyBucketReader";
// Declared platform access. Each grant goes to one app's Kubernetes
// ServiceAccount `platform-reader`, only for an app in PLATFORM_READ_APPS (the manifest schema
// allows the declaration for the portal only) and only for a read that var.platform_readers lists
// for it. Exactly four shapes, all read-only: apps = objectViewer on portal/ of the manifests
// bucket (the index); deploys = legacyBucketReader on the deploy log (list only, never a record's
// content); visits = objectViewer on state/ of the access log (the summary, never records/).
// warnings = objectViewer on warnings/ of the manifests bucket (the reaper's
// records), for the portal only, switched on by var.portal_reads_warnings instead of a manifest read.
export const PLATFORM_READ_APPS = ["portal"];
// Tier 1 secrets. A secret is `offmenu-<app>-<NAME>` for a pair var.tier1_secret_ids
// lists, in one region, protected from deletion, with no expiry (a TTL would delete the value) and
// no rotation topic. Its one grant: secretAccessor for exactly ns/<app>/sa/secrets, only for a
// name var.tier1_secrets declares for that app, unconditional.
export const TIER1_SECRET_ROLE = "roles/secretmanager.secretAccessor";
/** "offmenu-<app>-<NAME>", or its full name read back from the API, as { app, name }; or null. */
export function tier1SecretOf(secretId: unknown): { app: string; name: string } | null {
  const id = typeof secretId === "string" ? secretId.replace(/^projects\/[^/]+\/secrets\//, "") : "";
  const match = /^offmenu-([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-([A-Z][A-Z0-9_]{0,63})$/.exec(id);
  return match && match[1].length <= 20 ? { app: match[1], name: match[2] } : null;
}
// The previews pool admits exactly one provider, `previews`, mapping exactly
// google.subject and attribute.preview_repository_id. Its members hold one grant each and nothing else: create on
// preview-requests/<app>/ of the manifests bucket for the repository var.preview_repositories names for that app.
// The publisher writes the slot folders <app>-pv<k>/ of var.preview_static_slots in the static bucket, the request
// folders and, create only, each preview parent's deploy log folder.
export const PREVIEWS_PROVIDER_ID = "previews";
export const PREVIEWS_MAPPING = {
  "google.subject": '"repository_id/" + assertion.repository_id + "/run/" + assertion.run_id',
  "attribute.preview_repository_id": "assertion.repository_id",
};
const PREVIEW_REQUEST_ROLE = "roles/storage.objectCreator";
const PREVIEW_PUBLISHER_ROLE = "roles/storage.objectUser";
const PREVIEW_LOG_ROLE = "roles/storage.objectCreator";
/** The app of a request folder preview-requests/<app>/ (a parent name of at most 16 characters), or null. */
const requestFolderApp = (name: unknown): string | null => {
  const match = typeof name === "string" ? /^preview-requests\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/$/.exec(name) : null;
  return match && match[1].length <= 16 ? match[1] : null;
};
/** var.preview_static_slots from the plan, checked: a list of slot folders, or [] with a violation. */
function previewSlots(plan: Plan, fail: Fail): string[] {
  const value = plan.variables?.preview_static_slots?.value;
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string" && /^[a-z][a-z0-9]*(-[a-z0-9]+)*-pv[1-5]$/.test(s) && s.length <= 20)) {
    fail("var.preview_static_slots", "is not a list of slot folders <app>-pv<1-5>");
    return [];
  }
  return value as string[];
}
/** The parents whose slots var.preview_static_slots lists: each may have a request folder. */
const previewParents = (slots: string[]): Set<string> => new Set(slots.map((s) => s.replace(/-pv[1-5]$/, "")));

const CI_FOLDER_ROLE = "roles/storage.objectCreator";
const INBOX_ROLE = "roles/artifactregistry.writer";
const BASE_REPOSITORY = "offmenu-base";
const BASE_ROLE = "roles/artifactregistry.reader";
const ciFolder = (name: unknown): string | null => {
  const match = typeof name === "string" ? /^ci\/(.+)\/$/.exec(name) : null;
  return match ? appFolder(`${match[1]}/`) : null;
};
const inboxApp = (repository: unknown): string | null => {
  // Read back from the API the repository may be its full name.
  const id = typeof repository === "string" ? repository.replace(/^projects\/[^/]+\/locations\/[^/]+\/repositories\//, "") : null;
  const match = id ? /^offmenu-ci-(.+)$/.exec(id) : null;
  return match && appFolder(`${match[1]}/`) ? match[1] : null;
};
const repositoryId = (repository: unknown): unknown =>
  typeof repository === "string" ? repository.replace(/^projects\/[^/]+\/locations\/[^/]+\/repositories\//, "") : repository;

/** var.github_apps (or another such map) from the plan, checked: { app: "<id>" }, or null with a violation. */
function githubApps(plan: Plan, fail: Fail, variable = "github_apps"): Record<string, string> | null {
  const value = plan.variables?.[variable]?.value;
  if (value === undefined) return {};
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Object.entries(value).every(([app, id]) => appFolder(`${app}/`) && typeof id === "string" && REPOSITORY_ID.test(id))
  ) {
    fail(`var.${variable}`, "is not a map of app names to numeric repository IDs");
    return null;
  }
  return value as Record<string, string>;
}

// The static bucket. Each folder `<app>/` has at most two grants: read
// for the app's own Kubernetes ServiceAccount `fetcher`, and write for exactly the repository
// var.static_github_apps names for that app.
const STATIC_READ_ROLE = "roles/storage.objectViewer";
const STATIC_WRITE_ROLE = "roles/storage.objectUser";

// The deploy log bucket. The one bucket of main that has a retention
// policy instead of versioning (versioning would let an overwrite push a retained record aside).
// The policy must stay unlocked: locking is irreversible and needs the user, so a locked policy is
// refused here like any other unapproved change. Each folder `<app>/` has at most one grant:
// create-only for exactly the repository var.static_github_apps names for that app.
const DEPLOY_LOG_WRITE_ROLE = "roles/storage.objectCreator";
export const MIN_LOG_RETENTION_SECONDS = 30 * 86400;

// The access log bucket. Personal data (who opened which app, when), so
// the raw records must be deleted by age: a Delete rule on records/ between ACCESS_LOG_MIN_DAYS (the
// idle rule needs 60 days of history) and ACCESS_LOG_MAX_DAYS, and noncurrent versions deleted
// within a week, or versioning would keep every deleted record. Exactly two folders, each with at
// most one grant, both for the collector's own Kubernetes ServiceAccount: create-only on records/
// (it cannot erase history), read-write on state/ (the summary it overwrites). Readers (the reaper,
// the portal) are new rules here when they are added.
export const ACCESS_LOG_FOLDERS = { "records/": "roles/storage.objectCreator", "state/": "roles/storage.objectUser" };
export const ACCESS_LOG_MIN_DAYS = 60;
export const ACCESS_LOG_MAX_DAYS = 120;
const MAX_NONCURRENT_DAYS = 7;

function checkAccessLogLifecycle(after: ResourceValues, address: string, fail: Fail): void {
  const rules = after.lifecycle_rule ?? [];
  const deletes = rules.filter((r) => r.action?.[0]?.type === "Delete").map((r): LifecycleCondition => r.condition?.[0] ?? {});
  // A plain age rule on records/ and nothing else in its condition that could narrow it. Read back
  // from the API, unset size conditions are 0 (seen on the first main plan after the apply).
  const narrowing = (c: LifecycleCondition) =>
    (c.num_newer_versions ?? 0) !== 0 ||
    (c.days_since_noncurrent_time ?? 0) !== 0 ||
    (c.days_since_custom_time ?? 0) !== 0 ||
    (c.noncurrent_time_before ?? "") !== "" ||
    (c.custom_time_before ?? "") !== "" ||
    (c.created_before ?? "") !== "" ||
    (c.matches_storage_class ?? []).length ||
    (c.matches_suffix ?? []).length ||
    (c.size_above_bytes ?? 0) !== 0 ||
    (c.size_below_bytes ?? 0) !== 0 ||
    !["", "ANY", "LIVE", undefined].includes(c.with_state);
  const records = deletes.filter((c) => JSON.stringify(c.matches_prefix ?? []) === JSON.stringify(["records/"]) && !narrowing(c));
  if (!records.some((c) => Number(c.age) >= ACCESS_LOG_MIN_DAYS && Number(c.age) <= ACCESS_LOG_MAX_DAYS)) {
    fail(address, `the access log bucket needs a lifecycle rule deleting records/ after ${ACCESS_LOG_MIN_DAYS} to ${ACCESS_LOG_MAX_DAYS} days`);
  }
  const noncurrent = deletes.filter(
    (c) =>
      Number(c.days_since_noncurrent_time) >= 1 &&
      Number(c.days_since_noncurrent_time) <= MAX_NONCURRENT_DAYS &&
      !(c.matches_prefix ?? []).length &&
      (c.with_state === "ARCHIVED" || c.with_state === "ANY"),
  );
  if (!noncurrent.length) fail(address, `the access log bucket needs a rule deleting every noncurrent version within ${MAX_NONCURRENT_DAYS} days`);
}

// The manifests bucket deletes by lifecycle only what the preview step leaves behind
// (preview requests after 15 days, closed markers after 31) and old noncurrent versions. A Delete rule that could reach a
// live object of offmenu/, releases/, previews/ or any other prefix would remove what Flux applies or what a publish
// reads, so it is refused.
export const MANIFESTS_LIFECYCLE_PREFIXES = ["preview-requests/", "preview-closed/"];
function checkManifestsLifecycle(after: ResourceValues, address: string, fail: Fail): void {
  for (const rule of after.lifecycle_rule ?? []) {
    if (rule.action?.[0]?.type !== "Delete") continue;
    const c: LifecycleCondition = rule.condition?.[0] ?? {};
    const prefixes = c.matches_prefix ?? [];
    if (prefixes.length) {
      const other = prefixes.filter((p) => !MANIFESTS_LIFECYCLE_PREFIXES.includes(p));
      if (other.length)
        fail(
          address,
          `a Delete lifecycle rule on the manifests bucket for ${other.join(", ")}: only ${MANIFESTS_LIFECYCLE_PREFIXES.join(" and ")} may be deleted by age`,
        );
      continue;
    }
    const noncurrentOnly =
      c.with_state === "ARCHIVED" && ((c.num_newer_versions ?? 0) > 0 || Number(c.days_since_noncurrent_time ?? 0) > 0) && !Number(c.age ?? 0);
    if (!noncurrentOnly)
      fail(address, "a Delete lifecycle rule on the manifests bucket with no prefix may delete noncurrent versions only (with_state ARCHIVED, no age)");
  }
}

// The two documented exceptions to "nothing external". Both are narrow and checked exactly.
export const ALLOWANCES = {
  // Cloud NAT gives the private nodes egress. With AUTO_ONLY Google allocates the NAT addresses
  // itself; they accept no inbound connections and no google_compute_address is created.
  cloudNat: (type: string, after: ResourceValues): boolean =>
    type === "google_compute_router_nat" && after.nat_ip_allocate_option === "AUTO_ONLY" && !(after.nat_ips ?? []).length,
  // The cluster's DNS-based control-plane endpoint may take external traffic. Google IAM gates
  // it. Only allow_external_traffic is excused; the public IP
  // endpoint must still be off.
  clusterDnsEndpoint: (type: string, after: ResourceValues): boolean =>
    type === "google_container_cluster" && after.control_plane_endpoints_config?.[0]?.dns_endpoint_config?.[0]?.allow_external_traffic === true,
};

const NAME_FIELDS = ["repository_id", "account_id", "name", "name_prefix"];
const MAX_NODES = 1;
const MACHINE_TYPE = "e2-standard-4";

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    value.forEach((item) => strings(item, out));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((item) => strings(item, out));
  }
  return out;
}

function missingLabels(labels: Record<string, string> | null | undefined, required: Readonly<Record<string, string>>): string[] {
  return Object.entries(required)
    .filter(([key, value]) => labels?.[key] !== value)
    .map(([key]) => key);
}

function isIngressAllow(after: ResourceValues): boolean {
  return (after.direction ?? "INGRESS") === "INGRESS" && ((after.allow ?? []).length > 0 || after.action === "allow");
}

function checkProviderProject(plan: Plan, fail: Fail, rules: InstallationRules): void {
  const variable = plan.variables?.project?.value;
  if (variable !== undefined && variable !== rules.PROJECT) {
    fail("var.project", `project variable is ${variable}, not ${rules.PROJECT}`);
  }
  for (const [key, provider] of Object.entries(plan.configuration?.provider_config ?? {})) {
    if (!key.startsWith("google")) {
      continue;
    }
    const project = provider.expressions?.project;
    const ok = project?.constant_value === rules.PROJECT || (project?.references?.includes("var.project") && variable === rules.PROJECT);
    if (!ok) {
      fail(`provider.${key}`, `provider project is not pinned to ${rules.PROJECT}`);
    }
  }
}

/**
 * A grant to an app's platform-reader identity. Returns true when `after` is one (and
 * records every violation), false when the member is not a platform reader.
 */
function checkPlatformReader(type: string, after: ResourceValues, address: string, plan: Plan, fail: Fail, rules: InstallationRules): boolean {
  const app = rules.PLATFORM_READER_PRINCIPAL.exec(after.member ?? "")?.[1];
  if (!app) return false;
  const declared = plan.variables?.platform_readers?.value;
  const reads =
    declared && typeof declared === "object" && !Array.isArray(declared) && Array.isArray((declared as Record<string, unknown>)[app])
      ? (declared as Record<string, unknown[]>)[app]
      : [];
  const folder = type === "google_storage_managed_folder_iam_member" ? after.managed_folder : null;
  const match = Object.entries(rules.PLATFORM_READ_GRANTS).find(
    ([, g]) => g.bucket === bucketName(after.bucket) && g.folder === folder && g.role === after.role,
  );
  if (!PLATFORM_READ_APPS.includes(app))
    fail(address, `platform read grant for namespace ${app}: only ${PLATFORM_READ_APPS.join(", ")} may read platform data`);
  if (!match) {
    fail(
      address,
      `platform read grant (${after.role} on ${bucketName(after.bucket)}${folder ? `/${folder}` : ""}) is not one of: ` +
        Object.entries(rules.PLATFORM_READ_GRANTS)
          .map(([r, g]) => `${r} = ${g.role} on ${g.bucket}${g.folder ? `/${g.folder}` : ""}`)
          .join("; "),
    );
  } else if (match[0] === "warnings") {
    // Not a manifest read; the switch is var.portal_reads_warnings (platform-warnings.tf).
    if (plan.variables?.portal_reads_warnings?.value !== true)
      fail(address, `platform read grant "warnings" for ${app} is not switched on by var.portal_reads_warnings`);
  } else if (!reads.includes(match[0])) {
    fail(address, `platform read grant "${match[0]}" for ${app} is not in var.platform_readers`);
  }
  if (after.condition?.length) fail(address, "platform read grant has a condition");
  return true;
}

function checkResource(change: LiveResourceChange, plan: Plan, fail: Fail, used: Set<string>, scope: string, rules: InstallationRules): void {
  // oxlint-disable no-shadow -- the names below are the installation's values; the module-level exports of the same names are today's
  const {
    PROJECT,
    REQUIRED_LABELS,
    OWNED_SERVICE_ACCOUNT,
    FLUX_PRINCIPAL,
    LITESTREAM_PRINCIPAL,
    SECRETS_PRINCIPAL,
    FETCHER_PRINCIPAL,
    SQLITE_BACKUP_BUCKET,
    MANIFESTS_BUCKET,
    STATIC_BUCKET,
    DEPLOY_LOG_BUCKET,
    ACCESS_LOG_BUCKET,
    ACCESS_LOG_COLLECTOR,
    GITHUB_POOL_ID,
    githubMember,
    GITHUB_POOL_MEMBERS,
    githubCondition,
    PREVIEWS_POOL_ID,
    previewMember,
    previewsCondition,
    MANIFESTS_CONDITION,
    MANIFESTS_PUBLISHER,
    REAPER_CONDITION,
    REAPER_READER,
    TIER1_SECRET_LOCATION,
    NODE_SERVICE_ACCOUNT,
    NODE_MEMBER,
    REGISTRY_REPOSITORY,
    tier1FilesApp,
    tier1FilesMember,
  } = rules;
  // oxlint-enable no-shadow
  const { type, address } = change;
  const { after, after_unknown: unknown = {} } = change.change;

  // Project.
  if (after.project !== undefined && after.project !== null) {
    if (after.project !== PROJECT && after.project !== `projects/${PROJECT}`) {
      fail(address, `outside project ${PROJECT} (${after.project})`);
    }
  } else if (unknown.project !== true && "project" in after) {
    fail(address, "project is unset");
  }
  for (const value of strings(after)) {
    const match = value.match(/projects\/([a-z][a-z0-9-]+)\//);
    if (match && match[1] !== PROJECT && !/^\d+$/.test(match[1])) {
      fail(address, `references another project (${match[1]})`);
    }
  }

  // Names.
  // For a Workload Identity pool and its provider, `name` is the full resource path once they
  // exist ("projects/<number>/..."), so the project's own prefix is checked on the pool ID.
  const nameField = type.startsWith("google_iam_workload_identity_pool")
    ? "workload_identity_pool_id"
    : type === "google_secret_manager_secret"
      ? "secret_id"
      : NAME_FIELDS.find((field) => typeof after[field] === "string");
  // A managed folder is named after its app (checked below), inside a offmenu bucket.
  if (nameField && type !== "google_storage_managed_folder" && !String(after[nameField] ?? "").startsWith("offmenu")) {
    fail(address, `${nameField} "${after[nameField]}" does not start with offmenu`);
  }

  // Labels. A resource is labelable when the provider tracks terraform_labels for it.
  if ("terraform_labels" in after || unknown.terraform_labels !== undefined) {
    if (unknown.terraform_labels === true) {
      fail(address, "labels are unknown at plan time");
    } else {
      const missing = missingLabels(after.terraform_labels, REQUIRED_LABELS);
      if (missing.length) {
        fail(address, `missing labels: ${missing.join(", ")}`);
      }
    }
  }
  // GKE node VMs and disks take their labels from node_config.resource_labels, which the
  // provider's default_labels do not reach.
  for (const node of after.node_config ?? []) {
    const missing = missingLabels(node.resource_labels, REQUIRED_LABELS);
    if (missing.length) {
      fail(address, `node_config.resource_labels missing: ${missing.join(", ")}`);
    }
  }

  // Public IAM members, anywhere in the resource (members, policy_data, conditions).
  if (strings(after).some((value) => PUBLIC_MEMBERS.test(value))) {
    fail(address, "grants access to allUsers or allAuthenticatedUsers");
  }
  if (AUTHORITATIVE_IAM.test(type)) {
    fail(address, "authoritative IAM or org policy resource");
  }
  if (type === "google_project_iam_member") {
    if (!OWNED_SERVICE_ACCOUNT.test(after.member ?? "")) {
      fail(address, "project IAM grant is not for a offmenu service account");
    }
    if (BROAD_ROLES.test(after.role ?? "") || after.condition?.length) {
      fail(address, `project role ${after.role} is too broad or conditional`);
    }
    // An app's bucket identity (offmenu-f-<app>) holds its one bucket grant, nothing else.
    if (/^serviceAccount:offmenu-f-/.test(after.member ?? "")) fail(address, "an app bucket identity (offmenu-f-<app>) holds no project role");
  }

  // External IPs.
  if ((type === "google_compute_address" && after.address_type !== "INTERNAL") || type === "google_compute_global_address") {
    fail(address, "external or global IP address");
  }
  if (/^google_compute_(instance|instance_template|region_instance_template|instance_from_template)$/.test(type)) {
    for (const nic of after.network_interface ?? []) {
      if (nic.access_config?.length || nic.ipv6_access_config?.length) {
        fail(address, "instance has an external IP (access_config)");
      }
    }
  }
  if (type === "google_compute_router_nat") {
    if (ALLOWANCES.cloudNat(type, after)) {
      used.add("cloud NAT AUTO_ONLY: " + address);
    } else {
      fail(address, "Cloud NAT must use AUTO_ONLY with no reserved addresses");
    }
  }
  if (type === "google_container_cluster") {
    const pcc = after.private_cluster_config?.[0];
    const ipEndpoints = after.control_plane_endpoints_config?.[0]?.ip_endpoints_config?.[0];
    if (after.enable_autopilot === true) {
      fail(address, "cluster must be Standard, not Autopilot");
    }
    if (pcc?.enable_private_nodes !== true) {
      fail(address, "cluster nodes are not private");
    }
    if (pcc?.enable_private_endpoint !== true && ipEndpoints?.enabled !== false) {
      fail(address, "control plane public IP endpoint is enabled");
    }
    if (after.master_authorized_networks_config?.[0]?.gcp_public_cidrs_access_enabled === true) {
      fail(address, "control plane open to Google Cloud public IP ranges");
    }
    if (ALLOWANCES.clusterDnsEndpoint(type, after)) {
      used.add("cluster DNS endpoint (IAM-gated): " + address);
    }
  }
  if (type === "google_container_node_pool" && after.network_config?.[0]?.enable_private_nodes === false) {
    fail(address, "node pool overrides private nodes");
  }

  // External load balancers.
  if (/^google_compute_(global_)?forwarding_rule$/.test(type) && !INTERNAL_SCHEMES.has(after.load_balancing_scheme)) {
    fail(address, "external forwarding rule / load balancer");
  }
  if (/^google_compute_(region_)?backend_service$/.test(type) && !INTERNAL_SCHEMES.has(after.load_balancing_scheme)) {
    fail(address, "external backend service");
  }
  if (type === "google_compute_target_pool") {
    fail(address, "target pools are external network load balancers");
  }

  // Firewall: none of our own ingress allows.
  if (/^google_compute_(firewall|firewall_policy_rule|network_firewall_policy_rule|region_network_firewall_policy_rule)$/.test(type) && isIngressAllow(after)) {
    fail(address, "ingress allow firewall rule");
  }

  // Buckets.
  if (type === "google_storage_bucket") {
    if (after.public_access_prevention !== "enforced" || after.uniform_bucket_level_access !== true) {
      fail(address, "bucket is not private (public access prevention + uniform access)");
    }
    if (after.force_destroy !== false) {
      fail(address, "bucket allows force_destroy");
    }
    // Terraform must never delete a bucket. Required in main; checked wherever it is set.
    if ((scope === "main" || "deletion_policy" in after) && after.deletion_policy !== "PREVENT") {
      fail(address, "bucket deletion_policy is not PREVENT");
    }
    if (scope === "main" && bucketName(after.name) === DEPLOY_LOG_BUCKET) {
      const retention = after.retention_policy ?? [];
      if (after.versioning?.[0]?.enabled === true) fail(address, "the deploy log bucket must not be versioned (an overwrite would succeed)");
      if (retention.length !== 1 || !(Number(retention[0].retention_period) >= MIN_LOG_RETENTION_SECONDS)) {
        fail(address, `the deploy log bucket needs a retention policy of at least ${MIN_LOG_RETENTION_SECONDS} s`);
      } else if (retention[0].is_locked !== false) {
        fail(address, "the deploy log retention policy is locked (irreversible): needs the user's approval, not the validator's");
      }
    } else if (scope === "main" && after.versioning?.[0]?.enabled !== true) {
      fail(address, "bucket has no object versioning");
    }
    if (bucketName(after.name) === ACCESS_LOG_BUCKET) checkAccessLogLifecycle(after, address, fail);
    if (bucketName(after.name) === MANIFESTS_BUCKET) checkManifestsLifecycle(after, address, fail);
  }
  // A member of the previews pool holds exactly one shape of grant (previewRequestGrant below); any
  // other IAM resource naming that pool, its whole-pool member included, is refused.
  const previewsPoolPath = `/workloadIdentityPools/${PREVIEWS_POOL_ID}/`;
  const previewRequestGrant = type === "google_storage_managed_folder_iam_member" && String(after.member ?? "").includes(previewsPoolPath);
  if (/_iam_member$/.test(type) && !previewRequestGrant && strings(after).some((v) => v.includes(previewsPoolPath))) {
    fail(address, `a grant to the previews pool ${PREVIEWS_POOL_ID} other than create on its own request folder`);
  }
  const platformReader =
    !previewRequestGrant && /^google_storage_(bucket|managed_folder)_iam_member$/.test(type) && checkPlatformReader(type, after, address, plan, fail, rules);
  if (platformReader) {
    // Checked whole by checkPlatformReader.
  } else if (type === "google_storage_bucket_iam_member" && after.member === REAPER_READER) {
    // List-only on the deploy log, nothing else, for exactly the reaper.
    if (bucketName(after.bucket) !== DEPLOY_LOG_BUCKET) fail(address, `the reaper's bucket grant is on ${after.bucket}, not ${DEPLOY_LOG_BUCKET}`);
    if (after.role !== REAPER_DEPLOY_LOG_ROLE) fail(address, `the reaper's deploy log role ${after.role} is not ${REAPER_DEPLOY_LOG_ROLE} (list only)`);
    if (after.condition?.length) fail(address, "bucket grant has a condition");
  } else if (type === "google_storage_bucket_iam_member" && tier1FilesApp(after.bucket)) {
    // An app's own bucket, object read and write for exactly its own HMAC
    // identity offmenu-f-<app>, and only for an app var.tier1_buckets declares.
    const app = tier1FilesApp(after.bucket)!;
    const declared = plan.variables?.tier1_buckets?.value;
    if (after.member !== tier1FilesMember(app)) fail(address, `bucket grant on ${app}'s bucket is not for exactly ${tier1FilesMember(app)}`);
    if (after.role !== TIER1_FILES_ROLE) fail(address, `bucket role ${after.role} on ${app}'s bucket is not ${TIER1_FILES_ROLE}`);
    if (!Array.isArray(declared) || !declared.includes(app)) fail(address, `bucket grant for ${app}, which var.tier1_buckets does not declare`);
    if (after.condition?.length) fail(address, "bucket grant has a condition");
  } else if (type === "google_storage_bucket_iam_member") {
    if (!FLUX_PRINCIPAL.test(after.member ?? "")) {
      fail(address, "bucket grant is not for a flux-system Kubernetes ServiceAccount of this project's workload pool");
    }
    if (!BUCKET_READ_ROLES.has(after.role)) {
      fail(address, `bucket role ${after.role} is not read-only (objectViewer or bucketViewer)`);
    }
    if (typeof after.bucket !== "string" || !bucketName(after.bucket).startsWith("offmenu-")) {
      fail(address, `bucket grant on ${after.bucket ?? "an unknown bucket"}, not a offmenu bucket`);
    }
    if (after.condition?.length) {
      fail(address, "bucket grant has a condition");
    }
  }
  // Managed folders named ci/… are the request folders (manifests bucket); all others are
  // the backup folders (backup bucket).
  const isCi = (name: unknown) => typeof name === "string" && name.startsWith("ci/");
  const inStatic = (bucket: unknown) => bucketName(bucket) === STATIC_BUCKET;
  const inLog = (bucket: unknown) => bucketName(bucket) === DEPLOY_LOG_BUCKET;
  const inAccessLog = (bucket: unknown) => bucketName(bucket) === ACCESS_LOG_BUCKET;
  const inManifests = (bucket: unknown) => bucketName(bucket) === MANIFESTS_BUCKET;
  if (type === "google_storage_managed_folder" && inAccessLog(after.bucket)) {
    if (!Object.hasOwn(ACCESS_LOG_FOLDERS, after.name as PropertyKey))
      fail(address, `access log folder ${JSON.stringify(after.name)} is not records/ or state/`);
    if (after.force_destroy === true) fail(address, "managed folder allows force_destroy");
  } else if (type === "google_storage_managed_folder" && (inStatic(after.bucket) || inLog(after.bucket))) {
    if (!appFolder(after.name)) fail(address, `managed folder ${JSON.stringify(after.name)} is not <app name>/`);
    if (after.force_destroy === true) fail(address, "managed folder allows force_destroy");
  } else if (type === "google_storage_managed_folder" && inManifests(after.bucket) && requestFolderApp(after.name)) {
    // One request folder per preview parent.
    if (!previewParents(previewSlots(plan, fail)).has(requestFolderApp(after.name)!))
      fail(address, `request folder ${JSON.stringify(after.name)} for an app with no slot in var.preview_static_slots`);
    if (after.force_destroy === true) fail(address, "managed folder allows force_destroy");
  } else if (type === "google_storage_managed_folder" && inManifests(after.bucket) && !isCi(after.name)) {
    if (!Object.hasOwn(PUBLISH_FOLDERS, after.name as PropertyKey) && !RECORD_FOLDERS.includes(after.name as string)) {
      fail(
        address,
        `manifests bucket folder ${JSON.stringify(after.name)} is not offmenu/, releases/, sleep/, archive/, warnings/, portal/, previews/, preview-closed/, preview-requests/<app name>/ or ci/<app name>/ (nor preview-slots/)`,
      );
    }
    if (after.force_destroy === true) fail(address, "managed folder allows force_destroy");
  } else if (type === "google_storage_managed_folder" && isCi(after.name)) {
    if (bucketName(after.bucket) !== MANIFESTS_BUCKET) fail(address, `CI folder in ${after.bucket ?? "an unknown bucket"}, not ${MANIFESTS_BUCKET}`);
    if (!ciFolder(after.name)) fail(address, `managed folder ${JSON.stringify(after.name)} is not ci/<app name>/`);
    if (after.force_destroy === true) fail(address, "managed folder allows force_destroy");
  } else if (type === "google_storage_managed_folder") {
    if (bucketName(after.bucket) !== SQLITE_BACKUP_BUCKET) {
      fail(address, `managed folder in ${after.bucket ?? "an unknown bucket"}, not ${SQLITE_BACKUP_BUCKET}`);
    }
    if (!appFolder(after.name)) fail(address, `managed folder ${JSON.stringify(after.name)} is not <app name>/`);
    if (after.force_destroy === true) fail(address, "managed folder allows force_destroy");
  }
  if (platformReader) {
    // Checked above.
  } else if (type === "google_storage_managed_folder_iam_member" && inAccessLog(after.bucket) && after.member === REAPER_READER) {
    // The reaper reads the summary, never the visit records.
    if (!REAPER_ACCESS_LOG_FOLDERS.includes(after.managed_folder as string))
      fail(address, `the reaper's access log grant is on ${JSON.stringify(after.managed_folder)}, not state/`);
    if (after.role !== REAPER_FOLDER_ROLE) fail(address, `the reaper's access log role ${after.role} is not ${REAPER_FOLDER_ROLE}`);
    if (after.condition?.length) fail(address, "access log grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && inAccessLog(after.bucket)) {
    // Only the collector, create-only on records/, read-write on state/.
    if (after.member !== ACCESS_LOG_COLLECTOR) fail(address, `access log grant is not for exactly the collector (${ACCESS_LOG_COLLECTOR})`);
    if (!Object.hasOwn(ACCESS_LOG_FOLDERS, after.managed_folder as PropertyKey)) {
      fail(address, `access log grant on ${JSON.stringify(after.managed_folder)}, not records/ or state/`);
    } else if (after.role !== ACCESS_LOG_FOLDERS[after.managed_folder as keyof typeof ACCESS_LOG_FOLDERS]) {
      fail(
        address,
        `access log role ${after.role} on ${after.managed_folder} is not ${ACCESS_LOG_FOLDERS[after.managed_folder as keyof typeof ACCESS_LOG_FOLDERS]}`,
      );
    }
    if (after.condition?.length) fail(address, "access log grant has a condition");
  } else if (previewRequestGrant) {
    // Create on its own parent's request folder, for exactly the repository var.preview_repositories names.
    const app = requestFolderApp(after.managed_folder);
    const apps = githubApps(plan, fail, "preview_repositories") ?? {};
    if (!inManifests(after.bucket)) fail(address, `previews pool grant on ${after.bucket ?? "an unknown bucket"}, not ${MANIFESTS_BUCKET}`);
    if (!app) fail(address, `previews pool grant on ${JSON.stringify(after.managed_folder)}, not preview-requests/<app name>/`);
    else if (!Object.hasOwn(apps, app)) fail(address, `previews pool grant for ${app}, which is not in var.preview_repositories`);
    else if (after.member !== previewMember(apps[app]))
      fail(address, `previews pool grant on preview-requests/${app}/ is not for exactly ${app}'s repository (${previewMember(apps[app])})`);
    if (after.role !== PREVIEW_REQUEST_ROLE) fail(address, `previews pool role ${after.role} is not ${PREVIEW_REQUEST_ROLE} (create only)`);
    if (after.condition?.length) fail(address, "previews pool grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && inStatic(after.bucket) && after.member === MANIFESTS_PUBLISHER) {
    // The preview step writes slot folders only.
    if (!previewSlots(plan, fail).includes(appFolder(after.managed_folder) ?? ""))
      fail(address, `the publisher's static folder grant is on ${JSON.stringify(after.managed_folder)}, not a slot folder of var.preview_static_slots`);
    if (after.role !== PREVIEW_PUBLISHER_ROLE) fail(address, `the publisher's slot folder role ${after.role} is not ${PREVIEW_PUBLISHER_ROLE}`);
    if (after.condition?.length) fail(address, "slot folder grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && inLog(after.bucket) && after.member === MANIFESTS_PUBLISHER) {
    // Create only, on the folder of a parent in var.preview_repositories.
    const app = appFolder(after.managed_folder);
    const apps = githubApps(plan, fail, "preview_repositories") ?? {};
    if (!app || !Object.hasOwn(apps, app))
      fail(address, `the publisher's deploy log grant is on ${JSON.stringify(after.managed_folder)}, not the folder of an app in var.preview_repositories`);
    if (after.role !== PREVIEW_LOG_ROLE) fail(address, `the publisher's deploy log role ${after.role} is not ${PREVIEW_LOG_ROLE} (create only)`);
    if (after.condition?.length) fail(address, "deploy log grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && inManifests(after.bucket) && requestFolderApp(after.managed_folder)) {
    // The preview step reads, lists and deletes requests.
    if (after.member !== MANIFESTS_PUBLISHER)
      fail(address, `request folder grant is not for exactly the manifest publisher (${MANIFESTS_PUBLISHER}) or its repository`);
    if (!previewParents(previewSlots(plan, fail)).has(requestFolderApp(after.managed_folder)!))
      fail(address, `request folder grant on ${JSON.stringify(after.managed_folder)}, an app with no slot in var.preview_static_slots`);
    if (after.role !== PREVIEW_PUBLISHER_ROLE) fail(address, `the publisher's request folder role ${after.role} is not ${PREVIEW_PUBLISHER_ROLE}`);
    if (after.condition?.length) fail(address, "request folder grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && inStatic(after.bucket)) {
    const app = appFolder(after.managed_folder);
    const reader = FETCHER_PRINCIPAL.exec(after.member ?? "")?.[1];
    if (!app) {
      fail(address, `static folder grant on ${JSON.stringify(after.managed_folder)}, not <app name>/`);
    } else if (reader) {
      if (reader !== app) fail(address, `static folder grant for namespace ${reader} is on folder ${app}/, not ${reader}/`);
      if (after.role !== STATIC_READ_ROLE) fail(address, `static folder read role ${after.role} is not ${STATIC_READ_ROLE}`);
    } else {
      const apps = githubApps(plan, fail, "static_github_apps") ?? {};
      if (!Object.hasOwn(apps, app)) fail(address, `static folder grant for ${app}: not its fetcher, and ${app} is not in var.static_github_apps`);
      else if (after.member !== githubMember(apps[app])) {
        fail(address, `static folder grant on ${app}/ is not for exactly ${app}'s fetcher or repository (${githubMember(apps[app])})`);
      }
      if (after.role !== STATIC_WRITE_ROLE) fail(address, `static folder write role ${after.role} is not ${STATIC_WRITE_ROLE}`);
    }
    if (after.condition?.length) fail(address, "static folder grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && inLog(after.bucket)) {
    // One GitHub repository appends deploy records to its own app's folder, nothing else.
    const app = appFolder(after.managed_folder);
    const apps = githubApps(plan, fail, "static_github_apps") ?? {};
    if (!app) fail(address, `deploy log grant on ${JSON.stringify(after.managed_folder)}, not <app name>/`);
    else if (!Object.hasOwn(apps, app)) fail(address, `deploy log grant for ${app}, which is not in var.static_github_apps`);
    else if (after.member !== githubMember(apps[app])) {
      fail(address, `deploy log grant on ${app}/ is not for exactly ${app}'s repository (${githubMember(apps[app])})`);
    }
    if (after.role !== DEPLOY_LOG_WRITE_ROLE) fail(address, `deploy log role ${after.role} is not ${DEPLOY_LOG_WRITE_ROLE}`);
    if (after.condition?.length) fail(address, "deploy log grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && inManifests(after.bucket) && after.member === REAPER_READER) {
    // The reaper reads releases/ and sleep/ (5.1: and archive/, warnings/), never offmenu/ and never writes.
    if (!REAPER_MANIFESTS_FOLDERS.includes(after.managed_folder as string))
      fail(
        address,
        `the reaper's manifests bucket grant is on ${JSON.stringify(after.managed_folder)}, not releases/, sleep/, archive/, warnings/ or previews/ (nor preview-slots/)`,
      );
    if (after.role !== REAPER_FOLDER_ROLE) fail(address, `the reaper's manifests bucket role ${after.role} is not ${REAPER_FOLDER_ROLE}`);
    if (after.condition?.length) fail(address, "reaper grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && inManifests(after.bucket) && !isCi(after.managed_folder)) {
    // Publish on merge: only the publisher, write on offmenu/, read on releases/ and sleep/.
    if (after.member !== MANIFESTS_PUBLISHER)
      fail(address, `manifests bucket folder grant is not for exactly the manifest publisher (${MANIFESTS_PUBLISHER}) or the reaper (${REAPER_READER})`);
    if (!Object.hasOwn(PUBLISH_FOLDERS, after.managed_folder as PropertyKey)) {
      fail(
        address,
        `manifests bucket folder grant on ${JSON.stringify(after.managed_folder)}, not offmenu/, releases/, sleep/, archive/, portal/, previews/ or preview-closed/ (nor preview-slots/)`,
      );
    } else if (after.role !== PUBLISH_FOLDERS[after.managed_folder as keyof typeof PUBLISH_FOLDERS]) {
      fail(address, `publisher role ${after.role} on ${after.managed_folder} is not ${PUBLISH_FOLDERS[after.managed_folder as keyof typeof PUBLISH_FOLDERS]}`);
    }
    if (after.condition?.length) fail(address, "publisher grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member" && isCi(after.managed_folder)) {
    // One GitHub repository appends requests to its own app's folder, nothing else.
    const app = ciFolder(after.managed_folder);
    if (bucketName(after.bucket) !== MANIFESTS_BUCKET) fail(address, `CI folder grant on ${after.bucket ?? "an unknown bucket"}, not ${MANIFESTS_BUCKET}`);
    const apps = githubApps(plan, fail) ?? {};
    if (!app) fail(address, `CI folder grant on ${JSON.stringify(after.managed_folder)}, not ci/<app name>/`);
    else if (!Object.hasOwn(apps, app)) fail(address, `CI folder grant for ${app}, which is not in var.github_apps`);
    else if (after.member !== githubMember(apps[app])) {
      fail(address, `CI folder grant on ci/${app}/ is not for exactly ${app}'s repository (${githubMember(apps[app])})`);
    }
    if (after.role !== CI_FOLDER_ROLE) fail(address, `CI folder role ${after.role} is not ${CI_FOLDER_ROLE}`);
    if (after.condition?.length) fail(address, "CI folder grant has a condition");
  } else if (type === "google_storage_managed_folder_iam_member") {
    const ns = LITESTREAM_PRINCIPAL.exec(after.member ?? "")?.[1];
    if (!ns) {
      fail(address, "backup folder grant is not for a litestream Kubernetes ServiceAccount of this project's workload pool");
    } else if (appFolder(after.managed_folder) !== ns) {
      fail(address, `backup folder grant for namespace ${ns} is on folder ${JSON.stringify(after.managed_folder)}, not ${ns}/`);
    }
    if (after.role !== SQLITE_FOLDER_ROLE) fail(address, `backup folder role ${after.role} is not ${SQLITE_FOLDER_ROLE}`);
    if (bucketName(after.bucket) !== SQLITE_BACKUP_BUCKET) {
      fail(address, `backup folder grant on ${after.bucket ?? "an unknown bucket"}, not ${SQLITE_BACKUP_BUCKET}`);
    }
    if (after.condition?.length) fail(address, "backup folder grant has a condition");
  }
  if (type === "google_artifact_registry_repository_iam_member") {
    // Three shapes only: the nodes' read on offmenu, the pool's read on offmenu-base and one
    // repository's write on its own app's inbox.
    const repository = repositoryId(after.repository);
    const app = inboxApp(after.repository);
    const apps = githubApps(plan, fail) ?? {};
    if (after.condition?.length) fail(address, "registry grant has a condition");
    if (repository === REGISTRY_REPOSITORY) {
      // The nodes' read on the app registry (iam.tf).
      if (after.member !== NODE_MEMBER) {
        fail(address, `registry grant on ${REGISTRY_REPOSITORY} is not for the ${NODE_SERVICE_ACCOUNT} service account`);
      }
      if (after.role !== BASE_ROLE) fail(address, `registry role ${after.role} on ${REGISTRY_REPOSITORY} is not ${BASE_ROLE}`);
    } else if (repository === BASE_REPOSITORY) {
      if (after.member !== GITHUB_POOL_MEMBERS) fail(address, `registry grant on ${BASE_REPOSITORY} is not for the GitHub pool's identities`);
      if (after.role !== BASE_ROLE) fail(address, `registry role ${after.role} on ${BASE_REPOSITORY} is not ${BASE_ROLE}`);
    } else if (!app) {
      fail(address, `registry grant on ${repository ?? "an unknown repository"}, not offmenu-ci-<app> or ${BASE_REPOSITORY}`);
    } else {
      if (!Object.hasOwn(apps, app)) fail(address, `registry grant for ${app}, which is not in var.github_apps`);
      else if (after.member !== githubMember(apps[app])) {
        fail(address, `registry grant on offmenu-ci-${app} is not for exactly ${app}'s repository (${githubMember(apps[app])})`);
      }
      if (after.role !== INBOX_ROLE) fail(address, `registry role ${after.role} is not ${INBOX_ROLE}`);
    }
  }
  if (type === "google_iam_workload_identity_pool") {
    if (after.workload_identity_pool_id !== GITHUB_POOL_ID && after.workload_identity_pool_id !== PREVIEWS_POOL_ID)
      fail(address, `pool ${after.workload_identity_pool_id} is not ${GITHUB_POOL_ID} or ${PREVIEWS_POOL_ID}`);
  }
  if (type === "google_iam_workload_identity_pool_provider" && after.workload_identity_pool_id === PREVIEWS_POOL_ID) {
    // The one provider of the previews pool.
    if (after.workload_identity_pool_provider_id !== PREVIEWS_PROVIDER_ID) fail(address, `provider is not ${PREVIEWS_POOL_ID}/${PREVIEWS_PROVIDER_ID}`);
    const oidc = after.oidc ?? [];
    if (oidc.length !== 1 || oidc[0].issuer_uri !== GITHUB_ISSUER || oidc[0].jwks_json || (oidc[0].allowed_audiences ?? []).length) {
      fail(address, `provider must be OIDC with issuer ${GITHUB_ISSUER}, default audience, no inline keys`);
    }
    if ((after.aws ?? []).length || (after.saml ?? []).length || (after.x509 ?? []).length) fail(address, "provider is not OIDC only");
    const sorted = (map: Record<string, string> | null | undefined) => JSON.stringify(Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (sorted(after.attribute_mapping) !== sorted(PREVIEWS_MAPPING)) {
      fail(address, "previews provider mapping is not exactly google.subject and attribute.preview_repository_id");
    }
    const repositories = githubApps(plan, fail, "preview_repositories");
    if (repositories && after.attribute_condition !== previewsCondition(repositories)) {
      fail(
        address,
        "previews provider condition is not exactly the trusted preview workflow on the deploy branch, pull_request runs of var.preview_repositories",
      );
    }
  } else if (type === "google_iam_workload_identity_pool_provider" && after.workload_identity_pool_provider_id === REAPER_PROVIDER_ID) {
    if (after.workload_identity_pool_id !== GITHUB_POOL_ID) fail(address, `provider is not ${GITHUB_POOL_ID}/${REAPER_PROVIDER_ID}`);
    const oidc = after.oidc ?? [];
    if (oidc.length !== 1 || oidc[0].issuer_uri !== GITHUB_ISSUER || oidc[0].jwks_json || (oidc[0].allowed_audiences ?? []).length) {
      fail(address, `provider must be OIDC with issuer ${GITHUB_ISSUER}, default audience, no inline keys`);
    }
    if ((after.aws ?? []).length || (after.saml ?? []).length || (after.x509 ?? []).length) fail(address, "provider is not OIDC only");
    const sorted = (map: Record<string, string> | null | undefined) => JSON.stringify(Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (sorted(after.attribute_mapping) !== sorted(REAPER_MAPPING)) {
      fail(address, "reaper provider mapping is not exactly google.subject and the constant attribute.reader");
    }
    if (after.attribute_condition !== REAPER_CONDITION) {
      fail(address, "reaper provider condition is not exactly the manifest repository's reaper report workflow on main, on schedule or by hand");
    }
  } else if (type === "google_iam_workload_identity_pool_provider" && after.workload_identity_pool_provider_id === MANIFESTS_PROVIDER_ID) {
    if (after.workload_identity_pool_id !== GITHUB_POOL_ID) fail(address, `provider is not ${GITHUB_POOL_ID}/${MANIFESTS_PROVIDER_ID}`);
    const oidc = after.oidc ?? [];
    if (oidc.length !== 1 || oidc[0].issuer_uri !== GITHUB_ISSUER || oidc[0].jwks_json || (oidc[0].allowed_audiences ?? []).length) {
      fail(address, `provider must be OIDC with issuer ${GITHUB_ISSUER}, default audience, no inline keys`);
    }
    if ((after.aws ?? []).length || (after.saml ?? []).length || (after.x509 ?? []).length) fail(address, "provider is not OIDC only");
    const sorted = (map: Record<string, string> | null | undefined) => JSON.stringify(Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (sorted(after.attribute_mapping) !== sorted(MANIFESTS_MAPPING)) {
      fail(address, "publisher provider mapping is not exactly google.subject and the constant attribute.publisher");
    }
    if (after.attribute_condition !== MANIFESTS_CONDITION) {
      fail(address, "publisher provider condition is not exactly the manifest repository's publish workflow on main");
    }
  } else if (type === "google_iam_workload_identity_pool_provider") {
    const containerApps = githubApps(plan, fail);
    const staticApps = githubApps(plan, fail, "static_github_apps");
    const apps = containerApps && staticApps ? [...Object.values(containerApps), ...Object.values(staticApps)] : null;
    if (after.workload_identity_pool_id !== GITHUB_POOL_ID || after.workload_identity_pool_provider_id !== GITHUB_PROVIDER_ID) {
      fail(address, `provider is not ${GITHUB_POOL_ID}/${GITHUB_PROVIDER_ID}`);
    }
    const oidc = after.oidc ?? [];
    if (oidc.length !== 1 || oidc[0].issuer_uri !== GITHUB_ISSUER || oidc[0].jwks_json || (oidc[0].allowed_audiences ?? []).length) {
      fail(address, `provider must be OIDC with issuer ${GITHUB_ISSUER}, default audience, no inline keys`);
    }
    if ((after.aws ?? []).length || (after.saml ?? []).length || (after.x509 ?? []).length) fail(address, "provider is not OIDC only");
    const sorted = (map: Record<string, string> | null | undefined) => JSON.stringify(Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (sorted(after.attribute_mapping) !== sorted(GITHUB_MAPPING)) {
      fail(address, "provider attribute mapping is not exactly google.subject and attribute.repository_id");
    }
    if (typeof after.attribute_condition !== "string" || !after.attribute_condition) {
      fail(address, "provider has no attribute condition");
    } else if (apps && after.attribute_condition !== githubCondition(apps)) {
      fail(address, "provider attribute condition is not exactly the registered repositories of var.github_apps and var.static_github_apps");
    }
  }
  if (type === "google_secret_manager_secret") {
    const secret = tier1SecretOf(after.secret_id);
    const ids = plan.variables?.tier1_secret_ids?.value;
    if (!secret) fail(address, `secret ${JSON.stringify(after.secret_id)} is not offmenu-<app>-<NAME>`);
    else if (!Array.isArray(ids) || !ids.includes(`${secret.app}/${secret.name}`)) fail(address, `secret ${after.secret_id} is not in var.tier1_secret_ids`);
    if (after.deletion_protection !== true) fail(address, "secret without deletion_protection");
    // expire_time is computed (unknown at create) when nothing sets it, so the configuration decides.
    const configured = configExpressions(plan, address.replace(/\[.*\]$/, "")) ?? {};
    if (after.ttl || after.expire_time || unknown.ttl || "ttl" in configured || "expire_time" in configured) {
      fail(address, "secret with an expiry (ttl or expire_time) would delete its value");
    }
    if ((after.topics ?? []).length || (after.rotation ?? []).length) fail(address, "secret with rotation or notification topics");
    const replicas = after.replication?.[0]?.user_managed?.[0]?.replicas ?? [];
    if ((after.replication?.[0]?.auto ?? []).length || replicas.length !== 1 || replicas[0].location !== TIER1_SECRET_LOCATION) {
      fail(address, `secret must be replicated to ${TIER1_SECRET_LOCATION} only (user_managed)`);
    }
  }
  if (type === "google_secret_manager_secret_iam_member") {
    const secret = tier1SecretOf(after.secret_id);
    const ns = SECRETS_PRINCIPAL.exec(after.member ?? "")?.[1];
    const declared = plan.variables?.tier1_secrets?.value;
    if (!secret) fail(address, `secret grant on ${JSON.stringify(after.secret_id)}, not offmenu-<app>-<NAME>`);
    if (!ns) fail(address, "secret grant is not for a secrets Kubernetes ServiceAccount of this project's workload pool");
    else if (secret && ns !== secret.app) fail(address, `secret grant for namespace ${ns} on ${secret.app}'s secret ${secret.name}`);
    if (
      secret &&
      !(
        declared &&
        Array.isArray((declared as Record<string, unknown>)[secret.app]) &&
        (declared as Record<string, unknown[]>)[secret.app].includes(secret.name)
      )
    ) {
      fail(address, `secret grant on ${secret.app}/${secret.name}, which var.tier1_secrets does not declare`);
    }
    if (after.role !== TIER1_SECRET_ROLE) fail(address, `secret role ${after.role} is not ${TIER1_SECRET_ROLE}`);
    if (after.condition?.length) fail(address, "secret grant has a condition");
  }
  if (/^google_storage_(bucket|default_object|object)_acl$/.test(type)) {
    fail(address, "storage ACL resource");
  }
  // An app's bucket and its HMAC identity exist only for an app the variables list.
  if (type === "google_storage_bucket" && tier1FilesApp(after.name)) {
    const ids = plan.variables?.tier1_bucket_ids?.value;
    const app = tier1FilesApp(after.name);
    if (!Array.isArray(ids) || !ids.includes(app)) fail(address, `bucket for ${app}, which var.tier1_bucket_ids does not list`);
  }
  if (type === "google_service_account" && typeof after.account_id === "string" && after.account_id.startsWith("offmenu-f-")) {
    const app = after.account_id.slice("offmenu-f-".length);
    const declared = plan.variables?.tier1_buckets?.value;
    if (!APP_NAME.test(app) || app.length > 20) fail(address, `service account ${after.account_id} is not offmenu-f-<app name>`);
    else if (!Array.isArray(declared) || !declared.includes(app))
      fail(address, `service account ${after.account_id} for ${app}, which var.tier1_buckets does not declare`);
  }
}

// Each tier 1 app with `bucket: true` has its own bucket and HMAC identity.
const TIER1_FILES_ROLE = "roles/storage.objectUser";

// The configuration block of a root-module resource, from `terraform show -json`.
function configExpressions(plan: Plan, address: string): Record<string, unknown> | undefined {
  return (plan.configuration?.root_module?.resources ?? []).find((r) => r.address === address)?.expressions;
}

export function validatePlan(plan: Plan, scope: string, rules: InstallationRules = DEFAULT_RULES): PlanResult {
  if (!ALLOWED_TYPES[scope]) {
    throw new Error(`Unknown scope ${scope}`);
  }
  const violations: string[] = [];
  const fail: Fail = (address, message) => violations.push(`${address}: ${message}`);
  const used: Set<string> = new Set();

  checkProviderProject(plan, fail, rules);

  const managed = (plan.resource_changes ?? []).filter((change) => change.mode !== "data");
  for (const change of managed) {
    const { actions, after, importing } = change.change;
    if (importing) {
      fail(change.address, "imports are outside this project's ownership boundary");
    }
    if (actions.includes("create") && actions.includes("delete")) {
      fail(change.address, "replacement");
    }
    if (actions.includes("delete") && PROTECTED_TYPES.test(change.type)) {
      fail(change.address, "deletes a protected resource");
    }
    if (!ALLOWED_TYPES[scope].has(change.type)) {
      fail(change.address, `type ${change.type} is not allowed in ${scope}`);
    }
    if (after) {
      checkResource(change as LiveResourceChange, plan, fail, used, scope, rules);
    }
  }

  // Budget: one Standard cluster, at most one e2-standard-4 node in total.
  const live = managed.filter((change) => change.change.after);
  const clusters = live.filter((c) => c.type === "google_container_cluster");
  if (clusters.length > 1) {
    fail("plan", `${clusters.length} clusters; the budget allows one`);
  }
  let nodes = 0;
  for (const pool of live.filter((c) => c.type === "google_container_node_pool")) {
    const after = pool.change.after!;
    const scaling = after.autoscaling?.[0];
    nodes += Math.max(after.node_count ?? after.initial_node_count ?? 0, scaling?.max_node_count ?? 0, scaling?.total_max_node_count ?? 0);
    const machine = after.node_config?.[0]?.machine_type;
    if (machine !== MACHINE_TYPE) {
      fail(pool.address, `machine type ${machine}, budget allows ${MACHINE_TYPE}`);
    }
  }
  // Once the cluster exists, the provider reports the separately managed pool in the cluster's
  // computed node_config and node_pool, so only a create is judged by its planned values; any
  // other change is judged by what the configuration itself declares.
  const INLINE_POOL_FIELDS = ["node_config", "node_pool", "initial_node_count"];
  for (const cluster of clusters) {
    const { actions, after } = cluster.change as LiveResourceChange["change"];
    const inline = actions.includes("create")
      ? (after.node_config ?? []).length > 0 || (after.node_pool ?? []).length > 0
      : INLINE_POOL_FIELDS.some((field) => field in (configExpressions(plan, cluster.address) ?? {}));
    if (inline) {
      fail(cluster.address, "cluster defines a default or inline node pool");
    }
  }
  if (nodes > MAX_NODES) {
    fail("plan", `${nodes} nodes; the budget allows ${MAX_NODES}`);
  }

  if (violations.length) {
    const unique = [...new Set(violations)];
    throw new Error(`Plan rejected (${unique.length}):\n  ` + unique.join("\n  "));
  }
  const changes = managed
    .filter((change) => !change.change.actions.every((a) => a === "no-op"))
    .map(({ address, type, change }) => ({ address, type, actions: change.actions }));
  return { changes, allowances: [...used] };
}

if (process.argv[1]?.endsWith("/validate-plan.ts")) {
  const [scope, path] = process.argv.slice(2);
  try {
    if (!scope || !path) {
      throw new Error("Usage: validate-plan.ts bootstrap|main <plan.json>");
    }
    // The rules come from the configuration; Terraform plans from its own copy of the same values.
    const config = loadConfig();
    checkAgreement(config);
    const result = validatePlan(JSON.parse(await readFile(path, "utf8")), scope, installationRules(config));
    for (const { address, actions } of result.changes) {
      console.log(`${actions.join("+")} ${address}`);
    }
    for (const allowance of result.allowances) {
      console.log(`allowance: ${allowance}`);
    }
    console.log(`Plan valid for ${scope}: ${result.changes.length} changes.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
