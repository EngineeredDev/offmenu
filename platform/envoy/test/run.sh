#!/usr/bin/env bash
# Acceptance check for Envoy Gateway verifies a Twingate-shaped token from
# the token header (jwt.tokenHeader), authorizes on user.groups, sets X-User from user.username and strips the token.
#
#   run.sh --context <ctx> [run]     create or refresh the test objects and run the checks
#   run.sh --context <ctx> cleanup   delete only the test objects: namespace offmenu-envoy-test
#                                    and the NetworkPolicies labelled <annotationPrefix>test=envoy
#                                    in envoy-gateway-system. Envoy, the Gateway and echo stay.
#
# Each run makes a new ES256 key pair in memory (test/jwt-tool.ts). Only the public key set and
# the signed test tokens are written, to a temp dir outside the repo that is removed on exit. The
# public key set goes into ConfigMap offmenu-envoy-test/jwks, which the in-cluster JWKS server
# serves to Envoy. Requests are sent from a pod in offmenu-envoy-test.
#
# Needs: the platform/envoy apply steps done, mise (kubectl, node). The context name must
# contain the configuration's cluster.context; the domain, annotation prefix and token header come
# from the configuration too (platform/config.sh). Exits non-zero if any check fails.
set -euo pipefail

TEST_NS=offmenu-envoy-test
ENVOY_NS=envoy-gateway-system
ECHO_NS="echo"
ENVOY_SVC=envoy-offmenu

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
domain="$(config domain)"
annotation_prefix="$(config annotationPrefix)"
token_header="$(config jwt.tokenHeader)"
HOST="echo.$domain"
TEST_LABEL="${annotation_prefix}test=envoy"

# The repo pins kubectl and node with mise; fall back to PATH only when mise is absent.
if [[ -n "${KUBECTL:-}" ]]; then
  kubectl_bin="$KUBECTL"
elif command -v mise >/dev/null 2>&1; then
  kubectl_bin="$(cd "$repo_root" && mise which kubectl)"
else
  kubectl_bin="$(command -v kubectl)"
fi
if [[ -n "${NODE:-}" ]]; then
  node_bin="$NODE"
elif command -v mise >/dev/null 2>&1; then
  node_bin="$(cd "$repo_root" && mise which node)"
else
  node_bin="$(command -v node)"
fi

k() { "$kubectl_bin" --context "$ctx" --request-timeout=30s "$@"; }
# For wait and delete --wait, which carry their own --timeout; --request-timeout would cut them.
kw() { "$kubectl_bin" --context "$ctx" "$@"; }
tool() { "$node_bin" "$here/jwt-tool.ts" "$@"; }

k config get-contexts "$ctx" >/dev/null 2>&1 || { echo "refusing: context '$ctx' not in kubeconfig" >&2; exit 2; }

if [[ "$mode" == cleanup ]]; then
  k delete networkpolicy -n "$ENVOY_NS" -l "$TEST_LABEL" --ignore-not-found
  kw delete namespace "$TEST_NS" --ignore-not-found --wait=true --timeout=180s
  echo "Removed the test objects. $HOST now answers 401 to everything until the"
  echo "SecurityPolicy's JWKS source is reachable again (fail closed)."
  exit 0
fi

failures=0
pass() { printf 'PASS  %s\n      %s\n' "$1" "$2"; }
fail() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; failures=$((failures + 1)); }
info() { printf 'INFO  %s\n      %s\n' "$1" "$2"; }
finish() {
  echo
  if ((failures)); then
    echo "RESULT: FAIL ($failures check(s) failed). Test objects left for inspection; remove with: $0 --context $ctx cleanup"
    exit 1
  fi
  echo "RESULT: PASS. Remove the test objects with: $0 --context $ctx cleanup"
}

# Throwaway material lives outside the repo and is removed however the script exits.
tmp="$(mktemp -d "${TMPDIR:-/tmp}/offmenu-envoy-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
case "$tmp/" in "$repo_root"/*) echo "refusing: temp dir $tmp is inside the repo" >&2; exit 2 ;; esac

echo "== preflight (context $ctx)"

# Never public: Envoy's Service must be ClusterIP, and nothing in the namespaces this task owns
# may be LoadBalancer or NodePort. Other namespaces are listed for information.
svc_type="$(k get svc -n "$ENVOY_NS" "$ENVOY_SVC" -o jsonpath='{.spec.type}' 2>&1 || true)"
envoy_ip="$(k get svc -n "$ENVOY_NS" "$ENVOY_SVC" -o jsonpath='{.spec.clusterIP}' 2>/dev/null || true)"
if [[ "$svc_type" == ClusterIP && -n "$envoy_ip" ]]; then
  pass "Envoy Service $ENVOY_NS/$ENVOY_SVC is ClusterIP" "type=$svc_type clusterIP=$envoy_ip"
else
  fail "Envoy Service $ENVOY_NS/$ENVOY_SVC is ClusterIP" "got: $svc_type"
  finish
fi
all_svcs="$(k get svc -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name} {.spec.type}{"\n"}{end}')"
ours_exposed="$(printf '%s\n' "$all_svcs" | awk -v a="$ENVOY_NS/" -v b="$ECHO_NS/" -v c="$TEST_NS/" \
  '$2 != "ClusterIP" && (index($1, a) == 1 || index($1, b) == 1 || index($1, c) == 1)')"
others_exposed="$(printf '%s\n' "$all_svcs" | awk '$2 != "ClusterIP" && $2 != ""')"
if [[ -z "$ours_exposed" ]]; then
  pass "no LoadBalancer or NodePort Service in $ENVOY_NS, $ECHO_NS, $TEST_NS" "all ClusterIP"
else
  fail "no LoadBalancer or NodePort Service in $ENVOY_NS, $ECHO_NS, $TEST_NS" "$(echo "$ours_exposed" | tr '\n' ' ')"
fi
info "non-ClusterIP Services anywhere in the cluster" "${others_exposed:-none}"

# cond <label> <resource> <ns> <jsonpath to a status> : passes when it reads True.
cond() {
  local label="$1" res="$2" ns="$3" jp="$4" got
  got="$(k get "$res" -n "$ns" -o jsonpath="$jp" 2>&1 || true)"
  if [[ "$got" == True || "$got" == "True True" ]]; then pass "$label" "$res: $got"; else fail "$label" "$res: '$got'"; fi
}
cond "Gateway programmed" gateway/offmenu "$ENVOY_NS" '{.status.conditions[?(@.type=="Programmed")].status}'
cond "HTTPRoute accepted" httproute/echo "$ECHO_NS" '{.status.parents[0].conditions[?(@.type=="Accepted")].status}'
cond "HTTPRoute backend refs resolved" httproute/echo "$ECHO_NS" '{.status.parents[0].conditions[?(@.type=="ResolvedRefs")].status}'
cond "SecurityPolicy accepted" securitypolicy/echo "$ECHO_NS" '{.status.ancestors[0].conditions[?(@.type=="Accepted")].status}'
cond "ClientTrafficPolicy accepted" clienttrafficpolicy/offmenu "$ENVOY_NS" '{.status.ancestors[0].conditions[?(@.type=="Accepted")].status}'

# Mint against the live policy's own issuer, audience and group, so the tokens and the policy
# cannot drift apart.
sp_issuer="$(k get securitypolicy -n "$ECHO_NS" echo -o jsonpath='{.spec.jwt.providers[0].issuer}')"
sp_aud="$(k get securitypolicy -n "$ECHO_NS" echo -o jsonpath='{.spec.jwt.providers[0].audiences[0]}')"
sp_group="$(k get securitypolicy -n "$ECHO_NS" echo -o jsonpath='{.spec.authorization.rules[0].principal.jwt.claims[0].values[0]}')"
sp_uri="$(k get securitypolicy -n "$ECHO_NS" echo -o jsonpath='{.spec.jwt.providers[0].remoteJWKS.uri}')"
info "SecurityPolicy parameters" "issuer=$sp_issuer audience=$sp_aud group=$sp_group jwks=$sp_uri"
if [[ "$sp_uri" != "http://jwks.$TEST_NS.svc.cluster.local/jwks.json" ]]; then
  fail "SecurityPolicy points at the test JWKS" "remoteJWKS.uri is $sp_uri (1.6 switched it?); this test cannot sign for it"
  finish
fi

echo "== setup"
GAT_ISSUER="$sp_issuer" GAT_AUDIENCE="$sp_aud" GAT_GROUP="$sp_group" tool mint "$tmp"
info "throwaway key" "kid=$("$node_bin" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).keys[0].kid)' "$tmp/jwks.json"); private key never written; tokens in $tmp (removed on exit)"

# A fresh jwks pod mounts the new key set at once (a running pod would see it only after the
# kubelet's ConfigMap sync).
k delete pod -n "$TEST_NS" jwks --ignore-not-found --wait=true >/dev/null 2>&1 || true
k apply -f "$here/fixtures.yaml"
k create configmap jwks -n "$TEST_NS" --from-file=jwks.json="$tmp/jwks.json" --dry-run=client -o yaml | k apply -f -
k label configmap jwks -n "$TEST_NS" "$TEST_LABEL" --overwrite >/dev/null
k apply -f "$here/envoy-test-policies.yaml"

echo "== waiting for pods"
wait_ok=1
for pod in client jwks; do
  if ! kw wait -n "$TEST_NS" --for=condition=Ready "pod/$pod" --timeout=180s; then
    wait_ok=0
    k get pod -n "$TEST_NS" "$pod" -o wide || true
    k get events -n "$TEST_NS" --field-selector "involvedObject.name=$pod" || true
  fi
done
if ! kw wait -n "$ECHO_NS" --for=condition=Available deploy/echo --timeout=120s; then wait_ok=0; fi
if [[ $wait_ok != 1 ]]; then
  fail "pods ready" "a test or echo pod did not become Ready; see output above"
  finish
fi

tok() { cat "$tmp/$1.jwt"; }

# probe <host> [curl args...]: request http://<host>/ through Envoy's Service IP from the client
# pod. Sets code (000 if no HTTP response), rc (curl exit), out (headers + body).
probe() {
  local host="$1"
  shift
  out="$(k exec -n "$TEST_NS" client -- curl -sS -i --connect-timeout 4 --max-time 8 \
    --resolve "$host:80:$envoy_ip" -w '\nHTTP_CODE=%{http_code} CURL_EXIT=%{exitcode}\n' \
    "$@" "http://$host/" 2>&1)" || true
  code=000 rc=unknown
  [[ "$out" =~ HTTP_CODE=([0-9]{3}) ]] && code="${BASH_REMATCH[1]}"
  [[ "$out" =~ CURL_EXIT=([0-9]+) ]] && rc="${BASH_REMATCH[1]}"
}
# Short evidence for a non-200: Envoy's www-authenticate header (jwt_authn) and body.
why() {
  local wa body
  wa="$(printf '%s' "$out" | tr -d '\r' | grep -i '^www-authenticate:' | head -1 || true)"
  body="$(printf '%s' "$out" | tr -d '\r' | awk 'f && !/^HTTP_CODE=/ {print} /^$/ {f=1}' | head -c 160 | tr '\n' ' ')"
  printf 'http=%s %s body="%s"' "$code" "${wa:-}" "$body"
}
summary() { printf '%s' "$out" | tool echo-summary; }

echo "== waiting for Envoy to fetch the new key set (cacheDuration 30s)"
deadline=$((SECONDS + 150))
while :; do
  probe "$HOST" -H "$token_header: $(tok member)"
  [[ "$code" == 200 || $SECONDS -ge $deadline ]] && break
  sleep 5
done
info "key set propagation" "member token answered $code after ${SECONDS}s of script time"

echo "== checks"

# expect_code <label> <want> <host> [curl args...]
expect_code() {
  local label="$1" want="$2" host="$3"
  shift 3
  probe "$host" "$@"
  if [[ "$code" == "$want" ]]; then pass "$label" "$(why)"; else fail "$label" "want $want; $(why) curl_rc=$rc"; fi
}

# 1. Member: 200, echo sees exactly one X-User with the username, and no token.
probe "$HOST" -H "$token_header: $(tok member)"
s="$(summary)"
if [[ "$code" == 200 ]] && "$node_bin" -e '
  const s = JSON.parse(process.argv[1]);
  process.exit(s.echo && s.namespace === "echo" && s.xUser.length === 1 && s.xUser[0] === "member@offmenu.test" && s.userLike.length === 1 && !s.gatPresent ? 0 : 1);
' "$s"; then
  pass "member token: 200, echo sees X-User and no $token_header" "$s"
else
  fail "member token: 200, echo sees X-User and no $token_header" "http=$code $s"
fi

# 2. Member plus forged identity headers: the client's X-User and X_User must not arrive.
probe "$HOST" -H "$token_header: $(tok member)" -H "X-User: mallory@evil.test" -H "X_User: mallory@evil.test"
s="$(summary)"
if [[ "$code" == 200 ]] && "$node_bin" -e '
  const s = JSON.parse(process.argv[1]);
  process.exit(s.echo && s.xUser.length === 1 && s.xUser[0] === "member@offmenu.test" && s.userLike.length === 1 && !JSON.stringify(s).includes("mallory") ? 0 : 1);
' "$s"; then
  pass "forged X-User / X_User with a member token: echo sees only the token's username" "$s"
else
  fail "forged X-User / X_User with a member token: echo sees only the token's username" "http=$code $s"
fi

# 3. Forged X-User with no token: still 401, never reaches echo.
expect_code "forged X-User, no token: 401" 401 "$HOST" -H "X-User: member@offmenu.test"

# 4-11. Authorization and verification failures.
expect_code "non-member token: 403" 403 "$HOST" -H "$token_header: $(tok nonmember)"
expect_code "no token: 401" 401 "$HOST"
expect_code "tampered signature: 401" 401 "$HOST" -H "$token_header: $(tok tampered-signature)"
expect_code "tampered payload (non-member rewritten into the group): 401" 401 "$HOST" -H "$token_header: $(tok tampered-payload)"
expect_code "expired token: 401" 401 "$HOST" -H "$token_header: $(tok expired)"
expect_code "wrong issuer: 401" 401 "$HOST" -H "$token_header: $(tok wrong-issuer)"
# Envoy's jwt_authn answers 403 (not 401) when the signature is valid but the audience is not
# allowed. The request is still denied before it reaches the backend.
expect_code "wrong audience: 403" 403 "$HOST" -H "$token_header: $(tok wrong-audience)"
expect_code "signed by another key: 401" 401 "$HOST" -H "$token_header: $(tok foreign-key)"
expect_code "member token in Authorization: Bearer instead of $token_header: 401" 401 "$HOST" \
  -H "Authorization: Bearer $(tok member)"
expect_code "member token with a 'Bearer ' prefix in $token_header: 401" 401 "$HOST" \
  -H "$token_header: Bearer $(tok member)"

# 12. Unknown hosts: no route, Envoy answers 404 itself; echo never sees it.
for h in "nope.$domain" example.com; do
  probe "$h" -H "$token_header: $(tok member)"
  s="$(summary)"
  if [[ "$code" == 404 ]] && [[ "$s" == *'"echo":false'* ]]; then
    pass "unknown host $h: 404 from Envoy" "$(why)"
  else
    fail "unknown host $h: 404 from Envoy" "http=$code $s"
  fi
done

# 13. Bypassing Envoy: the client may send to echo (its own egress allows it), so a block here
# comes from echo's baseline ingress policy. Echo is up: check 1 reached it through Envoy.
echo_ip="$(k get pod -n "$ECHO_NS" -l app.kubernetes.io/name=echo -o jsonpath='{.items[0].status.podIP}')"
for url in "http://$echo_ip:3000/" "http://echo.$ECHO_NS.svc.cluster.local/"; do
  dout="$(k exec -n "$TEST_NS" client -- curl -sS -o /dev/null --connect-timeout 4 --max-time 6 \
    -w 'HTTP_CODE=%{http_code} CURL_EXIT=%{exitcode}' "$url" 2>&1)" || true
  if [[ "$dout" == *HTTP_CODE=000* && "$dout" != *"CURL_EXIT=6"* ]]; then
    pass "direct to echo, bypassing Envoy ($url): blocked" "$(echo "$dout" | tr '\n' ' ')"
  else
    fail "direct to echo, bypassing Envoy ($url): blocked" "$(echo "$dout" | tr '\n' ' ')"
  fi
done

finish
