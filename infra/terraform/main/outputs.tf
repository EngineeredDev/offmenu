output "cluster_name" {
  description = "GKE cluster name."
  value       = google_container_cluster.offmenu.name
}

output "cluster_location" {
  description = "GKE cluster zone."
  value       = google_container_cluster.offmenu.location
}

output "cluster_dns_endpoint" {
  description = "IAM-gated DNS endpoint of the control plane."
  value       = google_container_cluster.offmenu.control_plane_endpoints_config[0].dns_endpoint_config[0].endpoint
}

output "registry" {
  description = "Docker registry path for app images."
  value       = "${google_artifact_registry_repository.images.location}-docker.pkg.dev/${var.project}/${google_artifact_registry_repository.images.repository_id}"
}

output "node_service_account" {
  description = "Service account the nodes run as."
  value       = google_service_account.nodes.email
}

output "manifests_bucket" {
  description = "Bucket Flux reads generated objects from."
  value       = google_storage_bucket.manifests.url
}

output "sqlite_backups_bucket" {
  description = "Bucket holding every sqlite app's Litestream replica, one managed folder per app."
  value       = google_storage_bucket.sqlite_backups.url
}

output "github_workload_identity_provider" {
  description = "Provider GitHub workflows authenticate through; null while there is no static app or inbox."
  value       = local.github_pool_enabled ? google_iam_workload_identity_pool_provider.github[0].name : null
}

output "static_bucket" {
  description = "Bucket holding every static app's releases and pointer, one managed folder per app."
  value       = google_storage_bucket.static.url
}

output "admin_registry_grants" {
  description = "Registry grants for an admin to run, when registry_iam_by_terraform is false."
  value = var.registry_iam_by_terraform || !local.github_enabled ? [] : concat(
    [for app in sort(keys(var.github_apps)) :
      "gcloud artifacts repositories add-iam-policy-binding ${var.name_prefix}-ci-${app} --project=${var.project} --location=${var.region} --role=roles/artifactregistry.writer --member=${local.github_member[app]} --condition=None"
    ],
    ["gcloud artifacts repositories add-iam-policy-binding ${var.name_prefix}-base --project=${var.project} --location=${var.region} --role=roles/artifactregistry.reader --member=${local.github_pool_members} --condition=None"],
  )
}
