# Per-app deploy trust for GitHub-built apps.
#
# Two parts:
# - The pool `offmenu-github` and its GitHub provider, used by static apps
#   (static.tf: each registered repository writes its own folder in the
#   static bucket). It admits the repositories of static-apps.auto.tfvars.json and of
#   github-apps.auto.tfvars.json, and exists once any static app or inbox does.
# - The registry "inbox" design for GitHub-built container apps (everything
#   below the provider). It is driven by
#   github-apps.auto.tfvars.json (infra/scripts/github-apps.ts), which lists container apps only;
#   with no GitHub-built container app it plans nothing.
#
# Identity: GitHub's OIDC token, exchanged at Google STS through the pool `offmenu-github`
# (Workload Identity Federation, direct resource access: no service account, no stored key). The
# provider admits only the registered repositories, by immutable numeric repository ID.
#
# Isolation: Artifact Registry has no per-image IAM inside one repository, and IAM Conditions on
# resource.name do not apply to Artifact Registry. So each GitHub-built app gets its own inbox
# repository `offmenu-ci-<app>` (images at <host>/<project>/offmenu-ci-<app>/<app>) and its own
# request folder `ci/<app>/` in the manifests bucket, writable only by its own repository. Nothing
# in the cluster ever pulls from an inbox: a trusted promotion (infra/scripts/ci-releases.ts)
# copies a checked digest into `offmenu/<app>`, writes releases/<app>.json and publishes.
locals {
  github_enabled = length(var.github_inboxes) > 0
  github_pool_id = "${var.name_prefix}-github"
  # Spelled out rather than read from the pool, so the plan validator can check every member.
  github_pool         = "projects/${local.project_number}/locations/global/workloadIdentityPools/${local.github_pool_id}"
  github_member       = { for app, id in var.github_apps : app => "principalSet://iam.googleapis.com/${local.github_pool}/attribute.repository_id/${id}" }
  github_pool_members = "principalSet://iam.googleapis.com/${local.github_pool}/*"

  # Sticky like the folders it serves: the pool is never deleted by a plan (validator).
  github_pool_enabled = local.github_enabled || length(var.static_folders) > 0

  # Only registered repositories, only from GitHub-hosted runners, only on push or a manual run,
  # only on the branch main
  # (never pull_request or pull_request_target: no code from a fork can ever obtain a token). The
  # expression is limited to 4,096 characters (IAM REST reference, attributeCondition), about
  # 300 repository IDs of 10 digits (280 of 11 digits; deploy-action.test.ts).
  # infra/scripts/validate-plan.ts rebuilds it exactly, from var.github_apps and
  # var.static_github_apps.
  github_repository_ids = sort(distinct(concat(values(var.github_apps), values(var.static_github_apps))))
  github_condition = join(" && ", [
    "assertion.event_name in [\"push\", \"workflow_dispatch\"]",
    "assertion.ref == \"refs/heads/${var.deploy_branch}\"",
    "assertion.runner_environment == \"github-hosted\"",
    "assertion.repository_id in ${jsonencode(local.github_repository_ids)}",
  ])
}

resource "google_iam_workload_identity_pool" "github" {
  count = local.github_pool_enabled ? 1 : 0

  workload_identity_pool_id = local.github_pool_id
  display_name              = "${var.name_prefix} GitHub Actions"
  description               = "GitHub Actions of the repositories registered in apps/."
}

resource "google_iam_workload_identity_pool_provider" "github" {
  count = local.github_pool_enabled ? 1 : 0

  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub Actions"
  attribute_mapping = {
    # Not assertion.sub: it holds the owner's login and can pass the 127-byte limit on
    # google.subject. This names the repository and the run, by numeric IDs only.
    "google.subject"          = "\"repository_id/\" + assertion.repository_id + \"/run/\" + assertion.run_id"
    "attribute.repository_id" = "assertion.repository_id"
  }
  attribute_condition = local.github_condition

  oidc {
    issuer_uri = var.github_oidc_issuer
  }

  lifecycle {
    precondition {
      condition     = length(local.github_condition) <= 4096
      error_message = "The attribute condition is over 4,096 characters: too many registered repositories for one provider."
    }
  }
}

# One inbox repository per GitHub-built app. Kept after the app is removed (images are data).
resource "google_artifact_registry_repository" "ci_inbox" {
  for_each = var.github_inboxes

  repository_id   = "${var.name_prefix}-ci-${each.value}"
  location        = var.region
  format          = "DOCKER"
  description     = "CI inbox of ${var.name_prefix} app ${each.value}: written only by its GitHub repository, never pulled by the cluster"
  deletion_policy = "PREVENT"

  labels = local.labels
}

# The static base, copied by digest from offmenu/static-base,
# readable by every identity the pool admits, so `type: static` builds in CI need no Dockerfile.
resource "google_artifact_registry_repository" "base" {
  count = local.github_enabled ? 1 : 0

  repository_id   = "${var.name_prefix}-base"
  location        = var.region
  format          = "DOCKER"
  description     = "${var.name_prefix} base images for CI builds (static-base, by the digest in generator/platform.json)"
  deletion_policy = "PREVENT"

  labels = local.labels
}

# Request folders `ci/<app>/` in the manifests bucket. Flux reads only offmenu/.
resource "google_storage_managed_folder" "ci_inbox" {
  for_each = var.github_inboxes

  bucket = google_storage_bucket.manifests.name
  name   = "ci/${each.value}/"
}

# roles/storage.objectCreator: create objects (and multipart uploads) only. No read, list,
# overwrite or delete, so a repository can only append requests to its own folder.
resource "google_storage_managed_folder_iam_member" "ci_inbox_writer" {
  for_each = var.github_apps

  bucket         = google_storage_bucket.manifests.name
  managed_folder = "ci/${each.key}/"
  role           = "roles/storage.objectCreator"
  member         = local.github_member[each.key]

  depends_on = [google_storage_managed_folder.ci_inbox, google_iam_workload_identity_pool_provider.github]
}

# For an admin: setting IAM on an Artifact Registry repository needs a right that a deploying login may
# not have. Off by default: Terraform then plans none of these, and an admin
# runs the commands in output `admin_registry_grants`. Set
# registry_iam_by_terraform = true only for a plan applied by someone who holds
# artifactregistry.repositories.setIamPolicy on these repositories.
resource "google_artifact_registry_repository_iam_member" "ci_inbox_writer" {
  for_each = { for app, id in var.github_apps : app => id if var.registry_iam_by_terraform }

  location   = var.region
  repository = "${var.name_prefix}-ci-${each.key}"
  # roles/artifactregistry.writer: push and tag; no delete, no IAM. Narrowest role that pushes.
  role   = "roles/artifactregistry.writer"
  member = local.github_member[each.key]

  depends_on = [google_artifact_registry_repository.ci_inbox, google_iam_workload_identity_pool_provider.github]
}

resource "google_artifact_registry_repository_iam_member" "base_reader" {
  count = local.github_enabled && var.registry_iam_by_terraform ? 1 : 0

  location   = var.region
  repository = "${var.name_prefix}-base"
  role       = "roles/artifactregistry.reader"
  # Every identity of the pool: only registered repositories can obtain one (the condition above).
  member = local.github_pool_members

  depends_on = [google_artifact_registry_repository.base, google_iam_workload_identity_pool_provider.github]
}
