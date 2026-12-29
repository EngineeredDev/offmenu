#!/usr/bin/env bash
# Lists a tier 1 app's outbound connections from its egress proxy's log. Read-only.
# Same shape as platform/egress/lookups.sh.
#
#   platform/tier1/connections.sh --context <ctx containing cluster.context> <app> [--since 24h] [--raw]
#
# Default: one line per decision and target, with a count, busiest first. Decisions:
#   allow               CONNECT to an allowed host accepted (its TLS check is the "tls" line)
#   refuse-host         CONNECT to a host not on the list, an IP address or another port: 403
#   refuse-not-connect  a plain-HTTP request through the proxy: 403
#   refuse-sni          TLS inside an accepted tunnel named another host (or none, or was not TLS): closed
#   allow-sts, allow-secret, refuse-google   the secrets fetcher's requests (listener "google")
# --raw prints the JSON lines (log_type offmenu-egress) with their time instead.
# Source: `kubectl logs` of the proxy pods, as far back as their current and previous container
# logs. Older history: Cloud Logging.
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

args=(-n "$app" logs -l app.kubernetes.io/name=offmenu-egress-proxy --tail=-1 --max-log-requests 4)
[[ -n "$since" ]] && args+=(--since "$since")
lines="$("$kubectl_bin" --context "$ctx" --request-timeout=60s "${args[@]}" | grep -F '"log_type":"offmenu-egress"' | grep -F "\"app\":\"$app\"" || true)"

if ((raw)); then
  printf '%s\n' "$lines"
  exit 0
fi
printf '%s\n' "$lines" | awk '
  function field(name,   m) { if (match($0, "\"" name "\":\"[^\"]*\"")) { m = substr($0, RSTART, RLENGTH); sub("^\"" name "\":\"", "", m); sub("\"$", "", m); return m } return "-" }
  /log_type/ {
    listener = field("listener"); decision = field("decision"); target = field("authority")
    if (listener == "google") target = field("path")
    if (listener == "tls") target = target " sni=" field("sni")
    count[decision "  " listener "  " target]++
  }
  END { for (k in count) printf "%7d  %s\n", count[k], k }
' | sort -rn
