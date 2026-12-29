# Installation values. No defaults: set them in installation.auto.tfvars.json.
variable "project" {
  description = "GCP project that holds every resource of the installation."
  type        = string
  # The example's ID is not reserved, so it may be a stranger's project.
  validation {
    condition     = var.project != "not-a-google-project"
    error_message = "This is the example project: put your own installation's values in installation.auto.tfvars.json first."
  }
}

variable "region" {
  description = "GCP region for regional resources."
  type        = string
}

variable "zone" {
  description = "GCP zone for the zonal cluster."
  type        = string
}

variable "labels" {
  description = "Labels on every GCP resource that supports them."
  type        = map(string)
}

variable "state_bucket_name" {
  description = "Globally unique name of the GCS bucket that holds the main root's state."
  type        = string
}
