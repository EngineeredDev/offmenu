#!/usr/bin/env bash
# The `kubernetes` secrets provider in a throwaway kind cluster.
# Touches nothing but Docker on this machine: its own kubeconfig in WORK, never ~/.kube/config.
#
#   platform/flux/test/local-secrets-kind.sh                       create kind cluster $CLUSTER, test, delete it
#   CLUSTER=<name> WORK=<empty folder> platform/flux/test/local-secrets-kind.sh
#   KEEP=1 ...                                                     leave the cluster for inspection
#
# The configuration is the local profile as `offmenu up` writes it with providers.secrets kubernetes; the objects are
# the generator's output for the local test apps plus two tier 1 apps (providers/secrets/testdata/kubernetes.ts):
# vault (secrets, a process, a release step, a service sidecar) for admission only, and reader, which runs, on an
# image built from the local alpine:3 (never pulled). The applier's RBAC, the admission policy and its binding come
# from the render of that configuration. Gateway API kinds are not installed (no chart is fetched): their objects are
# skipped; none of them touches a Secret.
#
# What it shows, each as a PASS or FAIL line:
#   - every generated object (but the Gateway kinds) is admitted as the applier (server-side dry run);
#   - each bad case is refused, by RBAC or by the rule it names;
#   - the applier cannot create, update, delete, get, list or watch a Secret (kubectl auth can-i), RBAC refuses each
#     operation, and with a Secret role granted for the test admission still refuses each ([secret-objects]);
#   - reader, applied for real by the applier: with no value it does not start and `list` says "no value"; set A,
#     then B: both present and the app reads each from its file; set A again: only A changes; delete A: B stays;
#   - no value appears in any command line (ps sampled while values are sent), log, event, test output or the
#     Secret's metadata: the values are random markers made here, searched for in all of them.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
OFFMENU_LOCAL_PROFILE_OK=1 source "$repo_root/platform/config.sh"
CLUSTER="${CLUSTER:-offmenu-secrets-kind}"
[[ "$CLUSTER" != offmenu-local ]] || { echo "refusing: offmenu-local is the quickstart's cluster" >&2; exit 2; }
APPLIER=system:serviceaccount:flux-system:offmenu-applier
IMAGE_TAG="registry.offmenu.localhost/offmenu/reader:secrets-kind"

own_work=0
if [[ -z "${WORK:-}" ]]; then
  WORK="$(mktemp -d)"
  own_work=1
fi
mkdir -p "$WORK"
export KUBECONFIG="$WORK/kubeconfig"
LOG="$WORK/output.log"
: >"$LOG"
kind() { (cd "$repo_root" && mise exec ubi:kubernetes-sigs/kind@0.30.0 -- kind "$@"); }
kubectl_bin="$(cd "$repo_root" && mise which kubectl)"
k() { "$kubectl_bin" --kubeconfig "$KUBECONFIG" --context "kind-$CLUSTER" "$@"; }
say() { echo "$*" | tee -a "$LOG"; }
failures=0
pass() { say "PASS  $*"; }
fail() {
  say "FAIL  $*"
  failures=$((failures + 1))
}
sampler=""
cleanup() {
  [[ -z "$sampler" ]] || kill "$sampler" 2>/dev/null || true
  if [[ "${KEEP:-}" != 1 ]]; then
    kind delete cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" >/dev/null 2>&1 || true
    docker image rm "$IMAGE_TAG" >/dev/null 2>&1 || true
  fi
  # The markers live only in this shell's variables; nothing of them is in WORK unless a test failed to keep it out.
  if ((own_work)) && [[ "${KEEP:-}" != 1 ]]; then rm -rf "$WORK"; fi
}
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "a kind cluster $CLUSTER already exists; this script did not make it and would delete it at the end. Remove it first, or use another name" >&2
  exit 1
fi
trap cleanup EXIT

# The values: random markers, held in variables only, never an argument of a program (printf is the shell's own).
marker() { printf 'r53d-marker-%s' "$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"; }
A1="$(marker)"
A2="$(marker)"
B1="$(marker)"

# ---- the cluster, the image, the objects ----------------------------------------------------------------------
kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --wait 180s >/dev/null
docker build -q -t "$IMAGE_TAG" - >/dev/null <<'EOF'
FROM alpine:3
USER 10001
EOF
kind load docker-image "$IMAGE_TAG" --name "$CLUSTER" >/dev/null
node_name="$CLUSTER-control-plane"
# kind load keeps the image under its tag only; the pod names it by digest, so the node also gets the digest reference
# of the same manifest (nothing is pulled: the image policy is IfNotPresent).
digest="$(docker exec "$node_name" ctr -n k8s.io images ls "name==$IMAGE_TAG" | awk 'NR == 2 { print $3 }')"
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "no digest for $IMAGE_TAG in the node" >&2; exit 1; }
image="registry.offmenu.localhost/offmenu/reader@$digest"
docker exec "$node_name" ctr -n k8s.io images tag "$IMAGE_TAG" "$image" >/dev/null
say "reader's image in the node: $image"

"$offmenu_node" "$repo_root/providers/secrets/testdata/kubernetes.ts" --out "$WORK" --image "$image"
"$offmenu_node" "$repo_root/platform/render.ts" --config "$WORK/config.json" --out "$WORK/platform" >/dev/null

k create namespace flux-system >/dev/null
k apply -f "$WORK/platform/flux/applier.yaml" >/dev/null
k apply -f "$WORK/platform/flux/admission/policy.yaml" >/dev/null
k apply -f "$WORK/platform/flux/admission/binding.yaml" >/dev/null
for _ in $(seq 1 30); do
  checked="$(k get validatingadmissionpolicy offmenu-applier -o jsonpath='{.status.typeChecking}')"
  [[ -n "$checked" ]] && break
  sleep 2
done
# The type check runs each expression against every matched kind, and warns where a field or a comparison does not
# fit one of them; each expression guards those by kind. A warning in a rule of this step would need a look.
k get validatingadmissionpolicy offmenu-applier -o json >"$WORK/policy-status.json"
typecheck="$("$offmenu_node" -e "
  const policy = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));
  const rules = new Map();
  for (const w of policy.status.typeChecking?.expressionWarnings ?? []) {
    const at = /validations\[([0-9]+)\]/.exec(w.fieldRef);
    const v = at ? policy.spec.validations[Number(at[1])] : null;
    const rule = (/\[[a-z0-9-]+\]/.exec(v?.message ?? v?.messageExpression ?? '') ?? [w.fieldRef])[0];
    const real = [...w.warning.matchAll(/ERROR: <input>:[0-9]+:[0-9]+: ([^\n]+)/g)].filter((m) => !/^undefined field /.test(m[1]));
    if (real.length) rules.set(rule, (rules.get(rule) ?? 0) + real.length);
  }
  const mine = [...rules.keys()].filter((r) => /^\[(secret-|secrets-fetcher|tier1-none)/.test(r));
  console.log((mine.length ? 'mine ' : 'ok ') + ([...rules].map(([r, n]) => r + ' ' + n).join(', ') || 'none'));
" "$WORK/policy-status.json")"
if [[ "$typecheck" == ok* ]]; then
  pass "the policy compiles; type-check warnings beyond undefined fields only in rules before this step: ${typecheck#ok }"
else
  fail "type-check warnings in this step's rules: ${typecheck#mine }"
fi

# Every app namespace as Flux creates it: the generated Namespace object, applied by the applier itself.
as_applier() { k "$@" --as="$APPLIER"; }
for ns in "$WORK"/apps/*/namespace-*.json; do as_applier apply --server-side --field-manager=kustomize-controller -f "$ns" >/dev/null; done
gateway_kind() { grep -qE '"kind": "(HTTPRoute|SecurityPolicy|BackendTrafficPolicy)"' "$1"; }

admitted=0
for file in "$WORK"/apps/*/*.json; do
  gateway_kind "$file" && continue
  if out="$(as_applier apply --server-side --field-manager=kustomize-controller --dry-run=server -f "$file" 2>&1)"; then
    admitted=$((admitted + 1))
  else
    fail "generated ${file#"$WORK"/apps/} refused: $out"
  fi
done
say "generated objects admitted: $admitted"

# ---- every bad case refused, by RBAC or by its rule ---------------------------------------------------
for file in "$WORK"/cases/*.json; do
  name="$(basename "$file" .json)"
  rules="$("$offmenu_node" -e "process.stdout.write(JSON.parse(require('fs').readFileSync('$file','utf8')).rules.join('|'))")"
  "$offmenu_node" -e "require('fs').writeFileSync('$WORK/case.json', JSON.stringify(JSON.parse(require('fs').readFileSync('$file','utf8')).object))"
  if out="$(as_applier apply --server-side --field-manager=kustomize-controller --dry-run=server -f "$WORK/case.json" 2>&1)"; then
    fail "case $name admitted"
    continue
  fi
  matched=""
  IFS='|' read -ra expected <<<"$rules"
  for rule in "${expected[@]}"; do
    if [[ "$rule" == forbidden && "$out" == *"is forbidden: User \"$APPLIER\" cannot"* ]]; then matched="$rule"; fi
    if [[ "$rule" != forbidden && "$out" == *"$rule"* ]]; then matched="$rule"; fi
  done
  if [[ -n "$matched" ]]; then pass "case $name refused by $matched"; else fail "case $name refused, but not by ${rules}: $out"; fi
done

# ---- the applier and Secret objects ------------------------------------------------------------------------------
for verb in get list watch create update patch delete; do
  if [[ "$(k auth can-i "$verb" secrets --as="$APPLIER" -n reader 2>/dev/null || true)" == no ]]; then pass "the applier cannot $verb secrets (RBAC)"; else fail "the applier may $verb secrets"; fi
done
labelled_secret() {
  cat <<EOF
{"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "$1", "namespace": "reader", "labels": {"kustomize.toolkit.fluxcd.io/name": "offmenu-apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system"}}, "type": "Opaque", "data": {"K": "eA=="}}
EOF
}
labelled_secret flux-labelled | k apply -f - >/dev/null
secret_ops() {
  local expect="$1"
  local create update remove
  create="$(labelled_secret new-one | as_applier create -f - 2>&1 || true)"
  update="$(labelled_secret flux-labelled | as_applier replace -f - 2>&1 || true)"
  remove="$(as_applier delete secret flux-labelled -n reader 2>&1 || true)"
  for op in create update remove; do
    if [[ "${!op}" == *"$expect"* ]]; then pass "the applier's Secret $op is refused ($expect)"; else fail "the applier's Secret $op: ${!op}"; fi
  done
}
secret_ops "cannot"
# With a Secret role granted for this test only, admission still refuses each operation.
k create clusterrole r53d-test-secrets --verb=get,list,watch,create,update,patch,delete --resource=secrets >/dev/null
k create clusterrolebinding r53d-test-secrets --clusterrole=r53d-test-secrets --serviceaccount=flux-system:offmenu-applier >/dev/null
sleep 2
secret_ops "[secret-objects]"
k delete clusterrolebinding r53d-test-secrets >/dev/null
k delete clusterrole r53d-test-secrets >/dev/null
k delete secret flux-labelled -n reader >/dev/null

# ---- reader for real: values set, listed and deleted through the provider -----------------------------------------
# The provider's own code, with kubectl bound to this cluster's kubeconfig and context; the value on standard input.
secret() {
  "$offmenu_node" --input-type=module -e "
    import { kubernetes } from '$repo_root/providers/secrets/kubernetes.ts';
    import { run } from '$repo_root/infra/scripts/lib.ts';
    const { appendFileSync } = await import('node:fs');
    const kubectl = (args, options) => {
      const argv = ['$kubectl_bin', '--kubeconfig', '$KUBECONFIG', '--context', 'kind-$CLUSTER', ...args];
      appendFileSync('$WORK/kubectl-argv.log', JSON.stringify(argv) + '\\n');
      return run(argv[0], argv.slice(1), options);
    };
    const [action, name] = process.argv.slice(1);
    const chunks = [];
    if (action === 'set') for await (const chunk of process.stdin) chunks.push(chunk);
    const config = JSON.parse((await import('node:fs')).readFileSync('$WORK/config.json', 'utf8'));
    if (action === 'set') await kubernetes.set('reader', name, Buffer.concat(chunks), config, { kubectl });
    if (action === 'delete') console.log('removed: ' + (await kubernetes.remove('reader', name, config, { kubectl })));
    if (action === 'list') {
      const listing = await kubernetes.list('reader', ['API_TOKEN', 'DB_PASSWORD'], config, { kubectl });
      console.log(listing.secrets.map((s) => s.name + '=' + s.state).join(' ') + (listing.undeclared.length ? ' undeclared=' + listing.undeclared.join(',') : ''));
    }
  " "$@"
}
# ps sampled while a value moves (set, delete), for the command-line check below.
sampled() {
  (while :; do ps -axww -o command= >>"$WORK/ps-samples.txt" 2>/dev/null; done) &
  sampler=$!
  "$@"
  kill "$sampler" 2>/dev/null || true
  wait "$sampler" 2>/dev/null || true
  sampler=""
}

for file in "$WORK"/apps/reader/*.json; do
  gateway_kind "$file" && continue
  # The proxy's Envoy image is not pulled: its Deployment was admitted above; reader does not need it to start.
  grep -q '"name": "offmenu-egress-proxy"' "$file" && grep -q '"kind": "Deployment"' "$file" && continue
  as_applier apply --server-side --field-manager=kustomize-controller -f "$file" >/dev/null
done
listed="$(secret list </dev/null)"
[[ "$listed" == "API_TOKEN=no_value DB_PASSWORD=no_value" ]] && pass "list before any value: $listed" || fail "list before any value: $listed"
pod_state() { k -n reader get pods -l app.kubernetes.io/name=reader -o jsonpath='{.items[0].status.phase} {.items[0].status.containerStatuses[0].state.waiting.reason}'; }
sleep 15
state="$(pod_state)"
events="$(k -n reader get events --field-selector reason=FailedMount -o jsonpath='{.items[*].message}')"
[[ "$state" == "Pending ContainerCreating" && "$events" == *offmenu-secrets* ]] && pass "with no value the pod does not start ($state; FailedMount names the Secret)" || fail "with no value: $state; $events"

printf '%s' "$A1" | sampled secret set API_TOKEN
listed="$(secret list </dev/null)"
[[ "$listed" == "API_TOKEN=set DB_PASSWORD=no_value" ]] && pass "set A: $listed" || fail "set A: $listed"
sleep 15
state="$(pod_state)"
[[ "$state" == "Pending ContainerCreating" ]] && pass "with one name still without a value the pod does not start ($state)" || fail "with B missing: $state"

printf '%s' "$B1" | sampled secret set DB_PASSWORD
listed="$(secret list </dev/null)"
[[ "$listed" == "API_TOKEN=set DB_PASSWORD=set" ]] && pass "set B: both keys present: $listed" || fail "set B: $listed"
k -n reader wait --for=condition=Ready pod -l app.kubernetes.io/name=reader --timeout=180s >/dev/null && pass "the pod starts once every name has a value" || fail "the pod did not start"
pod="$(k -n reader get pods -l app.kubernetes.io/name=reader -o jsonpath='{.items[0].metadata.name}')"
hash_of() { printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1; }
in_pod() { k -n reader exec "$pod" -c worker -- sha256sum "/var/run/offmenu/secrets/$1" 2>/dev/null | cut -d' ' -f1; }
[[ "$(in_pod API_TOKEN)" == "$(hash_of "$A1")" ]] && pass "the app reads A from its file" || fail "A in the pod differs"
[[ "$(in_pod DB_PASSWORD)" == "$(hash_of "$B1")" ]] && pass "the app reads B from its file" || fail "B in the pod differs"
mode="$(k -n reader exec "$pod" -c worker -- stat -L -c '%a %u %g' /var/run/offmenu/secrets/API_TOKEN)"
whoami="$(k -n reader exec "$pod" -c worker -- id -u)"
[[ "$mode" == "440 0 10001" && "$whoami" == 10001 ]] && pass "the files are 0440, root and the app's group (fsGroup), read by uid $whoami" || fail "file mode $mode, uid $whoami"
if k -n reader exec "$pod" -c worker -- sh -c 'echo x > /var/run/offmenu/secrets/API_TOKEN' 2>/dev/null; then fail "the app wrote to its secrets"; else pass "the app cannot write to its secrets (read-only mount)"; fi

b_rv="$(k -n reader get secret offmenu-secrets -o go-template='{{range .metadata.managedFields}}{{.manager}} {{end}}')"
printf '%s' "$A2" | sampled secret set API_TOKEN
listed="$(secret list </dev/null)"
managers="$(k -n reader get secret offmenu-secrets -o go-template='{{range .metadata.managedFields}}{{.manager}} {{end}}')"
[[ "$listed" == "API_TOKEN=set DB_PASSWORD=set" ]] && pass "set A again: both still set; field managers: $managers(before: $b_rv)" || fail "set A again: $listed"
rotated=""
for _ in $(seq 1 40); do
  [[ "$(in_pod API_TOKEN)" == "$(hash_of "$A2")" ]] && rotated=yes && break
  sleep 5
done
[[ -n "$rotated" ]] && pass "A's new value reached the running pod's file without a restart" || fail "A's new value did not reach the pod in 200 s"
[[ "$(in_pod DB_PASSWORD)" == "$(hash_of "$B1")" ]] && pass "B's value is unchanged" || fail "B changed"

removed="$(sampled secret delete API_TOKEN </dev/null)"
listed="$(secret list </dev/null)"
[[ "$removed" == "removed: true" && "$listed" == "API_TOKEN=no_value DB_PASSWORD=set" ]] && pass "delete A: B stays: $listed" || fail "delete A: $removed; $listed"
removed="$(secret delete API_TOKEN </dev/null)"
[[ "$removed" == "removed: false" ]] && pass "delete A again: nothing to remove" || fail "delete A again: $removed"

# ---- no value anywhere -----------------------------------------------------------------------------------------
annotations="$(k -n reader get secret offmenu-secrets -o jsonpath='{.metadata.annotations}')"
[[ -z "$annotations" ]] && pass "the Secret carries no annotation (server-side apply keeps no last-applied copy)" || fail "Secret annotations: $annotations"
k -n reader get secret offmenu-secrets -o jsonpath='{.metadata}' >"$WORK/secret-metadata.json"
for ns in reader vault; do
  for p in $(k -n "$ns" get pods -o name 2>/dev/null); do k -n "$ns" logs "$p" --all-containers >>"$WORK/pod-logs.txt" 2>&1 || true; done
  k -n "$ns" get events -o json >>"$WORK/events.json" 2>/dev/null || true
done
docker exec "$node_name" sh -c 'cat /var/log/pods/*/*/*.log /var/log/containers/*.log 2>/dev/null' >>"$WORK/node-logs.txt" || true
docker logs "$node_name" >>"$WORK/node-logs.txt" 2>&1 || true
samples="$(wc -l <"$WORK/ps-samples.txt" | tr -d ' ')"
seen="$(grep -c -- '--field-manager=offmenu-secret-' "$WORK/ps-samples.txt" || true)"
recorded="$(wc -l <"$WORK/kubectl-argv.log" | tr -d ' ')"
# The search must find a value when one is there: a planted marker, in a file of WORK.
canary="$(marker)"
printf '%s' "$canary" >"$WORK/canary.txt"
grep -rlF -- "$canary" "$WORK" >/dev/null && pass "the search finds a planted marker" || fail "the search missed a planted marker"
rm "$WORK/canary.txt"
found=0
for value in "$A1" "$A2" "$B1"; do
  for encoded in "$value" "$(printf '%s' "$value" | base64)"; do
    if grep -rlF -- "$encoded" "$WORK" >/dev/null 2>&1; then found=$((found + 1)); fi
  done
done
say "searched: the output ($(wc -l <"$LOG" | tr -d ' ') lines), $recorded kubectl command lines the provider ran, $samples ps lines ($seen of them a kubectl apply of a key), pod logs, node logs, events, the Secret's metadata and every file in WORK, for 3 markers, plain and base64"
((found == 0)) && pass "no value in any command line, log, event, output or metadata" || fail "a value was found $found time(s)"

if ((failures)); then
  say "RESULT: FAIL ($failures)"
  exit 1
fi
say "RESULT: PASS"
