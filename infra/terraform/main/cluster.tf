resource "google_container_cluster" "offmenu" {
  name     = var.name_prefix
  location = var.zone

  network         = google_compute_network.vpc.id
  subnetwork      = google_compute_subnetwork.nodes.id
  networking_mode = "VPC_NATIVE"

  ip_allocation_policy {
    cluster_secondary_range_name  = google_compute_subnetwork.nodes.secondary_ip_range[0].range_name
    services_secondary_range_name = google_compute_subnetwork.nodes.secondary_ip_range[1].range_name
  }

  # No master_ipv4_cidr_block: GKE uses Private Service Connect and puts the control plane's
  # internal endpoint in the nodes subnet, so no VPC peering is created.
  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = true
  }

  # The DNS endpoint can be reached from outside the network; Google IAM decides who may use it.
  # The IP endpoints stay on for the nodes, but the public IP endpoint is off (above).
  control_plane_endpoints_config {
    dns_endpoint_config {
      allow_external_traffic = true
    }
    ip_endpoints_config {
      enabled = true
    }
  }

  # No cidr_blocks: only the cluster's own node and pod ranges reach the internal IP endpoint.
  master_authorized_networks_config {
    gcp_public_cidrs_access_enabled      = false
    private_endpoint_enforcement_enabled = true
  }

  datapath_provider = "ADVANCED_DATAPATH"

  release_channel {
    channel = "REGULAR"
  }

  workload_identity_config {
    workload_pool = "${var.project}.svc.id.goog"
  }

  enable_shielded_nodes = true
  deletion_protection   = true

  # No initial_node_count, node_config or remove_default_node_pool: GKE 1.36.4-gke.1469000+
  # creates the cluster with no default pool (provider 8.11 deprecates remove_default_node_pool).
  # The REGULAR channel default is newer than that, so no default pool, and no node running as
  # the Compute Engine default service account, ever exists.

  resource_labels = local.labels
}

resource "google_container_node_pool" "primary" {
  name     = "${var.name_prefix}-pool"
  cluster  = google_container_cluster.offmenu.id
  location = var.zone

  # Exactly one node. No autoscaling block, so the pool never grows on its own.
  node_count = 1

  management {
    auto_repair  = true
    auto_upgrade = true
  }

  network_config {
    enable_private_nodes = true
  }

  node_config {
    machine_type    = "e2-standard-4"
    disk_type       = "pd-balanced"
    disk_size_gb    = 50
    image_type      = "COS_CONTAINERD"
    service_account = google_service_account.nodes.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
    resource_labels = local.labels

    metadata = {
      disable-legacy-endpoints = "true"
    }

    shielded_instance_config {
      enable_secure_boot          = true
      enable_integrity_monitoring = true
    }

    workload_metadata_config {
      mode = "GKE_METADATA"
    }
  }

  # A node that starts before its account has these roles cannot pull images or send logs.
  depends_on = [
    google_project_iam_member.nodes_default,
    google_artifact_registry_repository_iam_member.nodes_reader,
  ]
}
