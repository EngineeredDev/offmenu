#!/usr/bin/env bash
# `offmenu up` and `offmenu down` end to end, on this machine's Docker.
# It runs the real commands against the real local profile names
# (cluster offmenu-local, container offmenu-local-registry, folder ~/.local/state/offmenu-local), so
# it starts only when none of them exists, and leaves none behind.
#
#   cli/test/local-up-down.sh                                   ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 cli/test/local-up-down.sh    other laptop ports, through a copy of the template
#   KEEP=1 cli/test/local-up-down.sh                            stop after the first round's checks, installation kept
#
# Round 1: up from a clean Docker (timed, limit 300 s); the platform checks; a second up and a
# comparison of every object up applies (resourceVersion, generation, the time of offmenu's last
# apply), the signing key, the buckets, the registry container and the state folder's files; down
# refusing with a missing and with a different installation id; down; nothing left.
# Then: up refusing a kind cluster named offmenu-local that it did not create (made here by hand
# with kind, then deleted here); down refusing it too. Round 2: up from clean again (timed); down.
# Last: both commands refuse a cloud-profile configuration.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$repo_root"
STATE="$HOME/.local/state/offmenu-local"
KCFG="$STATE/kubeconfig"
CTX=kind-offmenu-local
CLUSTER=offmenu-local
REGISTRY=offmenu-local-registry
LIMIT=300
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

offmenu() { mise exec -- node cli/offmenu.ts "$@"; }
k() { mise exec -- kubectl --kubeconfig "$KCFG" --context "$CTX" "$@"; }
kind() { mise exec -- kind "$@"; }
step() { printf '\n== %s\n' "$*"; }
pass=0
check() { # check <description> <command...>: passes when the command succeeds
  local what="$1"
  shift
  if "$@"; then
    pass=$((pass + 1))
    echo "PASS  $what"
  else
    echo "FAIL  $what"
    exit 1
  fi
}

TEMPLATE=examples/config/local.json
if [[ -n "${PORT:-}" || -n "${REGISTRY_PORT:-}" ]]; then
  TEMPLATE="$work/local.json"
  mise exec -- node -e '
    const c = JSON.parse(require("node:fs").readFileSync("examples/config/local.json", "utf8"));
    c.local = { port: Number(process.argv[1]), registryPort: Number(process.argv[2]) };
    require("node:fs").writeFileSync(process.argv[3], JSON.stringify(c, null, 2));
  ' "${PORT:-80}" "${REGISTRY_PORT:-5001}" "$TEMPLATE"
fi
PORT="${PORT:-80}"
REGISTRY_PORT="${REGISTRY_PORT:-5001}"
# In the per-app layout (examples/config/local.json) up applies the index, offmenu-index, alone.
FLUX_K="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).flux?.layout === "per-app" ? "offmenu-index" : "offmenu-apps")' "$TEMPLATE")"

clean() { # nothing of the local profile exists
  [[ -z "$(docker ps -aq --filter "label=io.x-k8s.kind.cluster=$CLUSTER")" ]] &&
    ! docker inspect --type container "$REGISTRY" >/dev/null 2>&1 &&
    [[ ! -e "$STATE" ]]
}
show_clean() {
  echo "kind get clusters: $(kind get clusters 2>&1 | tr '\n' ' ')"
  echo "docker ps -a --filter label=dev.offmenu.install: $(docker ps -a --filter label=dev.offmenu.install --format '{{.Names}}' | tr '\n' ' ')(end)"
  echo "docker ps -a --filter label=io.x-k8s.kind.cluster=$CLUSTER: $(docker ps -a --filter "label=io.x-k8s.kind.cluster=$CLUSTER" --format '{{.Names}}' | tr '\n' ' ')(end)"
  echo "state folder: $(ls -d "$STATE" 2>&1)"
}

timed_up() { # timed_up <round>: up from clean, its own output, the wall time
  local start end
  start=$(date +%s)
  offmenu up --config "$TEMPLATE" | tee "$work/up-$1.txt"
  end=$(date +%s)
  echo "round $1: up took $((end - start)) s by the wall clock"
  local total
  total="$(sed -n 's/^up: done in \([0-9.]*\) s$/\1/p' "$work/up-$1.txt")"
  check "round $1: up finished, total $total s, under $LIMIT s" awk -v t="$total" -v l="$LIMIT" 'BEGIN { exit !(t != "" && t < l) }'
}

snapshot() { # every object up applies, the key, the buckets, the registry container and the state files
  local out="$1"
  {
    k get namespaces,crd,validatingadmissionpolicy,validatingadmissionpolicybinding,clusterrole,clusterrolebinding,gatewayclass -o \
      jsonpath='{range .items[*]}{.kind}/{.metadata.name} rv={.metadata.resourceVersion} gen={.metadata.generation} offmenu-applied={.metadata.managedFields[?(@.manager=="offmenu")].time}{"\n"}{end}' |
      grep -E 'offmenu-applied=.|/eg-' || true
    for ns in kube-system flux-system envoy-gateway-system offmenu-storage offmenu-identity offmenu-sleep; do
      k -n "$ns" get configmap,secret,serviceaccount,service,deployment,networkpolicy,role,rolebinding,limitrange -o \
        jsonpath='{range .items[*]}{.kind}/{.metadata.namespace}/{.metadata.name} rv={.metadata.resourceVersion} gen={.metadata.generation} offmenu-applied={.metadata.managedFields[?(@.manager=="offmenu")].time}{"\n"}{end}' |
        grep -E "offmenu-applied=.|^Secret/envoy-gateway-system/sh\.helm\.release|^Deployment/" || true
    done
    k get -A gateway,envoyproxy,clienttrafficpolicy,bucket,kustomization -o \
      jsonpath='{range .items[*]}{.kind}/{.metadata.namespace}/{.metadata.name} rv={.metadata.resourceVersion} gen={.metadata.generation} offmenu-applied={.metadata.managedFields[?(@.manager=="offmenu")].time}{"\n"}{end}'
    echo "registry container: $(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$REGISTRY")"
    echo "buckets: $(buckets)"
    (cd "$STATE" && find . -type f | LC_ALL=C sort | xargs shasum -a 256 | sed 's/^/state file: /')
  } | sed -E 's|^(Kustomization/[^ ]+) rv=([0-9]+)|\1 rv=(not compared: kustomize-controller writes status.history every reconcile)|' | LC_ALL=C sort >"$out"
  k -n flux-system get kustomization "$FLUX_K" -o jsonpath='{.metadata.resourceVersion} {.status.history[0].totalReconciliations}' >"$out.kustomization"
}

buckets() { # the local S3 server's buckets that answer a listing, through the port-forward helper and the installation's key pair
  mise exec -- node --input-type=module -e "
    import { loadConfig } from '$repo_root/config/load.ts';
    import { laptopS3Store, localBuckets, withStorageForward } from '$repo_root/infra/scripts/storage-local.ts';
    const config = loadConfig({ path: '$STATE/config.json' });
    const names = await withStorageForward(config, async (endpoint) => {
      const store = laptopS3Store(config, { endpoint });
      const found = [];
      for (const bucket of localBuckets(config)) if (await store.list(bucket, 'offmenu-none/', { recursive: false }).then(() => true, () => false)) found.push(bucket);
      return found;
    });
    console.log(names.sort().join(' '));
  "
}

step "0. preconditions: nothing of the local profile exists"
show_clean
if ! clean; then
  echo "something named offmenu-local exists already; this test touches nothing it did not create. Remove it (offmenu down) first." >&2
  exit 2
fi
docker volume ls -q | LC_ALL=C sort >"$work/volumes-before"
echo "Docker $(docker version --format '{{.Server.Version}}'), $(docker info --format '{{.OperatingSystem}} {{.Architecture}}'); ports 127.0.0.1:$PORT and 127.0.0.1:$REGISTRY_PORT; template $TEMPLATE"

step "1. round 1: up from clean"
timed_up 1
export OFFMENU_CONFIG="$STATE/config.json"

step "2. the platform after up"
k get namespaces
check "the Gateway is Programmed" test "$(k -n envoy-gateway-system get gateway offmenu -o jsonpath='{.status.conditions[?(@.type=="Programmed")].status}')" = True
k -n flux-system get bucket,kustomization
echo "bucket: $(k -n flux-system get bucket offmenu-manifests -o jsonpath='{.status.conditions[?(@.type=="Ready")].message}')"
echo "kustomization $FLUX_K: $(k -n flux-system get kustomization "$FLUX_K" -o jsonpath='{.status.conditions[?(@.type=="Ready")].message}')"
check "Flux's Bucket is Ready" test "$(k -n flux-system get bucket offmenu-manifests -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}')" = True
check "Flux's Kustomization $FLUX_K is Ready" test "$(k -n flux-system get kustomization "$FLUX_K" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}')" = True
echo "Kustomizations: $(k -n flux-system get kustomization -o jsonpath='{.items[*].metadata.name}')"
if [[ "$FLUX_K" == offmenu-index ]]; then
  no_legacy() { ! k -n flux-system get kustomization offmenu-apps >/dev/null 2>&1; }
  check "the per-app layout has no Kustomization offmenu-apps" no_legacy
fi
check "Flux's Bucket source reads the local S3 server with provider generic and no key" test "$(k -n flux-system get bucket offmenu-manifests -o jsonpath='{.spec.provider} {.spec.endpoint} {.spec.secretRef.name}')" = "generic storage.offmenu-storage.svc.cluster.local:4443 "
k get validatingadmissionpolicy,validatingadmissionpolicybinding
nodeport='{"apiVersion":"v1","kind":"Service","metadata":{"name":"bad","namespace":"default"},"spec":{"type":"NodePort","selector":{"a":"b"},"ports":[{"port":80}]}}'
refusal="$(echo "$nodeport" | k apply --server-side --dry-run=server --as=system:serviceaccount:flux-system:offmenu-applier -f - 2>&1 || true)"
echo "a NodePort Service applied as the applier: $refusal"
check "the admission policy refuses a NodePort Service from the applier identity" grep -q "ValidatingAdmissionPolicy 'offmenu-applier' with binding 'offmenu-applier' denied request" <<<"$refusal"
owned='{"apiVersion":"v1","kind":"Service","metadata":{"name":"bad","namespace":"default","labels":{"kustomize.toolkit.fluxcd.io/name":"offmenu-apps","kustomize.toolkit.fluxcd.io/namespace":"flux-system"}},"spec":{"type":"NodePort","selector":{"a":"b"},"ports":[{"port":80}]}}'
refusal="$(echo "$owned" | k apply --server-side --dry-run=server --as=system:serviceaccount:flux-system:offmenu-applier -f - 2>&1 || true)"
echo "the same with Flux's labels: $refusal"
check "with Flux's labels it is refused too" grep -q "ValidatingAdmissionPolicy 'offmenu-applier' with binding 'offmenu-applier' denied request" <<<"$refusal"
code() { curl -s -o /dev/null -m 5 -w '%{http_code}' "$@" || true; }
identity="$(code -H 'Host: offmenu.localhost' "http://127.0.0.1:$PORT/.offmenu/identity")"
echo "identity page on 127.0.0.1:$PORT with Host offmenu.localhost: $identity"
check "the identity page answers 200 on 127.0.0.1:$PORT" test "$identity" = 200
lan="$(ipconfig getifaddr en0 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || true)"
if [[ -n "$lan" ]]; then
  lan_code="$(code -H 'Host: offmenu.localhost' "http://$lan:$PORT/.offmenu/identity")"
  echo "the same request to the machine's LAN address $lan:$PORT: $lan_code (000 = refused)"
  check "the identity page is refused on the LAN address" test "$lan_code" = 000
fi
app="$(code -H "Host: nope.offmenu.localhost" "http://127.0.0.1:$PORT/")"
echo "an app host with no app yet (nope.offmenu.localhost), through the stand-in and Envoy: $app"
check "an app host answers 404 or 401 through Envoy" test "$app" = 404 -o "$app" = 401
echo "buckets through the port-forward helper: $(buckets)"
check "the local S3 server holds the five buckets" test "$(buckets | wc -w | tr -d ' ')" = 5
running="$(k -n offmenu-sleep get deploy controller -o jsonpath='{.spec.template.spec.containers[0].image}')"
built="$(curl -sI -H 'Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
  "http://127.0.0.1:$REGISTRY_PORT/v2/offmenu/offmenu-sleep/manifests/local" | tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: //p')"
echo "sleep controller image: $running; the local registry's offmenu-sleep:local is $built"
check "the sleep controller runs the locally built digest" test "$running" = "registry.offmenu.localhost/offmenu/offmenu-sleep@$built"
check "the sleep controller is available" test "$(k -n offmenu-sleep get deploy controller -o jsonpath='{.status.availableReplicas}')" = 1
check "offmenu-identity and offmenu-storage are not app namespaces (no part-of=offmenu)" \
  test -z "$(k get ns offmenu-identity offmenu-storage -o jsonpath='{.items[*].metadata.labels.app\.kubernetes\.io/part-of}')"
check "twingate, accesslog and egress were not applied" test -z "$(k get ns -o name | grep -E 'twingate|offmenu-access-log|offmenu-dns' || true)"
echo "the kind node publishes: $(docker port "$CLUSTER-control-plane" | LC_ALL=C sort | tr '\n' ';')"
check "the kind node publishes the stand-in on 127.0.0.1:$PORT and nothing on another address" \
  test "$(docker port "$CLUSTER-control-plane" | grep -v ' -> 127\.0\.0\.1:' | wc -l | tr -d ' ')$(docker port "$CLUSTER-control-plane" 30080/tcp)" = "0127.0.0.1:$PORT"
check "the registry publishes only 127.0.0.1:$REGISTRY_PORT" test "$(docker port "$REGISTRY" | tr '\n' ' ')" = "5000/tcp -> 127.0.0.1:$REGISTRY_PORT "

step "3. a second up changes nothing"
snapshot "$work/before"
sleep 5
offmenu up --config "$TEMPLATE" | tee "$work/up-again.txt"
snapshot "$work/after"
echo "objects, key, buckets, registry container and state files compared: $(wc -l <"$work/before" | tr -d ' ') lines"
if diff "$work/before" "$work/after"; then echo "no difference"; fi
grep -E '^(Deployment|Gateway|Bucket|Kustomization|Secret/offmenu-identity|registry|buckets|state file)' "$work/before" | sed 's/^/  /' | head -40
echo "Kustomization $FLUX_K resourceVersion and reconciliations before and after: $(cat "$work/before.kustomization") -> $(cat "$work/after.kustomization") (Flux's own status writes, once a minute; its generation and offmenu's apply time are compared above)"
check "a second up changed nothing (no line of the comparison differs)" diff -q "$work/before" "$work/after"
check "the second up kept the cluster and the registry" grep -q "kind cluster: offmenu-local kept" "$work/up-again.txt"
check "the second up kept the signing key" grep -q "signing-key kept" "$work/up-again.txt"
check "the second up kept Envoy Gateway" grep -q "Envoy Gateway kept" "$work/up-again.txt"

if [[ "${KEEP:-}" == 1 ]]; then
  echo "KEEP=1: the installation is kept; remove it with: mise exec -- node cli/offmenu.ts down"
  exit 0
fi

step "4. down refuses with a missing or a different installation id, and deletes nothing"
cp "$STATE/up.json" "$work/up.json"
mv "$STATE/up.json" "$work/up.json.moved"
out="$(offmenu down 2>&1 || true)"
echo "$out"
check "down with up.json missing refuses" grep -q "offmenu down: refuses" <<<"$out"
mv "$work/up.json.moved" "$STATE/up.json"
mise exec -- node -e '
  const f = process.argv[1]; const u = JSON.parse(require("node:fs").readFileSync(f, "utf8"));
  u.id = "0".repeat(32); require("node:fs").writeFileSync(f, JSON.stringify(u, null, 2));' "$STATE/up.json"
out="$(offmenu down 2>&1 || true)"
echo "$out"
check "down with a different id refuses" grep -q "carries installation id" <<<"$out"
cp "$work/up.json" "$STATE/up.json"
check "after both refusals the cluster, the registry and the state folder are all still there" \
  test -n "$(docker ps -q --filter "label=io.x-k8s.kind.cluster=$CLUSTER")" -a -n "$(docker ps -q --filter "name=^$REGISTRY\$")" -a -f "$STATE/config.json"

step "5. down"
tags="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).images.join(" "))' "$STATE/up.json")"
offmenu down | tee "$work/down-1.txt"
check "down says to unset OFFMENU_CONFIG, which names a file it removed" grep -q "unset OFFMENU_CONFIG" "$work/down-1.txt"
unset OFFMENU_CONFIG
show_clean
check "nothing of the local profile is left" clean
for tag in $tags; do check "image tag $tag removed" bash -c "! docker image inspect '$tag' >/dev/null 2>&1"; done
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
echo "volumes added since the start: $(comm -13 "$work/volumes-before" "$work/volumes-after" | tr '\n' ' ')(end)"
check "no new Docker volume" test -z "$(comm -13 "$work/volumes-before" "$work/volumes-after")"
check "the shared docker network kind is left in place" docker network inspect kind -f '{{.Name}}'

step "6. a kind cluster named offmenu-local that up did not create"
kind create cluster --name "$CLUSTER" --kubeconfig "$work/foreign-kubeconfig" --wait 60s
before="$(docker ps -a --format '{{.ID}} {{.Names}}' | LC_ALL=C sort)"
out="$(offmenu up --config "$TEMPLATE" 2>&1)" && status=0 || status=$?
echo "up: exit $status"
echo "$out"
check "up refuses it with one line" test "$status" = 1 -a "$(wc -l <<<"$out" | tr -d ' ')" = 1
check "the line says how to remove it by hand" grep -q "kind delete cluster --name $CLUSTER" <<<"$out"
out="$(offmenu down 2>&1)" && status=0 || status=$?
echo "down: exit $status"
echo "$out"
check "down refuses it too" test "$status" = 1
check "neither changed anything: no state folder, no registry, the same containers" \
  test ! -e "$STATE" -a "$(docker ps -a --format '{{.ID}} {{.Names}}' | LC_ALL=C sort)" = "$before"
kind delete cluster --name "$CLUSTER" --kubeconfig "$work/foreign-kubeconfig"
check "the hand-made cluster is gone" clean

step "7. round 2: up from clean again, then down"
timed_up 2
offmenu down
show_clean
check "round 2: nothing of the local profile is left" clean
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
check "round 2: no new Docker volume" test -z "$(comm -13 "$work/volumes-before" "$work/volumes-after")"

step "8. the cloud profile is refused by both commands, before anything runs"
for command in up down; do
  out="$(offmenu "$command" --config generator/platform.json 2>&1)" && status=0 || status=$?
  echo "$command --config generator/platform.json: exit $status: $out"
  check "$command refuses the cloud profile with one line" test "$status" = 2 -a "$(wc -l <<<"$out" | tr -d ' ')" = 1
done
check "and nothing was created" clean

echo
echo "round 1: $(grep '^up: done' "$work/up-1.txt"); round 2: $(grep '^up: done' "$work/up-2.txt"); second up: $(grep '^up: done' "$work/up-again.txt")"
echo "ok: $pass checks passed"
