# The nodes run as this service account, never as the Compute Engine default one. It may write logs and
# metrics (roles/container.defaultNodeServiceAccount) and pull images from this installation's registry.
# Whoever applies this needs the right to set IAM on the project and on the registry.
resource "google_service_account" "nodes" {
  account_id   = var.node_service_account_id
  display_name = "${var.name_prefix} GKE nodes"
}

resource "google_project_iam_member" "nodes_default" {
  project = var.project
  role    = "roles/container.defaultNodeServiceAccount"
  member  = google_service_account.nodes.member
}

resource "google_artifact_registry_repository_iam_member" "nodes_reader" {
  project    = var.project
  location   = google_artifact_registry_repository.images.location
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.reader"
  member     = google_service_account.nodes.member
}
