#!/usr/bin/env bash
# Writes a kubeconfig for the platform's cluster that reaches the control plane through its
# IAM-gated DNS endpoint and gets its token from kube-token.sh (no gke-gcloud-auth-plugin).
#
#   infra/scripts/kubeconfig.sh [output file]     default: the configuration's cluster.kubeconfig
#
# The project, zone, cluster and context come from the platform configuration,
# read with platform/config.sh.
# Reads the endpoint with one read-only `gcloud container clusters describe`. Writes only the
# output file (mode 600), with one cluster, user and context, all named after cluster.context.
# Never touches ~/.kube/config or gcloud's configuration. Re-run it if the repo moves: the
# kubeconfig holds the absolute path of kube-token.sh.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd -P)
repo_root=$(cd "$here/../.." && pwd -P)
source "$repo_root/platform/config.sh"

project=$(config gcp.project)
zone=$(config gcp.zone)
cluster=$(config cluster.name)
context=$(config cluster.context)
kubeconfig=$(config cluster.kubeconfig)
out=${1:-${kubeconfig/#\~/$HOME}}

token_helper="$here/kube-token.sh"
[[ -x $token_helper ]] || { echo "not executable: $token_helper" >&2; exit 1; }

mkdir -p "$(dirname "$out")"
out_abs="$(cd "$(dirname "$out")" && pwd -P)/$(basename "$out")"
if [[ $out_abs == "$(cd "$HOME" && pwd -P)/.kube/config" ]]; then
  echo "refusing to write ~/.kube/config; pass another path" >&2
  exit 1
fi

endpoint=$(gcloud container clusters describe "$cluster" --zone "$zone" --project "$project" \
  --format='value(controlPlaneEndpointsConfig.dnsEndpointConfig.endpoint)')
[[ $endpoint == *.gke.goog ]] || { echo "unexpected DNS endpoint: '$endpoint'" >&2; exit 1; }

umask 077
tmp=$(mktemp "$out_abs.XXXXXX")
trap 'rm -f "$tmp"' EXIT
# No certificate-authority-data: the DNS endpoint serves a publicly trusted certificate.
cat >"$tmp" <<EOF
apiVersion: v1
kind: Config
clusters:
- name: $context
  cluster:
    server: https://$endpoint
contexts:
- name: $context
  context:
    cluster: $context
    user: $context-gcloud
current-context: $context
users:
- name: $context-gcloud
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: $token_helper
      interactiveMode: Never
      provideClusterInfo: false
EOF
chmod 600 "$tmp"
mv "$tmp" "$out_abs"
trap - EXIT
echo "wrote $out_abs (server https://$endpoint, context $context)"
