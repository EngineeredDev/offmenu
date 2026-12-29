# Previews from GitHub pull requests. A person applies it. Driven by preview-apps.auto.tfvars.json
# (infra/scripts/preview-apps.ts): preview_static_slots and preview_repositories.
#
# Identity: a pool of its own, <github pool>-previews, with one provider `previews`. Not the pool of github.tf:
# principal identifiers name a pool, not a provider, and that pool has a whole-pool member
# (local.github_pool_members, github.tf) with read on the base image repository (base_reader). A principalSet of
# one pool never matches a token of another, so no grant of github.tf, static.tf, deploy-log.tf, manifest-publish.tf or
# reaper.tf can reach a token of this pool, and the plan validator refuses any whole-pool member of it
# (infra/scripts/validate-plan.ts). The provider maps attribute.preview_repository_id, not attribute.repository_id,
# as a second guard.
#
# Claims (GitHub, "OpenID Connect reference" and "OpenID Connect with reusable workflows"): in a called workflow,
# job_workflow_ref names the called file, <owner>/<repo>/<path>@<ref>, while repository, repository_id, event_name
# and base_ref describe the caller's run. The condition admits only a job of the trusted workflow
# offmenu-preview.yml as it is on the deploy branch of an opted-in repository, called by that repository's
# pull_request run into the deploy branch, on a GitHub-hosted runner. It refuses the pull request's own workflow (its
# job_workflow_ref ends in @refs/pull/<n>/merge), the trusted file at any other ref, every other event, a pull request
# into another branch, a self-hosted runner and any repository not listed. Forks, bots and re-runs of old runs are
# refused inside the trusted workflow, whose code the condition pins (offmenu init writes it, cli/lib/static.ts).
locals {
  previews_pool_id = "${local.github_pool_id}-previews"
  previews_pool    = "projects/${local.project_number}/locations/global/workloadIdentityPools/${local.previews_pool_id}"
  # Sticky like the slot folders it serves: the pool and provider are never deleted by a plan (a deleted pool or
  # provider keeps its ID for 30 days; the validator refuses deleting a pool).
  previews_enabled = length(var.preview_static_slots) > 0
  # The parents with slot folders, from the sticky slot list: each keeps its request folder.
  preview_parents = toset([for slot in var.preview_static_slots : regex("^(.*)-pv[1-5]$", slot)[0]])
  preview_member  = { for app, id in var.preview_repositories : app => "principalSet://iam.googleapis.com/${local.previews_pool}/attribute.preview_repository_id/${id}" }

  # infra/scripts/validate-plan.ts rebuilds this exactly, from var.preview_repositories.
  preview_repository_ids = sort(distinct(values(var.preview_repositories)))
  previews_condition = join(" && ", [
    "assertion.event_name == \"pull_request\"",
    "assertion.base_ref == \"${var.deploy_branch}\"",
    "assertion.runner_environment == \"github-hosted\"",
    "assertion.repository_id in ${jsonencode(local.preview_repository_ids)}",
    "assertion.job_workflow_ref == assertion.repository + \"/${var.workflow_dir}/offmenu-preview.yml@refs/heads/${var.deploy_branch}\"",
  ])
}

resource "google_iam_workload_identity_pool" "previews" {
  count = local.previews_enabled ? 1 : 0

  workload_identity_pool_id = local.previews_pool_id
  display_name              = "${var.name_prefix} pull request previews"
  description               = "The trusted preview workflow of the repositories in preview_repositories."
}

resource "google_iam_workload_identity_pool_provider" "previews" {
  count = local.previews_enabled ? 1 : 0

  workload_identity_pool_id          = google_iam_workload_identity_pool.previews[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "previews"
  display_name                       = "Pull request previews"
  description                        = "offmenu-preview.yml on the deploy branch, pull_request runs only"
  attribute_mapping = {
    # Numeric IDs only, as the other providers (github.tf).
    "google.subject"                  = "\"repository_id/\" + assertion.repository_id + \"/run/\" + assertion.run_id"
    "attribute.preview_repository_id" = "assertion.repository_id"
  }
  attribute_condition = local.previews_condition

  oidc {
    issuer_uri = var.github_oidc_issuer
  }

  lifecycle {
    precondition {
      condition     = length(local.previews_condition) <= 4096
      error_message = "The previews attribute condition is over 4,096 characters: too many preview repositories for one provider."
    }
  }
}

# Managed folders over the record prefixes of the manifests bucket, as sleep/ and archive/ (reaper.tf): creating one
# moves no object, the bucket-level grants keep working, the validator refuses to delete one.
#   previews/                  preview records: written by the preview step, read by every publish and the reaper
#   preview-closed/            closed markers, kept 31 days (flux.tf lifecycle)
#   preview-requests/<app>/    requests of one parent's pull requests, deleted once decided (15 days at the latest)
#   preview-slots/             One slot claim per slot,
#                              created, read and deleted by the preview step and laptop deployers, read by every publish
#                              and the reaper's report; the gcloud route's clock objects (.clock/) live there too
# One request folder per parent and no folder over preview-requests/ itself, so no managed folder sits in another.
resource "google_storage_managed_folder" "preview_records" {
  for_each = toset(["previews/", "preview-closed/", "preview-slots/"])

  bucket = google_storage_bucket.manifests.name
  name   = each.value
}

resource "google_storage_managed_folder" "preview_requests" {
  for_each = local.preview_parents

  bucket = google_storage_bucket.manifests.name
  name   = "preview-requests/${each.value}/"
}

# The only grant of the preview identity: create objects (no read, list, overwrite or delete) in its own parent's
# request folder. The manifests bucket is versioned, but replacing a live object needs storage.objects.delete too.
resource "google_storage_managed_folder_iam_member" "preview_request_writer" {
  for_each = var.preview_repositories

  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.preview_requests[each.key].name
  role           = "roles/storage.objectCreator"
  member         = local.preview_member[each.key]

  depends_on = [google_iam_workload_identity_pool_provider.previews]
}

# The preview step runs as the publisher (manifest-publish.tf): objectUser (create, get, list, delete) on the records,
# the markers, the slot claims and each request folder. The CI publisher, the same identity, reads the claims.
resource "google_storage_managed_folder_iam_member" "manifests_publish_previews" {
  for_each = google_storage_managed_folder.preview_records

  bucket         = google_storage_bucket.manifests.name
  managed_folder = each.value.name
  role           = "roles/storage.objectUser"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}

resource "google_storage_managed_folder_iam_member" "manifests_publish_preview_requests" {
  for_each = google_storage_managed_folder.preview_requests

  bucket         = google_storage_bucket.manifests.name
  managed_folder = each.value.name
  role           = "roles/storage.objectUser"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}

# The reaper's report lists the preview records (reaper/report.ts, previews section).
resource "google_storage_managed_folder_iam_member" "reaper_previews" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.preview_records["previews/"].name
  role           = "roles/storage.objectViewer"
  member         = local.reaper_reader

  depends_on = [google_iam_workload_identity_pool_provider.reaper]
}

# The report reads the slot claims too (generator/slots.ts slotHolders); it never writes one.
resource "google_storage_managed_folder_iam_member" "reaper_preview_slots" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.preview_records["preview-slots/"].name
  role           = "roles/storage.objectViewer"
  member         = local.reaper_reader

  depends_on = [google_iam_workload_identity_pool_provider.reaper]
}

# Slot folders <app>-pv<k>/ in the static bucket, sticky like static_folders (static.tf). Each has exactly two grants:
# read for its own pod's fetcher (ns/<app>-pv<k>/sa/fetcher, whose arguments the admission policy pins to its own
# folder), and write for the preview step, which copies a request's site there and deletes a removed preview's content.
resource "google_storage_managed_folder" "preview_slot" {
  for_each = var.preview_static_slots

  bucket = google_storage_bucket.static.name
  name   = "${each.value}/"
}

resource "google_storage_managed_folder_iam_member" "preview_slot_reader" {
  for_each = var.preview_static_slots

  bucket         = google_storage_bucket.static.name
  managed_folder = google_storage_managed_folder.preview_slot[each.value].name
  role           = "roles/storage.objectViewer"
  member         = "principal://iam.googleapis.com/projects/${local.project_number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/${each.value}/sa/fetcher"
}

resource "google_storage_managed_folder_iam_member" "preview_slot_writer" {
  for_each = var.preview_static_slots

  bucket         = google_storage_bucket.static.name
  managed_folder = google_storage_managed_folder.preview_slot[each.value].name
  role           = "roles/storage.objectUser"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}

# The preview step's deploy record of each preview from GitHub, in the parent's folder of the deploy log
# (deploy-log.tf, a static app's folder): create only, as the app's own repository holds it.
resource "google_storage_managed_folder_iam_member" "manifests_publish_preview_log" {
  for_each = var.preview_repositories

  bucket         = google_storage_bucket.deploy_log.name
  managed_folder = google_storage_managed_folder.deploy_log_app[each.key].name
  role           = "roles/storage.objectCreator"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}
