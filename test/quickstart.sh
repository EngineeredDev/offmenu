#!/usr/bin/env bash
# The stranger's path as a test. It runs the commands of docs/quickstart.md, taken from the page's
# own code blocks (the blocks marked `<!-- run: name -->`), in the page's order, and then checks what the page
# promises. If the page's commands change, the script runs the changed commands; if they stop working, it fails.
#
#   test/quickstart.sh                                   ports 80 and 5001
#   PORT=18080 REGISTRY_PORT=15001 test/quickstart.sh    other laptop ports: the page's "port is taken" block, with these numbers
#   KEEP=1 test/quickstart.sh                            stop before `down`, installation kept (remove it with the page's `down`)
#
# It runs the real commands against the real local profile names (cluster offmenu-local, container
# offmenu-local-registry, folder ~/.local/state/offmenu-local), so it starts only when none of them exists, and
# removes what it made. Every request goes to 127.0.0.1:<port> with a Host header. The last line is "quickstart:
# passed" or "quickstart: FAILED" with the first failure.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/.." && pwd)"
cd "$repo_root"
PAGE="$repo_root/docs/quickstart.md"
LIMIT=300
work="$(mktemp -d)"
PORT="${PORT:-80}"
REGISTRY_PORT="${REGISTRY_PORT:-5001}"
SUFFIX=""
[[ "$PORT" == 80 ]] || SUFFIX=":$PORT"
source "$repo_root/cli/test/lib.sh"

installed=0
finish() {
  local code=$?
  if ((installed)) && [[ "${KEEP:-}" != 1 || $code -ne 0 ]]; then
    unset OFFMENU_CONFIG
    if [[ -e "$STATE/config.json" ]] && ((code != 0)); then
      OFFMENU_CONFIG="$STATE/config.json" offmenu down >/dev/null 2>&1 || true
    fi
  fi
  made_by_new
  rm -rf "$work"
  if ((code == 0)); then
    echo "quickstart: passed ($pass checks; up took ${up_seconds:-?} s)"
  elif ((code == 2)); then
    echo "quickstart: not started: $(cat "$work.refused" 2>/dev/null || echo 'a precondition failed')"
    rm -f "$work.refused"
  else
    echo "quickstart: FAILED: ${first_failure:-stopped in step '${current_step:-?}' (line ${BASH_LINENO[0]})}"
  fi
}
trap finish EXIT

current_step=""
first_failure=""
new_ran=0
made_by_new() { if ((new_ran)); then rm -rf "$repo_root/hello" "$repo_root/examples/quickstart/apps/hello.yaml"; fi; }
step() { current_step="$*"; printf '\n== %s\n' "$*"; }
check() {
  local what="$1"
  shift
  if "$@"; then
    pass=$((pass + 1))
    echo "PASS  $what"
  else
    echo "FAIL  $what"
    first_failure="$what (step: $current_step)"
    exit 1
  fi
}

block() { # block <name>: the first code block after <!-- run: name -->, without its indentation
  local text
  text="$(awk -v marker="<!-- run: $1 -->" '
    index($0, marker) { found = 1; next }
    found && !inside && /^ *```sh/ { inside = 1; next }
    found && inside && /^ *```/ { exit }
    found && inside { sub(/^  /, ""); print }
  ' "$PAGE")"
  [[ -n "$text" ]] || { echo "docs/quickstart.md has no block marked 'run: $1'" >&2; return 1; }
  printf '%s\n' "$text"
}
page_run() { # page_run <name>: runs the page's block in the repository folder, as the page says; the output is shown and kept in $work/out-<name>
  echo "--- docs/quickstart.md, block '$1':"
  block "$1" | sed 's/^/    $ /'
  eval "$(block "$1")" 2>&1 | tee "$work/out-$1"
  return "${PIPESTATUS[0]}"
}
page_here() { # page_here <name>: the same, in this shell (a block that exports a variable); the output is shown after it ran
  echo "--- docs/quickstart.md, block '$1':"
  block "$1" | sed 's/^/    $ /'
  eval "$(block "$1")" >"$work/out-$1" 2>&1
  cat "$work/out-$1"
}
curl_block() { # curl_block <name>: a curl block of the page with this run's port, and a scratch folder for the cookie files
  local text
  text="$(block "$1")"
  if [[ "$PORT" != 80 ]]; then
    text="$(sed -E "s#127\\.0\\.0\\.1/#127.0.0.1:$PORT/#g; s#(Host: [a-z.]*offmenu\\.localhost)'#\\1:$PORT'#g; s#(Origin: http://offmenu\\.localhost)'#\\1:$PORT'#g" <<<"$text")"
  fi
  sed "s#/tmp/offmenu-quickstart#$work/jars#g" <<<"$text"
}
page_curl() { # page_curl <name>: a curl block of the page, run in the repository folder
  local text
  text="$(curl_block "$1")"
  echo "--- docs/quickstart.md, block '$1' (cookie folder /tmp/offmenu-quickstart replaced by a scratch folder):"
  sed 's/^/    $ /' <<<"$text"
  eval "$text" 2>&1 | tee "$work/out-$1"
  return "${PIPESTATUS[0]}"
}

replicas() { k -n notes get deploy notes -o jsonpath='{.spec.replicas}'; }
has_replicas() { [[ "$(replicas)" == "$1" ]]; }
shows_zero() { k -n notes get deploy notes | grep -q ' 0/0 '; }
notes_answers() { [[ "$(status_of alice notes /rows)" == 200 ]]; }
wake_answers() { [[ "$(eval "$(curl_block wake)")" == 200 ]]; }
count_of() { grep -c -F -- "$2" "$1" || true; }

step "0. preconditions: nothing of the local profile exists"
show_clean
if ! clean; then
  echo "something named offmenu-local exists already; this test touches nothing it did not create. Remove it (offmenu down) first." >"$work.refused"
  cat "$work.refused" >&2
  exit 2
fi
for marker in install up export deploy curl-nobody curl-alice curl-bob curl-portal security status sleep wake unsleep new deploy-new curl-new down custom-ports; do
  check "the page has a block marked '$marker'" bash -c "grep -q -F -- '<!-- run: $marker -->' '$PAGE'"
done
check "the sample site page names no person, company, repository or installation" bash -c "! grep -i -q -e olivia -e twingate -e github.com '$repo_root/examples/quickstart/site/index.html'"
docker volume ls -q | LC_ALL=C sort >"$work/volumes-before"
echo "Docker $(docker version --format '{{.Server.Version}}'), $(docker info --format '{{.OperatingSystem}} {{.Architecture}}'); ports 127.0.0.1:$PORT and 127.0.0.1:$REGISTRY_PORT"

step "1. the page: install, then up (limit $LIMIT s)"
page_run install
installed=1
start=$(date +%s)
if [[ "$PORT" == 80 && "$REGISTRY_PORT" == 5001 ]]; then
  page_run up
else
  echo "--- docs/quickstart.md, block 'custom-ports', with ports $PORT and $REGISTRY_PORT:"
  custom="$(block custom-ports | sed "s/8080/$PORT/g; s/15001/$REGISTRY_PORT/g; s#my-local.json#$work/my-local.json#g")"
  sed 's/^/    $ /' <<<"$custom"
  eval "$custom" 2>&1 | tee "$work/out-up"
fi
up_seconds=$(($(date +%s) - start))
echo "up took $up_seconds s by the wall clock"
grep -E '^ ?[0-9]+  ' "$work/out-up" | sed -E 's/^( ?[0-9]+  [^:]+):.*  ([0-9.]+ s)$/  timing: \1  \2/'
check "up finished in $up_seconds s, under $LIMIT s" test "$up_seconds" -lt "$LIMIT"
check "up ended with its done line" grep -q '^up: done in ' "$work/out-up"
check "up printed the identity page and the portal addresses" bash -c "grep -q 'identity page: *http://offmenu.localhost$SUFFIX/.offmenu/identity' '$work/out-up' && grep -q 'portal: *http://portal.offmenu.localhost$SUFFIX/' '$work/out-up'"
check "up printed one line per step and no build log or publish plan" bash -c "! grep -q -E -e '--- publish' -e 'pushed: registry' -e '^#[0-9]+ ' '$work/out-up' && [[ \$(wc -l <'$work/out-up') -lt 30 ]]"

step "2. the page: export OFFMENU_CONFIG, then deploy the two samples"
page_here export
check "OFFMENU_CONFIG names the file up wrote" test "$OFFMENU_CONFIG" = "$STATE/config.json" -a -f "$OFFMENU_CONFIG"
page_run deploy
check "the static deploy printed its address" grep -q "^url: http://site.offmenu.localhost$SUFFIX/$" "$work/out-deploy"
check "the SQLite deploy printed its address" grep -q "^url: http://notes.offmenu.localhost$SUFFIX/$" "$work/out-deploy"
check "a laptop user's deploy output says nothing of Terraform or grants" bash -c "! grep -i -q -e terraform -e 'grant' '$work/out-deploy'"
check "both sample apps have a ready pod" test "$(k -n notes get deploy notes -o jsonpath='{.status.readyReplicas}')" = 1
# The apps came from the S3 bucket through Flux, not from the CLI. The CLI applies nothing of an app
# (it publishes to the bucket and asks Flux to reconcile); kustomize-controller, impersonating the applier, applied them.
flux_applied() { # flux_applied <namespace> <deployment>: kustomize-controller manages it, with Flux's own labels
  k -n "$1" get deploy "$2" --show-managed-fields -o json | mise exec -- node -e '
    const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const managers = d.metadata.managedFields.map((m) => m.manager);
    const labels = d.metadata.labels ?? {};
    process.exit(managers.includes("kustomize-controller") && !managers.some((m) => m === "offmenu" || m.startsWith("kubectl")) &&
      labels["kustomize.toolkit.fluxcd.io/name"] === "offmenu-app-" + process.argv[1] ? 0 : 1);' "$1"
}
bucket_source="$(k -n flux-system get bucket offmenu-manifests -o jsonpath='{.spec.provider} {.spec.bucketName} {.spec.endpoint} {.status.artifact.revision}')"
echo "Flux's Bucket source (provider, bucket, endpoint, artifact revision): $bucket_source"
check "Flux's Bucket source reads the manifests bucket from the local S3 server (provider generic)" \
  bash -c '[[ "$1" == "generic offmenu-manifests-offmenu-local storage.offmenu-storage.svc.cluster.local:4443 sha256:"* ]]' _ "$bucket_source"
# The local profile applies each app with its own Kustomization:
# the index offmenu-index applies the bucket's flux/, which holds one Kustomization offmenu-app-<app> per app.
applied() { k -n flux-system get kustomization "$1" -o jsonpath='{.status.lastAppliedRevision}'; }
k -n flux-system get kustomization
echo "Flux's index: $(k -n flux-system get kustomization offmenu-index -o jsonpath='{.status.lastAppliedRevision} {.status.conditions[?(@.type=="Ready")].message} {.spec.serviceAccountName}')"
check "Flux's index applied the Bucket's revision" test "$(applied offmenu-index)" = "${bucket_source##* }"
check "the index runs as its own ServiceAccount" test "$(k -n flux-system get kustomization offmenu-index -o jsonpath='{.spec.serviceAccountName}')" = offmenu-index
no_legacy() { ! k -n flux-system get kustomization offmenu-apps >/dev/null 2>&1; }
check "there is no single Kustomization offmenu-apps" no_legacy
index_children="$(k -n flux-system get kustomization -l kustomize.toolkit.fluxcd.io/name=offmenu-index -o jsonpath='{.items[*].metadata.name}')"
echo "app Kustomizations the index applied: $index_children"
check "the index applied one Kustomization per app folder: notes, portal and site" test "$index_children" = "offmenu-app-notes offmenu-app-portal offmenu-app-site"
for app in site notes portal; do
  check "$app's Kustomization applied the Bucket's revision, as the applier, from ./offmenu/$app only" \
    test "$(applied "offmenu-app-$app") $(k -n flux-system get kustomization "offmenu-app-$app" -o jsonpath='{.spec.serviceAccountName} {.spec.path}')" = "${bucket_source##* } offmenu-applier ./offmenu/$app"
  check "$app's Deployment was applied by its own Kustomization from the bucket, not by the CLI" flux_applied "$app" "$app"
done

step "3. the page: the identity page, then the curl visits"
page="$(curl -s -m 15 -H "Host: offmenu.localhost$SUFFIX" -w ' [%{http_code}]' "http://127.0.0.1:$PORT/.offmenu/identity")"
check "the identity page says no identity is chosen" contains "$page" 'No identity chosen'
check "the identity page answers 200" contains "$page" '[200]'
page_curl curl-nobody
check "no identity: the static app answers 401" grep -q '\[401\]' "$work/out-curl-nobody"
check "a forged X-User and no identity: 401" test "$(status_of none site / -H 'X-User: alice@example.com')" = 401
page_curl curl-alice
check "alice: the static app answers with its page" grep -q '<h1>offmenu sample site</h1>' "$work/out-curl-alice"
check "alice: notes took a row (201)" grep -q '\[201\]' "$work/out-curl-alice"
check "alice: notes returned the row (200)" bash -c "grep -q 'my first note' '$work/out-curl-alice'"
check "alice: three answers were 200" test "$(count_of "$work/out-curl-alice" '[200]')" = 3
check "alice: the app saw X-User: alice@example.com" grep -q '"user":"alice@example.com"' "$work/out-curl-alice"
page_curl curl-bob
cp "$work/jars/alice.jar" "$work/jars/bob.jar" "$work/"
check "bob: the static app 200, notes 403" test "$(tail -2 "$work/out-curl-bob" | tr '\n' ' ')" = "200 403 "
check "bob: notes answers a write with 403 too" test "$(status_of bob notes /rows -X POST -d x)" = 403

step "4. the page: the portal lists what each visitor may open"
list() { curl -s -m 15 -b "$work/$1.jar" -H "Host: portal.offmenu.localhost$SUFFIX" "http://127.0.0.1:$PORT/" | grep -o '<h2><a href="[^"]*"' | sed 's/.*href="//;s/"$//' | LC_ALL=C sort | tr '\n' ' '; }
alice_list="$(list alice)"
bob_list="$(list bob)"
echo "alice sees: $alice_list"
echo "bob sees:   $bob_list"
check "the portal lists notes, portal and site for alice" test "$alice_list" = "http://notes.offmenu.localhost$SUFFIX/ http://portal.offmenu.localhost$SUFFIX/ http://site.offmenu.localhost$SUFFIX/ "
check "the portal hides notes from bob" test "$bob_list" = "http://portal.offmenu.localhost$SUFFIX/ http://site.offmenu.localhost$SUFFIX/ "
portal_page="$(curl -s -m 15 -b "$work/alice.jar" -H "Host: portal.offmenu.localhost$SUFFIX" "http://127.0.0.1:$PORT/whoami")"
check "the portal's pages name no Twingate on a laptop" lacks "$portal_page" Twingate
check "the portal's pages name no https address on a laptop" lacks "$portal_page" https://

catalog_page="$(curl -s -m 15 -b "$work/alice.jar" -H "Host: portal.offmenu.localhost$SUFFIX" "http://127.0.0.1:$PORT/catalog")"
catalog_one="$(curl -s -m 15 -b "$work/alice.jar" -H "Host: portal.offmenu.localhost$SUFFIX" "http://127.0.0.1:$PORT/catalog/headers")"
catalog_signedout="$(curl -s -m 15 -o /dev/null -w '%{http_code}' -H "Host: portal.offmenu.localhost$SUFFIX" "http://127.0.0.1:$PORT/catalog")"
check "the portal's catalog lists the headers recipe for alice" contains "$catalog_page" '<a href="/catalog/headers">'
check "the portal's catalog shows the install command for alice" contains "$catalog_page" 'install headers --name headers --owner alice@example.com'
check "the portal's catalog page for headers shows the manifest text" contains "$catalog_one" '# offmenu install headers (recipe version 1)'
check "the portal's catalog page names no link to a manifest repository on a laptop" lacks "$catalog_one" '/new/'
check "the portal's catalog needs an identity: 401 without one" test "$catalog_signedout" = 401

page_curl curl-portal
check "the page's portal block: alice sees notes, portal and site" test "$(sed -n '/alice sees:/,/bob sees:/p' "$work/out-curl-portal" | grep -c "^http://\(notes\|portal\|site\).offmenu.localhost$SUFFIX/$")" = 3
check "the page's portal block: bob sees portal and site, not notes" test "$(sed -n '/bob sees:/,$p' "$work/out-curl-portal" | grep '^http' | tr '\n' ' ')" = "http://portal.offmenu.localhost$SUFFIX/ http://site.offmenu.localhost$SUFFIX/ "

step "4b. the page: the security pages show an owner their own apps, an admin every app, and anyone else nothing"
page_curl security
sec_list() { sed -n "/^$1 sees:/,/sees:\$/p" "$work/out-security" | grep '^/security/' | tr '\n' ' '; }
sec() { # sec <who> <path> [curl args...]: the portal's answer as <who>, "<body> [<status>]"
  local who="$1" path="$2"
  shift 2
  curl -s -m 15 -b "$work/jars/$who.jar" -H "Host: portal.offmenu.localhost$SUFFIX" -w ' [%{http_code}]' "$@" "http://127.0.0.1:$PORT$path"
}
check "the page's security block: alice (the owner) sees her three apps" test "$(sec_list alice)" = "/security/notes /security/portal /security/site "
check "the page's security block: bob (owns nothing) sees none" test "$(sec_list bob)" = ""
check "the page's security block: carol (in the admin group) sees all three" test "$(sec_list carol)" = "/security/notes /security/portal /security/site "
sec_alice="$(sec alice /security)"
sec_alice_one="$(sec alice /security/notes)"
check "alice's security page for notes names her as its owner" contains "$sec_alice_one" '<dt>Owner</dt><dd>alice@example.com</dd>'
check "it says a laptop has no access-log collector" contains "$sec_alice_one" 'A laptop installation runs no access-log collector'
check "it says a laptop has no reaper" contains "$sec_alice_one" 'A laptop installation runs no reaper'
check "the security list names no Twingate on a laptop" lacks "$sec_alice" Twingate
check "the security list names no https address on a laptop" lacks "$sec_alice" https://
check "the security page for notes names no Twingate and no https address" bash -c '[[ "$1" != *Twingate* && "$1" != *https://* ]]' _ "$sec_alice_one"
check "the security page shows the tier of notes, from the index the publisher wrote" contains "$sec_alice_one" '<dt>Data tier</dt><dd>0: internal, non-sensitive data'
check "the security page shows the outbound hosts of notes" contains "$sec_alice_one" '<dt>Outbound</dt><dd>any public HTTPS host'
check "the security page says reaper warnings are not available on a laptop" contains "$sec_alice_one" 'Reaper warnings</dt><dd>not available in this installation'
check "the security page says blocked DNS lookups are not available on a laptop" contains "$sec_alice_one" 'Blocked DNS lookups</dt><dd>not available in this installation'
check "the security page shows when notes was last deployed" contains "$sec_alice_one" '<dt>Last deploy</dt><dd><time datetime='
check "the security page says refused requests are not available here" contains "$sec_alice" 'Refused requests</dt><dd>not available in this installation'
check "an admin sees an app she does not own: carol, notes, 200" contains "$(sec carol /security/notes)" '[200]'
bob_notes="$(sec bob /security/notes)"
bob_nothing="$(sec bob /security/no-such-app)"
check "bob asking for alice's app notes: 404" contains "$bob_notes" '[404]'
check "bob asking for notes gets the very answer he gets for an app that does not exist" test "$bob_notes" = "$bob_nothing"
check "bob's answer does not name the app" lacks "$bob_notes" 'notes'
check "bob's answer does not name its owner" lacks "$bob_notes" 'alice@example.com'
forged_groups="$(printf '["offmenu-admins"]' | base64)"
bob_forged="$(sec bob /security -H "X-User-Groups: $forged_groups" -H 'X-User: alice@example.com')"
check "bob sending his own X-User-Groups (admin) and X-User (alice) gains nothing: he still owns no app" contains "$bob_forged" 'You own no app'
check "bob's forged headers list no app" lacks "$bob_forged" '/security/'
check "bob's forged header on a direct address: still 404" contains "$(sec bob /security/notes -H "X-User-Groups: $forged_groups")" '[404]'
check "the security page needs an identity: 401 without one" test "$(curl -s -m 15 -o /dev/null -w '%{http_code}' -H "Host: portal.offmenu.localhost$SUFFIX" "http://127.0.0.1:$PORT/security")" = 401
check "the security page is read-only: POST answers 405" test "$(sec alice /security -X POST -d x=1 | sed -nE 's/.*\[([0-9]{3})\]$/\1/p')" = 405

step "5. the page: status and log"
page_run status
check "status: notes is in sync, with its address and a current backup" bash -c "grep -q 'in sync' '$work/out-status' && grep -q 'url:       http://notes.offmenu.localhost$SUFFIX/' '$work/out-status' && grep -q 'backup current' '$work/out-status'"
check "status: notes's last sync by its own Kustomization, Ready" grep -q '^  flux:      offmenu-app-notes Ready, applied sha256:' "$work/out-status"
check "log: notes has one record, and the text names no Cloud Storage" bash -c "grep -q '(1 record)' '$work/out-status' && ! grep -q 'Cloud Storage' '$work/out-status'"

step "6. the page: sleep and wake"
page_run sleep
check "the Deployment reaches 0/0 ready" wait_for 90 shows_zero
check "the Deployment has 0 replicas" has_replicas 0
check "bob (not allowed): 403" test "$(status_of bob notes /rows)" = 403
sleep 12
check "after 12 s the app is still asleep: bob did not wake it" has_replicas 0
echo "--- docs/quickstart.md, block 'wake':"
curl_block wake | sed 's/^/    $ /'
first="$(eval "$(curl_block wake)")"
woke_at=$(date +%s)
echo "alice's first visit: $first"
check "alice's first visit answers 503 (the waking page)" test "$first" = 503
check "alice's visit wakes it: 200 within 120 s" wait_for 120 wake_answers
echo "the app answered 200 $(($(date +%s) - woke_at)) s after the first visit"
check "the row is still there after the wake" contains "$(visit alice notes /rows)" 'my first note'
page_run unsleep
sleep 15
check "after the record is removed and published, the Deployment keeps one replica" has_replicas 1

step "6b. the page: new, then the command it printed, then the visits"
check "no folder hello and no hello.yaml exist before the page's new" bash -c "! test -e '$repo_root/hello' && ! test -e '$repo_root/examples/quickstart/apps/hello.yaml'"
new_ran=1
page_run new
check "new made the app folder, with the code and README and no manifest" bash -c "test -f '$repo_root/hello/server.py' && test -f '$repo_root/hello/Dockerfile' && test -f '$repo_root/hello/README.md' && ! test -e '$repo_root/hello/manifest.yaml'"
check "new wrote the manifest to the manifest folder" test -f "$repo_root/examples/quickstart/apps/hello.yaml"
check "new printed the command the page's next block runs" test "$(grep -E '^  mise exec -- ' "$work/out-new" | sed 's/^  //')" = "$(block deploy-new)"
check "new printed the address" grep -q "^then open http://hello.offmenu.localhost$SUFFIX/\$" "$work/out-new"
start=$(date +%s)
page_run deploy-new
echo "deploy of hello took $(($(date +%s) - start)) s"
check "the deploy printed the address" grep -q "^url: http://hello.offmenu.localhost$SUFFIX/\$" "$work/out-deploy-new"
check "the deploy's contract checks and smoke test passed" bash -c "grep -q '^contract: .*no secret-looking files\$' '$work/out-deploy-new' && grep -q '^smoke test passed' '$work/out-deploy-new'"
check "alice's first visit to hello answers 200" wait_for 60 bash -c "[[ \"\$(curl -s -o /dev/null -w '%{http_code}' -b '$work/jars/alice.jar' -H 'Host: hello.offmenu.localhost$SUFFIX' http://127.0.0.1:$PORT/)\" == 200 ]]"
page_curl curl-new
check "hello knew alice: her page names her" grep -q 'Hello, <strong>alice@example.com</strong>' "$work/out-curl-new"
check "bob is refused: 403" test "$(tail -1 "$work/out-curl-new")" = 403
check "no identity: 401" test "$(status_of none hello /)" = 401
made_by_new
check "the example app is removed from the clone" bash -c "test -z \"\$(git -C '$repo_root' status --short -- hello examples/quickstart/apps/hello.yaml)\""

if [[ "${KEEP:-}" == 1 ]]; then
  echo "KEEP=1: the installation is kept; remove it with: mise exec -- node cli/offmenu.ts down"
  exit 0
fi

step "7. the page: down; nothing of ours remains"
tags="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).images.join(" "))' "$STATE/up.json")"
page_run down
installed=0
unset OFFMENU_CONFIG
show_clean
check "no cluster, container or state folder is left" clean
for tag in $tags; do check "image tag $tag removed" bash -c "! docker image inspect '$tag' >/dev/null 2>&1"; done
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
check "no new Docker volume" test -z "$(comm -13 "$work/volumes-before" "$work/volumes-after")"
check "no image tag of this installation is left" bash -c "[[ -z \"\$(docker images --format '{{.Repository}}' | grep -E '^127\\.0\\.0\\.1:$REGISTRY_PORT/' || true)\" ]]"
check "the cluster is gone from kind's list" bash -c "! mise exec -- kind get clusters 2>/dev/null | grep -q '^$CLUSTER\$'"
