#!/usr/bin/env bash
# kubectl exec credential helper: prints a short-lived Google access token for the current gcloud
# login as an ExecCredential. Stands in for gke-gcloud-auth-plugin, which is not installed here.
set -euo pipefail
token="$(gcloud auth print-access-token)"
expiry="$(date -u -v+50M +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '+50 minutes' +%Y-%m-%dT%H:%M:%SZ)"
printf '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"%s","expirationTimestamp":"%s"}}\n' "$token" "$expiry"
