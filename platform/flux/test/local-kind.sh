#!/usr/bin/env bash
# Local run of the admission cases (test/admission.sh) against the real policy in a throwaway kind
# cluster. Touches nothing but Docker on this machine: it uses its own temporary kubeconfig.
#
#   platform/flux/test/local-kind.sh          create kind cluster offmenu-admission-local, test, delete it
#   KEEP=1 platform/flux/test/local-kind.sh   leave the cluster for inspection
#
# What it proves: policy.yaml compiles and its CEL holds for every case whose kind is built into
# Kubernetes (Namespace, ServiceAccount, ResourceQuota, LimitRange, NetworkPolicy, Service,
# PersistentVolumeClaim, Deployment), the tier 1 and preview cases included, and the cases for
# HTTPRoute, SecurityPolicy and BackendTrafficPolicy: the script installs the pinned Gateway API and
# Envoy Gateway CRDs (no controller), so those objects are admitted or refused as live. The Twingate
# kinds' cases need the operator's CRDs and run only live (test/admission.sh). kind runs another
# Kubernetes minor than GKE (see the node image below); the live run stays the acceptance.
# The app namespaces are created here with Flux's labels, as Flux would have created them.
# Last, the policy rendered for the test-only OIDC fixture
# (providers/identity/testdata/) replaces it, and the fixture's own SecurityPolicies and routes must be
# admitted and Twingate's claims and issuer refused.
# The policy and applier are rendered from the platform configuration ($OFFMENU_CONFIG, else
# generator/platform.json; platform/render.ts). The cases are fixtures of the default configuration,
# so they pass with today's configuration only.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
export OFFMENU_EXAMPLE_CONFIG_OK=1 # only this script's own kind cluster is touched
source "$repo_root/platform/config.sh"
# The name holds cluster.context, so admission.sh's context guard accepts the kind context.
CLUSTER="$(config cluster.context)-admission-local"
twingate_ns="$(config twingate.namespace)"
annotation_prefix="$(config annotationPrefix)"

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

"$offmenu_node" "$repo_root/platform/render.ts" --out "$work/platform" >/dev/null
kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --wait 120s
# The CRDs), objects only.
(cd "$repo_root" && mise exec -- helm template eg-crds oci://docker.io/envoyproxy/gateway-crds-helm --version v1.10.0 \
  --set crds.gatewayAPI.enabled=true --set crds.gatewayAPI.channel=standard --set crds.envoyGateway.enabled=true) >"$work/crds.yaml"
k apply --server-side -f "$work/crds.yaml" >/dev/null
k wait --for=condition=Established --timeout=60s crd/httproutes.gateway.networking.k8s.io \
  crd/securitypolicies.gateway.envoyproxy.io crd/backendtrafficpolicies.gateway.envoyproxy.io >/dev/null

namespace() {
  local name="$1" extra="${2:-}" annotations="${3:-}"
  k apply -f - <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: $name
$annotations
  labels:
    app.kubernetes.io/part-of: offmenu
    kustomize.toolkit.fluxcd.io/name: offmenu-apps
    kustomize.toolkit.fluxcd.io/namespace: flux-system
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.36
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/audit-version: latest
    pod-security.kubernetes.io/warn: restricted
    pod-security.kubernetes.io/warn-version: latest
$extra
EOF
}
k create namespace flux-system
k create namespace "$twingate_ns"
# echo is the platform's own app, not Flux's: the [owned] cases must find it.
k create namespace echo
namespace static-test
namespace manuals
namespace notes
namespace portal
namespace tier1-test "    ${annotation_prefix}tier: \"1\""
# Slot 1 of notes, as Flux creates it for a preview (previews-cases.ts).
namespace notes-pv1 "" "  annotations:
    ${annotation_prefix}preview-of: notes"
k apply -f "$work/platform/flux/applier.yaml"
k apply -f "$work/platform/flux/admission/policy.yaml"
k apply -f "$work/platform/flux/admission/binding.yaml"
# The policy's type check runs asynchronously; a compile error shows in its status.
sleep 5
k get validatingadmissionpolicy offmenu-applier -o jsonpath='{.status.typeChecking}{"\n"}'

# A copy of the test folder with only the cases of built-in kinds. persistentvolumeclaim-bound-reapply
# needs a claim already bound by a real volume, which only the live cluster has.
mkdir -p "$work/flux/test/admission/allow" "$work/flux/test/admission/deny" "$work/flux/admission"
cp "$here/admission.sh" "$work/flux/test/"
cp "$work/platform/flux/admission/policy.yaml" "$work/flux/admission/"
for file in "$here"/admission/allow/*.yaml "$here"/admission/deny/*.yaml; do
  [[ "$(basename "$file")" == persistentvolumeclaim-bound-reapply.yaml ]] && continue
  kind_of="$(grep -m1 -o '"kind": *"[A-Za-z]*"' "$file" | sed 's/.*"\([A-Za-z]*\)"$/\1/')"
  [[ -z "$kind_of" ]] && kind_of="$(grep -m1 '^kind:' "$file" | awk '{print $2}')"
  case "$kind_of" in
    Namespace | ServiceAccount | ResourceQuota | LimitRange | NetworkPolicy | Service | PersistentVolumeClaim | Deployment | Secret | ConfigMap | ClusterRoleBinding | HTTPRoute | SecurityPolicy | BackendTrafficPolicy)
      cp "$file" "$work/flux/test/admission/$(basename "$(dirname "$file")")/" ;;
  esac
done
KUBECTL="$(cd "$repo_root" && mise which kubectl)" OFFMENU_REPO_ROOT="$repo_root" "$work/flux/test/admission.sh" --context "kind-$CLUSTER"

# The policy rendered for the OIDC fixture, a
# test-only identity provider with flat claims (email, sub, groups), admits the fixture's own SecurityPolicies
# and routes and refuses Twingate's claims and issuer. The same cases run, in a copy, against that policy.
echo "== the OIDC fixture's policy"
"$offmenu_node" "$repo_root/providers/identity/testdata/oidc-fixture-cases.ts" --out "$work/fixture"
mkdir -p "$work/fixture-tree/flux/test" "$work/fixture-tree/flux/admission"
cp "$here/admission.sh" "$work/fixture-tree/flux/test/"
cp -R "$work/fixture/admission" "$work/fixture-tree/flux/test/"
cp "$work/fixture/policy.yaml" "$work/fixture-tree/flux/admission/"
k apply -f "$work/fixture/policy.yaml"
sleep 5
k get validatingadmissionpolicy offmenu-applier -o jsonpath='{.status.typeChecking}{"\n"}'
KUBECTL="$(cd "$repo_root" && mise which kubectl)" OFFMENU_REPO_ROOT="$repo_root" "$work/fixture-tree/flux/test/admission.sh" --context "kind-$CLUSTER"
