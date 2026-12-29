# The bucket Flux reads the generated objects from, and its only reader.
#
# infra/scripts/publish.ts writes gs://offmenu-manifests-<project>/offmenu/; Flux's
# source-controller in the cluster polls it (platform/flux/sync.yaml). The objects are generated
# and can always be regenerated, but Terraform treats the bucket as holding data anyway: it can
# neither delete it (deletion_policy) nor empty it (force_destroy), and every overwrite or delete
# keeps a noncurrent version to roll back to.
resource "google_storage_bucket" "manifests" {
  name     = "${var.name_prefix}-manifests-${var.project}"
  location = upper(var.region)

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  deletion_policy             = "PREVENT"

  versioning {
    enabled = true
  }

  # Keep the last 20 versions of each file for 30 days; the files are a few KB each.
  lifecycle_rule {
    condition {
      num_newer_versions = 20
      with_state         = "ARCHIVED"
    }
    action {
      type = "Delete"
    }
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

  # Preview requests are deleted by the preview step once
  # decided; this backstop deletes any left after 15 days (a parent that left the platform). Closed markers live 31
  # days, longer than GitHub's 30-day re-run window. Their noncurrent versions go a day later, not after 30.
  lifecycle_rule {
    condition {
      age            = 15
      matches_prefix = ["preview-requests/"]
      with_state     = "LIVE"
    }
    action {
      type = "Delete"
    }
  }
  lifecycle_rule {
    condition {
      age            = 31
      matches_prefix = ["preview-closed/"]
      with_state     = "LIVE"
    }
    action {
      type = "Delete"
    }
  }
  lifecycle_rule {
    condition {
      days_since_noncurrent_time = 1
      matches_prefix             = ["preview-requests/", "preview-closed/"]
      with_state                 = "ARCHIVED"
    }
    action {
      type = "Delete"
    }
  }

  labels = local.labels
}

# Reader: the Kubernetes ServiceAccount flux-system/source-controller itself, through Workload
# Identity Federation for GKE, with no Google service account in between. Federated
# identities reach Cloud Storage only on uniform-access buckets, as this one is
# (https://docs.cloud.google.com/iam/docs/federated-identity-supported-services, Cloud Storage).
#
# Two read-only grants, both on this bucket only:
# - roles/storage.objectViewer: storage.objects.get and .list, to index and fetch the files.
# - roles/storage.bucketViewer: storage.buckets.get. source-controller v1.10.1 checks that the
#   bucket exists before listing it (internal/bucket/gcp/gcp.go BucketExists calls
#   Bucket(...).Attrs, internal/controller/bucket_controller.go fetchEtagIndex), and objectViewer
#   does not include storage.buckets.get (`gcloud iam roles describe roles/storage.objectViewer`).
#   Flux's GCP guide names both roles: https://fluxcd.io/flux/integrations/gcp/, "For Google
#   Cloud Storage". bucketViewer also holds storage.buckets.list, which means nothing on a
#   bucket-level grant.
locals {
  # Project number, not id, in the principal (GKE "Workload Identity Federation for GKE",
  # principal identifiers).
  flux_source_principal = "principal://iam.googleapis.com/projects/${local.project_number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/flux-system/sa/source-controller"
}

resource "google_storage_bucket_iam_member" "manifests_flux_objects" {
  bucket = google_storage_bucket.manifests.name
  role   = "roles/storage.objectViewer"
  member = local.flux_source_principal
}

resource "google_storage_bucket_iam_member" "manifests_flux_bucket" {
  bucket = google_storage_bucket.manifests.name
  role   = "roles/storage.bucketViewer"
  member = local.flux_source_principal
}
