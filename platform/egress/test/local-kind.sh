#!/usr/bin/env bash
# Local test of the DNS forwarder in a throwaway kind cluster. Touches nothing but
# Docker on this machine: it never reads a kubeconfig other than its own temporary one.
#
#   platform/egress/test/local-kind.sh          create kind cluster offmenu-egress-local, test, delete it
#   KEEP=1 platform/egress/test/local-kind.sh   leave the cluster for inspection
#
# What it proves: the manifests in platform/egress apply under restricted Pod Security; a pod
# shaped like a generated app pod (baseline policies and dnsConfig from generator/generate.ts,
# dnsForwarder on) resolves public names, gets NXDOMAIN for blocked zones, cannot query kube-dns
# directly, and every lookup is logged with its namespace and pod. kind differs from GKE: other
# Service range (the ClusterIP is patched to 10.96.0.53), CoreDNS instead of kube-dns plus
# NodeLocal DNSCache, kindnet instead of Dataplane V2, the API server at the node's address.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
CLUSTER=offmenu-egress-local
NS=egress-local-app
IP=10.96.0.53
BUSYBOX=docker.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec

work="$(mktemp -d)"
export KUBECONFIG="$work/kubeconfig"
kind() { (cd "$repo_root" && mise exec ubi:kubernetes-sigs/kind@0.30.0 -- kind "$@"); }
k() { (cd "$repo_root" && mise exec -- kubectl --context "kind-$CLUSTER" "$@"); }
cleanup() {
  if [[ "${KEEP:-}" != 1 ]]; then kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "a kind cluster $CLUSTER already exists; this script did not make it and would delete it at the end. Remove it first, or use another name" >&2
  exit 1
fi
trap cleanup EXIT

failures=0
check() { if eval "$2"; then echo "PASS  $1"; else echo "FAIL  $1"; failures=$((failures + 1)); fi; }

kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --wait 120s

# The forwarder as committed, with the two kind-specific values patched.
api="$(k get endpointslice -n default -l kubernetes.io/service-name=kubernetes -o jsonpath='{.items[0].endpoints[0].addresses[0]}')"
mkdir -p "$work/overlay"
cp -R "$here/.." "$work/egress"
cat >"$work/overlay/kustomization.yaml" <<EOF
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources: [../egress]
patches:
  - target: {kind: Service, name: offmenu-dns}
    patch: '[{"op":"replace","path":"/spec/clusterIP","value":"$IP"}]'
  - target: {kind: NetworkPolicy, name: allow-apiserver-egress}
    patch: '[{"op":"replace","path":"/spec/egress/0/to/0/ipBlock/cidr","value":"$api/32"},{"op":"replace","path":"/spec/egress/0/ports/0/port","value":6443}]'
EOF
k apply -k "$work/overlay"
k -n offmenu-dns rollout status deploy/offmenu-dns --timeout=180s

# The app side, built by the generator's own functions with dnsForwarder on.
(cd "$repo_root" && mise exec -- node --input-type=module -e "
import { baselineObjects, dnsForwarderPod } from './generator/generate.ts';
const fwd = { enabled: true, namespace: 'offmenu-dns', clusterIP: '$IP' };
const objs = baselineObjects('$NS', fwd);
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
console.log(JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [...objs, pod] }));
" >"$work/app.json")
# Twice: the namespace's default ServiceAccount appears between the first create and its apply.
k apply -f "$work/app.json" >/dev/null 2>&1 || true
k apply -f "$work/app.json"
k -n "$NS" wait --for=condition=Ready pod/client --timeout=120s

look() { k -n "$NS" exec client -- nslookup -type=A "$@" 2>&1 || true; }
out="$(look api.github.com)"; echo "$out" | sed 's/^/      /'
check "public name resolves through the forwarder" '[[ "$out" == *"Name:"*"api.github.com"* && "$out" == *"$IP"* ]]'
for name in abc.trycloudflare.com connect.ngrok-agent.com bore.pub x.y.ts.net; do
  out="$(look "$name")"
  check "blocked: $name gets NXDOMAIN" '[[ "$out" == *NXDOMAIN* ]]'
done
out="$(look kubernetes.default.svc.cluster.local)"
check "cluster names still resolve (kubernetes.default)" '[[ "$out" == *"Name:"* ]]'
kube_dns="$(k -n kube-system get svc kube-dns -o jsonpath='{.spec.clusterIP}')"
out="$(k -n "$NS" exec client -- timeout 8 nslookup -type=A api.github.com "$kube_dns" 2>&1 || true)"
echo "$out" | sed 's/^/      /'
check "kube-dns ($kube_dns) directly is blocked by the namespace policy" '[[ "$out" != *"Name:"* ]]'

sleep 2
logs="$(k -n offmenu-dns logs -l app.kubernetes.io/name=offmenu-dns --tail=-1 --prefix)"
echo "$logs" | grep "ns=$NS" | sed 's/^/      /'
check "lookups are logged with namespace and pod" 'grep -q "ns=$NS pod=client .*name=api.github.com\. rcode=NOERROR" <<<"$logs"'
check "blocked lookups are logged as NXDOMAIN" 'grep -q "ns=$NS pod=client .*name=abc.trycloudflare.com\. rcode=NXDOMAIN" <<<"$logs"'

echo
if ((failures)); then echo "RESULT: FAIL ($failures)"; exit 1; fi
echo "RESULT: PASS"
