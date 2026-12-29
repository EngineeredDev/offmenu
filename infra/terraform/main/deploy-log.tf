# The deploy log. One small JSON record per deploy, from every deploy path (laptop
# container and static deploys, the static apps' GitHub workflow), at
#   gs://offmenu-deploy-log-<project>/<app>/<UTC time>-<digest 12>.json
# Format and reader: infra/scripts/deploy-log.ts, `offmenu log <app>`.
#
# Append-only by two independent means:
# - A bucket retention policy. Until an object is older than the retention period it "cannot be
#   deleted or replaced", for every caller, project owners included; the attempt fails with
#   403 retentionPolicyNotMet (https://docs.cloud.google.com/storage/docs/bucket-lock, "Bucket
#   retention policies"). The policy is NOT locked: locking is irreversible, so it is
#   left to the owner of the project. Unlocked, anyone with storage.buckets.update
#   on the bucket (project editors) can shorten or remove it, so until the lock the guarantee
#   holds against app repositories, not against project editors acting on purpose.
# - Writers that can only create. A registered GitHub repository holds roles/storage.objectCreator
#   on its own app's managed folder only: "create objects. Does not give permission to view,
#   delete, or overwrite objects"
#   (https://docs.cloud.google.com/storage/docs/access-control/iam-roles); replacing an object
#   needs storage.objects.delete as well
#   (https://docs.cloud.google.com/storage/docs/access-control/iam-permissions). So a repository
#   can neither change a record nor write one under another app's folder: the folder a GitHub
#   record sits in proves which registered repository (or a project editor) wrote it. Laptop
#   deploys use the deployer's own Google identity (project editors), as for the other buckets.
#
# No object versioning: with versioning on, a retained live object "can still be made
# noncurrent" (bucket-lock page, "Object Versioning"), i.e. an overwrite would succeed and push the
# record aside. Without it, an overwrite is a replacement and the retention policy refuses it.
resource "google_storage_bucket" "deploy_log" {
  name     = "${var.name_prefix}-deploy-log-${var.project}"
  location = upper(var.region)

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  deletion_policy             = "PREVENT"

  # 400 days (400 x 86,400 s): a full year of history plus a month of slack for a yearly review.
  # The records are a few hundred bytes each, so the cost is nil; no lifecycle rule deletes them afterwards.
  retention_policy {
    retention_period = 34560000
    is_locked        = false
  }

  # Deleted objects stay restorable for 7 days (Google's default, stated). Only objects past
  # their retention period can be deleted at all.
  soft_delete_policy {
    retention_duration_seconds = 604800
  }

  labels = local.labels
}

# One folder per static app, sticky like the static bucket's folders (static.tf): an app that is
# removed keeps its records. The validator refuses to delete a managed folder, and a folder that
# holds retained records cannot be deleted anyway.
resource "google_storage_managed_folder" "deploy_log_app" {
  for_each = var.static_folders

  bucket = google_storage_bucket.deploy_log.name
  name   = "${each.value}/"
}

# Create only, on the app's own folder only, for exactly the repository the manifest registers.
resource "google_storage_managed_folder_iam_member" "deploy_log_writer" {
  for_each = var.static_github_apps

  bucket         = google_storage_bucket.deploy_log.name
  managed_folder = google_storage_managed_folder.deploy_log_app[each.key].name
  role           = "roles/storage.objectCreator"
  member         = "principalSet://iam.googleapis.com/${local.github_pool}/attribute.repository_id/${each.value}"

  depends_on = [google_iam_workload_identity_pool_provider.github]
}
