# Publish on merge: one workflow of the
# manifest repository, manifest-publish.yml in the workflow folder on its publishing branch
# (variables github_owner, manifests_repository, workflow_dir, manifests_branch), writes the
# generated objects to offmenu/ in the manifests bucket (flux.tf) and reads the release records in releases/. Nothing else in that repository,
# and nothing else anywhere, gets this access.
#
# Identity: a second provider, `manifests`, in the existing pool `offmenu-github` (github.tf).
# Not a wider condition on the provider `github`, because:
# - the provider `github` and every grant of the static apps stay byte for byte as they are;
# - grants keyed on attribute.repository_id (static.tf, deploy-log.tf) can never match a token of
#   this provider: it does not map attribute.repository_id at all, only attribute.publisher, a
#   constant. So even if a manifest registered the manifest repository's ID as a static app's
#   repository, the publisher would gain nothing there, and no token of the provider `github`
#   ever carries attribute.publisher.
#
# Claims (GitHub, "OpenID Connect reference",
# https://docs.github.com/en/actions/reference/security/oidc): repository_id "the ID of the
# repository from where the workflow is running"; ref "the git ref that triggered the workflow
# run"; workflow_ref "the ref path to the workflow" (<owner>/<repo>/<path>@<ref>); job_workflow_ref
# documented for reusable workflows ("the ref path to the reusable workflow"; for a job that is
# not in a reusable workflow it names the workflow itself: pinned to the same value, so a token
# without it, or naming another file, is refused); event_name; runner_environment.
# Events (GitHub, "Events that trigger workflows"): pull_request_target and workflow_run both run
# with GITHUB_REF = the default branch, so ref alone cannot tell the gate from the publisher:
# workflow_ref and job_workflow_ref do. A workflow added on a branch has ref and workflow_ref
# @refs/heads/<branch>; a workflow_dispatch of this file on a branch likewise. The gate
# (manifest-checks.yml, pull_request_target) has another workflow_ref and asks for no id-token.
locals {
  manifests_repository_id = var.manifests_repository_id
  manifests_publish_ref   = "${var.github_owner}/${var.manifests_repository}/${var.workflow_dir}/manifest-publish.yml@refs/heads/${var.manifests_branch}"
  # infra/scripts/validate-plan.ts rebuilds this exactly.
  manifests_publish_condition = join(" && ", [
    "assertion.repository_id == \"${local.manifests_repository_id}\"",
    "assertion.ref == \"refs/heads/${var.manifests_branch}\"",
    "assertion.workflow_ref == \"${local.manifests_publish_ref}\"",
    "assertion.job_workflow_ref == \"${local.manifests_publish_ref}\"",
    # schedule: the job previews of the same file (previews-ci.ts) on previews.stepMinutes.
    "assertion.event_name in [\"push\", \"workflow_run\", \"workflow_dispatch\", \"schedule\"]",
    "assertion.runner_environment == \"github-hosted\"",
  ])
  manifests_publisher = "principalSet://iam.googleapis.com/${local.github_pool}/attribute.publisher/${var.name_prefix}-manifests"
}

resource "google_iam_workload_identity_pool_provider" "manifests" {
  count = local.github_pool_enabled ? 1 : 0

  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "manifests"
  display_name                       = "${var.name_prefix} manifest publish"
  description                        = "manifest-publish.yml on main of the manifest repository only"
  attribute_mapping = {
    # Same subject form as the provider github: numeric IDs only, for the audit log.
    "google.subject"      = "\"repository_id/\" + assertion.repository_id + \"/run/\" + assertion.run_id"
    "attribute.publisher" = "\"${var.name_prefix}-manifests\""
  }
  attribute_condition = local.manifests_publish_condition

  oidc {
    issuer_uri = var.github_oidc_issuer
  }
}

# Managed folders over the two existing prefixes. Google: a managed folder can be "named after an
# object's prefix", and its IAM policy applies to "any object within the bucket that uses the
# managed folder path as a prefix in the object name"
# (https://docs.cloud.google.com/storage/docs/managed-folders). Creating one moves or changes no
# object, and the effective policy is the union of the bucket's and the folder's, so Flux's two
# bucket-level grants (flux.tf: objectViewer, bucketViewer) keep working unchanged; laptop
# publishes (project editors) too. Listing with prefix=<folder> needs storage.objects.list on the
# folder only (https://docs.cloud.google.com/storage/docs/listing-objects). A non-empty managed
# folder cannot be deleted by default, and the validator refuses deleting any managed folder.
resource "google_storage_managed_folder" "manifests_publish" {
  for_each = toset(["offmenu/", "releases/"])

  bucket = google_storage_bucket.manifests.name
  name   = each.value
}

# roles/storage.objectUser: objects create, get, list, delete, update. Overwriting a generated
# file needs storage.objects.create and storage.objects.delete
# (https://docs.cloud.google.com/storage/docs/access-control/iam-permissions), and Flux prunes what
# leaves offmenu/, so removing an app's files is part of publishing. No IAM, no bucket settings.
resource "google_storage_managed_folder_iam_member" "manifests_publish_writer" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.manifests_publish["offmenu/"].name
  role           = "roles/storage.objectUser"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}

# roles/storage.objectViewer: objects get and list, to read releases/<app>.json. Written only by
# `offmenu deploy` (laptop) today.
resource "google_storage_managed_folder_iam_member" "manifests_publish_releases" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.manifests_publish["releases/"].name
  role           = "roles/storage.objectViewer"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}
