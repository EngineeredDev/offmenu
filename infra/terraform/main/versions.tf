terraform {
  required_version = "= 1.17.2"

  # Partial configuration: bucket and prefix are passed with -backend-config at init.
  backend "gcs" {}

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "= 8.11.0"
    }
  }
}
