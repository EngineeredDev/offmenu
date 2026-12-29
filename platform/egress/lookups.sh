#!/usr/bin/env bash
# Lists an app's DNS lookups from the forwarder's log. Read-only.
#
#   platform/egress/lookups.sh --context <ctx containing cluster.context> <app> [--since 24h] [--raw]
#
# Default: one line per distinct name and answer, with a count, busiest first. Names that are
# only the resolver's search-list expansions (`<name>.<ns>.svc.cluster.local` and so on, NXDOMAIN
# by design) are left out. --raw prints the matching log lines with their time instead.
# Source: `kubectl logs` of the forwarder pods, so it reaches back only as far as their current
# and previous container logs. Older history: Cloud Logging.
set -euo pipefail

usage() { echo "usage: $0 --context <context containing cluster.context> <app> [--since <duration>] [--raw]" >&2; exit 2; }
ctx="" app="" since="" raw=0
while (($#)); do
  case "$1" in
    --context) [[ $# -ge 2 ]] || usage; ctx="$2"; shift 2 ;;
    --since) [[ $# -ge 2 ]] || usage; since="$2"; shift 2 ;;
    --raw) raw=1; shift ;;
    -h | --help) usage ;;
    -*) usage ;;
    *) [[ -z "$app" ]] || usage; app="$1"; shift ;;
  esac
done
[[ -n "$ctx" && -n "$app" ]] || usage
[[ "$app" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || { echo "not an app name: $app" >&2; exit 2; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
source "$repo_root/platform/config.sh"
cluster_context="$(config cluster.context)"
[[ "$ctx" == *"$cluster_context"* ]] || { echo "refusing: context '$ctx' does not contain '$cluster_context' (cluster.context)" >&2; exit 2; }
kubectl_bin="${KUBECTL:-$(cd "$repo_root" && mise which kubectl)}"

args=(-n offmenu-dns logs -l app.kubernetes.io/name=offmenu-dns --tail=-1 --timestamps --max-log-requests 10)
[[ -n "$since" ]] && args+=(--since "$since")
lines="$("$kubectl_bin" --context "$ctx" --request-timeout=60s "${args[@]}" | grep -F " ns=$app " || true)"

if ((raw)); then
  printf '%s\n' "$lines"
  exit 0
fi
printf '%s\n' "$lines" | awk -v ns="$app" '
  match($0, / name=[^ ]+/) {
    name = substr($0, RSTART + 6, RLENGTH - 6)
    match($0, / rcode=[A-Z]+/); rcode = substr($0, RSTART + 7, RLENGTH - 7)
    match($0, / type=[A-Z0-9]+/); type = substr($0, RSTART + 6, RLENGTH - 6)
    if (rcode == "NXDOMAIN" && name ~ /\.cluster\.local\.$/ && name !~ /^[^.]+\.[^.]+\.svc\.cluster\.local\.$/) next
    count[name " " type " " rcode]++
  }
  END { for (k in count) printf "%7d  %s\n", count[k], k }
' | sort -rn
