# Static apps deploy by uploading to a bucket.
#
# One bucket for every static app's content. Each app gets a managed folder `<app>/` with
#   - read for its pod: Kubernetes ServiceAccount `<app>/fetcher` (Workload Identity Federation
#     for GKE, no Google service account; same principal form as sqlite.tf), and
#   - write for its GitHub repository, when the manifest names one: principalSet of the
#     repository's immutable numeric ID in the pool `offmenu-github` (github.tf), whose provider
#     admits only the registered repositories.
# Managed folders and not conditional bucket grants, for the reason given in sqlite.tf: listing is
# checked on the bucket, so only a managed folder grant limits it to the app's prefix.
#
# The app sets come from the manifests: static-apps.auto.tfvars.json, written by
# infra/scripts/static-apps.ts and committed, so registering a static app or its repository is a
# reviewed plan. Laptop deploys use the deployer's own Google identity (project editors can write
# any bucket of the project).
resource "google_storage_bucket" "static" {
  name     = "${var.name_prefix}-static-${var.project}"
  location = upper(var.region)

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  deletion_policy             = "PREVENT"

  # The pointer is overwritten on every deploy and a repository can delete or overwrite anything in
  # its own folder, release log included. Versioning keeps every overwritten or deleted object for
  # 30 more days, so what was live can be recovered by hand.
  versioning {
    enabled = true
  }
  lifecycle_rule {
    condition {
      days_since_noncurrent_time = 30
      with_state                 = "ARCHIVED"
    }
    action {
      type = "Delete"
    }
  }

  # Deleted objects (live and noncurrent) stay restorable for 7 days. Google's default, stated.
  soft_delete_policy {
    retention_duration_seconds = 604800
  }

  labels = local.labels
}

# Folders outlive their app (releases and release log); grants exist only while the app does. The
# validator refuses to delete a managed folder.
resource "google_storage_managed_folder" "static_app" {
  for_each = var.static_folders

  bucket = google_storage_bucket.static.name
  name   = "${each.value}/"
}

# roles/storage.objectViewer: objects get and list. The fetcher reads <app>/current.json and
# <app>/releases/<digest>.tar.gz (platform/static-base/offmenu-fetch).
resource "google_storage_managed_folder_iam_member" "static_app_reader" {
  for_each = var.static_apps

  bucket         = google_storage_bucket.static.name
  managed_folder = google_storage_managed_folder.static_app[each.value].name
  role           = "roles/storage.objectViewer"
  member         = "principal://iam.googleapis.com/projects/${local.project_number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/${each.value}/sa/fetcher"
}

# roles/storage.objectUser: objects create, get, list, delete, update. Overwriting the pointer
# needs delete as well as create (an overwrite deletes the old generation), so objectCreator is
# not enough. No IAM, no retention settings.
resource "google_storage_managed_folder_iam_member" "static_app_writer" {
  for_each = var.static_github_apps

  bucket         = google_storage_bucket.static.name
  managed_folder = google_storage_managed_folder.static_app[each.key].name
  role           = "roles/storage.objectUser"
  member         = "principalSet://iam.googleapis.com/${local.github_pool}/attribute.repository_id/${each.value}"

  depends_on = [google_iam_workload_identity_pool_provider.github]
}
