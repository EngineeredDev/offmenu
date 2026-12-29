# The reaper's daily report runs as a scheduled workflow of the
# manifest repository (variables github_owner, manifests_repository, workflow_dir, manifests_branch):
# reaper-report.yml. It reads, never writes:
#
#   gs://offmenu-access-log-<project>/state/summary.json        objects get (the summary only)
#   gs://offmenu-manifests-<project>/releases/                  objects list (update times)
#   gs://offmenu-manifests-<project>/sleep/                     objects list and get (sleep records)
#   gs://offmenu-manifests-<project>/archive/, warnings/        objects list and get
#   gs://offmenu-deploy-log-<project>/                          objects list only (creation times)
#
# And the sleep records (reaper/act.ts writes them with a person's login) must be read
# by every publish, so the publisher (manifest-publish.tf) gets read on sleep/ too.
#
# Identity: a third provider, `reaper`, in the pool `offmenu-github` (github.tf), like `manifests`:
# it maps no attribute.repository_id and no attribute.publisher, only the constant
# attribute.reader, so none of its tokens can match a static app's grant or the publisher's, and
# no token of another provider can match the reader's grants. Claims as in manifest-publish.tf
# (GitHub, "OpenID Connect reference"); a scheduled run has ref = the default branch and
# workflow_ref = <file>@refs/heads/main, a workflow_dispatch of it on main the same.
locals {
  reaper_report_ref = "${var.github_owner}/${var.manifests_repository}/${var.workflow_dir}/reaper-report.yml@refs/heads/${var.manifests_branch}"
  # infra/scripts/validate-plan.ts rebuilds this exactly.
  reaper_condition = join(" && ", [
    "assertion.repository_id == \"${local.manifests_repository_id}\"",
    "assertion.ref == \"refs/heads/${var.manifests_branch}\"",
    "assertion.workflow_ref == \"${local.reaper_report_ref}\"",
    "assertion.job_workflow_ref == \"${local.reaper_report_ref}\"",
    "assertion.event_name in [\"schedule\", \"workflow_dispatch\"]",
    "assertion.runner_environment == \"github-hosted\"",
  ])
  reaper_reader = "principalSet://iam.googleapis.com/${local.github_pool}/attribute.reader/${var.name_prefix}-reaper"
}

resource "google_iam_workload_identity_pool_provider" "reaper" {
  count = local.github_pool_enabled ? 1 : 0

  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "reaper"
  display_name                       = "${var.name_prefix} reaper report"
  description                        = "reaper-report.yml on main of the manifest repository only, read-only"
  attribute_mapping = {
    "google.subject"   = "\"repository_id/\" + assertion.repository_id + \"/run/\" + assertion.run_id"
    "attribute.reader" = "\"${var.name_prefix}-reaper\""
  }
  attribute_condition = local.reaper_condition

  oidc {
    issuer_uri = var.github_oidc_issuer
  }
}

# The access log summary: state/ holds only summary.json (access-log.tf). Not records/: those
# name visitors, and the reaper never reads them.
resource "google_storage_managed_folder_iam_member" "reaper_access_log_state" {
  bucket         = google_storage_bucket.access_log.name
  managed_folder = google_storage_managed_folder.access_log["state/"].name
  role           = "roles/storage.objectViewer"
  member         = local.reaper_reader

  depends_on = [google_iam_workload_identity_pool_provider.reaper]
}

# Release records: the reaper lists them for their update times (laptop container deploys before
# the deploy log existed). objectViewer also allows reading them (image digest and deployer); the
# reaper's code only lists, but the grant is the folder's narrowest predefined read.
resource "google_storage_managed_folder_iam_member" "reaper_releases" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.manifests_publish["releases/"].name
  role           = "roles/storage.objectViewer"
  member         = local.reaper_reader

  depends_on = [google_iam_workload_identity_pool_provider.reaper]
}

# Sleep records. A new managed folder over the prefix, as for offmenu/ and releases/
# (manifest-publish.tf): creating it moves no object, the bucket-level grants (Flux; project
# editors, who write the records with reaper/act.ts) keep working, and the validator refuses to
# delete it.
resource "google_storage_managed_folder" "sleep" {
  bucket = google_storage_bucket.manifests.name
  name   = "sleep/"
}

resource "google_storage_managed_folder_iam_member" "reaper_sleep" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.sleep.name
  role           = "roles/storage.objectViewer"
  member         = local.reaper_reader

  depends_on = [google_iam_workload_identity_pool_provider.reaper]
}

# Every publish must read the sleep records, or it would generate a sleeping app awake
# (infra/scripts/publish-ci.ts refuses to publish when it cannot read them).
resource "google_storage_managed_folder_iam_member" "manifests_publish_sleep" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.sleep.name
  role           = "roles/storage.objectViewer"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}

# The deploy log: list only. roles/storage.legacyBucketReader holds storage.buckets.get,
# storage.objects.list (with object metadata "when listing objects") and folder/managed-folder
# get and list, and NOT storage.objects.get, so the records' content (the deployer's address) stays
# unreadable (https://docs.cloud.google.com/storage/docs/access-control/iam-roles, "Storage Legacy
# Bucket Reader": "Grants permission to list a bucket's contents and read bucket metadata,
# excluding allow policies. Also grants permission to read object metadata, excluding allow
# policies, when listing objects."). Legacy roles "can only be granted to individual buckets"
# (same page), which this is, and they are IAM roles, so uniform bucket-level access does not
# exclude them: Google itself grants roles/storage.legacyBucketReader on a bucket created with
# uniform bucket-level access (same page: principals with roles/viewer "gain
# roles/storage.legacyBucketReader and roles/storage.legacyObjectReader" through convenience
# values) and tells owners of such buckets to assign roles/storage.legacyObjectReader itself
# (https://docs.cloud.google.com/storage/docs/uniform-bucket-level-access). No object of the deploy
# log carries custom metadata (infra/scripts/deploy-log.ts, the static workflow's upload), and
# object names are <app>/<time>-<digest>.json, so the listing reveals no person. Bucket level,
# because the deploy log has managed folders only for static apps and laptop container deploys
# write at <app>/ of any app.
resource "google_storage_bucket_iam_member" "reaper_deploy_log" {
  bucket = google_storage_bucket.deploy_log.name
  role   = "roles/storage.legacyBucketReader"
  member = local.reaper_reader

  depends_on = [google_iam_workload_identity_pool_provider.reaper]
}

# The rest of the idle lifecycle. Two more
# record folders in the manifests bucket, written by reaper/act.ts with a person's login (project
# editors write the bucket already; no grant is added for that):
#
#   archive/<app>.json    archive records: every publish must read them, or it would bring an
#                         archived app back without its data (publish-ci.ts refuses when it cannot)
#   warnings/<app>.json   warning records (day 60, a worker's renewal, the final notice): read by the
#                         reaper; its own folder, so the portal can be granted read later alone
#
# Managed folders over the prefixes, as sleep/: creating one moves no object, the bucket-level
# grants keep working, and the validator refuses to delete it. Reads only.
resource "google_storage_managed_folder" "archive" {
  bucket = google_storage_bucket.manifests.name
  name   = "archive/"
}

resource "google_storage_managed_folder" "warnings" {
  bucket = google_storage_bucket.manifests.name
  name   = "warnings/"
}

resource "google_storage_managed_folder_iam_member" "reaper_archive" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.archive.name
  role           = "roles/storage.objectViewer"
  member         = local.reaper_reader

  depends_on = [google_iam_workload_identity_pool_provider.reaper]
}

resource "google_storage_managed_folder_iam_member" "reaper_warnings" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.warnings.name
  role           = "roles/storage.objectViewer"
  member         = local.reaper_reader

  depends_on = [google_iam_workload_identity_pool_provider.reaper]
}

resource "google_storage_managed_folder_iam_member" "manifests_publish_archive" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.archive.name
  role           = "roles/storage.objectViewer"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}
