#!/usr/bin/env bash
# Local end-to-end test of sleep and wake in a throwaway kind cluster. Touches nothing
# but Docker on this machine: it uses only its own temporary kubeconfig.
#
#   platform/sleep/test/local-kind.sh          create kind cluster offmenu-sleep-local, test, delete it
#   KEEP=1 platform/sleep/test/local-kind.sh   leave the cluster for inspection
#   KEEP=1 REUSE=1 ...                         run again on a kept cluster (skips the install)
#
# What runs as on GKE: Envoy Gateway v1.10.0 from the pinned charts with platform/envoy/values and
# gateway.yaml (EnvoyProxy, access log, Gateway, ClientTrafficPolicy); the admission policies
# platform/flux/admission (applier) and platform/sleep/admission.yaml (controller) with
# platform/flux/applier.yaml; the sleep controller from platform/sleep built into a local image;
# the app's objects from generator/generate.ts, applied with server-side apply under Flux's
# field manager (kustomize-controller, force), as Flux applies them.
#
# What differs, on purpose: no Flux and no bucket (the publish is emulated by applying the
# generator's output; a removed object is deleted by hand as Flux would prune it); the app is a
# container app running the Gateway API echo image instead of a registry image (the generated
# Deployment with only the image and port changed); the SecurityPolicy reads a throwaway key set
# from an in-cluster server (platform/envoy/test/jwt-tool.ts) instead of the tenant's; the
# controller's API-server rule points at kind's endpoint. kind runs kindnet, not Dataplane V2.
#
# It ends with platform/flux/test/admission.sh against the kind cluster (every allow and deny case
# of the applier policy, server-side dry run), with namespace hello created as Flux would and an
# empty namespace static-test labelled as Flux's (the plain-app cases target it).
#
# The platform files it applies are rendered from the platform configuration ($OFFMENU_CONFIG, else
# generator/platform.json; platform/render.ts), and the domain, annotation prefix, token header and
# namespaces come from it too. The admission cases are fixtures of the default configuration.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
export OFFMENU_EXAMPLE_CONFIG_OK=1 # only this script's own kind cluster is touched
source "$repo_root/platform/config.sh"
CLUSTER="${CLUSTER:-$(config cluster.context)-sleep-local}"
CTX="kind-$CLUSTER"
APP=hello
HOST="$APP.$(config domain)"
prefix="$(config annotationPrefix)"
prefix_path="${prefix//./\\.}"
token_header="$(config jwt.tokenHeader)"
twingate_ns="$(config twingate.namespace)"
gateway="$(config gatewayParentRef.name)"
ENVOY=http://envoy-offmenu.envoy-gateway-system.svc.cluster.local/
CONTROLLER=system:serviceaccount:offmenu-sleep:controller
IMAGE=offmenu-sleep:local
ECHO_IMAGE=registry.k8s.io/gateway-api/conformance/echo-basic:v0.1.0@sha256:640d843263062f4391ecd74effd68673a69800852eb4ff31b8452a3301eae83b

work="$(mktemp -d)"
export KUBECONFIG="$work/kubeconfig"
kind() { (cd "$repo_root" && mise exec ubi:kubernetes-sigs/kind@0.30.0 -- kind "$@"); }
k() { (cd "$repo_root" && mise exec -- kubectl --context "$CTX" "$@"); }
helm() { (cd "$repo_root" && mise exec -- helm --kube-context "$CTX" "$@"); }
node_() { (cd "$repo_root" && mise exec -- node "$@"); }
cleanup() {
  if [[ "${KEEP:-}" != 1 ]]; then kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
if [[ "${REUSE:-}" != 1 ]] && kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "a kind cluster $CLUSTER already exists; this script did not make it and would delete it at the end. Remove it first, or use another name" >&2
  exit 1
fi
trap cleanup EXIT
"$offmenu_node" "$repo_root/platform/render.ts" --out "$work/platform" >/dev/null
platform="$work/platform"

failures=0
check() { if eval "$2"; then echo "PASS  $1"; else echo "FAIL  $1"; failures=$((failures + 1)); fi; }
step() { echo; echo "== $*"; }

step "kind cluster, Envoy Gateway v1.10.0, Gateway"
if [[ "${REUSE:-}" == 1 ]] && kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  kind get kubeconfig --name "$CLUSTER" >"$KUBECONFIG"
  k -n "$APP" delete deploy,backendtrafficpolicy --all --ignore-not-found >/dev/null 2>&1 || true
else
kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --wait 120s
helm template eg-crds oci://docker.io/envoyproxy/gateway-crds-helm --version v1.10.0 \
  --set crds.gatewayAPI.enabled=true --set crds.gatewayAPI.channel=standard --set crds.envoyGateway.enabled=true >"$work/crds.yaml"
k apply --server-side -f "$work/crds.yaml" >/dev/null
k apply -f "$platform/envoy/namespaces.yaml"
helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm --version v1.10.0 --namespace envoy-gateway-system \
  --skip-crds -f "$platform/envoy/values-envoy-gateway.yaml" --wait --timeout 6m >/dev/null
k apply -f "$platform/envoy/gateway.yaml"
k -n envoy-gateway-system wait --for=condition=Programmed "gateway/$gateway" --timeout=300s
fi

step "admission policies and the applier (platform/flux), as on GKE"
for ns in flux-system "$twingate_ns"; do k create namespace "$ns" --dry-run=client -o yaml | k apply -f - >/dev/null; done
k -n flux-system create serviceaccount kustomize-controller --dry-run=client -o yaml | k apply -f - >/dev/null
k apply -f "$platform/flux/admission/policy.yaml" -f "$platform/flux/admission/binding.yaml"
k apply -f "$platform/flux/applier.yaml"

step "throwaway key set, test client (platform/envoy/test)"
node_ platform/envoy/test/jwt-tool.ts mint "$work/jwt" >/dev/null
k create namespace offmenu-envoy-test --dry-run=client -o yaml | k apply -f - >/dev/null
k -n offmenu-envoy-test create configmap jwks --from-file=jwks.json="$work/jwt/jwks.json" --dry-run=client -o yaml | k apply -f - >/dev/null
k apply -f "$repo_root/platform/envoy/test/fixtures.yaml" >/dev/null
k -n offmenu-envoy-test wait --for=condition=Ready pod/client pod/jwks --timeout=180s

step "sleep controller (platform/sleep): local image, kind's API endpoint"
docker build -q -t "$IMAGE" "$repo_root/platform/sleep/controller" >/dev/null
kind load docker-image "$IMAGE" --name "$CLUSTER" >/dev/null
api="$(k get endpointslice -n default -l kubernetes.io/service-name=kubernetes -o jsonpath='{.items[0].endpoints[0].addresses[0]}')"
mkdir -p "$work/overlay"
cp -R "$platform/sleep" "$work/sleep"
cat >"$work/overlay/kustomization.yaml" <<EOF
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources: [../sleep]
patches:
  - target: {kind: Deployment, name: controller}
    patch: '[{"op":"replace","path":"/spec/template/spec/containers/0/image","value":"$IMAGE"},{"op":"add","path":"/spec/template/spec/containers/0/imagePullPolicy","value":"Never"}]'
  - target: {kind: NetworkPolicy, name: allow-apiserver-egress}
    patch: '[{"op":"replace","path":"/spec/egress/0/to/0/ipBlock/cidr","value":"$api/32"},{"op":"replace","path":"/spec/egress/0/ports/0/port","value":6443}]'
EOF
k apply -k "$work/overlay"
k -n offmenu-sleep rollout restart deploy/controller >/dev/null
k -n offmenu-sleep rollout status deploy/controller --timeout=180s

# The app's objects from the generator. $1: the asleep-since time, or "" for awake.
generate() {
  node_ --input-type=module -e "
import { loadConfig } from './config/load.ts';
import { normalize } from './manifest/validate.ts';
import { generate } from './generator/generate.ts';
const config = loadConfig();
// kind has no platform DNS forwarder (offmenu-dns): the app keeps the cluster's own DNS.
config.dnsForwarder = { ...config.dnsForwarder, enabled: false };
const manifest = normalize({ name: '$APP', description: 'Sleep test.', owner: 'sleep-test@' + config.manifests.ownerEmailDomain, tier: 0, source: { laptop: true },
  type: 'container', port: 3000, access: { groups: ['offmenu-test'] } });
const sleeping = '$1' ? { $APP: { v: 1, asleepSince: '$1', reason: 'test', idleDays: null } } : {};
const { files } = generate([manifest], config, { $APP: { image: config.registry + '/$APP@sha256:' + 'e'.repeat(64) } }, sleeping);
const items = [...files].filter(([p]) => p.startsWith('$APP/')).map(([, t]) => JSON.parse(t));
for (const o of items) {
  // Flux's own labels (kustomize-controller sets them), so the admission policies see a Flux object.
  o.metadata.labels = { ...o.metadata.labels, 'kustomize.toolkit.fluxcd.io/name': 'offmenu-apps', 'kustomize.toolkit.fluxcd.io/namespace': 'flux-system' };
  if (o.kind === 'Deployment') o.spec.template.spec.containers[0].image = '$ECHO_IMAGE';
  if (o.kind === 'SecurityPolicy') o.spec.jwt.providers[0].remoteJWKS.uri = 'http://jwks.offmenu-envoy-test.svc.cluster.local/jwks.json';
}
console.log(JSON.stringify({ apiVersion: 'v1', kind: 'List', items }));
"
}
# What Flux does with a new revision: server-side apply, its field manager, conflicts forced.
flux_apply() { k apply --server-side --field-manager=kustomize-controller --force-conflicts -f "$1" >/dev/null; }
pods() { k -n "$APP" get pods -l "app.kubernetes.io/name=$APP" --no-headers 2>/dev/null | grep -vc Terminating || true; }
replicas() { k -n "$APP" get deploy "$APP" -o jsonpath='{.spec.replicas}'; }
owners() { k -n "$APP" get deploy "$APP" --show-managed-fields -o json | node_ -e 'const d=JSON.parse(require("fs").readFileSync(0));console.log(d.metadata.managedFields.filter(m=>m.fieldsV1?.["f:spec"]?.["f:replicas"]).map(m=>m.manager).join(","))'; }
req() { # $1 token case or ""; prints status, then headers and body
  local h=()
  [[ -n "$1" ]] && h=(-H "$token_header: $(cat "$work/jwt/$1.jwt")")
  k -n offmenu-envoy-test exec client -- curl -s -m 5 -D - -o - -H "Host: $HOST" "${h[@]}" "$ENVOY" 2>/dev/null || true
}
status() { req "$1" | head -1 | awk '{print $2}'; }
wait_for() { # $1 seconds, $2 condition
  local i
  for ((i = 0; i < $1; i++)); do eval "$2" && return 0; sleep 1; done
  return 1
}

step "1. the app awake, as published today (no sleep record)"
generate "" >"$work/awake.json"
flux_apply "$work/awake.json" 2>/dev/null || flux_apply "$work/awake.json"
k -n "$APP" rollout status deploy/"$APP" --timeout=180s
wait_for 120 '[[ "$(status member)" == 200 && "$(status nonmember)" == 403 ]]' || true
check "member 200, outsider 403, no token 401" '[[ "$(status member)" == 200 && "$(status nonmember)" == 403 && "$(status "")" == 401 ]]'
check "replicas 1, owned by kustomize-controller (Flux)" '[[ "$(replicas)" == 1 && "$(owners)" == kustomize-controller ]]'

step "2. publish with a sleep record (reaper/act.ts --test-only-sleep, then a publish)"
sleep 1
since="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
generate "$since" >"$work/asleep.json"
flux_apply "$work/asleep.json"
check "Flux no longer owns replicas; the pod was not restarted by the publish" '[[ "$(owners)" != *kustomize-controller* ]]'
t0=$(date +%s)
wait_for 60 '[[ "$(replicas)" == 0 && "$(pods)" == 0 ]]' || true
check "the controller put it to sleep: replicas 0, no pod ($(($(date +%s) - t0)) s)" '[[ "$(replicas)" == 0 && "$(pods)" == 0 ]]'
check "replicas now owned by offmenu-sleep only" '[[ "$(owners)" == offmenu-sleep ]]'
check "the Service, route and policy stay (URL and access unchanged)" 'k -n "$APP" get service,httproute,securitypolicy,backendtrafficpolicy "$APP" >/dev/null'

step "3. while asleep: outsiders are refused and do not wake it"
check "no token: 401" '[[ "$(status "")" == 401 ]]'
check "valid token outside the group: 403" '[[ "$(status nonmember)" == 403 ]]'
check "expired / tampered tokens: 401" '[[ "$(status expired)" == 401 && "$(status tampered-signature)" == 401 ]]'
sleep 15
check "15 s after those requests it is still asleep" '[[ "$(replicas)" == 0 && "$(pods)" == 0 ]]'

step "4. a permitted visitor wakes it"
first="$(req member)"
start=$(date +%s.%N)
echo "$first" | sed -n '1,8p' | sed 's/^/      /'
check "member gets 503 with Retry-After and the waking page" '[[ "$first" == "HTTP/1.1 503"* && "$first" == *"retry-after: 5"* && "$first" == *"<h1>Waking up</h1>"* ]]'
wait_for 90 '[[ "$(status member)" == 200 ]]' || true
woke=$(node_ -e "console.log((Date.now()/1000 - $start).toFixed(1))")
check "member gets 200 from the app ${woke} s after the first visit (limit 60)" '[[ "$(status member)" == 200 ]] && node_ -e "process.exit($woke < 60 ? 0 : 1)"'
log="$(k -n envoy-gateway-system logs deploy/envoy-offmenu -c envoy --since=5m | grep '"status":503' | grep "\"host\":\"$HOST\"" | tail -1)"
check "Envoy logged the wake as 503 direct_response with the verified user" '[[ "$log" == *"\"status_details\":\"direct_response\""* && "$log" == *"\"user\":\"member@"* ]]'
woken_at="$(k -n "$APP" get deploy "$APP" -o jsonpath="{.metadata.annotations.${prefix_path}woken-at}")"
check "the controller recorded woken-at ($woken_at)" '[[ "$woken_at" > "$since" ]]'
k -n offmenu-sleep logs deploy/controller | sed 's/^/      /' | tail -4

step "5. the next publish (the sleep record still there) does not put it back to sleep"
flux_apply "$work/asleep.json"
sleep 25
check "replicas still 1 and the pod still there 25 s after re-applying" '[[ "$(replicas)" == 1 && "$(pods)" == 1 ]]'

step "6. a newer sleep record sleeps it again; removing the record hands replicas back to Flux"
sleep 1
generate "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" >"$work/asleep2.json"
flux_apply "$work/asleep2.json"
wait_for 60 '[[ "$(replicas)" == 0 ]]' || true
check "asleep again" '[[ "$(replicas)" == 0 ]]'
flux_apply "$work/awake.json"
k -n "$APP" delete backendtrafficpolicy "$APP" >/dev/null   # Flux prunes what left the bucket
wait_for 60 '[[ "$(replicas)" == 1 && "$(status member)" == 200 ]]' || true
check "record removed: replicas 1 again, owned by Flux, app answers" '[[ "$(replicas)" == 1 && "$(owners)" == *kustomize-controller* && "$(status member)" == 200 ]]'
sleep 15
check "the controller leaves an unmarked Deployment alone" '[[ "$(replicas)" == 1 ]]'

step "7. what the controller identity may write (server-side dry run, as $CONTROLLER)"
flux_apply "$work/asleep.json"
wait_for 30 '[[ "$(owners)" == offmenu-sleep ]]' || true
as_controller() { k --as="$CONTROLLER" "$@" --dry-run=server 2>&1 || true; }
apply_as() { # $1 JSON patch body (server-side apply)
  printf '%s' "$1" >"$work/patch.json"
  as_controller apply --server-side --field-manager=offmenu-sleep -f "$work/patch.json"
}
dep='{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"'$APP'","namespace":"'$APP'"'
out="$(apply_as "$dep},\"spec\":{\"replicas\":1}}")"; check "allowed: replicas 1 on the marked app" '[[ "$out" == *"serverside-applied"* ]]'
out="$(apply_as "$dep,\"annotations\":{\"${prefix}woken-at\":\"2030-01-01T00:00:00Z\"}},\"spec\":{\"replicas\":0}}")"; check "allowed: replicas 0 and woken-at" '[[ "$out" == *"serverside-applied"* ]]'
out="$(apply_as "$dep},\"spec\":{\"replicas\":3}}")"; check "denied: replicas 3 [sleep-replicas]" '[[ "$out" == *"[sleep-replicas]"* ]]'
out="$(as_controller -n "$APP" patch deploy "$APP" --type=json -p '[{"op":"replace","path":"/spec/template/spec/containers/0/image","value":"docker.io/library/busybox:1.37.0"}]')"
check "denied: a new image [sleep-only]" '[[ "$out" == *"[sleep-only]"* ]]'
out="$(as_controller -n "$APP" patch deploy "$APP" --type=merge -p '{"metadata":{"labels":{"x":"y"}}}')"; check "denied: a label [sleep-only]" '[[ "$out" == *"[sleep-only]"* ]]'
out="$(as_controller -n "$APP" patch deploy "$APP" --type=merge -p '{"metadata":{"annotations":{"'"$prefix"'asleep-since":null}}}')"; check "denied: removing asleep-since [sleep-marked]" '[[ "$out" == *"[sleep-marked]"* ]]'
out="$(as_controller -n "$APP" patch deploy "$APP" --type=merge -p '{"metadata":{"annotations":{"'"$prefix"'woken-at":"now"}}}')"; check "denied: woken-at not a time [sleep-woken]" '[[ "$out" == *"[sleep-woken]"* ]]'
out="$(as_controller -n "$APP" scale deploy "$APP" --replicas=1)"; check "denied: the scale subresource (RBAC)" '[[ "$out" == *"forbidden"* ]]'
out="$(as_controller -n "$APP" delete deploy "$APP")"; check "denied: delete (RBAC)" '[[ "$out" == *"forbidden"* ]]'
out="$(as_controller -n kube-system patch deploy coredns --type=merge -p '{"spec":{"replicas":0}}')"; check "denied: kube-system [sleep-namespace]" '[[ "$out" == *"[sleep-namespace]"* ]]'
out="$(as_controller -n offmenu-sleep patch deploy controller --type=merge -p '{"spec":{"replicas":0}}')"; check "denied: its own Deployment [sleep-namespace]" '[[ "$out" == *"[sleep-namespace]"* ]]'
flux_apply "$work/awake.json"
out="$(as_controller -n "$APP" patch deploy "$APP" --type=merge -p '{"spec":{"replicas":0}}')"; check "denied: an app not marked asleep [sleep-marked]" '[[ "$out" == *"[sleep-marked]"* ]]'
out="$(as_controller create deployment x --image=busybox -n "$APP")"; check "denied: create (RBAC)" '[[ "$out" == *"forbidden"* ]]'

step "8. the applier policy, every case (platform/flux/test/admission.sh), against this cluster"
# Namespace hello is Flux's here, as on GKE after its acceptance step 2; the plain-app cases need
# namespace static-test (needs: static-test), which kind gets empty, labelled as Flux's.
k label namespace "$APP" kustomize.toolkit.fluxcd.io/name=offmenu-apps kustomize.toolkit.fluxcd.io/namespace=flux-system --overwrite >/dev/null
k create namespace static-test --dry-run=client -o yaml | k apply -f - >/dev/null
k label namespace static-test app.kubernetes.io/part-of=offmenu kustomize.toolkit.fluxcd.io/name=offmenu-apps kustomize.toolkit.fluxcd.io/namespace=flux-system --overwrite >/dev/null
adm="$(KUBECTL="$(cd "$repo_root" && mise which kubectl)" bash "$repo_root/platform/flux/test/admission.sh" --context "$CTX" 2>&1 || true)"
echo "$adm" | grep -E -A1 'backendtraffic|asleep|^FAIL|RESULT' | grep -v '^--$' | cut -c1-220 | sed 's/^/      /'
check "the waking-page and asleep cases behave as expected" '! grep -E "^FAIL .*(backendtraffic|asleep)" <<<"$adm" >/dev/null && grep -q "PASS  allow/backendtrafficpolicy-wake-page" <<<"$adm"'
echo "$adm" | grep -E '^FAIL' >"$work/adm-fail" || true
# Every other failure in kind names a live object kind lacks: namespace manuals or echo, or the
# Twingate operator's CRDs. Run admission.sh on GKE for those.
echo "      other cases failing in kind (they need manuals, echo or the Twingate CRDs): $(wc -l <"$work/adm-fail" | tr -d ' ')"

echo
if ((failures)); then echo "RESULT: FAIL ($failures)"; exit 1; fi
echo "RESULT: PASS"
