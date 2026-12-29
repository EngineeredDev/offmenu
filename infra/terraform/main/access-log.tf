# The access log's history. The in-cluster collector (platform/accesslog/) reads Envoy's
# access log and writes it here; layout and queries:
#
#   records/<app>/<YYYY-MM-DD>/<flush time>-<4 hex>.ndjson   raw visit records, create-only
#   state/summary.json                                       heartbeat, cursors, gaps, last visit per app
#
# The records are personal data (who opened which app, when). They are kept 90 days: the idle
# rule needs 60 days of history (warning at day 60, sleep at day 75), and 90 days lets the summary
# be rebuilt from the records alone if it is ever lost, with two weeks to spare. Then a lifecycle
# rule deletes them. The summary holds app names and times only, no user.
#
# Writers: only the collector's Kubernetes ServiceAccount offmenu-access-log/collector (Workload
# Identity Federation for GKE, no Google service account; same principal form as sqlite.tf):
#   - records/: roles/storage.objectCreator. Create only: it can neither read, overwrite nor delete
#     history, so a compromised collector cannot erase visits;
#   - state/:   roles/storage.objectUser. The summary is overwritten every 10 minutes and read at
#     start.
# Readers: the reaper's scheduled report reads state/ only (reaper.tf), and so does the
# portal (platform-readers.tf, the last visit per app, never records/, which name
# visitors). A project editor can read every bucket of the project.
locals {
  access_log_collector = "principal://iam.googleapis.com/projects/${local.project_number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/offmenu-access-log/sa/collector"
}

resource "google_storage_bucket" "access_log" {
  name     = "${var.name_prefix}-access-log-${var.project}"
  location = upper(var.region)

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  deletion_policy             = "PREVENT"

  # Versioning as on every bucket of main (the validator requires it). Only the summary is ever
  # overwritten; its old versions go after one day. A record deleted by age becomes noncurrent
  # and goes one day later.
  versioning {
    enabled = true
  }

  # Raw records: 90 days. Only under records/, so the summary is never deleted by age.
  lifecycle_rule {
    condition {
      age            = 90
      matches_prefix = ["records/"]
    }
    action {
      type = "Delete"
    }
  }
  lifecycle_rule {
    condition {
      days_since_noncurrent_time = 1
      with_state                 = "ARCHIVED"
    }
    action {
      type = "Delete"
    }
  }

  # Deleted objects stay restorable for 7 days (Google's default, stated), so a record lives at
  # most 90 + 1 + 7 days.
  soft_delete_policy {
    retention_duration_seconds = 604800
  }

  labels = local.labels
}

resource "google_storage_managed_folder" "access_log" {
  for_each = toset(["records/", "state/"])

  bucket = google_storage_bucket.access_log.name
  name   = each.value
}

resource "google_storage_managed_folder_iam_member" "access_log_records_writer" {
  bucket         = google_storage_bucket.access_log.name
  managed_folder = google_storage_managed_folder.access_log["records/"].name
  role           = "roles/storage.objectCreator"
  member         = local.access_log_collector
}

resource "google_storage_managed_folder_iam_member" "access_log_state_writer" {
  bucket         = google_storage_bucket.access_log.name
  managed_folder = google_storage_managed_folder.access_log["state/"].name
  role           = "roles/storage.objectUser"
  member         = local.access_log_collector
}
