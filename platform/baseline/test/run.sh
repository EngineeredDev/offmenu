#!/usr/bin/env bash
# Acceptance check for Builds offmenu-baseline-test from the baseline template plus a
# policy-free peer namespace, then probes from a restricted pod in the test namespace.
#
#   run.sh --context <ctx> [run]     create or update both namespaces and run the checks
#   run.sh --context <ctx> cleanup   delete both namespaces, nothing else
#
# The context name must contain the configuration's cluster.context. Exits non-zero if any check fails.
set -euo pipefail

TEST_NS=offmenu-baseline-test
PEER_NS=offmenu-baseline-peer

usage() {
  echo "usage: $0 --context <context containing cluster.context> [run|cleanup]" >&2
  exit 2
}

ctx=""
mode=run
while (($#)); do
  case "$1" in
    --context) [[ $# -ge 2 ]] || usage; ctx="$2"; shift 2 ;;
    --context=*) ctx="${1#--context=}"; shift ;;
    run | cleanup) mode="$1"; shift ;;
    -h | --help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

[[ -n "$ctx" ]] || { echo "refusing: --context is required" >&2; exit 2; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
source "$repo_root/platform/config.sh"
cluster_context="$(config cluster.context)"
[[ "$ctx" == *"$cluster_context"* ]] || { echo "refusing: context '$ctx' does not contain '$cluster_context' (cluster.context)" >&2; exit 2; }

# The repo pins kubectl with mise; fall back to PATH only when mise is absent.
if [[ -n "${KUBECTL:-}" ]]; then
  kubectl_bin="$KUBECTL"
elif command -v mise >/dev/null 2>&1; then
  kubectl_bin="$(cd "$repo_root" && mise which kubectl)"
else
  kubectl_bin="$(command -v kubectl)"
fi

k() { "$kubectl_bin" --context "$ctx" --request-timeout=30s "$@"; }
# For wait and delete --wait, which carry their own --timeout; --request-timeout would cut them.
kw() { "$kubectl_bin" --context "$ctx" "$@"; }

k config get-contexts "$ctx" >/dev/null 2>&1 || { echo "refusing: context '$ctx' not in kubeconfig" >&2; exit 2; }

if [[ "$mode" == cleanup ]]; then
  kw delete namespace "$TEST_NS" "$PEER_NS" --ignore-not-found --wait=true --timeout=180s
  exit 0
fi

failures=0
pass() { printf 'PASS  %s\n      %s\n' "$1" "$2"; }
fail() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; failures=$((failures + 1)); }
info() { printf 'INFO  %s\n      %s\n' "$1" "$2"; }

# probe <ns> <pod> <url> [curl args...]: sets code (HTTP status, 000 if none), rc (curl exit
# code: 6 = DNS failure, 7 = refused, 28 = timeout) and err (curl's message).
probe() {
  local ns="$1" pod="$2" url="$3" out
  shift 3
  out="$(k exec -n "$ns" "$pod" -- curl -sS -k -o /dev/null \
    -w '\nHTTP_CODE=%{http_code} CURL_EXIT=%{exitcode}\n' \
    --connect-timeout 4 --max-time 6 "$@" "$url" 2>&1)" || true
  code=000 rc=unknown
  [[ "$out" =~ HTTP_CODE=([0-9]{3}) ]] && code="${BASH_REMATCH[1]}"
  [[ "$out" =~ CURL_EXIT=([0-9]+) ]] && rc="${BASH_REMATCH[1]}"
  err="$(printf '%s' "$out" | grep -v -e '^HTTP_CODE=' -e '^$' | tr '\n' ' ' || true)"
}

# expect_blocked <label> <url> <control: required|info> [curl args...]
# Probes from the test client (must get no HTTP response), then from the peer client (the
# control: must get one, or a "blocked" result proves nothing).
expect_blocked() {
  local label="$1" url="$2" control="$3" t_code t_rc t_err
  shift 3
  probe "$TEST_NS" client "$url" "$@"
  t_code="$code" t_rc="$rc" t_err="$err"
  probe "$PEER_NS" client "$url" "$@"
  local evidence="test: http=$t_code curl_rc=$t_rc ${t_err} | control from $PEER_NS: http=$code curl_rc=$rc ${err}"
  if [[ "$t_code" != 000 ]]; then
    fail "$label" "$evidence"
  elif [[ "$t_rc" == 6 ]]; then
    fail "$label" "blocked only because DNS failed; $evidence"
  elif [[ "$code" == 000 && "$control" == required ]]; then
    fail "$label" "inconclusive, target unreachable even without policy; $evidence"
  else
    pass "$label" "$evidence"
  fi
}

echo "== setup (context $ctx)"
k apply -k "$here/namespace"
k apply -f "$here/peer.yaml"
k apply -f "$here/test-pods.yaml"

echo "== waiting for pods"
wait_ok=1
for target in "$PEER_NS server" "$PEER_NS client" "$TEST_NS client" "$TEST_NS server"; do
  read -r ns pod <<<"$target"
  if ! kw wait -n "$ns" --for=condition=Ready "pod/$pod" --timeout=180s; then
    wait_ok=0
    k get pod -n "$ns" "$pod" -o wide || true
    k get events -n "$ns" --field-selector "involvedObject.name=$pod" || true
  fi
done
if [[ $wait_ok != 1 ]]; then
  fail "pods ready" "a fixture pod did not become Ready; see output above"
  echo "RESULT: FAIL ($failures)"
  exit 1
fi

echo "== checks"

sa_automount="$(k get sa default -n "$TEST_NS" -o jsonpath='{.automountServiceAccountToken}')"
if [[ "$sa_automount" == false ]]; then
  pass "default ServiceAccount has automount off" "automountServiceAccountToken=$sa_automount"
else
  fail "default ServiceAccount has automount off" "automountServiceAccountToken='$sa_automount'"
fi

if k exec -n "$TEST_NS" client -- test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token; then
  pass "no service account token in the client pod" "/var/run/secrets/kubernetes.io/serviceaccount/token absent"
else
  fail "no service account token in the client pod" "token file present: $(k get pod -n "$TEST_NS" client -o jsonpath='{.spec.volumes[*].name}')"
fi

probe "$TEST_NS" client https://api.github.com
if [[ "$code" == 200 ]]; then
  pass "public HTTPS: https://api.github.com" "http=$code"
else
  fail "public HTTPS: https://api.github.com" "http=$code curl_rc=$rc $err"
fi

expect_blocked "metadata server 169.254.169.254:80" \
  http://169.254.169.254/computeMetadata/v1/project/project-id required -H 'Metadata-Flavor: Google'
expect_blocked "metadata server by name metadata.google.internal" \
  http://metadata.google.internal/computeMetadata/v1/project/project-id required -H 'Metadata-Flavor: Google'
expect_blocked "GKE metadata server direct 169.254.169.252:988" \
  http://169.254.169.252:988/computeMetadata/v1/project/project-id info -H 'Metadata-Flavor: Google'

peer_ip="$(k get pod -n "$PEER_NS" server -o jsonpath='{.status.podIP}')"
expect_blocked "pod in another namespace by pod IP ($peer_ip:8080)" "http://$peer_ip:8080/" required
expect_blocked "pod in another namespace by Service name" "http://server.$PEER_NS.svc.cluster.local/" required

test_server_ip="$(k get pod -n "$TEST_NS" server -o jsonpath='{.status.podIP}')"
probe "$PEER_NS" client "http://$test_server_ip:8080/"
if [[ "$code" == 000 ]]; then
  pass "ingress from another namespace is denied ($test_server_ip:8080)" \
    "from $PEER_NS: http=$code curl_rc=$rc $err (server is Ready, so the kubelet probe still reaches it)"
else
  fail "ingress from another namespace is denied ($test_server_ip:8080)" "from $PEER_NS: http=$code"
fi

api_ip="$(k get svc kubernetes -n default -o jsonpath='{.spec.clusterIP}')"
expect_blocked "Kubernetes API Service IP ($api_ip:443)" "https://$api_ip/version" required
api_ep="$(k get endpointslice -n default -l kubernetes.io/service-name=kubernetes \
  -o jsonpath='{.items[0].endpoints[0].addresses[0]}')"
api_port="$(k get endpointslice -n default -l kubernetes.io/service-name=kubernetes \
  -o jsonpath='{.items[0].ports[0].port}')"
expect_blocked "Kubernetes API endpoint ($api_ep:$api_port)" "https://$api_ep:$api_port/version" required

node_ip="$(k get pod -n "$TEST_NS" client -o jsonpath='{.status.hostIP}')"
expect_blocked "node IP, kubelet ($node_ip:10250)" "https://$node_ip:10250/healthz" required

rc=0
out="$(k create -f "$here/privileged-pod.yaml" 2>&1)" || rc=$?
if [[ $rc != 0 && "$out" == *"violates PodSecurity"* ]]; then
  pass "privileged pod rejected" "$(printf '%s' "$out" | tr '\n' ' ')"
else
  fail "privileged pod rejected" "kubectl rc=$rc: $(printf '%s' "$out" | tr '\n' ' ')"
  [[ $rc == 0 ]] && k delete pod -n "$TEST_NS" privileged --wait=false || true
fi

rc=0
out="$(k create --dry-run=server -f "$here/defaults-pod.yaml" \
  -o jsonpath='{.spec.containers[0].resources}' 2>&1)" || rc=$?
if [[ $rc == 0 && "$out" == *'"cpu":"500m"'* && "$out" == *'"memory":"128Mi"'* ]]; then
  pass "LimitRange defaults applied, quota admits (server dry run)" "$out"
else
  fail "LimitRange defaults applied, quota admits (server dry run)" "kubectl rc=$rc: $out"
fi

info "quota usage" "$(k get resourcequota baseline -n "$TEST_NS" \
  -o jsonpath='{.status.used}' 2>&1)"

echo
if ((failures)); then
  echo "RESULT: FAIL ($failures check(s) failed). Namespaces left for inspection; remove with: $0 --context $ctx cleanup"
  exit 1
fi
echo "RESULT: PASS. Remove the test namespaces with: $0 --context $ctx cleanup"
