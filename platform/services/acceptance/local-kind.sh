#!/usr/bin/env bash
# Local proof in a throwaway kind cluster (touches nothing but Docker on this machine; its
# own temporary kubeconfig). What it proves that the unit tests cannot:
#   - the generator's Deployment of throwaway-svc (tier 1, medium, Postgres + Redis + RabbitMQ) and
#     its egress proxy are admitted by restricted Pod Security and fit the namespace quota;
#   - the sidecars start first and the app only once they answer; every service listens on
#     127.0.0.1 only; the app reaches all three through DATABASE_URL, REDIS_URL, AMQP_URL;
#   - throwaway-pg (Postgres 17): a row survives a pod restart and a scale to 0 and back (a sleep);
#   - the publish of postgres: 18 does not start an empty database (the start guard), the upgrade pod
#     (act.ts's, run by hand here: kind has no snapshot driver) is admitted and moves the row to 18;
#     confirm removes 17's data.
# Not here (no CSI snapshots in kind): the snapshots, restore and rollback; act.ts's tests cover
# them against a fake cluster and the live acceptance runs them.
#
#   platform/services/acceptance/local-kind.sh          create kind cluster offmenu-services-local, test, delete it
#   KEEP=1 platform/services/acceptance/local-kind.sh   leave the cluster for inspection
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
CLUSTER=offmenu-services-local
work="$(mktemp -d)"
export KUBECONFIG="$work/kubeconfig"
kind() { (cd "$repo_root" && mise exec ubi:kubernetes-sigs/kind@0.30.0 -- kind "$@"); }
k() { (cd "$repo_root" && mise exec -- kubectl --context "kind-$CLUSTER" "$@"); }
# A port-forward in the background whose PID is kubectl's own (exec), on a new local port each time,
# so a stopped one never holds the port of the next.
port=18100
pf_to() { # pf_to <namespace> <deployment>; sets $pf and $port
  port=$((port + 1))
  (cd "$repo_root" && exec mise exec -- kubectl --context "kind-$CLUSTER" -n "$1" port-forward "deployment/$2" "$port:8080" >/dev/null 2>&1) &
  pf=$!
  sleep 3
}
node_() { (cd "$repo_root" && mise exec -- node "$@"); }
cleanup() {
  [[ -n "${pf:-}" ]] && kill "$pf" 2>/dev/null || true
  if [[ "${KEEP:-}" != 1 ]]; then kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "a kind cluster $CLUSTER already exists; this script did not make it and would delete it at the end. Remove it first, or use another name" >&2
  exit 1
fi
trap cleanup EXIT
pass=0 fail=0
post_row() { curl -sf -XPOST --data "$1" "localhost:$port/rows" | grep -q "$1"; }
has_row() { curl -sf "localhost:$port/rows" | grep -q "$1"; }
check() { # check <description> <command...>
  local what="$1"; shift
  if "$@"; then echo "PASS  $what"; pass=$((pass + 1)); else echo "FAIL  $what"; fail=$((fail + 1)); fi
}

kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --wait 120s
docker build -q -t offmenu-services-test:local "$here/app" >/dev/null
kind load docker-image offmenu-services-test:local --name "$CLUSTER" >/dev/null

# The generator's objects for both acceptance apps (forwarder off: kind has no platform DNS; the
# services need none), the app image replaced by the local build.
node_ --input-type=module -e '
import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "./config/load.ts";
import { generate } from "./generator/generate.ts";
import { validateAll } from "./manifest/validate.ts";
const [apps, out] = process.argv.slice(1);
const loaded = loadConfig();
const config = { ...loaded, dnsForwarder: { ...loaded.dnsForwarder, enabled: false } };
const image = new RegExp(`"${config.registry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^"]*@sha256:a+"`, "g");
const manifests = validateAll(apps).apps.map((a) => a.manifest);
const release = (n) => ({ image: `${config.registry}/${n}@sha256:${"a".repeat(64)}` });
const { files } = generate(manifests, config, Object.fromEntries(manifests.map((m) => [m.name, release(m.name)])));
for (const [path, text] of files) {
  if (!/(namespace|resourcequota|limitrange|serviceaccount|persistentvolumeclaim|deployment|service)-/.test(path) || path.startsWith("platform/")) continue;
  mkdirSync(`${out}/${path.split("/")[0]}`, { recursive: true });
  writeFileSync(`${out}/${path}`, text.replace(image, "\"offmenu-services-test:local\""));
}' "$here/apps" "$work/objects"
for app in throwaway-pg throwaway-svc; do
  k apply -f "$work/objects/$app/namespace-$app.yaml" >/dev/null
  k apply -f "$work/objects/$app/" >/dev/null
done

echo "== throwaway-svc: tier 1, medium, all three services, beside its egress proxy"
k -n throwaway-svc rollout status deployment/throwaway-svc --timeout=300s >/dev/null
check "Pod Security restricted admitted the pod and the proxy" test "$(k -n throwaway-svc get pods --no-headers | wc -l | tr -d ' ')" -ge 2
order="$(k -n throwaway-svc get pod -l app.kubernetes.io/name=throwaway-svc -o jsonpath='{range .items[0].status.initContainerStatuses[*]}{.name}={.state.running.startedAt} {end}{.items[0].status.containerStatuses[0].state.running.startedAt}')"
echo "      started: $order"
app_start="${order##* }"
check "the app started after every sidecar" node -e 'const [s, app] = [process.argv[1].trim().split(" ").slice(0, -1).map((x) => x.split("=")[1]), process.argv[2]]; process.exit(s.length === 3 && s.every((t) => t <= app) ? 0 : 1)' "$order" "$app_start"
quota="$(k -n throwaway-svc get resourcequota baseline -o jsonpath='{.status.used}')"
echo "      quota used: $quota"
pf_to throwaway-svc throwaway-svc
check "Postgres through DATABASE_URL" post_row "svc row"
out="$(curl -sf "localhost:$port/check" || true)"
echo "      /check: $out"
check "Redis through REDIS_URL and RabbitMQ through AMQP_URL" grep -qE '"redisCounter":1,"amqp":\{"queued":0' <<<"$out"
listen="$(k -n throwaway-svc exec deployment/throwaway-svc -c redis -- netstat -tln)"
open_ports="$(grep -E ':(4369|5432|5672|6379|25672|15692) ' <<<"$listen" | grep -vE '(127\.0\.0\.1|::1):' || true)"
check "every service listens on 127.0.0.1 only (4369, 5432, 5672, 6379, 25672)" test -z "$open_ports"
kill "$pf"; pf=""

echo "== throwaway-pg: Postgres 17, a row through restarts and a sleep"
k -n throwaway-pg rollout status deployment/throwaway-pg --timeout=300s >/dev/null
forward() {
  sleep 2
  k -n throwaway-pg wait --for=condition=Ready pod -l app.kubernetes.io/name=throwaway-pg --timeout=300s >/dev/null
  pf_to throwaway-pg throwaway-pg
}
unforward() { kill "$pf" 2>/dev/null || true; pf=""; }
forward
check "a row written on Postgres 17" post_row "the row"
unforward
k -n throwaway-pg delete pod -l app.kubernetes.io/name=throwaway-pg --wait=true >/dev/null
sleep 2
k -n throwaway-pg wait --for=condition=Ready pod -l app.kubernetes.io/name=throwaway-pg --timeout=300s >/dev/null
forward
check "the row after a pod restart" has_row "the row"
unforward
k -n throwaway-pg scale deployment/throwaway-pg --replicas=0 >/dev/null
k -n throwaway-pg wait --for=delete pod -l app.kubernetes.io/name=throwaway-pg --timeout=120s >/dev/null 2>&1 || true
k -n throwaway-pg logs -l app.kubernetes.io/name=throwaway-pg -c postgres --tail=1 >/dev/null 2>&1 || true
k -n throwaway-pg scale deployment/throwaway-pg --replicas=1 >/dev/null
k -n throwaway-pg rollout status deployment/throwaway-pg --timeout=300s >/dev/null
forward
check "the row after a scale to 0 and back (what sleep and wake do)" has_row "the row"
unforward

echo "== the owner's postgres: 18 published, before the upgrade"
sed 's/^  postgres: 17$/  postgres: 18/' "$here/apps/throwaway-pg.yaml" >"$work/throwaway-pg.yaml"
mkdir -p "$work/apps18" && cp "$work/throwaway-pg.yaml" "$work/apps18/"
node_ --input-type=module -e '
import { writeFileSync } from "node:fs";
import { loadConfig } from "./config/load.ts";
import { generate } from "./generator/generate.ts";
import { validateAll } from "./manifest/validate.ts";
const [apps, out] = process.argv.slice(1);
const loaded = loadConfig();
const config = { ...loaded, dnsForwarder: { ...loaded.dnsForwarder, enabled: false } };
const image = new RegExp(`"${config.registry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^"]*@sha256:a+"`, "g");
const m = validateAll(apps).apps[0].manifest;
const { files } = generate([m], config, { [m.name]: { image: `${config.registry}/${m.name}@sha256:${"a".repeat(64)}` } });
writeFileSync(out, files.get("throwaway-pg/deployment-throwaway-pg.yaml").replace(image, "\"offmenu-services-test:local\""));
' "$work/apps18" "$work/deployment-18.yaml"
k apply -f "$work/deployment-18.yaml" >/dev/null
sleep 25
guard="$(k -n throwaway-pg logs -l app.kubernetes.io/name=throwaway-pg -c postgres --tail=1 2>/dev/null || true)"
echo "      postgres 18 sidecar: $guard"
ready="$(k -n throwaway-pg get deployment throwaway-pg -o jsonpath='{.status.readyReplicas}')"
check "Postgres 18 refuses to start an empty database beside 17's data (no ready pod)" grep -q 'without a finished upgrade' <<<"$guard"
check "  and the app is not ready meanwhile" test -z "$ready"

echo "== the upgrade pod (act.ts --pg-upgrade's, run by hand: no snapshot driver in kind)"
k -n throwaway-pg scale deployment/throwaway-pg --replicas=0 >/dev/null
k -n throwaway-pg wait --for=delete pod -l app.kubernetes.io/name=throwaway-pg --timeout=120s >/dev/null 2>&1 || true
node_ --input-type=module -e 'import { loadConfig } from "./config/load.ts"; import { maintenanceKeys, upgradePod } from "./platform/services/maintenance.ts"; console.log(JSON.stringify(upgradePod(maintenanceKeys(loadConfig()), "throwaway-pg", 17, 18)))' | k create -f - >/dev/null
k -n throwaway-pg wait --for=jsonpath='{.status.phase}'=Succeeded pod/pg-upgrade-17-to-18 --timeout=300s >/dev/null || true
k -n throwaway-pg logs pg-upgrade-17-to-18 -c dump | sed 's/^/      dump: /'
k -n throwaway-pg logs pg-upgrade-17-to-18 -c load | sed 's/^/      load: /'
check "the upgrade pod (restricted Pod Security) succeeded" test "$(k -n throwaway-pg get pod pg-upgrade-17-to-18 -o jsonpath='{.status.phase}')" = Succeeded
k -n throwaway-pg delete pod pg-upgrade-17-to-18 >/dev/null
k -n throwaway-pg scale deployment/throwaway-pg --replicas=1 >/dev/null
k -n throwaway-pg rollout status deployment/throwaway-pg --timeout=300s >/dev/null
forward
rows="$(curl -sf "localhost:$port/rows" || true)"
echo "      rows: $rows"
check "the row is there on Postgres 18" grep -q '"postgres":"18\..*the row' <<<"$rows"
unforward
k -n throwaway-pg exec deployment/throwaway-pg -c postgres -- test -f /var/lib/offmenu/postgres/upgrade-17-to-18/done
k -n throwaway-pg exec deployment/throwaway-pg -c postgres -- rm -rf /var/lib/offmenu/postgres/17 /var/lib/offmenu/postgres/upgrade-17-to-18
check "confirm (act.ts --pg-confirm's exec) leaves only 18's data" test "$(k -n throwaway-pg exec deployment/throwaway-pg -c postgres -- ls /var/lib/offmenu/postgres)" = 18

echo "RESULT: $pass passed, $fail failed"
[[ $fail == 0 ]]
