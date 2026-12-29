# The reaper's warning records, for the portal's security pages.
#
# One grant, off by default: roles/storage.objectViewer on the reaper's managed folder warnings/ of the manifests bucket
# (reaper.tf) for the portal's Kubernetes ServiceAccount portal/platform-reader. Read-only. A record holds the app, the
# kind of warning and its times, and the owner and co-owner addresses; no visitor. For an
# archived app the manifest and the index entry are gone, so with this grant a compromised portal could read those
# addresses, which it cannot without the grant. The portal shows only the kind and times, and the sentence the reaper wrote from the
# app's name and dates, never an address.
#
# A switch, not a manifest read: the manifest's `platform.read` takes the three reads of platform-readers.tf. To turn it
# on, a person creates platform-warnings.auto.tfvars.json containing {"portal_reads_warnings": true} (the repository
# holds no such file), reviews the plan and applies it; the portal shows the warnings within its cache time (60 s). The plan
# validator accepts this grant only for the portal, only on warnings/ of the manifests bucket, only with this role and no
# condition, and only while the variable is true.
#
# The portal reads each record directly by name (storage.objects.get), which this grant allows. It lists the folder
# (storage.objects.list with prefix warnings/) only for an admin's list page, to find the records of apps no longer in the
# index. Nothing in this repository shows that the list is allowed under a folder-level grant. If it is not, that section
# of the page says "unavailable" and nothing else changes. Do not answer that with a bucket-level grant: it would let the
# portal list and read more of the manifests bucket than this folder.
variable "portal_reads_warnings" {
  description = "true gives the portal's platform-reader read access to the reaper's warning records (warnings/ of the manifests bucket). The portal shows them; with false it says they are not available."
  type        = bool
  default     = false
}

resource "google_storage_managed_folder_iam_member" "platform_reader_warnings" {
  count = var.portal_reads_warnings ? 1 : 0

  bucket         = google_storage_bucket.manifests.name
  managed_folder = google_storage_managed_folder.warnings.name
  role           = "roles/storage.objectViewer"
  member         = "principal://iam.googleapis.com/projects/${local.project_number}/locations/global/workloadIdentityPools/${var.project}.svc.id.goog/subject/ns/portal/sa/platform-reader"
}
