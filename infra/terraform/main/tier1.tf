# Tier 1 secrets.
#
# One Secret Manager secret per declared secret name of a tier 1 app, `offmenu-<app>-<NAME>`, and
# one grant on it: roles/secretmanager.secretAccessor for that app's own Kubernetes ServiceAccount
# `<app>/secrets` (Workload Identity Federation for GKE, no Google service account; the same
# principal form as sqlite.tf). Another app's identity, ns/<other>/sa/secrets, is a different
# principal and is refused by Google.
#
# Terraform creates the secret, never a version: the value is added by a person with
# `offmenu secret set <app> <NAME>` (gcloud secrets versions add, value on stdin), so no value is
# ever in Terraform's configuration, plan or state. The validator refuses
# google_secret_manager_secret_version outright.
#
# The sets come from the manifests: tier1-apps.auto.tfvars.json, written by
# infra/scripts/tier1-apps.ts and committed, so declaring a secret is a reviewed plan. A secret
# outlives its declaration (it holds a value): removing a name from a manifest removes the grant
# only; deleting the secret is a person's step.
locals {
  tier1_grants = merge([for app, names in var.tier1_secrets : { for name in names : "${app}/${name}" => app }]...)
}

resource "google_secret_manager_secret" "tier1" {
  for_each = var.tier1_secret_ids

  secret_id = "${var.name_prefix}-${split("/", each.value)[0]}-${split("/", each.value)[1]}"

  # One region, the cluster's: the value is stored only there (Google-managed encryption).
  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  deletion_protection = true
  labels              = merge(local.labels, { app = split("/", each.value)[0] })
}

resource "google_secret_manager_secret_iam_member" "tier1_fetcher" {
  for_each = local.tier1_grants

  secret_id = google_secret_manager_secret.tier1[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "principal://iam.googleapis.com/projects/${local.project_number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/${each.value}/sa/secrets"
}

# Manifest `bucket: true` (tier 1 only). Per app:
# one private bucket `offmenu-files-<app>-<project>`, one Google service account `offmenu-f-<app>`
# and one grant, roles/storage.objectUser on that bucket only. The account exists for an HMAC key
# (S3-compatible clients sign requests and URLs with it): a person creates the key with gcloud and
# stores its two halves as the app's secrets; Terraform never sees the key, which would land in its
# state. No grant on the service account itself (this login cannot set one), no project role.
#
# The bucket holds data: it stays in tier1_bucket_ids after `bucket` leaves the manifest, like a
# secret, and the validator refuses to delete it. The account and its grant follow the manifest.
resource "google_storage_bucket" "tier1_files" {
  for_each = var.tier1_bucket_ids

  name     = "${var.name_prefix}-files-${each.value}-${var.project}"
  location = upper(var.region)

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  deletion_policy             = "PREVENT"

  # An overwritten or deleted object stays 7 more days (versioning), then soft delete keeps it 7.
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
  soft_delete_policy {
    retention_duration_seconds = 604800
  }

  # A browser on the app's own page may read and upload with signed URLs; no other origin.
  cors {
    origin          = ["https://${each.value}.${var.domain}"]
    method          = ["GET", "HEAD", "PUT", "POST"]
    response_header = ["Content-Type", "Content-Disposition", "ETag", "Content-Range", "Accept-Ranges"]
    max_age_seconds = 3600
  }

  labels = merge(local.labels, { app = each.value })
}

resource "google_service_account" "tier1_files" {
  for_each = var.tier1_buckets

  account_id   = "${var.name_prefix}-f-${each.value}"
  display_name = "${var.name_prefix} ${each.value} bucket key"
  description  = "HMAC key identity of the ${var.name_prefix} app ${each.value}: object read and write on its own bucket only."
}

resource "google_storage_bucket_iam_member" "tier1_files" {
  for_each = var.tier1_buckets

  bucket = google_storage_bucket.tier1_files[each.value].name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.tier1_files[each.value].email}"
}
