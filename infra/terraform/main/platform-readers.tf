# Declared platform access, the first use of it.
#
# The portal reads data about every app. What it may read is declared in its manifest
# (`platform.read`, allowed only for the app named portal, whose manifest always needs a code
# owner) and reaches Terraform through platform-readers.auto.tfvars.json, written by
# infra/scripts/platform-readers.ts and committed, so a grant is a reviewed plan.
#
# Identity: the Kubernetes ServiceAccount <app>/platform-reader itself (Workload Identity
# Federation for GKE, no Google service account; same principal form as sqlite.tf). The generator
# gives that account and the projected token only to an app that declares `platform.read`, and the
# admission policy allows it only in namespace portal (platform/flux/admission/policy.yaml).
#
# One grant per declared read, each the narrowest that works:
#   apps     roles/storage.objectViewer on the managed folder portal/ of the manifests bucket: the
#            app index portal/apps.json, written by the publisher (below). Not offmenu/, releases/
#            or sleep/.
#   deploys  roles/storage.legacyBucketReader on the deploy log bucket: list only (object names and
#            creation times: <app>/<time>-<digest 12>.json), no storage.objects.get, so the records
#            and the deployer addresses in them stay unreadable. The reaper holds the same grant
#            (reaper.tf, where the role is explained). Bucket level, because laptop deploys of
#            container apps write <app>/ of any app and only static apps have managed folders.
#   visits   roles/storage.objectViewer on the managed folder state/ of the access log bucket: the
#            summary only (last visit per app, no visitor). Never records/, which name visitors.
#
# The index: a managed folder portal/ over a new prefix of the manifests bucket, written by the
# manifest publisher (manifest-publish.tf) like offmenu/. Flux reads only offmenu/
# (platform/flux/sync.yaml), so nothing under portal/ ever reaches the cluster. Laptop publishes
# (project editors) write it too. The folder and the publisher's grant exist whatever the
# readers are: every publish writes the index.
locals {
  platform_reader = { for app, reads in var.platform_readers :
    app => "principal://iam.googleapis.com/projects/${local.project_number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/${app}/sa/platform-reader"
  }
  platform_reads = { for app, reads in var.platform_readers : app => toset(reads) }
}

resource "google_storage_managed_folder" "portal" {
  bucket = google_storage_bucket.manifests.name
  name   = "portal/"
}

# roles/storage.objectUser, as on offmenu/: overwriting the index needs create and delete.
resource "google_storage_managed_folder_iam_member" "manifests_publish_portal" {
  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.portal.name
  role           = "roles/storage.objectUser"
  member         = local.manifests_publisher

  depends_on = [google_iam_workload_identity_pool_provider.manifests]
}

resource "google_storage_managed_folder_iam_member" "platform_reader_apps" {
  for_each = { for app, reads in local.platform_reads : app => app if contains(reads, "apps") }

  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.portal.name
  role           = "roles/storage.objectViewer"
  member         = local.platform_reader[each.key]
}

resource "google_storage_bucket_iam_member" "platform_reader_deploys" {
  for_each = { for app, reads in local.platform_reads : app => app if contains(reads, "deploys") }

  bucket = google_storage_bucket.deploy_log.name
  role   = "roles/storage.legacyBucketReader"
  member = local.platform_reader[each.key]
}

resource "google_storage_managed_folder_iam_member" "platform_reader_visits" {
  for_each = { for app, reads in local.platform_reads : app => app if contains(reads, "visits") }

  bucket         = google_storage_bucket.access_log.name
  managed_folder = google_storage_managed_folder.access_log["state/"].name
  role           = "roles/storage.objectViewer"
  member         = local.platform_reader[each.key]
}
