output "state_bucket" {
  description = "GCS bucket that holds the main root's state."
  value       = google_storage_bucket.state.name
}
