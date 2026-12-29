#!/usr/bin/env bash
# Previews on a fresh `offmenu up`, end to end, on this machine's Docker.
# Like cli/test/local-deploy.sh it runs the real commands against the real local profile names (cluster
# offmenu-local, container offmenu-local-registry, folder ~/.local/state/offmenu-local), so it starts only when none
# of them exists, and leaves none behind (a trap runs `offmenu down`).
#
#   cli/test/local-preview.sh                                   ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 cli/test/local-preview.sh    other laptop ports, through a copy of the template
#
# The parents are the quickstart's two samples with `previews: true`, in a copy of examples/quickstart/apps. Each line of
# the task's acceptance is a named check (ACCEPTANCE 1 to 7 below): a preview answers at its own address under the
# parent's access rule; the parent is unchanged; the preview's data is separate; deleting removes every object; the
# sixth preview is refused; a tier 1 app is refused; invariant 2 holds for apps/.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$repo_root"
work="$(mktemp -d)"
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
SUFFIX=""
[[ "$PORT" == 80 ]] || SUFFIX=":$PORT"
source "$here/lib.sh"

installed=0
finish() {
  local code=$?
  if ((installed)) && [[ -e "$STATE/config.json" ]]; then
    echo "--- taking the installation down"
    OFFMENU_CONFIG="$STATE/config.json" timeout 300 mise exec -- node cli/offmenu.ts down >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  if ((code == 0)); then echo "local-preview: passed ($pass checks)"; else echo "local-preview: FAILED or not started (exit $code)"; fi
}
trap finish EXIT
trap 'exit 143' TERM INT

A="$work/apps"
T="$work/tier1-apps"
# json <file> <expression>: a value of a --json document, by a JavaScript expression on `d`.
json() { mise exec -- node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const v = eval(process.argv[2]); console.log(typeof v === "string" ? v : JSON.stringify(v));' "$1" "$2"; }
# objects <bucket> <prefix>: the objects under a prefix of the local S3 server, "<name> <md5>", sorted, through the CLI's own storage route.
objects() {
  mise exec -- node --input-type=module -e "
    import { loadConfig } from '$repo_root/config/load.ts';
    import { withStorageForward, storageGcloudFor } from '$repo_root/infra/scripts/storage-local.ts';
    import { gcloudStore } from '$repo_root/infra/scripts/storage-gcloud.ts';
    const config = loadConfig();
    const bucket = { manifests: config.manifests.bucket, static: config.static.bucket }[process.argv[1]];
    await withStorageForward(config, async (base) => {
      const listed = await gcloudStore(storageGcloudFor(config, { base })).list(bucket, process.argv[2], { recursive: true, fields: ['md5'] });
      for (const o of listed) console.log(o.key + ' ' + o.md5);
    });
  " "$1" "$2" | LC_ALL=C sort
}
none_under() { [[ -z "$(objects "$1" "$2")" ]]; }
# flux_leaves_replicas <app>: kustomize-controller's managed fields of the Deployment do not hold spec.replicas.
flux_leaves_replicas() {
  k -n "$1" get deploy "$1" --show-managed-fields -o json | mise exec -- node -e '
    const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const flux = d.metadata.managedFields.filter((m) => m.manager === "kustomize-controller");
    process.exit(flux.length && !flux.some((m) => JSON.stringify(m.fieldsV1).includes("\"f:replicas\"")) ? 0 : 1);'
}
pod_of() { k -n "$1" get pods -l "app.kubernetes.io/name=$1" -o jsonpath='{.items[0].metadata.name}'; }
catalog() { curl -s -m 10 "http://127.0.0.1:$REGISTRY_PORT/v2/_catalog"; }
namespaces() { k get namespaces -o name | LC_ALL=C sort; }
no_namespace() { ! k get namespace "$1" >/dev/null 2>&1; }
# Every object labelled for the preview, or in a namespace annotated as its parent's preview, of the kinds the generator writes.
leftovers() { # leftovers <folder> <parent>
  local kinds=deployments,services,persistentvolumeclaims,serviceaccounts,networkpolicies,resourcequotas,limitranges,httproutes.gateway.networking.k8s.io,securitypolicies.gateway.envoyproxy.io,backendtrafficpolicies.gateway.envoyproxy.io
  k get "$kinds" -A -l "app.kubernetes.io/name=$1" -o name 2>/dev/null
  k get namespaces -o jsonpath='{range .items[*]}{.metadata.name}={.metadata.annotations.offmenu\.localhost/preview-of}{"\n"}{end}' | grep -E "=$2\$" | grep -E "^$1=" || true
}
gone_everywhere() { # gone_everywhere <parent> <number> <folder>: the acceptance's "every object of the preview"
  no_namespace "$3" && [[ -z "$(leftovers "$3" "$1")" ]] && none_under static "$3/" && none_under manifests "offmenu/$3/" &&
    none_under manifests "previews/$1/$2.json" && ! catalog | grep -q "\"offmenu/$3\""
}

step "0. preconditions: nothing of the local profile exists"
show_clean
if ! clean; then
  echo "something named offmenu-local exists already; this test touches nothing it did not create. Remove it (offmenu down) first." >&2
  exit 2
fi
docker volume ls -q | LC_ALL=C sort >"$work/volumes-before"

step "1. up, and the two parents with previews: true (a copy of examples/quickstart/apps)"
installed=1
timeout 600 mise exec -- node cli/offmenu.ts up --config "$TEMPLATE" | tee "$work/up.txt" | tail -3
export OFFMENU_CONFIG="$STATE/config.json"
mkdir -p "$A" "$T"
cp examples/quickstart/apps/*.yaml "$A/"
printf 'previews: true\n' >>"$A/notes.yaml"
printf 'previews: true\n' >>"$A/site.yaml"
check "the parents with previews: true are valid manifests" offmenu validate "$A"
offmenu deploy site --dist examples/quickstart/site --apps "$A" | tail -2
offmenu deploy notes --context platform/sqlite/test/notes --apps "$A" | tail -2
login alice@example.com team-a alice
login bob@example.com team-b bob
check "the parent notes answers alice" test "$(status_of alice notes /rows)" = 200
visit alice notes /rows -X POST -d 'a row of the parent' >/dev/null
parent_pod="$(pod_of notes)"
objects manifests offmenu/notes/ >"$work/parent-before"
check "the parent's published objects are listed" test -s "$work/parent-before"

step "2. a container preview of notes: offmenu deploy notes --preview 1"
offmenu deploy notes --context platform/sqlite/test/notes --preview 1 --apps "$A" --json >"$work/preview-1.json" 2>"$work/preview-1.log" || { tail -40 "$work/preview-1.log"; exit 1; }
tail -4 "$work/preview-1.log"
check "the deploy succeeded, in slot notes-pv1, at notes-pr-1" test "$(json "$work/preview-1.json" '[d.ok, d.result.preview.namespace, d.result.preview.host].join(" ")')" = "true notes-pv1 notes-pr-1.offmenu.localhost"
check "its url is the preview's own address" test "$(json "$work/preview-1.json" d.result.url)" = "http://notes-pr-1.offmenu.localhost$SUFFIX/"
check "it rolled out" test "$(json "$work/preview-1.json" d.result.rollout.ok)" = true
check "no release record: newRelease is false" test "$(json "$work/preview-1.json" d.result.newRelease)" = false
check "the deploy log has a preview record in notes/" bash -c "mise exec -- node cli/offmenu.ts log notes | grep -q '(preview 1)'"

step "ACCEPTANCE 1: the preview answers at its own address under the parent's access rule"
# Envoy Gateway programs a new route a few seconds after Flux applies it: wait (bounded) for the first answer.
answers() { [[ "$(status_of "$1" "$2" "$3")" == "$4" ]]; }
wait_for 90 answers alice notes-pr-1 /rows 200 || echo "notes-pr-1 for alice after 90 s: $(status_of alice notes-pr-1 /rows) $(visit alice notes-pr-1 /rows | cut -c1-200)"
check "ACCEPTANCE 1a: alice (team-a, in notes' access) gets 200 from notes-pr-1" test "$(status_of alice notes-pr-1 /rows)" = 200
check "ACCEPTANCE 1b: bob (team-b, not in notes' access) gets 403 from notes-pr-1, as from notes" test "$(status_of bob notes-pr-1 /rows)" = 403 -a "$(status_of bob notes /rows)" = 403
check "ACCEPTANCE 1c: no identity gets 401 from notes-pr-1" test "$(status_of none notes-pr-1 /rows)" = 401
check "the preview's app sees X-User: alice@example.com" contains "$(visit alice notes-pr-1 /whoami)" '"user":"alice@example.com"'
check "a forged X-User and no identity: 401" test "$(status_of none notes-pr-1 /rows -H 'X-User: alice@example.com')" = 401

step "ACCEPTANCE 2: the preview's data is separate from the parent's"
visit alice notes-pr-1 /rows -X POST -d 'a row of the preview' >/dev/null
preview_rows="$(visit alice notes-pr-1 /rows)"
parent_rows="$(visit alice notes /rows)"
echo "preview: $preview_rows"
echo "parent:  $parent_rows"
check "ACCEPTANCE 2a: the preview starts empty: the parent's row is not in it" lacks "$preview_rows" 'a row of the parent'
check "ACCEPTANCE 2b: the preview's row is in the preview" contains "$preview_rows" 'a row of the preview'
check "ACCEPTANCE 2c: the preview's row is not in the parent" lacks "$parent_rows" 'a row of the preview'
pv_parent="$(k -n notes get pvc data -o jsonpath='{.spec.volumeName}')"
pv_preview="$(k -n notes-pv1 get pvc data -o jsonpath='{.spec.volumeName}')"
echo "volumes: parent $pv_parent, preview $pv_preview"
check "ACCEPTANCE 2d: the preview's claim is a different volume" test -n "$pv_preview" -a "$pv_preview" != "$pv_parent"
check "ACCEPTANCE 2e: no Litestream container in notes-pv1" test -z "$(k -n notes-pv1 get pods -o jsonpath='{.items[*].spec.initContainers[*].name}')"
check "the preview's pod runs as no ServiceAccount of its own (no Google identity)" test -z "$(k -n notes-pv1 get deploy notes-pv1 -o jsonpath='{.spec.template.spec.serviceAccountName}')"

step "sleep: the preview's Deployment is the sleep controller's"
check "the Deployment carries asleep-since" test -n "$(k -n notes-pv1 get deploy notes-pv1 -o jsonpath='{.metadata.annotations.offmenu\.localhost/asleep-since}')"
check "the Deployment carries idle-minutes: \"60\"" test "$(k -n notes-pv1 get deploy notes-pv1 -o jsonpath='{.metadata.annotations.offmenu\.localhost/idle-minutes}')" = 60
check "Flux does not own its replicas (left to the sleep controller)" flux_leaves_replicas notes-pv1
check "the namespace says preview-of: notes" test "$(k get namespace notes-pv1 -o jsonpath='{.metadata.annotations.offmenu\.localhost/preview-of}')" = notes

step "ACCEPTANCE 3: the parent is unchanged"
objects manifests offmenu/notes/ >"$work/parent-after"
check "ACCEPTANCE 3a: the parent's published files are byte for byte the same (MD5 of every object under offmenu/notes/)" cmp -s "$work/parent-before" "$work/parent-after"
check "ACCEPTANCE 3b: the parent's pod was not restarted (same pod name)" test "$(pod_of notes)" = "$parent_pod"
check "ACCEPTANCE 3c: the parent's row is still there" contains "$(visit alice notes /rows)" 'a row of the parent'
check "the parent still answers alice 200, bob 403, nobody 401" test "$(status_of alice notes /rows) $(status_of bob notes /rows) $(status_of none notes /rows)" = "200 403 401"

step "five static previews of site, then ACCEPTANCE 4: the sixth is refused and writes nothing"
offmenu deploy site --dist examples/quickstart/site --preview 1 --apps "$A" | tail -1
wait_for 90 answers bob site-pr-1 / 200 || echo "site-pr-1 for bob after 90 s: $(status_of bob site-pr-1 /)"
check "site-pr-1 serves the site to bob (site admits everyone)" contains "$(visit bob site-pr-1 /)" '<h1>offmenu sample site</h1>'
check "site-pr-1 refuses no identity with 401" test "$(status_of none site-pr-1 /)" = 401
for n in 2 3 4 5; do offmenu deploy site --dist examples/quickstart/site --preview "$n" --no-wait --apps "$A" | tail -1; done
check "five previews of site in slots site-pv1 to site-pv5" test "$(offmenu preview list site --apps "$A" --json | mise exec -- node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.result.previews.map((p)=>p.namespace+":"+p.state).join(" "))')" = "site-pv1:live site-pv2:live site-pv3:live site-pv4:live site-pv5:live"
# The deploys with --no-wait published; Flux makes their namespaces a little later. Wait for them before the snapshot.
five_namespaces() { for n in 1 2 3 4 5; do k get namespace "site-pv$n" >/dev/null 2>&1 || return 1; done; }
check "the five previews' namespaces exist" wait_for 180 five_namespaces
objects manifests "" >"$work/bucket-before"
objects static "" >"$work/static-before"
namespaces >"$work/ns-before"
code=0
offmenu deploy site --dist examples/quickstart/site --preview 6 --apps "$A" --json >"$work/sixth.json" 2>"$work/sixth.log" || code=$?
echo "the sixth: exit $code: $(json "$work/sixth.json" d.error.message)"
check "ACCEPTANCE 4a: the sixth preview exits 2 with preview_limit" test "$code $(json "$work/sixth.json" d.error.code)" = "2 preview_limit"
check "ACCEPTANCE 4b: its details name the five live numbers" test "$(json "$work/sixth.json" 'd.error.details.live.join(",")')" = "1,2,3,4,5"
objects manifests "" >"$work/bucket-after"
objects static "" >"$work/static-after"
namespaces >"$work/ns-after"
diff "$work/ns-before" "$work/ns-after" || true
check "ACCEPTANCE 4c: it wrote nothing: the manifests bucket's objects are unchanged" cmp -s "$work/bucket-before" "$work/bucket-after"
check "ACCEPTANCE 4d: it wrote nothing: the static bucket's objects are unchanged" cmp -s "$work/static-before" "$work/static-after"
check "ACCEPTANCE 4e: it made nothing: the cluster's namespaces are unchanged" cmp -s "$work/ns-before" "$work/ns-after"
check "it was refused before anything was built" bash -c "! grep -q 'static folder:' '$work/sixth.log'"

step "ACCEPTANCE 5: a tier 1 app is refused"
cat >"$T/vault.yaml" <<'EOF'
name: vault
description: A tier 1 app, to be refused a preview.
owner: alice@example.com
tier: 1
source:
  laptop: true
type: container
port: 8080
access:
  groups:
    - team-a
EOF
code=0
offmenu deploy vault --context platform/sqlite/test/notes --preview 1 --apps "$T" --json >"$work/tier1.json" 2>"$work/tier1.log" || code=$?
echo "tier 1: exit $code: $(json "$work/tier1.json" d.error.message)"
check "ACCEPTANCE 5a: deploy --preview of a tier 1 app exits 2 with tier_refused" test "$code $(json "$work/tier1.json" d.error.code)" = "2 tier_refused"
check "ACCEPTANCE 5b: before any build" bash -c "! grep -q '^build:' '$work/tier1.log'"
printf 'previews: true\n' >>"$T/vault.yaml"
code=0
out="$(offmenu validate "$T/vault.yaml" 2>&1)" || code=$?
echo "validate: exit $code: $out"
validate_refuses() { [[ $code == 1 ]] && grep -q -F 'tier: must be 0 (got 1). An app with previews is tier 0' <<<"$out"; }
check "ACCEPTANCE 5c: a manifest with tier: 1 and previews: true fails validate with the schema's line" validate_refuses

step "ACCEPTANCE 6: deleting removes every object of the preview"
offmenu preview list --apps "$A" | tee "$work/list.txt"
check "preview list shows the six previews, live" test "$(grep -c ': live, ' "$work/list.txt")" = 6
offmenu preview delete notes 1 --apps "$A" --json >"$work/delete.json" 2>"$work/delete.log" || { tail -30 "$work/delete.log"; exit 1; }
tail -6 "$work/delete.log"
check "the delete's steps: tombstone, published, namespace gone, image deleted, record deleted" test "$(json "$work/delete.json" '[d.result.steps.tombstone, d.result.steps.published, d.result.steps.namespaceGone, d.result.steps.image, d.result.steps.record].join(" ")')" = "true true true deleted deleted"
check "ACCEPTANCE 6a: no namespace notes-pv1" no_namespace notes-pv1
check "ACCEPTANCE 6b: no object labelled app.kubernetes.io/name: notes-pv1, no namespace annotated preview-of: notes" test -z "$(leftovers notes-pv1 notes)"
check "ACCEPTANCE 6c: no object under notes-pv1/ in the static bucket" none_under static notes-pv1/
check "ACCEPTANCE 6d: no notes-pv1 repository in the local registry" bash -c "! curl -s -m 10 'http://127.0.0.1:$REGISTRY_PORT/v2/_catalog' | grep -q '\"offmenu/notes-pv1\"'"
check "ACCEPTANCE 6e: no record previews/notes/1.json" none_under manifests previews/notes/1.json
check "no published object under offmenu/notes-pv1/" none_under manifests offmenu/notes-pv1/
objects manifests offmenu/notes/ >"$work/parent-final"
check "the parent's published files are still the same after the delete" cmp -s "$work/parent-before" "$work/parent-final"
check "the parent's row is still there after the delete" contains "$(visit alice notes /rows)" 'a row of the parent'
for n in 1 2 3 4 5; do
  offmenu preview delete site "$n" --apps "$A" >"$work/delete-site-$n.txt" 2>&1 || { tail -20 "$work/delete-site-$n.txt"; exit 1; }
  check "ACCEPTANCE 6f: site preview $n: every object of it is gone (namespace, labelled objects, static content, published files, record, image)" gone_everywhere site "$n" "site-pv$n"
done
check "no preview is left" test "$(offmenu preview list --apps "$A" | grep -c 'no previews')" = 1

step "A slot folder a publish leaves as it is keeps its app Kustomization"
# A fresh preview of site; then a bucket writer makes its slot folder one that slotDecision leaves as it is: its record is
# removed and its namespace file names another parent. The next publish must leave the folder's app Kustomization, so
# the index prunes nothing and the slot's objects stay. Then the original namespace file comes back, and the next publish
# prunes the slot as a publish does (its namespace names site and no record generates it).
rehearsal() { mise exec -- node platform/flux/test/rehearsal.ts "$@"; }
offmenu deploy site --dist examples/quickstart/site --preview 7 --apps "$A" | tail -1
slot="$(offmenu preview list site --apps "$A" --json | mise exec -- node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.result.previews.find((p)=>p.number===7).namespace)')"
echo "preview 7 runs in slot $slot"
slot_ready() { [[ "$(k -n flux-system get kustomization "offmenu-app-$slot" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)" == True ]] && k -n "$slot" get deploy "$slot" >/dev/null 2>&1; }
check "G1: preview 7's slot is applied by its own Kustomization offmenu-app-$slot" wait_for 240 slot_ready
slot_uid="$(k get namespace "$slot" -o jsonpath='{.metadata.uid}')"
deploy_uid="$(k -n "$slot" get deploy "$slot" -o jsonpath='{.metadata.uid}')"
rehearsal bucket-get "offmenu/$slot/namespace-$slot.yaml" "$work/slot-namespace.json"
mise exec -- node -e '
  const fs = require("node:fs");
  const o = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  o.metadata.annotations["offmenu.localhost/preview-of"] = "notes";
  fs.writeFileSync(process.argv[2], JSON.stringify(o, null, 2) + "\n");
' "$work/slot-namespace.json" "$work/slot-namespace-other.json"
rehearsal bucket-delete previews/site/7.json
rehearsal bucket-put "offmenu/$slot/namespace-$slot.yaml" "$work/slot-namespace-other.json"
offmenu publish --apps "$A" 2>&1 | tee "$work/publish-kept.txt" | grep -E "left as it is|flux/|asked" || true
check "G1: the publish leaves the slot folder as it is, and says its app Kustomization stays" grep -q "left as it is: slot folder $slot: its namespace names notes, not site: left as it is; its app Kustomization stays" "$work/publish-kept.txt"
check "G1: the publish neither removes nor changes flux/kustomization-$slot.yaml" bash -c "! grep -qE '^  [-~] flux/kustomization-$slot\.yaml\$' '$work/publish-kept.txt'"
sleep 75
check "G1: after 75 s offmenu-app-$slot still exists (the index pruned nothing)" k -n flux-system get kustomization "offmenu-app-$slot" -o name
check "G1: the slot's namespace and Deployment are the same objects (same uids)" test "$(k get namespace "$slot" -o jsonpath='{.metadata.uid}') $(k -n "$slot" get deploy "$slot" -o jsonpath='{.metadata.uid}')" = "$slot_uid $deploy_uid"
kept_in_bucket() { rehearsal bucket-list | grep -q "^offmenu/flux/kustomization-$slot.yaml " && rehearsal bucket-get offmenu/flux/kustomization.yaml "$work/list.json" >/dev/null && grep -q "\"kustomization-$slot.yaml\"" "$work/list.json"; }
check "G1: the bucket keeps flux/kustomization-$slot.yaml, and flux/kustomization.yaml names it" kept_in_bucket
rehearsal bucket-put "offmenu/$slot/namespace-$slot.yaml" "$work/slot-namespace.json"
offmenu publish --apps "$A" 2>&1 | tee "$work/publish-pruned.txt" | grep -E "previews removed|asked" || true
check "G1: with its namespace naming site again and no record, the publish prunes the slot folder" grep -q "previews removed (1): $slot" "$work/publish-pruned.txt"
slot_pruned() { ! k get namespace "$slot" >/dev/null 2>&1 && ! k -n flux-system get kustomization "offmenu-app-$slot" >/dev/null 2>&1; }
check "G1: then its Kustomization and namespace are gone" wait_for 240 slot_pruned

step "ACCEPTANCE 7: invariant 2 holds for apps/ (generate(m, c, r, s, a) equals generate(m, c, r, s, a, {}); golden files unchanged)"
check "ACCEPTANCE 7: invariant 2 for apps/ and every golden set" mise exec -- npx vitest run generator/previews.test.ts -t "invariant 2"

step "down: nothing is left"
offmenu down | tail -2
installed=0
unset OFFMENU_CONFIG
show_clean
check "nothing of the local profile is left" clean
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
# A new volume that a container still uses belongs to that container: every container of this installation is gone
# after down, so it is another project's (this machine runs others). Only a new volume that no container uses is ours.
leaked=""
for volume in $(comm -13 "$work/volumes-before" "$work/volumes-after"); do
  if [[ -z "$(docker ps -aq --filter "volume=$volume")" ]]; then leaked="$leaked $volume"; fi
done
echo "new volumes since the start: $(comm -13 "$work/volumes-before" "$work/volumes-after" | tr '\n' ' ')(end); not used by any container: ${leaked:-none}"
check "no new Docker volume that no container uses (none of this installation is left)" test -z "$leaked"
