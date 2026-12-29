# Continuous SQLite backup (Litestream) for every `database: sqlite` app.
# Design and sources.
#
# One bucket for every app's backups. Each app gets a managed folder `<app>/` and one grant on
# that folder only, to its own Kubernetes ServiceAccount `<app>/litestream` (Workload Identity
# Federation for GKE, no Google service account). Managed folders, not a conditional bucket grant:
# storage.objects.list is checked on the bucket, so a resource.name condition cannot limit listing
# to a prefix (https://docs.cloud.google.com/storage/docs/iam), while a role on a managed folder
# lets its holder list that folder with prefix=<folder>/
# (https://docs.cloud.google.com/storage/docs/listing-objects, "Use case"), which is exactly what
# Litestream does (gs/replica_client.go: every list has a prefix under <app>/app.db/).
#
# The app sets come from the manifests: sqlite-apps.auto.tfvars.json, written by
# infra/scripts/sqlite-apps.ts and committed, so adding a sqlite app is a reviewed plan.
resource "google_storage_bucket" "sqlite_backups" {
  name     = "${var.name_prefix}-sqlite-backups-${var.project}"
  location = upper(var.region)

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  deletion_policy             = "PREVENT"

  # Litestream deletes its own old files all the time (compaction, retention). Versioning keeps
  # each deleted or overwritten file for 7 more days, so a bad delete (a bug, or a compromised
  # Litestream container, which holds delete rights on its own folder) can be undone by hand.
  versioning {
    enabled = true
  }
  lifecycle_rule {
    condition {
      days_since_noncurrent_time = 7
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

# Folders outlive their app (an app removed from apps/ keeps its backups until the archive flow
# deletes them by hand); grants exist only while the app does. The validator refuses to delete a
# managed folder.
resource "google_storage_managed_folder" "sqlite_app" {
  for_each = var.sqlite_backup_folders

  bucket = google_storage_bucket.sqlite_backups.name
  name   = "${each.value}/"
}

resource "google_storage_managed_folder_iam_member" "sqlite_app_litestream" {
  for_each = var.sqlite_apps

  bucket         = google_storage_bucket.sqlite_backups.name
  managed_folder = google_storage_managed_folder.sqlite_app[each.value].name
  # roles/storage.objectUser: objects get, list, create, delete (and update, restore,
  # multipart uploads); no IAM or retention settings. Litestream needs get, list, create and
  # delete (gs/replica_client.go).
  role   = "roles/storage.objectUser"
  member = "principal://iam.googleapis.com/projects/${local.project_number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/${each.value}/sa/litestream"
}
