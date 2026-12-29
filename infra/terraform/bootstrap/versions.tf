terraform {
  required_version = "= 1.17.2"

  # Local state. Pass -backend-config=path=<state file outside the repo> at init.
  backend "local" {}

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "= 8.11.0"
    }
  }
}
