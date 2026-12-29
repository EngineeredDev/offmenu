# Installation values. No defaults: every installation sets them in installation.auto.tfvars.json.
variable "project" {
  description = "GCP project that holds every resource of the installation."
  type        = string
  # The example's ID is not reserved, so it may be a stranger's project.
  validation {
    condition     = var.project != "not-a-google-project"
    error_message = "This is the example project: put your own installation's values in installation.auto.tfvars.json first."
  }
}

variable "project_number" {
  description = "Number of that GCP project; Workload Identity principals name the project by number."
  type        = string
  validation {
    condition     = can(regex("^[0-9]+$", var.project_number))
    error_message = "project_number is the numeric project number, not the project ID."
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
  description = "Labels on every GCP resource that supports them (provider default_labels and resource labels)."
  type        = map(string)
}

variable "name_prefix" {
  description = "Prefix of the cluster, node pool, registry, buckets, secrets, service accounts and Workload Identity pools."
  type        = string
}

variable "domain" {
  description = "Domain whose subdomains serve the apps; the tier 1 buckets allow CORS from https://<app>.<domain>."
  type        = string
}

variable "vpc_name" {
  description = "Name of the VPC network."
  type        = string
}

variable "subnet_name" {
  description = "Name of the nodes subnet."
  type        = string
}

variable "router_name" {
  description = "Name of the Cloud Router."
  type        = string
}

variable "nat_name" {
  description = "Name of the Cloud NAT."
  type        = string
}

variable "pods_range_name" {
  description = "Name of the subnet's secondary range for pods."
  type        = string
}

variable "services_range_name" {
  description = "Name of the subnet's secondary range for services."
  type        = string
}

variable "subnet_cidr" {
  description = "Primary range of the nodes subnet; must not overlap any other subnet that may be peered."
  type        = string
}

variable "pods_cidr" {
  description = "Secondary range for pods."
  type        = string
}

variable "services_cidr" {
  description = "Secondary range for services."
  type        = string
}

variable "node_service_account_id" {
  description = "Account ID of the service account reserved for the nodes."
  type        = string
}

variable "github_owner" {
  description = "GitHub user or organization that owns the manifest repository."
  type        = string
}

variable "manifests_repository" {
  description = "Name of the manifest repository (without the owner)."
  type        = string
}

variable "manifests_repository_id" {
  description = "Numeric GitHub ID of the manifest repository."
  type        = string
  validation {
    condition     = can(regex("^[1-9][0-9]{0,19}$", var.manifests_repository_id))
    error_message = "manifests_repository_id is a numeric GitHub repository ID."
  }
}

variable "manifests_branch" {
  description = "Branch of the manifest repository whose workflows may publish."
  type        = string
  default     = "main"
}

variable "deploy_branch" {
  description = "Branch of an app repository whose workflow runs may deploy."
  type        = string
  default     = "main"
}

variable "workflow_dir" {
  description = "Folder of GitHub workflow files in a repository."
  type        = string
  default     = ".github/workflows"
}

variable "github_oidc_issuer" {
  description = "Issuer URL of GitHub Actions identity tokens."
  type        = string
  default     = "https://token.actions.githubusercontent.com"
}

# Both from sqlite-apps.auto.tfvars.json (infra/scripts/sqlite-apps.ts), never by hand.
variable "sqlite_apps" {
  description = "Apps with database: sqlite in apps/: each gets a grant on its backup folder."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for a in var.sqlite_apps : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", a)) && length(a) <= 20])
    error_message = "sqlite_apps holds app names only."
  }
}

variable "sqlite_backup_folders" {
  description = "Every app that ever had database: sqlite: its backup folder stays after the app is removed."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for a in var.sqlite_backup_folders : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", a)) && length(a) <= 20])
    error_message = "sqlite_backup_folders holds app names only."
  }
  validation {
    condition     = length(setsubtract(var.sqlite_apps, var.sqlite_backup_folders)) == 0
    error_message = "every app in sqlite_apps needs its folder in sqlite_backup_folders."
  }
}

# Both from github-apps.auto.tfvars.json (infra/scripts/github-apps.ts), never by hand.
variable "github_apps" {
  description = "Apps whose source is a GitHub repository: app name -> numeric repository ID. Each gets write on its own inbox."
  type        = map(string)
  default     = {}
  validation {
    condition = alltrue([for app, id in var.github_apps :
      can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", app)) && length(app) <= 20 && can(regex("^[1-9][0-9]{0,19}$", id))
    ])
    error_message = "github_apps maps app names to numeric GitHub repository IDs."
  }
}

variable "github_inboxes" {
  description = "Every app that ever had source.githubRepositoryId: its inbox repository and request folder stay after the app is removed."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for a in var.github_inboxes : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", a)) && length(a) <= 20])
    error_message = "github_inboxes holds app names only."
  }
  validation {
    condition     = length(setsubtract(keys(var.github_apps), var.github_inboxes)) == 0
    error_message = "every app in github_apps needs its inbox in github_inboxes."
  }
}

variable "registry_iam_by_terraform" {
  description = "Plan the Artifact Registry repository grants of github.tf. Only for an apply by someone allowed to set IAM on those repositories."
  type        = bool
  default     = false
}

# 2.6. All three from static-apps.auto.tfvars.json (infra/scripts/static-apps.ts), never by hand.
variable "static_apps" {
  description = "Apps with type: static in apps/: each pod gets read on its folder in the static bucket."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for a in var.static_apps : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", a)) && length(a) <= 20])
    error_message = "static_apps holds app names only."
  }
}

variable "static_folders" {
  description = "Every app that ever was a static app: its folder (releases, release log) stays after the app is removed."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for a in var.static_folders : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", a)) && length(a) <= 20])
    error_message = "static_folders holds app names only."
  }
  validation {
    condition     = length(setsubtract(var.static_apps, var.static_folders)) == 0
    error_message = "every app in static_apps needs its folder in static_folders."
  }
}

variable "static_github_apps" {
  description = "Static apps built on GitHub: app name -> numeric repository ID. Each repository gets write on its own folder."
  type        = map(string)
  default     = {}
  validation {
    condition = alltrue([for app, id in var.static_github_apps :
      contains(var.static_apps, app) && can(regex("^[1-9][0-9]{0,19}$", id))
    ])
    error_message = "static_github_apps maps static apps to numeric GitHub repository IDs."
  }
}

# From platform-readers.auto.tfvars.json (infra/scripts/platform-readers.ts), never by hand.
variable "platform_readers" {
  description = "Apps with declared platform access (manifest platform.read): app name -> what it may read (apps, deploys, visits). Only the portal."
  type        = map(list(string))
  default     = {}
  validation {
    condition     = alltrue([for app in keys(var.platform_readers) : app == "portal"])
    error_message = "only the app named portal may read platform data (manifest/schema.json, platform)."
  }
  validation {
    condition     = alltrue([for app, reads in var.platform_readers : length(reads) > 0 && alltrue([for r in reads : contains(["apps", "deploys", "visits"], r)])])
    error_message = "platform_readers lists apps, deploys or visits for each reader."
  }
}

# Both from tier1-apps.auto.tfvars.json (infra/scripts/tier1-apps.ts), never by hand.
variable "tier1_secrets" {
  description = "Tier 1 apps in apps/ with secrets: app name -> declared secret names. Each name gets a grant for the app's own secrets ServiceAccount."
  type        = map(list(string))
  default     = {}
  validation {
    condition = alltrue([for app, names in var.tier1_secrets :
      can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", app)) && length(app) <= 20 && length(names) > 0 &&
      alltrue([for n in names : can(regex("^[A-Z][A-Z0-9_]{0,63}$", n))])
    ])
    error_message = "tier1_secrets maps app names to secret names (A-Z, 0-9, _)."
  }
}

variable "tier1_secret_ids" {
  description = "Every <app>/<NAME> ever declared: its secret holds a value and stays after the declaration is removed."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for id in var.tier1_secret_ids : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*/[A-Z][A-Z0-9_]{0,63}$", id)) && length(split("/", id)[0]) <= 20])
    error_message = "tier1_secret_ids holds <app>/<NAME> pairs only."
  }
  validation {
    condition     = alltrue(flatten([for app, names in var.tier1_secrets : [for n in names : contains(var.tier1_secret_ids, "${app}/${n}")]]))
    error_message = "every declared secret in tier1_secrets needs its <app>/<NAME> in tier1_secret_ids."
  }
}

# Both from tier1-apps.auto.tfvars.json (infra/scripts/tier1-apps.ts), never by hand.
variable "tier1_buckets" {
  description = "Tier 1 apps in apps/ with bucket: true: each gets its service account <name_prefix>-f-<app> and its grant on its bucket."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for app in var.tier1_buckets : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", app)) && length(app) <= 20])
    error_message = "tier1_buckets holds app names."
  }
  validation {
    condition     = alltrue([for app in var.tier1_buckets : contains(var.tier1_bucket_ids, app)])
    error_message = "every app in tier1_buckets needs its bucket in tier1_bucket_ids."
  }
}

variable "tier1_bucket_ids" {
  description = "Every app that ever had bucket: true: its bucket holds data and stays after the declaration is removed."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for app in var.tier1_bucket_ids : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", app)) && length(app) <= 20])
    error_message = "tier1_bucket_ids holds app names."
  }
}

# Both from preview-apps.auto.tfvars.json (infra/scripts/preview-apps.ts), never by hand.
variable "preview_static_slots" {
  description = "Slot folders <app>-pv1 to <app>-pv5 of every static app that ever had previews: true: each folder in the static bucket, its fetcher's read and the preview step's write."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for s in var.preview_static_slots : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*-pv[1-5]$", s)) && length(s) <= 20])
    error_message = "preview_static_slots holds slot folders <app>-pv<1-5> of at most 20 characters."
  }
}

variable "preview_repositories" {
  description = "Static apps with previews: true built on GitHub, with a repository of their own: app name -> numeric repository ID. The provider previews admits these repositories; each creates requests in its own app's folder."
  type        = map(string)
  default     = {}
  validation {
    condition = alltrue([for app, id in var.preview_repositories :
      can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", app)) && length(app) <= 16 && can(regex("^[1-9][0-9]{0,19}$", id))
    ])
    error_message = "preview_repositories maps app names of at most 16 characters to numeric GitHub repository IDs."
  }
  validation {
    condition     = alltrue([for app, id in var.preview_repositories : alltrue([for k in [1, 2, 3, 4, 5] : contains(var.preview_static_slots, "${app}-pv${k}")])])
    error_message = "every app in preview_repositories needs its five slots in preview_static_slots."
  }
  validation {
    condition     = alltrue([for app, id in var.preview_repositories : contains(keys(var.static_github_apps), app)])
    error_message = "every app in preview_repositories is a static app built on GitHub (static_github_apps): its deploy log folder exists."
  }
}
