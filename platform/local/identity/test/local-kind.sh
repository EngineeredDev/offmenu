#!/usr/bin/env bash
# End-to-end test of the stand-in identity gateway in a throwaway kind cluster.
# Touches nothing but Docker on this machine: it uses only its own temporary kubeconfig.
#
#   platform/local/identity/test/local-kind.sh                 create kind cluster offmenu-standin-local, test, delete it
#   CLUSTER=<name> PORT=<laptop port> .../local-kind.sh        another cluster name or laptop port (default 18080)
#   KEEP=1 .../local-kind.sh                                   leave the cluster for inspection
#
# What runs as in the local profile: examples/config/local.json, read through config/load.ts, with
# the two values `offmenu up` fills in (cluster.apiServer and cluster.nodeRange, from this cluster);
# the platform rendered from it (platform/render.ts --out, which lays platform/local/ over the
# tree); the kind port mapping on 127.0.0.1 to node port 30080; Envoy Gateway v1.10.0 from the
# pinned charts with the rendered envoy/ files (gateway.yaml with the ClientTrafficPolicy, and the
# local network policies: proxy ingress from the stand-in, proxy egress to its key set); this
# folder's manifests applied from the rendered identity/ folder, after setup.ts; one container app
# from generator/generate.ts in the local profile, with its baseline network policies.
#
# What differs, on purpose: the cluster is not offmenu-local, so setup.ts runs with its test-only
# flag --test-only-kind-context; the app runs the Gateway API echo image, which answers with the
# headers it received; one test-only NetworkPolicy lets the client pod send tokens straight to
# Envoy. No Flux, no admission policy, no storage: the stand-in needs none of them.
#
# Tokens the stand-in would never send (expired, signed by another key) go straight to Envoy's
# Service from a pod, because the stand-in removes every client token. The test keeps the signing
# key in the memory of one node process, which creates the Secret through kubectl's standard input
# and mints those tokens; only the tokens are written, to the temporary folder.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../../.." && pwd)"
export OFFMENU_LOCAL_PROFILE_OK=1
source "$repo_root/platform/config.sh"
CLUSTER="${CLUSTER:-offmenu-standin-local}"
CTX="kind-$CLUSTER"
PORT="${PORT:-18080}"
APP=hello
ENVOY=http://envoy-offmenu.envoy-gateway-system.svc.cluster.local/
TEST_NS=offmenu-identity-test
ECHO_IMAGE=registry.k8s.io/gateway-api/conformance/echo-basic:v0.1.0@sha256:640d843263062f4391ecd74effd68673a69800852eb4ff31b8452a3301eae83b
CURL_IMAGE=docker.io/curlimages/curl:8.22.0@sha256:58adaa4e8dca9c988bae2aba4ab3434a0bb2da16bbe3f92dec39ec7785166777

work="$(mktemp -d)"
export KUBECONFIG="$work/kubeconfig"
kind() { (cd "$repo_root" && mise exec ubi:kubernetes-sigs/kind@0.30.0 -- kind "$@"); }
k() { (cd "$repo_root" && mise exec -- kubectl --context "$CTX" "$@"); }
helm() { (cd "$repo_root" && mise exec -- helm --kubeconfig "$KUBECONFIG" "$@"); }
node_() { (cd "$repo_root" && REPO="$repo_root" mise exec -- node "$@"); }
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
record() { echo "FACT  $*"; }
step() { echo; echo "== $*"; }

step "kind cluster with the port mapping on 127.0.0.1"
cat >"$work/kind.yaml" <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: 30080
        hostPort: $PORT
        listenAddress: "127.0.0.1"
        protocol: TCP
EOF
kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --config "$work/kind.yaml" --wait 120s
api="$(k get endpointslice -n default -l kubernetes.io/service-name=kubernetes -o jsonpath='{.items[0].endpoints[0].addresses[0]}')"
node_ip="$(k get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')"
node_range="$(docker network inspect kind -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' | tr ' ' '\n' | grep -E '^[0-9.]+/[0-9]+$' | head -1)"
gateway_ip="$(docker network inspect kind -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' | tr ' ' '\n' | grep -E '^[0-9.]+$' | head -1)"

step "configuration: examples/config/local.json with this cluster's API server and node range, as offmenu up writes it"
node_ --input-type=module -e "
import { readFileSync, writeFileSync } from 'node:fs';
import { loadConfig } from './config/load.ts';
const raw = JSON.parse(readFileSync('examples/config/local.json', 'utf8'));
raw.cluster.apiServer = '$api';
raw.cluster.nodeRange = '$node_range';
writeFileSync('$work/config.json', JSON.stringify(raw, null, 2));
const config = loadConfig({ path: '$work/config.json' });
console.log('      profile ' + config.profile + ', domain ' + config.domain + ', cluster.context ' + config.cluster.context + ', apiServer ' + config.cluster.apiServer + ':' + config.cluster.apiServerPort + ', nodeRange ' + config.cluster.nodeRange + ', podRange ' + config.cluster.podRange);
"
export OFFMENU_CONFIG="$work/config.json"
DOMAIN="$(config domain)"
HOST="$APP.$DOMAIN"
token_header="$(config jwt.tokenHeader)"
gateway="$(config gatewayParentRef.name)"
"$offmenu_node" "$repo_root/platform/render.ts" --config "$work/config.json" --out "$work/platform" >/dev/null
platform="$work/platform"
echo "      rendered; the stand-in's folder is $platform/identity; laptop port 127.0.0.1:$PORT, kind network gateway $gateway_ip"

step "Envoy Gateway v1.10.0, its network policies from the local render, the Gateway"
helm template eg-crds oci://docker.io/envoyproxy/gateway-crds-helm --version v1.10.0 \
  --set crds.gatewayAPI.enabled=true --set crds.gatewayAPI.channel=standard --set crds.envoyGateway.enabled=true >"$work/crds.yaml"
k apply --server-side -f "$work/crds.yaml" >/dev/null
k apply -f "$platform/envoy/namespaces.yaml"
k apply -f "$platform/envoy/networkpolicies/envoy-gateway-system.yaml" >/dev/null
proxy_labels='{"app.kubernetes.io/name":"envoy","app.kubernetes.io/component":"proxy","app.kubernetes.io/managed-by":"envoy-gateway"}'
k apply -f - >/dev/null <<EOF
# Test only: the client pod that sends tokens straight to Envoy.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: proxy-ingress-test-client, namespace: envoy-gateway-system}
spec:
  podSelector: {matchLabels: $proxy_labels}
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: $TEST_NS}}
          podSelector: {matchLabels: {app: client}}
      ports: [{protocol: TCP, port: 10080}]
EOF
helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm --version v1.10.0 --namespace envoy-gateway-system \
  --skip-crds -f "$platform/envoy/values-envoy-gateway.yaml" --wait --timeout 6m >/dev/null
k apply -f "$platform/envoy/gateway.yaml" >/dev/null
k -n envoy-gateway-system wait --for=condition=Programmed "gateway/$gateway" --timeout=300s

step "setup.ts refusals, then the program with a cloud-profile settings file (invariant 7, layer 5)"
setup_out="$(node_ platform/local/identity/setup.ts --kubeconfig "$KUBECONFIG" --context "$CTX" --config "$work/config.json" 2>&1 || true)"
echo "$setup_out" | sed 's/^/      /'
check "setup.ts refuses a context that is not cluster.context (kind-offmenu-local) without the test-only flag, before touching the cluster" \
  '[[ "$setup_out" == *"setup: context: \"$CTX\" is not the configuration'"'"'s cluster.context \"kind-offmenu-local\""* ]] && ! k get namespace offmenu-identity >/dev/null 2>&1'
setup_out="$(node_ platform/local/identity/setup.ts --kubeconfig "$KUBECONFIG" --context "$CTX" --config examples/config/acme.json --test-only-kind-context 2>&1 || true)"
echo "$setup_out" | sed 's/^/      /'
check "setup.ts refuses a cloud-profile configuration (acme.json), before touching the cluster" \
  '[[ "$setup_out" == *"setup: settings: profile: must be \"local\""* ]] && ! k get namespace offmenu-identity >/dev/null 2>&1'
k apply --server-side -f "$platform/identity/namespace.yaml" >/dev/null
k -n offmenu-identity create configmap standin-settings --from-literal=settings.json="$(node_ -e "
const c = JSON.parse(require('node:fs').readFileSync('$work/config.json', 'utf8'));
console.log(JSON.stringify({ profile: 'cloud', domain: c.domain, issuer: c.jwt.issuer, audience: c.jwt.audience, tokenHeader: c.jwt.tokenHeader, userHeader: c.jwt.userHeader }));
")" >/dev/null
k -n offmenu-identity create secret generic signing-key --from-literal=signing-key.pem=placeholder >/dev/null
k apply --server-side -k "$platform/identity" >/dev/null
for _ in $(seq 1 90); do
  refusal="$(k -n offmenu-identity logs deploy/standin 2>/dev/null || true)"
  [[ -n "$refusal" ]] && break
  sleep 2
done
echo "$refusal" | sed 's/^/      /'
check "with profile cloud the program refuses to start and never reads the key" \
  '[[ "$refusal" == *"refusing to start: settings: profile: must be \"local\""* && "$refusal" != *"signing key"* ]]'
k -n offmenu-identity delete secret/signing-key configmap/standin-settings >/dev/null

step "the stand-in, set up as offmenu up will (setup.ts, then the rendered identity/ folder)"
mkdir -p "$work/tokens"
node_ --input-type=module -e "
import { writeFileSync } from 'node:fs';
const { loadConfig } = await import(process.env.REPO + '/config/load.ts');
const { kubectlRunner, newSigningKeyPem, setup } = await import(process.env.REPO + '/platform/local/identity/setup.ts');
const { loadKey, signToken } = await import(process.env.REPO + '/platform/local/identity/standin.ts');
const config = loadConfig({ path: '$work/config.json' });
const pem = newSigningKeyPem();
const settings = setup(kubectlRunner('$KUBECONFIG', '$CTX'), config, { context: '$CTX', testOnlyKindContext: true, print: (line) => console.log('      ' + line), newPem: () => pem });
const key = loadKey(pem);
const other = loadKey(newSigningKeyPem());
const alice = { user: 'alice@example.com', groups: ['team-a'] };
writeFileSync('$work/tokens/valid.jwt', signToken(key, settings, alice));
writeFileSync('$work/tokens/expired.jwt', signToken(key, settings, alice, Date.now() - 3_600_000));
writeFileSync('$work/tokens/foreign.jwt', signToken({ ...other, kid: key.kid }, settings, alice));
writeFileSync('$work/tokens/kid', key.kid);
"
k apply --server-side -k "$platform/identity" >/dev/null
k -n offmenu-identity rollout restart deploy/standin >/dev/null
k -n offmenu-identity rollout status deploy/standin --timeout=180s
for _ in $(seq 1 60); do [[ "$(k -n offmenu-identity get pods -l app.kubernetes.io/name=standin --no-headers | wc -l | tr -d ' ')" == 1 ]] && break; sleep 1; done
again="$(node_ platform/local/identity/setup.ts --kubeconfig "$KUBECONFIG" --context "$CTX" --config "$work/config.json" --test-only-kind-context 2>&1)"
echo "$again" | sed 's/^/      /'
check "a second setup keeps the existing key (created only if absent)" '[[ "$again" == *"signing key: offmenu-identity/signing-key kept"* ]]'
started="$(k -n offmenu-identity logs deploy/standin | grep '"event":"started"' | tail -1)"
echo "      $started"
check "the program started with the local issuer and the key's id" '[[ "$started" == *"\"issuer\":\"offmenu-local\""* && "$started" == *"\"kid\":\"$(cat "$work/tokens/kid")\""* ]]'

step "the app (generator/generate.ts, local profile): group team-a, identity id and groups, echo image"
node_ --input-type=module -e "
import { loadConfig } from './config/load.ts';
import { normalize } from './manifest/validate.ts';
import { generate } from './generator/generate.ts';
const config = loadConfig({ path: '$work/config.json' });
const manifest = normalize({ name: '$APP', description: 'Stand-in test.', owner: 'standin-test@' + config.manifests.ownerEmailDomain, tier: 0, source: { laptop: true },
  type: 'container', port: 3000, access: { groups: ['team-a'] }, identity: { id: true, groups: true } });
const { files } = generate([manifest], config, { $APP: { image: config.registry + '/$APP@sha256:' + 'e'.repeat(64) } }, {});
const items = [...files].filter(([p]) => p.startsWith('$APP/')).map(([, t]) => JSON.parse(t));
for (const o of items) if (o.kind === 'Deployment') o.spec.template.spec.containers[0].image = '$ECHO_IMAGE';
console.log(JSON.stringify({ apiVersion: 'v1', kind: 'List', items }));
" >"$work/app.json"
k apply --server-side -f "$work/app.json" >/dev/null 2>&1 || k apply --server-side -f "$work/app.json" >/dev/null
k -n "$APP" rollout status deploy/"$APP" --timeout=180s
policy="$(k -n "$APP" get securitypolicy "$APP" -o jsonpath='{.spec.jwt.providers[0].issuer} {.spec.jwt.providers[0].audiences[0]} {.spec.jwt.providers[0].remoteJWKS.uri}')"
echo "      SecurityPolicy: $policy"

step "test pods: one in the app's namespace (with its baseline policies), one in a namespace with no policy"
k create namespace "$TEST_NS" --dry-run=client -o yaml | k apply -f - >/dev/null
pod() { # $1 namespace, $2 name
  cat <<EOF
apiVersion: v1
kind: Pod
metadata: {name: $2, namespace: $1, labels: {app: $2}}
spec:
  terminationGracePeriodSeconds: 1
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 100, runAsGroup: 101, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: c
      image: $CURL_IMAGE
      command: [sleep, "3600"]
      resources: {requests: {cpu: 10m, memory: 32Mi}, limits: {cpu: 100m, memory: 64Mi}}
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
EOF
}
{ pod "$TEST_NS" client; echo ---; pod "$APP" intruder; } | k apply -f - >/dev/null
k -n "$TEST_NS" wait --for=condition=Ready pod/client --timeout=180s >/dev/null
k -n "$APP" wait --for=condition=Ready pod/intruder --timeout=180s >/dev/null

# Laptop requests: curl resolves *.localhost to 127.0.0.1 itself.
lap() { curl -s -m 5 "$@" 2>/dev/null || true; }
code() { lap -o /dev/null -w '%{http_code}' "$@"; }
echo_summary() { # stdin: the echo server's JSON; prints the identity headers it received
  node_ -e '
let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let h; try { h = JSON.parse(s).headers; } catch { console.log("not echo: " + s.slice(0, 120)); return; }
  const get = (n) => Object.entries(h).filter(([k]) => k.toLowerCase() === n.toLowerCase()).flatMap(([, v]) => v);
  const groups = get("X-User-Groups").map((v) => JSON.parse(Buffer.from(v, "base64").toString()).join("+"));
  const underscore = Object.keys(h).filter((k) => k.includes("_")).length;
  console.log(`user=${get("X-User")} id=${get("X-User-Id")} groups=${groups} token=${get(process.argv[1]).length} underscore=${underscore} forwarded=${get("Forwarded").length} xff=${get("X-Forwarded-For")} proto=${get("X-Forwarded-Proto")}`);
});' "$token_header"
}
in_pod() { # $1 namespace, $2 pod, then curl arguments; prints the HTTP code or 000 when blocked
  k -n "$1" exec "$2" -- curl -s -m 4 -o /dev/null -w '%{http_code}' "${@:3}" 2>/dev/null || true
}

step "wait until Envoy has the stand-in's key set"
curl -s -m 5 -c "$work/alice.jar" -o /dev/null -H "Origin: http://$DOMAIN:$PORT" --data-urlencode user=alice@example.com --data-urlencode groups=team-a \
  "http://$DOMAIN:$PORT/.offmenu/identity"
t0=$(date +%s)
for _ in $(seq 1 75); do [[ "$(code -b "$work/alice.jar" "http://$HOST:$PORT/")" == 200 ]] && break; sleep 2; done
echo "      alice answered 200 after $(($(date +%s) - t0)) s"

step "1. loopback only, and the only NodePort"
nodeports="$(k get svc -A -o jsonpath='{range .items[?(@.spec.type=="NodePort")]}{.metadata.namespace}/{.metadata.name} {end}')"
mapping="$(docker port "$CLUSTER-control-plane" 30080/tcp)"
echo "      NodePort Services: $nodeports; docker port 30080: $mapping"
check "the only NodePort is offmenu-identity/standin-browser, mapped to 127.0.0.1:$PORT only" '[[ "$nodeports" == "offmenu-identity/standin-browser " && "$mapping" == "127.0.0.1:$PORT" ]]'
check "the browser port answers on 127.0.0.1 (the identity page: 200)" '[[ "$(code -H "Host: $DOMAIN:$PORT" "http://127.0.0.1:$PORT/.offmenu/identity")" == 200 ]]'
lan=""
for iface in en0 en1; do lan="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"; [[ -n "$lan" ]] && break; done
[[ -n "$lan" ]] || lan="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
if [[ -n "$lan" ]]; then
  set +e; curl -s -m 4 -o /dev/null -H "Host: $HOST" "http://$lan:$PORT/"; lan_exit=$?; set -e
  echo "      LAN address $lan: curl exit $lan_exit (7 = refused, 28 = no answer)"
  check "the browser port is refused on the machine's LAN address" '[[ "$lan_exit" == 7 || "$lan_exit" == 28 ]]'
else
  echo "SKIP  no LAN address found on en0, en1 or hostname -I"
fi
check "a host that is not $DOMAIN or under it gets 421 from the stand-in (evil.test, $DOMAIN.evil.test, evil-offmenu.localhost)" \
  '[[ "$(code -H "Host: evil.test" "http://127.0.0.1:$PORT/")" == 421 && "$(code -H "Host: $DOMAIN.evil.test" "http://127.0.0.1:$PORT/")" == 421 && "$(code -H "Host: evil-offmenu.localhost:$PORT" "http://127.0.0.1:$PORT/")" == 421 ]]'

step "2. choosing the identity"
check "POST with a foreign Origin: 403, no cookie" \
  '[[ "$(lap -D - -o /dev/null -H "Origin: http://evil.test" -d user=mallory@example.com -d groups=team-a "http://$DOMAIN:$PORT/.offmenu/identity" | tr -d "\r" | grep -ciE "^(HTTP/1.1 403|set-cookie)")" == 1 ]]'
check "POST with no Origin: 403" '[[ "$(code -d user=mallory@example.com "http://$DOMAIN:$PORT/.offmenu/identity")" == 403 ]]'
check "POST on an app host with that app as Origin: 403" '[[ "$(code -H "Origin: http://$HOST:$PORT" -d user=mallory@example.com "http://$HOST:$PORT/.offmenu/identity")" == 403 ]]'
setcookie="$(lap -D - -o /dev/null -H "Origin: http://$DOMAIN:$PORT" -d user=bob@example.com -d groups=team-b -c "$work/bob.jar" "http://$DOMAIN:$PORT/.offmenu/identity" | tr -d '\r' | grep -i '^set-cookie:' || true)"
echo "      ${setcookie%%=*}=<value>; ${setcookie#*; }"
check "POST from the page's own origin: the cookie is HttpOnly, SameSite=Lax, Domain=$DOMAIN, Path=/" \
  '[[ "$setcookie" == *"; Domain=$DOMAIN; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax" ]]'
check "the identity page on an app's host is never forwarded: 303 to http://$DOMAIN:$PORT/.offmenu/identity" \
  '[[ "$(lap -o /dev/null -w "%{http_code} %{redirect_url}" "http://$HOST:$PORT/.offmenu/identity")" == "303 http://$DOMAIN:$PORT/.offmenu/identity" ]]'

step "3. through the stand-in to Envoy and the app"
check "no identity chosen: 401" '[[ "$(code "http://$HOST:$PORT/")" == 401 ]]'
check "a forged X-User with no identity: 401" '[[ "$(code -H "X-User: alice@example.com" -H "X-User-Groups: WyJ0ZWFtLWEiXQ==" "http://$HOST:$PORT/")" == 401 ]]'
check "a valid token sent by the client, no identity chosen: 401 (the stand-in removes it)" \
  '[[ "$(code -H "$token_header: $(cat "$work/tokens/valid.jwt")" "http://$HOST:$PORT/")" == 401 ]]'
alice="$(lap -b "$work/alice.jar" "http://$HOST:$PORT/" | echo_summary)"
echo "      alice, what the app saw: $alice"
check "alice (team-a): 200, the app sees X-User alice@example.com, her id and groups, and no token" \
  '[[ "$(code -b "$work/alice.jar" "http://$HOST:$PORT/")" == 200 && "$alice" == "user=alice@example.com id=local-"????????????????" groups=team-a token=0 underscore=0 forwarded=0 "* ]]'
forged="$(lap -b "$work/alice.jar" -H "X-User: mallory@example.com" -H "X-User-Id: forged" -H "X-User-Groups: WyJhZG1pbnMiXQ==" -H "X_User: mallory@example.com" \
  -H "$token_header: forged" -H "X-Forwarded-For: 203.0.113.66" -H "Forwarded: for=203.0.113.66" -H "X-Forwarded-Proto: gopher" "http://$HOST:$PORT/" | echo_summary)"
echo "      alice with forged headers, what the app saw: $forged"
check "forged identity headers next to a valid identity never reach the app" \
  '[[ "$forged" == "user=alice@example.com id=local-"????????????????" groups=team-a token=0 underscore=0 forwarded=0 "* && "$forged" != *"203.0.113.66"* && "$forged" != *gopher* ]]'
check "bob (team-b): 403" '[[ "$(code -b "$work/bob.jar" "http://$HOST:$PORT/")" == 403 ]]'
check "an h2c upgrade is refused by the stand-in: 400" '[[ "$(code -b "$work/alice.jar" -H "Connection: Upgrade" -H "Upgrade: h2c" "http://$HOST:$PORT/")" == 400 ]]'

step "4. tokens straight to Envoy's Service from a pod (the stand-in would remove them)"
direct() { in_pod "$TEST_NS" client -H "Host: $HOST" "$@" "$ENVOY"; }
check "control: a valid token signed by the stand-in's key: 200" '[[ "$(direct -H "$token_header: $(cat "$work/tokens/valid.jwt")")" == 200 ]]'
check "an expired token signed by the stand-in's key: 401" '[[ "$(direct -H "$token_header: $(cat "$work/tokens/expired.jwt")")" == 401 ]]'
check "a token signed by another key with the stand-in's kid: 401" '[[ "$(direct -H "$token_header: $(cat "$work/tokens/foreign.jwt")")" == 401 ]]'
check "no token and a forged X-User: 401" '[[ "$(direct -H "X-User: alice@example.com")" == 401 ]]'

step "5. pods cannot reach the browser port or the key set (network policy)"
standin_ip="$(k -n offmenu-identity get pod -l app.kubernetes.io/name=standin -o jsonpath='{.items[0].status.podIP}')"
browser_svc="$(k -n offmenu-identity get svc standin-browser -o jsonpath='{.spec.clusterIP}')"
reach() { # $1 namespace, $2 pod
  echo "pod:8080 $(in_pod "$1" "$2" -H "Host: $HOST" "http://$standin_ip:8080/") svc:80 $(in_pod "$1" "$2" -H "Host: $HOST" "http://$browser_svc/") node:30080 $(in_pod "$1" "$2" -H "Host: $HOST" "http://$node_ip:30080/") keys $(in_pod "$1" "$2" http://standin.offmenu-identity.svc.cluster.local/jwks.json)"
}
results="$(reach "$TEST_NS" client)"
echo "      from $TEST_NS/client (no network policy, egress open): $results"
check "the stand-in's own ingress policy: a pod with open egress gets no answer from the browser port (pod, Service, node port) nor the key set" \
  '[[ "$results" == "pod:8080 000 svc:80 000 node:30080 000 keys 000" ]]'
results="$(reach "$APP" intruder)"
echo "      from $APP/intruder (the app baseline): $results"
check "an app pod (the app baseline and the stand-in's policy together) gets no answer from the browser port nor the key set" \
  '[[ "$results" == "pod:8080 000 svc:80 000 node:30080 000 keys 000" ]]'
check "the key set is reachable from Envoy: its SecurityPolicy verified alice's token above" '[[ "$(code -b "$work/alice.jar" "http://$HOST:$PORT/")" == 200 ]]'
froms="$(k -n offmenu-identity logs deploy/standin | grep '"event":"request"' | grep -o '"from":"[^"]*"' | sort | uniq -c | tr -s ' ' | tr '\n' ';')"
echo "      source addresses the stand-in saw:$froms"
check "every request reached the stand-in from outside the pod range 10.244.0.0/16" '[[ -n "$froms" && "$froms" != *"10.244."* ]]'

step "5b. the laptop's port through the host (host.docker.internal, the kind network gateway $gateway_ip)"
hdi_ip="$(k -n "$TEST_NS" exec client -- curl -s -m 4 -o /dev/null -w '%{remote_ip}' -H "Host: $DOMAIN:$PORT" "http://host.docker.internal:$PORT/.offmenu/identity" 2>/dev/null || true)"
echo "      host.docker.internal from a pod: ${hdi_ip:-<does not resolve or no answer>}"
app_hdi="$(in_pod "$APP" intruder -H "Host: $DOMAIN:$PORT" "http://host.docker.internal:$PORT/.offmenu/identity")"
app_gw="$(in_pod "$APP" intruder -H "Host: $DOMAIN:$PORT" "http://$gateway_ip:$PORT/.offmenu/identity")"
[[ -n "$hdi_ip" ]] && app_ip="$(in_pod "$APP" intruder -H "Host: $DOMAIN:$PORT" "http://$hdi_ip:$PORT/.offmenu/identity")" || app_ip=000
echo "      from $APP/intruder: host.docker.internal:$PORT $app_hdi, $hdi_ip:$PORT $app_ip, $gateway_ip:$PORT $app_gw"
check "an app pod gets no answer from the laptop's port through the host: its baseline egress (PUBLIC_EXCEPT in generator/generate.ts) blocks the host's addresses" \
  '[[ "$app_hdi" == 000 && "$app_ip" == 000 && "$app_gw" == 000 ]]'
via_host() { k -n "$TEST_NS" exec client -- curl -s -m 5 "$@" 2>/dev/null || true; }
posted="$(via_host -D - -o /dev/null -H "Host: $DOMAIN:$PORT" -H "Origin: http://$DOMAIN:$PORT" -d user=mallory@example.com -d groups=team-a "http://host.docker.internal:$PORT/.offmenu/identity" | tr -d '\r')"
pair="$(grep -i '^set-cookie:' <<<"$posted" | sed -E 's/^[Ss]et-[Cc]ookie: ([^;]*).*/\1/' || true)"
got="$( [[ -n "$pair" ]] && via_host -H "Host: $HOST:$PORT" -H "Cookie: $pair" "http://host.docker.internal:$PORT/" | echo_summary || echo none)"
record "a pod with open egress (namespace $TEST_NS), through host.docker.internal: identity POST $(head -1 <<<"$posted" | cut -d' ' -f2 || true), cookie $([[ -n "$pair" ]] && echo set || echo none); then the app saw: ${got%% token=*}"
record "so such a pod can choose any identity, like any process on the laptop; only platform namespaces run such pods"
gw_code="$(in_pod "$TEST_NS" client -H "Host: $DOMAIN:$PORT" "http://$gateway_ip:$PORT/.offmenu/identity")"
record "the same pod to the kind network gateway $gateway_ip:$PORT: $gw_code (000: nothing listens there; the mapping is on the laptop's 127.0.0.1)"

step "6. logs and the reserved path"
logs="$(k -n offmenu-identity logs deploy/standin)"
check "the stand-in's log holds no key material" '[[ "$logs" != *"PRIVATE KEY"* && "$logs" != *"BEGIN"* ]]'
envoy_log="$(k -n envoy-gateway-system logs deploy/envoy-offmenu -c envoy | grep '"log_type":"offmenu-access"' || true)"
envoy_app="$(grep -c "\"host\":\"$HOST" <<<"$envoy_log" || true)"
envoy_paths="$(grep -c '"path":"/.offmenu' <<<"$envoy_log" || true)"
check "Envoy logged the test's requests to $HOST ($envoy_app records) and never the reserved path /.offmenu ($envoy_paths records)" '[[ "$envoy_app" -gt 10 && "$envoy_paths" == 0 ]]'

echo
if ((failures)); then echo "RESULT: FAIL ($failures)"; exit 1; fi
echo "RESULT: PASS"
