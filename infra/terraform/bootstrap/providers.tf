provider "google" {
  project               = var.project
  region                = var.region
  zone                  = var.zone
  billing_project       = var.project
  user_project_override = true
  default_labels        = local.labels
}
