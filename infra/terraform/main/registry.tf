resource "google_artifact_registry_repository" "images" {
  repository_id = var.name_prefix
  location      = var.region
  format        = "DOCKER"
  description   = "${var.name_prefix} app images"
  # Holds every app image: Terraform must never delete it.
  deletion_policy = "PREVENT"

  labels = local.labels
}
