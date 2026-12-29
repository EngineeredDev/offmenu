#!/usr/bin/env bash
# Read-only timing helper for the acceptance run. Polls the cluster every 5 seconds
# until the hello app reaches a state, then prints how long that took since --since (the
# "published <time>" line of infra/scripts/publish.ts) and the Flux revisions involved.
#
#   test/wait-for.sh --context <ctx> --since <ISO time> appear    namespace, objects, pod Ready
#   test/wait-for.sh --context <ctx> --since <ISO time> medium    Deployment requests 250m / 512Mi, rolled out
#   test/wait-for.sh --context <ctx> --since <ISO time> gone      namespace hello deleted
#
# Gives up after 10 minutes (the acceptance limit is 5). Only `kubectl get` is used.
set -euo pipefail

usage() {
  echo "usage: $0 --context <ctx containing cluster.context> --since <ISO 8601 time> appear|medium|gone" >&2
  exit 2
}
ctx="" since="" state=""
while (($#)); do
  case "$1" in
    --context) [[ $# -ge 2 ]] || usage; ctx="$2"; shift 2 ;;
    --since) [[ $# -ge 2 ]] || usage; since="$2"; shift 2 ;;
    appear | medium | gone) state="$1"; shift ;;
    *) usage ;;
  esac
done
[[ -n "$ctx" && -n "$since" && -n "$state" ]] || usage

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
source "$repo_root/platform/config.sh"
cluster_context="$(config cluster.context)"
[[ "$ctx" == *"$cluster_context"* ]] || { echo "refusing: context '$ctx' does not contain '$cluster_context' (cluster.context)" >&2; exit 2; }
kubectl_bin="${KUBECTL:-$(cd "$repo_root" && mise which kubectl)}"
k() { "$kubectl_bin" --context "$ctx" --request-timeout=20s "$@"; }

start_epoch="$(node -e 'const t = Date.parse(process.argv[1]); if (Number.isNaN(t)) process.exit(1); console.log(Math.floor(t / 1000))' "$since")" ||
  { echo "--since is not a time: $since" >&2; exit 2; }

reached() {
  case "$state" in
    appear)
      [[ "$(k -n hello get deploy hello -o jsonpath='{.status.readyReplicas}' 2>/dev/null)" == 1 ]] &&
        k -n hello get service/hello httproute/hello securitypolicy/hello networkpolicy/default-deny >/dev/null 2>&1
      ;;
    medium)
      [[ "$(k -n hello get deploy hello -o jsonpath='{.spec.template.spec.containers[0].resources.requests.cpu} {.spec.template.spec.containers[0].resources.requests.memory} {.status.updatedReplicas} {.status.readyReplicas} {.status.replicas}' 2>/dev/null)" == "250m 512Mi 1 1 1" ]]
      ;;
    gone)
      ! k get namespace hello >/dev/null 2>&1
      ;;
  esac
}

deadline=$(($(date +%s) + 600))
until reached; do
  if (($(date +%s) > deadline)); then
    echo "TIMEOUT: hello did not reach '$state' within 10 minutes"
    k -n flux-system get bucket,kustomization -o wide || true
    exit 1
  fi
  sleep 5
done
now="$(date +%s)"
elapsed=$((now - start_epoch))
echo "REACHED '$state' at $(date -u +%Y-%m-%dT%H:%M:%SZ), $elapsed s after publish ($since)"
k -n flux-system get bucket offmenu-manifests -o jsonpath='bucket revision: {.status.artifact.revision}{"\n"}' || true
k -n flux-system get kustomization offmenu-apps -o jsonpath='applied revision: {.status.lastAppliedRevision}{"\n"}' || true
if ((elapsed <= 300)); then echo "PASS within 5 minutes"; else echo "FAIL: more than 5 minutes"; exit 1; fi
