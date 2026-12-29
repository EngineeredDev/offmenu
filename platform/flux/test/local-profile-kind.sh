#!/usr/bin/env bash
# The local profile's generated objects against the admission policy rendered
# from the local configuration, in a throwaway kind cluster. Touches nothing but Docker on this
# machine: it uses its own temporary kubeconfig and never reads ~/.kube/config.
#
#   platform/flux/test/local-profile-kind.sh                  create kind cluster $CLUSTER, test, delete it
#   CLUSTER=<name> platform/flux/test/local-profile-kind.sh   another cluster name (default offmenu-local-admission)
#   KEEP=1 platform/flux/test/local-profile-kind.sh           leave the cluster for inspection
#
# The configuration is examples/config/local.json with the values `offmenu up` fills in made up
# (generator/testdata/local/outputs.ts asUpWrites); the objects are the generator's output for the
# local test manifests (generator/testdata/local/apps), a release for each container app. The
# Gateway API and Envoy Gateway CRDs are installed (no controller, no Twingate CRDs), then the
# applier's RBAC, the admission policy and its binding, rendered from that configuration. Each app
# namespace is created with Flux's labels, as Flux would have created it, and every object, with
# the labels Flux adds, is submitted by server-side dry run as the Flux applier, exactly as
# test/admission.sh does. Expected: every object admitted, and each negative case refused by the
# rule it names. The cases include the fetch sidecar's third argument ([static]) and the
# Litestream environment ([s3-litestream]).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
export OFFMENU_EXAMPLE_CONFIG_OK=1 # only this script's own kind cluster is touched
source "$repo_root/platform/config.sh"
CLUSTER="${CLUSTER:-offmenu-local-admission}"
APPLIER=system:serviceaccount:flux-system:offmenu-applier

work="$(mktemp -d)"
export KUBECONFIG="$work/kubeconfig"
kind() { (cd "$repo_root" && mise exec ubi:kubernetes-sigs/kind@0.30.0 -- kind "$@"); }
k() { (cd "$repo_root" && mise exec -- kubectl --kubeconfig "$KUBECONFIG" --context "kind-$CLUSTER" "$@"); }
cleanup() {
  if [[ "${KEEP:-}" != 1 ]]; then kind delete cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "a kind cluster $CLUSTER already exists; this script did not make it and would delete it at the end. Remove it first, or use another name" >&2
  exit 1
fi
trap cleanup EXIT

# The configuration as `up` would write it, the platform rendered from it, the generated objects.
"$offmenu_node" --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { asUpWrites } from '$repo_root/generator/testdata/local/outputs.ts';
  writeFileSync('$work/config.json', JSON.stringify(asUpWrites(), null, 2));
"
"$offmenu_node" "$repo_root/platform/render.ts" --config "$work/config.json" --out "$work/platform" >/dev/null
"$offmenu_node" "$repo_root/generator/testdata/local/outputs.ts" --out "$work/apps"
# The labels kustomize-controller puts on every object it applies ([owned] requires them).
"$offmenu_node" --input-type=module -e "
  import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
  for (const app of readdirSync('$work/apps')) {
    mkdirSync('$work/labelled/' + app, { recursive: true });
    for (const file of readdirSync('$work/apps/' + app)) {
      const object = JSON.parse(readFileSync('$work/apps/' + app + '/' + file, 'utf8'));
      object.metadata.labels = { ...object.metadata.labels, 'kustomize.toolkit.fluxcd.io/name': 'offmenu-apps', 'kustomize.toolkit.fluxcd.io/namespace': 'flux-system' };
      writeFileSync('$work/labelled/' + app + '/' + file, JSON.stringify(object, null, 2));
    }
  }
"

kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --wait 120s
(cd "$repo_root" && mise exec -- helm template eg-crds oci://docker.io/envoyproxy/gateway-crds-helm --version v1.10.0 \
  --set crds.gatewayAPI.enabled=true --set crds.gatewayAPI.channel=standard --set crds.envoyGateway.enabled=true) >"$work/crds.yaml"
k apply --server-side -f "$work/crds.yaml" >/dev/null
k wait --for=condition=Established --timeout=60s crd/httproutes.gateway.networking.k8s.io \
  crd/securitypolicies.gateway.envoyproxy.io crd/backendtrafficpolicies.gateway.envoyproxy.io >/dev/null
echo "Twingate CRDs installed: $(k get crd -o name | grep -c twingate || true)"

k create namespace flux-system >/dev/null
for app in "$work"/labelled/*/; do
  name="$(basename "$app")"
  k apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: $name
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
EOF
done
k apply -f "$work/platform/flux/applier.yaml" >/dev/null
k apply -f "$work/platform/flux/admission/policy.yaml" >/dev/null
k apply -f "$work/platform/flux/admission/binding.yaml" >/dev/null
# The policy's type check runs asynchronously; a compile error shows in its status.
sleep 5
echo "policy type check: $(k get validatingadmissionpolicy offmenu-applier -o jsonpath='{.status.typeChecking}')"

submit() { k apply --server-side --force-conflicts --field-manager=offmenu-local-profile-test --dry-run=server --as="$APPLIER" -f "$1" 2>&1; }

admitted=0
refused=0
for file in "$work"/labelled/*/*.yaml; do
  rel="${file#"$work"/labelled/}"
  if out="$(submit "$file")"; then
    admitted=$((admitted + 1))
    echo "admitted  $rel"
  else
    refused=$((refused + 1))
    echo "REFUSED   $rel: $out"
  fi
done
echo "generated objects: $admitted admitted, $refused refused"

# Negative cases: objects the policy must refuse in the local profile, each with the rule it names.
negative() {
  local name="$1" rule="$2" file="$work/negative-$1.json"
  cat >"$file"
  if out="$(submit "$file")"; then
    echo "NOT REFUSED $name"
    refused=$((refused + 1))
  elif [[ "$out" == *"$rule"* ]]; then
    echo "refused   $name: $(sed -n 's/.*denied request: //p' <<<"$out")"
  else
    echo "WRONG     $name (expected $rule): $out"
    refused=$((refused + 1))
  fi
}
flux_labels='"kustomize.toolkit.fluxcd.io/name": "offmenu-apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system"'
negative nodeport-service "[service]" <<EOF
{"apiVersion": "v1", "kind": "Service", "metadata": {"name": "bad", "namespace": "notes", "labels": {$flux_labels}},
 "spec": {"type": "NodePort", "selector": {"app.kubernetes.io/name": "notes"}, "ports": [{"port": 80, "targetPort": 8080}]}}
EOF
"$offmenu_node" --input-type=module -e "
  import { readFileSync, writeFileSync } from 'node:fs';
  const p = JSON.parse(readFileSync('$work/labelled/notes/securitypolicy-notes.yaml', 'utf8'));
  p.spec.jwt.providers[0].issuer = 'another-issuer';
  writeFileSync('$work/other-issuer.json', JSON.stringify(p));
  const r = JSON.parse(readFileSync('$work/labelled/notes/httproute-notes.yaml', 'utf8'));
  r.spec.rules[0].filters[0].requestHeaderModifier.set[0].value = 'https';
  writeFileSync('$work/https-route.json', JSON.stringify(r));
  const n = JSON.parse(readFileSync('$work/labelled/notes/networkpolicy-allow-storage-egress.yaml', 'utf8'));
  n.spec.egress[0].ports[0].port = 443;
  writeFileSync('$work/storage-443.json', JSON.stringify(n));
  n.spec.egress[0].ports[0].port = 4443;
  n.spec.egress[0].to[0] = { ipBlock: { cidr: '0.0.0.0/0' } };
  writeFileSync('$work/storage-anywhere.json', JSON.stringify(n));
  // The fetch sidecar's third argument and the Litestream environment, exactly the configured ones.
  const edit = (app, container, change, file) => {
    const d = JSON.parse(readFileSync('$work/labelled/' + app + '/deployment-' + app + '.yaml', 'utf8'));
    change(d.spec.template.spec.initContainers.find((c) => c.name === container));
    writeFileSync('$work/' + file + '.json', JSON.stringify(d));
  };
  edit('site', 'fetch', (c) => (c.args[2] = 'http://storage.example.test:4443'), 'fetch-other-endpoint');
  edit('site', 'fetch', (c) => c.args.pop(), 'fetch-two-arguments');
  edit('site', 'fetch', (c) => (c.args[2] = 'http://storage.offmenu-storage.svc.cluster.local:4443/'), 'fetch-endpoint-path');
  edit('notes', 'litestream', (c) => (c.env[0].value = 'storage.example.test:4443'), 'litestream-other-host');
  edit('notes', 'restore', (c) => c.env.push({ name: 'HTTPS_PROXY', value: 'http://x:1' }), 'litestream-extra-variable');
  edit('notes', 'backup-check', (c) => (c.env = [{ name: 'GOOGLE_APPLICATION_CREDENTIALS', value: '/var/run/offmenu/gcp/credentials.json' }]), 'litestream-google-credentials');
  edit('notes', 'litestream', (c) => delete c.env, 'litestream-no-variable');
  edit('notes', 'litestream', (c) => (c.envFrom = [{ configMapRef: { name: 'x' } }]), 'litestream-env-from');
"
negative securitypolicy-other-issuer "[policy-jwt]" <"$work/other-issuer.json"
negative route-https "[route-rules]" <"$work/https-route.json"
negative storage-egress-port-443 "[baseline]" <"$work/storage-443.json"
negative storage-egress-anywhere "[baseline]" <"$work/storage-anywhere.json"
negative fetch-other-endpoint "[static]" <"$work/fetch-other-endpoint.json"
negative fetch-two-arguments "[static]" <"$work/fetch-two-arguments.json"
negative fetch-endpoint-path "[static]" <"$work/fetch-endpoint-path.json"
negative litestream-other-host "[s3-litestream]" <"$work/litestream-other-host.json"
negative litestream-extra-variable "[s3-litestream]" <"$work/litestream-extra-variable.json"
negative litestream-google-credentials "[s3-litestream]" <"$work/litestream-google-credentials.json"
negative litestream-no-variable "[s3-litestream]" <"$work/litestream-no-variable.json"
negative litestream-env-from "[s3-litestream]" <"$work/litestream-env-from.json"

if ((refused)); then
  echo "FAIL: $refused object(s) not as expected"
  exit 1
fi
echo "ok: every generated object admitted, every negative case refused by its rule"
