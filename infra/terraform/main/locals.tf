locals {
  # Required on every GCP resource that supports labels (rule 2).
  labels = var.labels

  # Workload Identity principals name the project by number (sqlite.tf; flux.tf predates this).
  project_number = var.project_number
}
