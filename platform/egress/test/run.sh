#!/usr/bin/env bash
# Live check of the DNS forwarder, run by an administrator. CHANGES STATE: creates the
# namespace offmenu-egress-test (the baseline of an app with dnsForwarder on, built by the
# generator's own functions) and one client pod in it. Run after `kubectl apply -k platform/egress`
# and before turning dnsForwarder on for apps, then again after.
#
#   platform/egress/test/run.sh --context <ctx containing cluster.context>          run
#   platform/egress/test/run.sh --context <ctx containing cluster.context> cleanup  delete the namespace
#
# Exits non-zero if a check fails. INFO lines report known bypasses.
set -euo pipefail

NS=offmenu-egress-test
BUSYBOX=docker.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec

usage() { echo "usage: $0 --context <context containing cluster.context> [run|cleanup]" >&2; exit 2; }
ctx="" mode=run
while (($#)); do
  case "$1" in
    --context) [[ $# -ge 2 ]] || usage; ctx="$2"; shift 2 ;;
    run | cleanup) mode="$1"; shift ;;
    *) usage ;;
  esac
done
[[ -n "$ctx" ]] || usage

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
source "$repo_root/platform/config.sh"
cluster_context="$(config cluster.context)"
[[ "$ctx" == *"$cluster_context"* ]] || { echo "refusing: context '$ctx' does not contain '$cluster_context' (cluster.context)" >&2; exit 2; }
kubectl_bin="${KUBECTL:-$(cd "$repo_root" && mise which kubectl)}"
k() { "$kubectl_bin" --context "$ctx" --request-timeout=30s "$@"; }
kw() { "$kubectl_bin" --context "$ctx" "$@"; }

if [[ "$mode" == cleanup ]]; then
  kw delete namespace "$NS" --ignore-not-found --wait=true --timeout=120s
  exit 0
fi

failures=0
pass() { printf 'PASS  %s\n      %s\n' "$1" "$2"; }
fail() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; failures=$((failures + 1)); }
info() { printf 'INFO  %s\n      %s\n' "$1" "$2"; }

ip="$(config dnsForwarder.clusterIP)"
kube_dns="$(config cluster.kubeDns)"
svc_ip="$(k -n offmenu-dns get svc offmenu-dns -o jsonpath='{.spec.clusterIP}')"
[[ "$svc_ip" == "$ip" ]] || { echo "refusing: Service offmenu-dns has $svc_ip, the configuration's dnsForwarder.clusterIP is $ip" >&2; exit 1; }

manifest="$(mktemp)"
trap 'rm -f "$manifest"' EXIT
(cd "$repo_root" && mise exec -- node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { baselineObjects, dnsForwarderPod } from './generator/generate.ts';
const fwd = { ...JSON.parse(readFileSync('generator/platform.json', 'utf8')).dnsForwarder, enabled: true };
const pod = {
  apiVersion: 'v1', kind: 'Pod', metadata: { name: 'client', namespace: '$NS' },
  spec: {
    ...dnsForwarderPod('$NS', fwd), automountServiceAccountToken: false, terminationGracePeriodSeconds: 1,
    securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [{ name: 'client', image: '$BUSYBOX', command: ['sleep', '3600'],
      resources: { requests: { cpu: '50m', memory: '32Mi' }, limits: { cpu: '200m', memory: '64Mi' } },
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } } }],
  },
};
console.log(JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [...baselineObjects('$NS', fwd), pod] }));
" >"$manifest")

echo "== setup (context $ctx)"
k apply -f "$manifest" >/dev/null 2>&1 || true # the default ServiceAccount races the first create
k apply -f "$manifest"
kw -n "$NS" wait --for=condition=Ready pod/client --timeout=180s

look() { k -n "$NS" exec client -- timeout 10 nslookup -type=A "$@" 2>&1 || true; }

echo "== checks"
out="$(look api.github.com)"
if [[ "$out" == *"Name:"* && "$out" == *"$ip"* ]]; then pass "public name resolves through $ip" "$(tr '\n' ' ' <<<"$out")"
else fail "public name resolves through $ip" "$(tr '\n' ' ' <<<"$out")"; fi

for name in check-3-5.trycloudflare.com connect.ngrok-agent.com check.loca.lt bore.pub check.ts.net; do
  out="$(look "$name")"
  if [[ "$out" == *NXDOMAIN* ]]; then pass "blocked: $name" "$(tr '\n' ' ' <<<"$out")"
  else fail "blocked: $name" "$(tr '\n' ' ' <<<"$out")"; fi
done

out="$(look storage.googleapis.com)"
if [[ "$out" == *"Name:"* ]]; then pass "Google APIs still resolve (Litestream, fetcher)" "storage.googleapis.com"
else fail "Google APIs still resolve (Litestream, fetcher)" "$(tr '\n' ' ' <<<"$out")"; fi

out="$(look api.github.com "$kube_dns")"
if [[ "$out" != *"Name:"* ]]; then pass "kube-dns ($kube_dns) directly is closed" "$(tr '\n' ' ' <<<"$out")"
else fail "kube-dns ($kube_dns) directly is closed" "$(tr '\n' ' ' <<<"$out")"; fi

out="$(look api.github.com 8.8.8.8)"
if [[ "$out" == *"Name:"* ]]; then
  info "public resolver 8.8.8.8:53 is OPEN (bypass; deny-outside-dns.yaml closes it)" "$(tr '\n' ' ' <<<"$out")"
else
  info "public resolver 8.8.8.8:53 is closed" "$(tr '\n' ' ' <<<"$out")"
fi

sleep 3
logs="$(k -n offmenu-dns logs -l app.kubernetes.io/name=offmenu-dns --tail=500 --timestamps --prefix)"
mine="$(grep -F " ns=$NS pod=client " <<<"$logs" || true)"
if grep -q "name=api.github.com\. rcode=NOERROR" <<<"$mine"; then pass "lookup logged with namespace and pod" "$(grep -m1 'name=api.github.com\.' <<<"$mine")"
else fail "lookup logged with namespace and pod" "no 'ns=$NS pod=client' line for api.github.com (attribution needs the client pod IP as source)"; fi
if grep -q "name=check-3-5.trycloudflare.com\. rcode=NXDOMAIN" <<<"$mine"; then pass "blocked lookup logged" "$(grep -m1 'trycloudflare' <<<"$mine")"
else fail "blocked lookup logged" "no NXDOMAIN line for check-3-5.trycloudflare.com"; fi

echo
if ((failures)); then echo "RESULT: FAIL ($failures). Namespace left; remove with: $0 --context $ctx cleanup"; exit 1; fi
echo "RESULT: PASS. Remove the namespace with: $0 --context $ctx cleanup"
