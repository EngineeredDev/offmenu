resource "google_storage_bucket" "state" {
  name     = var.state_bucket_name
  location = upper(var.region)

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  # Holds the main root's state: Terraform must never delete it.
  deletion_policy = "PREVENT"

  versioning {
    enabled = true
  }

  labels = local.labels
}
