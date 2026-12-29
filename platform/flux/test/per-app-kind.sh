#!/usr/bin/env bash
# The admission policies of the per-app layout
# in a throwaway kind cluster. Touches nothing but Docker on this machine: it uses its own temporary kubeconfig.
#
#   platform/flux/test/per-app-kind.sh          create kind cluster <cluster.context>-admission-per-app, test, delete it
#   KEEP=1 platform/flux/test/per-app-kind.sh   leave the cluster for inspection
#
# The policy, binding and applier are platform/render.ts's per-app render of the platform configuration ($OFFMENU_CONFIG,
# else generator/platform.json) with flux.layout set to per-app; Flux's CustomResourceDefinitions come from
# install/rendered.yaml (objects only, no controller), Gateway API's and Envoy Gateway's from the pinned chart.
#   1. Every case of test/admission/ whose kind is built in or has a CRD here, as local-kind.sh runs them: they carry the
#      legacy owner offmenu-apps, which the per-app render still accepts, so each must behave as with the single render.
#   2. The per-app cases of test/admission-per-app/: the applier's [owned] rule per app (app A's Kustomization may not
#      write or change app B's objects), and the index's policy offmenu-index (every field of an app Kustomization).
# Namespaces are made to look Flux-created: static-test and notes-pv1 by their own app Kustomization, notes and portal and
# tier1-test by the legacy one.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
export OFFMENU_EXAMPLE_CONFIG_OK=1 # only this script's own kind cluster is touched
source "$repo_root/platform/config.sh"
CLUSTER="$(config cluster.context)-admission-per-app"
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

config_file="${OFFMENU_CONFIG:-$repo_root/generator/platform.json}"
"$offmenu_node" -e '
  const fs = require("node:fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.flux = { layout: "per-app" };
  fs.writeFileSync(process.argv[2], JSON.stringify(c, null, 2));
' "$config_file" "$work/per-app.json"
"$offmenu_node" "$repo_root/platform/render.ts" --config "$work/per-app.json" --out "$work/platform" >/dev/null
grep -q "name: offmenu-index" "$work/platform/flux/admission/policy.yaml" || { echo "the render is not the per-app layout's" >&2; exit 2; }

kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --wait 120s
(cd "$repo_root" && mise exec -- helm template eg-crds oci://docker.io/envoyproxy/gateway-crds-helm --version v1.10.0 \
  --set crds.gatewayAPI.enabled=true --set crds.gatewayAPI.channel=standard --set crds.envoyGateway.enabled=true) >"$work/crds.yaml"
k apply --server-side -f "$work/crds.yaml" >/dev/null
# Flux's CRDs alone: the documents of kind CustomResourceDefinition in the pinned install.
"$offmenu_node" -e '
  const fs = require("node:fs");
  const docs = fs.readFileSync(process.argv[1], "utf8").split(/^---$/m).filter((d) => /^kind: CustomResourceDefinition$/m.test(d));
  fs.writeFileSync(process.argv[2], docs.join("\n---\n"));
' "$repo_root/platform/flux/install/rendered.yaml" "$work/flux-crds.yaml"
k apply --server-side -f "$work/flux-crds.yaml" >/dev/null
k wait --for=condition=Established --timeout=60s crd/httproutes.gateway.networking.k8s.io crd/securitypolicies.gateway.envoyproxy.io \
  crd/backendtrafficpolicies.gateway.envoyproxy.io crd/kustomizations.kustomize.toolkit.fluxcd.io >/dev/null

namespace() { # namespace <name> <owner> [extra label line] [annotations block]
  local name="$1" owner="$2" extra="${3:-}" annotations="${4:-}"
  k apply -f - <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: $name
$annotations
  labels:
    app.kubernetes.io/part-of: offmenu
    kustomize.toolkit.fluxcd.io/name: $owner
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
k create namespace echo
namespace static-test offmenu-app-static-test
namespace manuals offmenu-apps
namespace notes offmenu-apps
namespace portal offmenu-apps
namespace tier1-test offmenu-apps "    ${annotation_prefix}tier: \"1\""
namespace notes-pv1 offmenu-app-notes-pv1 "" "  annotations:
    ${annotation_prefix}preview-of: notes"
k apply -f "$work/platform/flux/applier.yaml"
k apply -f "$work/platform/flux/admission/policy.yaml"
k apply -f "$work/platform/flux/admission/binding.yaml"
sleep 5
for policy in offmenu-applier offmenu-index; do
  echo "$policy type check: $(k get validatingadmissionpolicy "$policy" -o jsonpath='{.status.typeChecking}')"
done

# Objects the update cases change: static-test's own Service, one still labelled offmenu-apps, one labelled for notes (a
# stray); the legacy Kustomization (made by a person); an app Kustomization of the index's that maintenance suspended.
service() { # service <name> <owner>
  k apply -f - <<EOF
apiVersion: v1
kind: Service
metadata:
  name: $1
  namespace: static-test
  annotations:
    ${annotation_prefix}owner: owner@example.com
  labels:
    app.kubernetes.io/name: static-test
    app.kubernetes.io/part-of: offmenu
    kustomize.toolkit.fluxcd.io/name: $2
    kustomize.toolkit.fluxcd.io/namespace: flux-system
spec:
  type: ClusterIP
  selector:
    app.kubernetes.io/name: static-test
  ports:
    - name: http
      port: 80
      targetPort: http
EOF
}
service existing offmenu-app-static-test
service existing-legacy offmenu-apps
service stray offmenu-app-notes
k apply -f - <<'EOF'
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: offmenu-apps
  namespace: flux-system
spec:
  sourceRef:
    kind: Bucket
    name: offmenu-manifests
  path: ./offmenu
  serviceAccountName: offmenu-applier
  prune: true
  deletionPolicy: Orphan
  interval: 1m0s
EOF
k create -f - <<'EOF'
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: offmenu-app-portal
  namespace: flux-system
  labels:
    kustomize.toolkit.fluxcd.io/name: offmenu-index
    kustomize.toolkit.fluxcd.io/namespace: flux-system
spec:
  sourceRef:
    kind: Bucket
    name: offmenu-manifests
  path: ./offmenu/portal
  serviceAccountName: offmenu-applier
  prune: true
  deletionPolicy: MirrorPrune
  wait: false
  interval: 1m0s
  retryInterval: 1m0s
  timeout: 2m0s
  suspend: true
EOF

run_cases() { # run_cases <label> <folder with allow/ and deny/>
  local tree="$work/tree-$1"
  mkdir -p "$tree/flux/test/admission/allow" "$tree/flux/test/admission/deny" "$tree/flux/admission"
  cp "$here/admission.sh" "$tree/flux/test/"
  cp "$work/platform/flux/admission/policy.yaml" "$tree/flux/admission/"
  for file in "$2"/allow/*.yaml "$2"/deny/*.yaml; do
    [[ "$(basename "$file")" == persistentvolumeclaim-bound-reapply.yaml ]] && continue
    kind_of="$(grep -m1 -o '"kind": *"[A-Za-z]*"' "$file" | sed 's/.*"\([A-Za-z]*\)"$/\1/')"
    case "$kind_of" in
      Namespace | ServiceAccount | ResourceQuota | LimitRange | NetworkPolicy | Service | PersistentVolumeClaim | Deployment | Secret | ConfigMap | ClusterRoleBinding | HTTPRoute | SecurityPolicy | BackendTrafficPolicy | Kustomization)
        cp "$file" "$tree/flux/test/admission/$(basename "$(dirname "$file")")/" ;;
    esac
  done
  echo "== $1"
  KUBECTL="$(cd "$repo_root" && mise which kubectl)" OFFMENU_REPO_ROOT="$repo_root" "$tree/flux/test/admission.sh" --context "kind-$CLUSTER"
}
status=0
run_cases "the single layout's cases against the per-app policy (legacy owner)" "$here/admission" || status=1
run_cases "the per-app cases" "$here/admission-per-app" || status=1
exit "$status"
