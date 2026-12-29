#!/usr/bin/env bash
# The rehearsal of the move to one Flux Kustomization per app, and back, on the local profile in kind.
# It lives beside the other Flux tests because its subject is Flux's layout; it uses the local profile's
# test helpers (cli/test/lib.sh) because that is where it runs.
#
#   platform/flux/test/per-app-rehearsal.sh          ports 80 and 5001
#   PORT=18080 REGISTRY_PORT=15001 platform/flux/test/per-app-rehearsal.sh
#
# 1. up in the single layout (examples/config/local.json with flux.layout single); a static app (site), a SQLite app with
#    rows (notes), a tier 1 app with a Kubernetes Secret (vault), two plain apps (bad, extra), a second SQLite app (keep)
#    and the portal.
# 2. The control, in the single layout: a bucket writer's object the cluster refuses, in bad's folder, and a change to
#    site in the same revision: offmenu-apps fails and site's change is not applied, until the object is removed.
# 3. A record of every app object, volume and pod (uid, creation time, restarts).
# 4. The move, step by step (migrate.ts check, hold, publish, adopt, finish), polling site all along; the
#    publish is refused without --allow-layout-change and leaves the bucket as it was; extra is removed between adopt
#    and finish, and finish still completes.
# 5. The comparison: nothing deleted, recreated or restarted; notes's rows still there; site's non-200 answers counted.
# 6. Isolation: the same refused object fails offmenu-app-bad alone (offmenu status shows why) while site's next change,
#    in the same revision, is applied.
# 7. Removal of bad prunes exactly bad. A publish in the single layout without --allow-layout-change is refused and leaves
#    the bucket as it was. keep is removed: its namespace and volume stay, labelled for offmenu-app-keep.
# 8. The way back (back-hold, publish, back-adopt, back-finish, back-relabel, the single platform files), polling site;
#    compared again; keep comes back and offmenu-apps adopts its kept namespace.
# 9. down: no cluster and no state folder left.
#
# DIAG=<folder> also runs stall-probe.ts from step 2 to step 9 and leaves there, passed or failed: its samples and
# report, the site polls, and the logs of Envoy, Envoy Gateway and the stand-in with the cluster's events.
#
# Like the other e2e scripts it runs the real local profile's names, so it starts only when none of them exists and the
# one-minute load average is under 15, and removes what it made. The last line is "rehearsal: passed (<n> checks)" or
# "rehearsal: FAILED: <first failure>".
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
cd "$repo_root"
work="$(mktemp -d)"
PORT="${PORT:-80}"
REGISTRY_PORT="${REGISTRY_PORT:-5001}"
SUFFIX=""
[[ "$PORT" == 80 ]] || SUFFIX=":$PORT"
source "$repo_root/cli/test/lib.sh"

first_failure=""
installed=0
current=""
step() {
  current="$*"
  printf '\n== %s\n' "$*"
}
check() {
  local what="$1"
  shift
  if "$@"; then
    pass=$((pass + 1))
    echo "PASS  $what"
  else
    echo "FAIL  $what"
    first_failure="$what (step: $current)"
    exit 1
  fi
}
stop_poller() { if [[ -n "${poller:-}" ]]; then kill "$poller" 2>/dev/null || true; wait "$poller" 2>/dev/null || true; poller=""; fi; }
start_probe() { # the registry container and the API server are controls: neither is on the request path
  [[ -n "${DIAG:-}" ]] || return 0
  mkdir -p "$DIAG"
  rm -f "$DIAG/probe.jsonl"
  local api
  api="$(k config view --raw -o jsonpath="{.clusters[?(@.name==\"$CTX\")].cluster.server}")"
  mise exec -- node platform/flux/test/stall-probe.ts run "$DIAG/probe.jsonl" "$CLUSTER-control-plane" \
    "registry=http://127.0.0.1:$REGISTRY_PORT/v2/" "api=$api/readyz" \
    "identity=http://127.0.0.1:$PORT/.offmenu/identity,offmenu.localhost$SUFFIX" \
    "site=http://127.0.0.1:$PORT/,site.offmenu.localhost$SUFFIX" &
  prober=$!
}
stop_probe() {
  [[ -n "${prober:-}" ]] || return 0
  kill "$prober" 2>/dev/null || true
  wait "$prober" 2>/dev/null || true
  prober=""
  cp "$work"/poll-*.txt "$DIAG/" 2>/dev/null || true
  k -n envoy-gateway-system logs --all-containers --prefix --timestamps --tail=-1 -l gateway.envoyproxy.io/owning-gateway-name=offmenu >"$DIAG/envoy.log" 2>&1 || true
  k -n envoy-gateway-system logs --all-containers --prefix --timestamps --tail=-1 deploy/envoy-gateway >"$DIAG/envoy-gateway.log" 2>&1 || true
  k -n offmenu-identity logs --all-containers --prefix --timestamps --tail=-1 deploy/standin >"$DIAG/standin.log" 2>&1 || true
  k get events -A --sort-by=.lastTimestamp >"$DIAG/events.log" 2>&1 || true
  mise exec -- node platform/flux/test/stall-probe.ts report "$DIAG/probe.jsonl" | tee "$DIAG/report.txt" || true
}
finish() {
  local code=$?
  stop_poller
  stop_probe
  if ((installed)) && [[ "${KEEP:-}" != 1 || $code -ne 0 ]]; then
    # up writes the state folder's configuration late: when it stopped before that, down reads the one up was given.
    local config="$STATE/config.json"
    [[ -e "$config" ]] || config="$work/single.json"
    OFFMENU_CONFIG="$config" offmenu down >"$work/down.txt" 2>&1 || { echo "the clean-up failed; run offmenu down:" && tail -5 "$work/down.txt"; }
  fi
  rm -rf "$work"
  if ((code == 0)); then echo "rehearsal: passed ($pass checks)"
  elif ((code == 2)); then echo "rehearsal: not started"
  else echo "rehearsal: FAILED: ${first_failure:-stopped in step '$current' (line ${BASH_LINENO[0]})}"; fi
}
trap finish EXIT

rehearsal() { mise exec -- node platform/flux/test/rehearsal.ts "$@"; }
# Each stage and each publish of the move and the way back prints its start time, so a request site failed (poll_site
# writes the time beside each code) can be put next to the stage that ran then. On stderr: the files the checks read
# stay as they were.
stamp() { echo "  [$(date +%T)] $*" >&2; }
migrate() { stamp "migrate $1"; mise exec -- node platform/flux/migration/per-app/migrate.ts "$@"; }
layout() { # layout <single|per-app>: the installation's configuration file says it (the one edit of the move)
  mise exec -- node -e '
    const fs = require("node:fs");
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    c.flux = { layout: process.argv[2] };
    fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
  ' "$STATE/config.json" "$1"
}
ready_of() { k -n flux-system get kustomization "$1" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null; }
message_of() { k -n flux-system get kustomization "$1" -o jsonpath='{.status.conditions[?(@.type=="Ready")].message}' 2>/dev/null; }
bucket_revision() { k -n flux-system get bucket offmenu-manifests -o jsonpath='{.status.artifact.revision}'; }
applied_of() { k -n flux-system get kustomization "$1" -o jsonpath='{.status.lastAppliedRevision}' 2>/dev/null; }
site_policy() { k -n site get securitypolicy site -o json; }
site_has() { site_policy | grep -q "\"$1\""; }
site_lacks() { ! site_policy | grep -q "\"$1\""; }
poll_site() { # every half second, alice's answer from site, one "<status code> <time> <curl exit> <seconds>" line per request, until killed
  local code
  while :; do
    # After the time: curl's exit code (28 timed out, 52 empty answer, 56 reset) and seconds.
    code="$(curl -s -o /dev/null -m 5 -b "$work/alice.jar" -H "Host: site.offmenu.localhost$SUFFIX" -w '%{http_code} %{exitcode} %{time_total}' "http://127.0.0.1:$PORT/")" || code="${code:-000 - -}"
    echo "${code%% *} $(date +%T) ${code#* }" >>"$1"
    sleep 0.5
  done
}
non_200() { grep -c -v '^200 ' "$1" || true; }
show_non_200() { grep -v '^200 ' "$1" | head -20 | sed 's/^/  not 200: /' || true; }
reconcile_now() { # the Bucket, then the Kustomization of the layout, as offmenu publish asks
  local token
  token="$(date +%s)-$RANDOM"
  k -n flux-system annotate bucket/offmenu-manifests "reconcile.fluxcd.io/requestedAt=$token" --overwrite >/dev/null
  sleep 3
  k -n flux-system annotate "kustomization/$1" "reconcile.fluxcd.io/requestedAt=$token" --overwrite >/dev/null 2>&1 || true
}
bad_object() { # a NodePort Service, which the admission policy refuses ([service]); a bucket writer's file, not the generator's
  cat >"$work/bad-service.json" <<'JSON'
{
  "apiVersion": "v1",
  "kind": "Service",
  "metadata": {
    "name": "bad-nodeport",
    "namespace": "bad",
    "labels": { "app.kubernetes.io/name": "bad", "app.kubernetes.io/part-of": "offmenu" }
  },
  "spec": { "type": "NodePort", "selector": { "app.kubernetes.io/name": "bad" }, "ports": [{ "name": "http", "port": 80 }] }
}
JSON
}
# A change to site in the same Bucket revision as the refused object: the Bucket is suspended while both are written.
change_with_bad_object() { # change_with_bad_object <group>...: site's access becomes these groups
  k -n flux-system patch bucket offmenu-manifests --type=merge -p '{"spec":{"suspend":true}}' >/dev/null
  site_access "$@"
  offmenu publish --apps "$A" 2>&1 | grep -E 'apps changed|nothing to upload|asked' || true
  rehearsal bucket-put offmenu/bad/service-bad-nodeport.yaml "$work/bad-service.json"
  k -n flux-system patch bucket offmenu-manifests --type=merge -p '{"spec":{"suspend":null}}' >/dev/null
}
site_access() { # site_access <group>...: site's access becomes these groups
  {
    printf 'name: site\ndescription: A static sample site.\nowner: alice@example.com\ntier: 0\nsource:\n  laptop: true\ntype: static\naccess:\n  groups:\n'
    for g in "$@"; do printf '    - %s\n' "$g"; done
  } >"$A/site.yaml"
}
render_platform() { mise exec -- node platform/render.ts --config "$STATE/config.json" --out "$1" >/dev/null; }
platform_files() { # the per-app or single renders of the platform files the move changes
  k apply -f "$1/flux/admission/policy.yaml" -f "$1/flux/admission/binding.yaml" -f "$1/flux/applier.yaml" -f "$1/sleep/admission.yaml" >/dev/null
}

step "0. preconditions: nothing of the local profile exists, the load is low"
show_clean
load="$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}' || cut -d' ' -f1 /proc/loadavg)"
echo "one-minute load average: $load"
if ! clean || ! awk -v l="$load" 'BEGIN { exit !(l < 15) }'; then
  echo "something named offmenu-local exists already, or the load average is 15 or more; run it later (offmenu down first)" >&2
  exit 2
fi
mise exec -- node -e '
  const fs = require("node:fs");
  const c = JSON.parse(fs.readFileSync("examples/config/local.json", "utf8"));
  c.flux = { layout: "single" };
  c.local = { port: Number(process.argv[2]), registryPort: Number(process.argv[3]) };
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$work/single.json" "$PORT" "$REGISTRY_PORT"

step "1. up in the single layout; four apps"
installed=1
offmenu up --config "$work/single.json" | tail -3
export OFFMENU_CONFIG="$STATE/config.json"
export KUBECONFIG="$KCFG"
# up's portal deploy has just published, so offmenu-apps may still be reconciling.
single_ready() { [[ "$(k -n flux-system get kustomization -o jsonpath='{.items[*].metadata.name}') $(ready_of offmenu-apps)" == "offmenu-apps True" ]]; }
check "the single layout: offmenu-apps alone, Ready" wait_for 120 single_ready
A="$work/apps"
mkdir -p "$A" "$work/vault"
cp examples/quickstart/apps/*.yaml "$A/"
cat >"$A/bad.yaml" <<'MANIFEST'
name: bad
description: The app the rehearsal gives a refused object.
owner: alice@example.com
tier: 0
source:
  laptop: true
type: container
port: 8080
access:
  everyone: true
MANIFEST
sed 's/^name: bad$/name: extra/' "$A/bad.yaml" >"$A/extra.yaml"
sed 's/^name: notes$/name: keep/; s/^description: .*/description: A second SQLite app, removed in the per-app layout./' examples/quickstart/apps/notes.yaml >"$A/keep.yaml"
cat >"$A/vault.yaml" <<'MANIFEST'
name: vault
description: A tier 1 test app that reads one secret.
owner: alice@example.com
tier: 1
source:
  laptop: true
type: container
port: 8080
access:
  users:
    - alice@example.com
egress:
  hosts:
    - example.com
secrets:
  - API_TOKEN
MANIFEST
cat >"$work/vault/Dockerfile" <<'DOCKERFILE'
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm \
  /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY server.ts /app/server.ts
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["node", "/app/server.ts"]
DOCKERFILE
cat >"$work/vault/server.ts" <<'SERVER'
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
createServer((_req, res) => {
  const value = readFileSync("/var/run/offmenu/secrets/API_TOKEN");
  res.writeHead(200, { "content-type": "text/plain" }).end(createHash("sha256").update(value).digest("hex"));
}).listen(8080);
SERVER
offmenu deploy site --dist examples/quickstart/site --apps "$A" | grep -E '^url:|rolled out' || true
offmenu deploy notes --context platform/sqlite/test/notes --apps "$A" | grep -E '^url:|rolled out' || true
offmenu deploy keep --context platform/sqlite/test/notes --apps "$A" | grep -E '^url:|rolled out' || true
offmenu deploy vault --context "$work/vault" --apps "$A" --no-wait | tail -1
vault_namespace() { k get namespace vault >/dev/null 2>&1; }
check "Flux created the tier 1 app's namespace" wait_for 180 vault_namespace
token="rehearsal-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
expected="$(printf '%s' "$token" | shasum -a 256 | cut -d' ' -f1)"
printf '%s' "$token" | offmenu secret set vault API_TOKEN --apps "$A" | tail -1
unset token
vault_ready() { [[ "$(k -n vault get deploy vault -o jsonpath='{.status.readyReplicas}')" == 1 ]]; }
check "the tier 1 app starts with its Kubernetes Secret" wait_for 300 vault_ready
login alice@example.com team-a alice
alice_reads_secret() { [[ "$(visit alice vault / | sed -E 's/ \[[0-9]{3}\]$//')" == "$expected" ]]; }
check "alice reads the sha256 of the tier 1 app's secret" wait_for 60 alice_reads_secret
bad_namespace() { k get namespace bad >/dev/null 2>&1; }
check "the plain app bad has its namespace" wait_for 120 bad_namespace
for row in one two three; do visit alice notes /rows -X POST -d "row $row before the move" >/dev/null; done
check "notes holds three rows written before the move" bash -c "[[ \"\$(curl -s -m 10 -b '$work/alice.jar' -H 'Host: notes.offmenu.localhost$SUFFIX' http://127.0.0.1:$PORT/rows | grep -o 'before the move' | wc -l | tr -d ' ')\" == 3 ]]"
check "site answers alice 200" test "$(status_of alice site /)" = 200

start_probe
step "2. the control, single layout: a refused object in bad's folder stops site's change"
bad_object
change_with_bad_object team-a
reconcile_now offmenu-apps
legacy_refused() { [[ "$(ready_of offmenu-apps)" == False && "$(message_of offmenu-apps)" == *"[service]"* ]]; }
check "offmenu-apps is not Ready, refused by the admission policy ([service])" wait_for 150 legacy_refused
echo "offmenu-apps: $(message_of offmenu-apps | cut -c1-240)"
sleep 75
check "after 75 s more, site's change (access team-a) is still not applied: the one Kustomization stopped every app" site_lacks team-a
offmenu status site --apps "$A" | tee "$work/status-control.txt" | grep -E 'flux:' || true
check "offmenu status site shows offmenu-apps NOT Ready with the cluster's reason" grep -q '^  flux:      offmenu-apps NOT Ready (ReconciliationFailed): .*\[service\]' "$work/status-control.txt"
rehearsal bucket-delete offmenu/bad/service-bad-nodeport.yaml
reconcile_now offmenu-apps
legacy_ready() { [[ "$(ready_of offmenu-apps)" == True ]]; }
check "without the refused object offmenu-apps is Ready again" wait_for 180 legacy_ready
check "and site's change is applied" wait_for 60 site_has team-a

step "3. the record before the move"
reconcile_now offmenu-apps
legacy_current() { [[ "$(applied_of offmenu-apps)" == "$(bucket_revision)" && "$(ready_of offmenu-apps)" == True ]]; }
check "offmenu-apps applied the Bucket's revision" wait_for 120 legacy_current
rehearsal snapshot "$work/before.json"

step "4. the move"
: >"$work/poll-move.txt"
poll_site "$work/poll-move.txt" &
poller=$!
layout per-app
render_platform "$work/per-app"
echo "-- step 1: the per-app platform files (the ClusterNetworkPolicy is not applied: kind's network has none)"
platform_files "$work/per-app"
sleep 3
echo "-- step 0: check"
migrate check | tee "$work/check.txt"
check "migrate.ts check passes and plans one app Kustomization per folder" grep -q '^plan: 7 app Kustomizations take over ' "$work/check.txt"
echo "-- step 2: hold (dry run, then --apply)"
migrate hold | tee "$work/hold-dry.txt"
check "hold's dry run prints the one patch and changes nothing" bash -c "grep -q '^would run: kubectl -n flux-system patch kustomizations.kustomize.toolkit.fluxcd.io offmenu-apps --field-manager=offmenu-migrate' '$work/hold-dry.txt' && [[ \"\$(k -n flux-system get kustomization offmenu-apps -o jsonpath='{.spec.suspend}')\" != true ]]"
migrate hold --apply
check "offmenu-apps is suspended with prune false" test "$(k -n flux-system get kustomization offmenu-apps -o jsonpath='{.spec.suspend} {.spec.prune}')" = "true false"
echo "-- step 3: publish the per-app layout"
rehearsal bucket-list >"$work/bucket-before-refused.txt"
offmenu publish --apps "$A" >"$work/publish-no-flag.txt" 2>&1 || true
grep -E "changes Flux's layout" "$work/publish-no-flag.txt" || true
rehearsal bucket-list >"$work/bucket-after-refused.txt"
check "without --allow-layout-change the per-app publish is refused" grep -q "changes Flux's layout (the bucket is single, this output per-app)" "$work/publish-no-flag.txt"
check "and the bucket is as it was" cmp -s "$work/bucket-before-refused.txt" "$work/bucket-after-refused.txt"
stamp "publish the per-app layout"
offmenu publish --apps "$A" --allow-layout-change 2>&1 | grep -E 'apps changed|added|asked|could not' || true
echo "-- step 4: adopt"
migrate adopt --sync "$work/per-app/flux/sync.yaml" | tail -4
migrate adopt --sync "$work/per-app/flux/sync.yaml" --apply --timeout 600 | tee "$work/adopt.txt"
check "adopt: every object of offmenu-apps is in its app Kustomization's inventory, with its labels" grep -q '^hand-over complete: \([0-9]*\) of \1 objects' "$work/adopt.txt"
echo "-- between adopt and finish (the quiet day): extra is removed"
rm "$A/extra.yaml"
offmenu publish --apps "$A" --allow-prune 2>&1 | grep -E 'apps removed|asked' || true
extra_gone() { ! k get namespace extra >/dev/null 2>&1 && ! k -n flux-system get kustomization offmenu-app-extra >/dev/null 2>&1; }
check "extra's Kustomization and namespace are gone" wait_for 240 extra_gone
echo "-- step 5: finish"
migrate finish --apply | tee "$work/finish.txt"
check "finish completes although objects of offmenu-apps's inventory were removed since adopt" grep -q 'objects of its inventory no longer exist (removed since adopt)' "$work/finish.txt"
check "finish: offmenu-apps deleted, every object it had applied has the same uid" grep -q '^offmenu-apps deleted; \([0-9]*\) of \1 objects it had applied exist with the same uid' "$work/finish.txt"
sleep 20
stop_poller

step "5. nothing deleted, recreated or restarted"
rehearsal snapshot "$work/after.json"
rehearsal compare "$work/before.json" "$work/after.json" --without extra | tee "$work/compare-move.txt"
check "every object, volume and pod has the same uid and creation time, and no pod restarted" grep -q '^compared [0-9]* objects .*: 0 differences$' "$work/compare-move.txt"
moved_owner() { mise exec -- node -e '
  const s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const wrong = Object.entries(s).filter(([k, v]) => !k.startsWith("Pod/") && !k.startsWith("PersistentVolume/") && v.owner !== null && v.owner !== "offmenu-app-" + (k.startsWith("Namespace//") ? k.split("/")[2] : k.split("/")[1]));
  for (const [k, v] of wrong) console.log(k, v.owner);
  process.exit(wrong.length ? 1 : 0);' "$work/after.json"; }
check "every Flux-applied object now carries its own app Kustomization's labels" moved_owner
echo "site during the move: $(wc -l <"$work/poll-move.txt" | tr -d ' ') requests, $(non_200 "$work/poll-move.txt") not 200"
show_non_200 "$work/poll-move.txt"
check "site answered every request during the move" test "$(non_200 "$work/poll-move.txt")" = 0
rows="$(visit alice notes /rows)"
check "notes still holds the three rows written before the move" test "$(grep -o 'before the move' <<<"$rows" | wc -l | tr -d ' ')" = 3
no_legacy() { ! k -n flux-system get kustomization offmenu-apps >/dev/null 2>&1; }
check "there is no offmenu-apps any more" no_legacy
offmenu status notes --apps "$A" | tee "$work/status-notes.txt" | grep 'flux:' || true
check "offmenu status notes: its own Kustomization, Ready, at the Bucket's revision" grep -q "^  flux:      offmenu-app-notes Ready, applied $(bucket_revision) at " "$work/status-notes.txt"

step "6. isolation: the same refused object fails bad alone; site's next change applies"
change_with_bad_object team-a team-b
reconcile_now offmenu-index
bad_refused() { [[ "$(ready_of offmenu-app-bad)" == False && "$(message_of offmenu-app-bad)" == *"[service]"* ]]; }
check "offmenu-app-bad is not Ready, refused by the admission policy ([service])" wait_for 180 bad_refused
check "site's change in the same revision is applied (access team-a and team-b)" wait_for 120 site_has team-b
site_current() { [[ "$(applied_of offmenu-app-site)" == "$(bucket_revision)" && "$(ready_of offmenu-app-site)" == True ]]; }
check "offmenu-app-site applied that revision and is Ready" wait_for 60 site_current
others_ready() { for app in notes portal site vault; do [[ "$(ready_of "offmenu-app-$app")" == True ]] || return 1; done; }
check "every other app Kustomization is Ready" others_ready
offmenu status bad --apps "$A" | tee "$work/status-bad.txt" | grep 'flux:' || true
check "offmenu status bad shows offmenu-app-bad NOT Ready with the cluster's reason" grep -q '^  flux:      offmenu-app-bad NOT Ready (ReconciliationFailed): .*\[service\]' "$work/status-bad.txt"
offmenu status site --apps "$A" | grep 'flux:' | tee "$work/status-site.txt" || true
check "offmenu status site shows offmenu-app-site Ready" grep -q '^  flux:      offmenu-app-site Ready, applied ' "$work/status-site.txt"
rehearsal bucket-delete offmenu/bad/service-bad-nodeport.yaml
reconcile_now offmenu-index
bad_ready() { [[ "$(ready_of offmenu-app-bad)" == True ]]; }
check "without the refused object offmenu-app-bad is Ready again" wait_for 180 bad_ready

step "7. removal prunes exactly the removed app"
rehearsal snapshot "$work/before-removal.json"
rm "$A/bad.yaml"
offmenu publish --apps "$A" 2>&1 | grep -E 'refus|removed|asked' || true
offmenu publish --apps "$A" --allow-prune 2>&1 | grep -E 'apps removed|removed|asked' || true
bad_gone() { ! k get namespace bad >/dev/null 2>&1 && ! k -n flux-system get kustomization offmenu-app-bad >/dev/null 2>&1; }
check "bad's Kustomization and namespace are gone" wait_for 240 bad_gone
rehearsal snapshot "$work/after-removal.json"
rehearsal compare "$work/before-removal.json" "$work/after-removal.json" --without bad | tee "$work/compare-removal.txt"
check "nothing of another app changed" grep -q '^compared [0-9]* objects .*: 0 differences$' "$work/compare-removal.txt"
gone="$(mise exec -- node -e '
  const [b, a] = process.argv.slice(1).map((f) => JSON.parse(require("node:fs").readFileSync(f, "utf8")));
  console.log(Object.keys(b).filter((k) => !a[k]).length + " " + Object.keys(b).filter((k) => !a[k] && !(k.split("/")[1] === "bad" || k === "Namespace//bad")).length);' "$work/before-removal.json" "$work/after-removal.json")"
echo "objects gone: ${gone% *}, of them outside bad: ${gone#* }"
check "the objects gone are bad's and only bad's" test "${gone#* }" = 0 -a "${gone% *}" -gt 0
echo "-- a publish in the single layout without --allow-layout-change, the per-app layout running"
layout single
rehearsal bucket-list >"$work/bucket-before-refused-2.txt"
offmenu publish --apps "$A" >"$work/publish-no-flag-2.txt" 2>&1 || true
rehearsal bucket-list >"$work/bucket-after-refused-2.txt"
layout per-app
check "it is refused" grep -q "changes Flux's layout (the bucket is per-app, this output single)" "$work/publish-no-flag-2.txt"
check "and the bucket is as it was" cmp -s "$work/bucket-before-refused-2.txt" "$work/bucket-after-refused-2.txt"
echo "-- keep (SQLite) is removed in the per-app layout"
mv "$A/keep.yaml" "$work/keep.yaml"
offmenu publish --apps "$A" --allow-prune 2>&1 | grep -E 'apps removed|asked' || true
# Its pod too: the record before the way back must not hold a pod that is still terminating.
keep_removed() { ! k -n keep get deployment keep >/dev/null 2>&1 && ! k -n flux-system get kustomization offmenu-app-keep >/dev/null 2>&1 &&
  [[ -z "$(k -n keep get pods -o name 2>/dev/null)" ]]; }
check "keep's Kustomization, Deployment and pod are gone" wait_for 240 keep_removed
owner_of() { k "$@" -o jsonpath='{.metadata.labels.kustomize\.toolkit\.fluxcd\.io/name}'; }
check "keep's namespace and volume stay (prune disabled), labelled for offmenu-app-keep" \
  test "$(owner_of get namespace keep) $(owner_of -n keep get pvc data)" = "offmenu-app-keep offmenu-app-keep"
rehearsal snapshot "$work/before-back.json"

step "8. the way back"
: >"$work/poll-back.txt"
poll_site "$work/poll-back.txt" &
poller=$!
migrate back-hold --apply | tail -2
all_suspended() { [[ -z "$(k -n flux-system get kustomization -o jsonpath='{range .items[*]}{.metadata.name}={.spec.suspend}{"\n"}{end}' | grep -v '=true$')" ]]; }
check "the index and every app Kustomization are suspended" all_suspended
layout single
render_platform "$work/single"
stamp "publish the single layout"
offmenu publish --apps "$A" --allow-layout-change 2>&1 | grep -E 'apps changed|removed|asked|could not' || true
migrate back-adopt --sync "$work/single/flux/sync.yaml" --apply --timeout 600 | tee "$work/back-adopt.txt"
check "back-adopt: every object is back in offmenu-apps's inventory, with its labels" grep -q '^hand-over complete: \([0-9]*\) of \1 objects in offmenu-apps' "$work/back-adopt.txt"
migrate back-finish --apply | tee "$work/back-finish.txt"
check "back-finish: the app Kustomizations and the index deleted, the same uids" grep -q 'app Kustomizations and the index deleted; \([0-9]*\) of \1 objects exist with the same uid' "$work/back-finish.txt"
check "back-finish lists keep's namespace and volume, kept from the per-app layout" \
  bash -c "grep -qx 'kept from the per-app layout: namespaces keep (owner offmenu-app-keep)' '$work/back-finish.txt' && grep -qx 'kept from the per-app layout: persistentvolumeclaims keep/data (owner offmenu-app-keep)' '$work/back-finish.txt'"
migrate back-relabel | tail -3
migrate back-relabel --apply | tee "$work/back-relabel.txt"
check "back-relabel: both now labelled for offmenu-apps" test "$(owner_of get namespace keep) $(owner_of -n keep get pvc data)" = "offmenu-apps offmenu-apps"
platform_files "$work/single"
k delete validatingadmissionpolicybinding offmenu-index >/dev/null
k delete validatingadmissionpolicy offmenu-index >/dev/null
k -n flux-system delete rolebinding offmenu-index >/dev/null
k -n flux-system delete role offmenu-index >/dev/null
k -n flux-system delete serviceaccount offmenu-index >/dev/null
sleep 20
stop_poller
rehearsal snapshot "$work/after-back.json"
rehearsal platform-pods
rehearsal compare "$work/before-back.json" "$work/after-back.json" | tee "$work/compare-back.txt"
check "the way back: every object, volume and pod has the same uid and creation time, and no pod restarted" grep -q '^compared [0-9]* objects .*: 0 differences$' "$work/compare-back.txt"
rehearsal compare "$work/before.json" "$work/after-back.json" --without bad --without extra --without keep | tee "$work/compare-all.txt"
check "from before the move to after the way back, the removed apps aside: 0 differences" grep -q '^compared [0-9]* objects .*: 0 differences$' "$work/compare-all.txt"
echo "site during the way back: $(wc -l <"$work/poll-back.txt" | tr -d ' ') requests, $(non_200 "$work/poll-back.txt") not 200"
show_non_200 "$work/poll-back.txt"
check "site answered every request during the way back" test "$(non_200 "$work/poll-back.txt")" = 0
legacy_back() { [[ "$(ready_of offmenu-apps)" == True && "$(applied_of offmenu-apps)" == "$(bucket_revision)" && "$(k -n flux-system get kustomization -o jsonpath='{.items[*].metadata.name}')" == offmenu-apps && "$(k -n flux-system get kustomization offmenu-apps -o jsonpath='{.spec.prune}')" == true ]]; }
check "offmenu-apps alone, Ready at the Bucket's revision, prunes again" wait_for 120 legacy_back
echo "-- keep comes back in the single layout: offmenu-apps adopts its kept namespace and volume"
mv "$work/keep.yaml" "$A/keep.yaml"
offmenu publish --apps "$A" 2>&1 | grep -E 'apps added|asked' || true
keep_adopted() { [[ "$(ready_of offmenu-apps)" == True && "$(applied_of offmenu-apps)" == "$(bucket_revision)" ]] &&
  k -n flux-system get kustomization offmenu-apps -o jsonpath='{.status.inventory.entries[*].id}' | tr ' ' '\n' | grep -qx '_keep__Namespace'; }
check "offmenu-apps is Ready with keep's namespace in its inventory (the single policy accepted it)" wait_for 180 keep_adopted
rows="$(visit alice notes /rows)"
check "notes still holds the three rows" test "$(grep -o 'before the move' <<<"$rows" | wc -l | tr -d ' ')" = 3

rehearsal platform-pods

step "9. down: nothing of the local profile remains"
stop_probe
installed=0
offmenu down | tail -2
unset OFFMENU_CONFIG
show_clean
check "no cluster, container or state folder is left" clean
