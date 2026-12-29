#!/usr/bin/env bash
# The Miniflux recipe end to end, on a fresh `offmenu up`, on this machine's Docker.
# Like cli/test/local-install.sh it runs the real
# commands against the real local profile names (cluster offmenu-local, container offmenu-local-registry, folder
# ~/.local/state/offmenu-local), so it starts only when none of them exists, and leaves none behind.
#
#   timeout 1500 cli/test/local-recipe-miniflux.sh                     ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 cli/test/local-recipe-miniflux.sh   other laptop ports, through a copy of the template
#
# up; `offmenu install miniflux --name miniflux --user alice@example.com --user bob@example.com` in one command; alice lands signed in under her
# own name with no login page (the page she is sent to, the page that names her, and Miniflux's API asked who she is with
# a key she made); bob gets a separate account (alice's is unchanged); a category of alice's survives `kubectl delete pod`,
# with her key and her session; a request with a hand-set X-User and no token is 401, and with bob's sign-in a forged
# X-User of alice's still gives bob; the password login and basic authentication are refused; two people in one
# browser profile (the limit README.md names) behave as it says; down and the clean-state checks.
# A stop from outside (TERM, INT, the timeout) is a failure: the installation is taken down.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$repo_root"
LIMIT=300
work="$(mktemp -d)"
APP=miniflux
UPSTREAM=docker.io/miniflux/miniflux@sha256:80e9be0525e4aa9f73af94eeead7aa95bbbde719539ca0622ff9c344c6c7e4bf
TAG=r1-80e9be0525e4
MANIFEST="examples/quickstart/apps/$APP.yaml"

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
wrote=0
upstream_before=0
finish() {
  local code=$?
  if ((wrote)); then rm -f "$repo_root/$MANIFEST"; fi
  if ((installed)) && [[ -e "$STATE/config.json" ]]; then
    echo "--- taking the installation down after a failure or a stop"
    OFFMENU_CONFIG="$STATE/config.json" timeout 300 mise exec -- node cli/offmenu.ts down >/dev/null 2>&1 || true
  fi
  if ((!upstream_before)); then docker image rm "$UPSTREAM" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
  if ((code == 0)); then echo "local-recipe-miniflux: passed ($pass checks)"; else echo "local-recipe-miniflux: FAILED or not started (exit $code)"; fi
}
trap finish EXIT
trap 'exit 143' TERM INT

# In a real installation Envoy says every visit was https and Miniflux believes it, so it sets its session cookie
# Secure. On the laptop it does not (step 8c prints the cookie as observed). A jar is read with the flag off anyway, so
# the script does not depend on that. The jar is a scratch file of this run.
unsecure() { # unsecure <jar>
  awk 'BEGIN { FS = OFS = "\t" } /^#/ && !/^#HttpOnly_/ { print; next } NF >= 7 { $4 = "FALSE" } { print }' "$1" >"$1.tmp" && mv "$1.tmp" "$1"
}
# A request as <who> with two cookie jars in one: the stand-in's identity cookie and Miniflux's own cookies. The jar
# mf-<who>.jar starts as a copy of <who>.jar (`mfjar <who>`), or of another identity's (`mfjar <name> <identity>`).
mfjar() { cp "$work/${2:-$1}.jar" "$work/mf-$1.jar"; }
mfcurl() { # mfcurl <jar name> <path> [curl args...]: prints the body and " [<status> <final path>]"
  local name="$1" path="$2" rc=0
  shift 2
  curl -s -m 20 -b "$work/mf-$name.jar" -c "$work/mf-$name.jar" -H "Host: $APP.offmenu.localhost$SUFFIX" \
    -w ' [%{http_code} %{url_effective}]' "$@" "http://127.0.0.1:$PORT$path" || rc=$?
  unsecure "$work/mf-$name.jar"
  return $rc
}
status_of_page() { sed -nE 's/.* \[([0-9]{3}) [^]]*\]$/\1/p' <<<"$1" | tail -1; }
final_path() { sed -nE 's/.* \[[0-9]{3} http:\/\/127\.0\.0\.1(:[0-9]+)?(\/[^]]*)\]$/\2/p' <<<"$1" | tail -1; }
csrf_of() { grep -o 'name="csrf" value="[^"]*"' <<<"$1" | head -1 | sed 's/.*value="//; s/"$//'; }
# The name the page "API keys" gives the signed-in user: "Username = <strong>NAME</strong>".
who_page() { # who_page <jar name> [curl args...]
  local name="$1"
  shift
  { mfcurl "$name" /keys "$@" || true; } | grep -o 'Username = <strong>[^<]*</strong>' | head -1 | sed 's/.*<strong>//; s/<\/strong>$//' || true
}
make_key() { # make_key <jar name>: a new API key's token, from the page that shows it once (never printed)
  local page csrf
  page="$(mfcurl "$1" /keys/create)"
  csrf="$(csrf_of "$page")"
  [[ -n "$csrf" ]] || return 1
  page="$(mfcurl "$1" /keys/save --data-urlencode "csrf=$csrf" --data-urlencode "description=e2e")"
  grep -o '<code>[^<]*</code>' <<<"$page" | head -1 | sed 's/<code>//; s/<\/code>$//'
}
api() { # api <identity> <token> <path> [curl args...]: Miniflux's API through the gateway with the identity's sign-in
  local who="$1" token="$2" path="$3"
  shift 3
  visit "$who" "$APP" "$path" -H "X-Auth-Token: $token" "$@"
}
jget() { # jget <"body [status]"> <dotted path>
  mise exec -- node -e '
    const d = JSON.parse(process.argv[1].replace(/ \[\d{3}\]$/, ""));
    console.log(process.argv[2].split(".").reduce((o, k) => (o == null ? o : o[k]), d));
  ' "$1" "$2"
}
kt() { timeout 60 mise exec -- kubectl --kubeconfig "$KCFG" --context "$CTX" "$@"; }
app_log() { kt -n "$APP" logs "deploy/$APP" -c web --tail 400 2>&1 || true; }
pod_name() { kt -n "$APP" get pods -l "app.kubernetes.io/name=$APP" -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true; }
ready_and_answering() { # the deployment is ready and Miniflux's health page answers through the gateway
  [[ "$(kt -n "$APP" get deploy "$APP" -o jsonpath='{.status.readyReplicas}' 2>/dev/null)" == 1 ]] &&
    [[ "$(status_of alice "$APP" /healthcheck)" == 200 ]]
}

step "0. preconditions: nothing of the local profile exists, no manifest named $APP"
show_clean
if ! clean; then
  echo "something named offmenu-local exists already; this test touches nothing it did not create. Remove it (offmenu down) first." >&2
  exit 2
fi
if [[ -e "$MANIFEST" ]]; then
  echo "$MANIFEST exists; this test writes it. Remove it first." >&2
  exit 2
fi
docker image inspect "$UPSTREAM" >/dev/null 2>&1 && upstream_before=1
docker volume ls -q | LC_ALL=C sort >"$work/volumes-before"
echo "Docker $(docker version --format '{{.Server.Version}}'), $(docker info --format '{{.OperatingSystem}} {{.Architecture}}'); upstream image cached before: $upstream_before"

step "1. up from clean"
installed=1
start=$(date +%s)
timeout 900 mise exec -- node cli/offmenu.ts up --config "$TEMPLATE" | tee "$work/up.txt"
echo "up took $(($(date +%s) - start)) s"
total="$(sed -n 's/^up: done in \([0-9.]*\) s$/\1/p' "$work/up.txt")"
check "up finished, total $total s, under $LIMIT s" awk -v t="$total" -v l="$LIMIT" 'BEGIN { exit !(t != "" && t < l) }'
export OFFMENU_CONFIG="$STATE/config.json"

step "2. one command: offmenu install $APP --name $APP --user alice@example.com --user bob@example.com"
arch="$(docker info --format '{{.Architecture}}' | sed 's/aarch64/arm64/;s/x86_64/amd64/')"
wrote=1
start=$(date +%s)
timeout 900 mise exec -- node cli/offmenu.ts install "$APP" --name "$APP" --user alice@example.com --user bob@example.com | tee "$work/install-1.txt"
echo "install took $(($(date +%s) - start)) s"
check "it wrote the manifest into the quickstart's manifest folder" grep -q "^wrote $MANIFEST\$" "$work/install-1.txt"
check "the manifest's first line names the recipe, its version and the command" \
  test "$(head -1 "$MANIFEST")" = "# offmenu install $APP (recipe version 1): offmenu install $APP --name $APP --owner alice@example.com --user alice@example.com --user bob@example.com"
check "the image was pulled by its digest, for the node's platform (linux/$arch)" grep -q "^pull: $UPSTREAM for linux/$arch " "$work/install-1.txt"
check "the image contract ran on it" grep -q "^contract: linux/$arch, " "$work/install-1.txt"
check "it was pushed to the local registry as $TAG, by digest" bash -c "grep -q 'pushed: registry.offmenu.localhost/offmenu/$APP@sha256:' '$work/install-1.txt' && grep -q 'image tag $TAG' '$work/install-1.txt'"
check "it rolled out" grep -q "^rolled out in" "$work/install-1.txt"
check "it printed the app's address" grep -q "^url: http://$APP.offmenu.localhost$SUFFIX/\$" "$work/install-1.txt"
pod_range="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).cluster.podRange)' "$STATE/config.json")"
check "the manifest has Postgres beside the app, tier 0, and the trust range filled in ($pod_range, no token left)" \
  bash -c "grep -q '^tier: 0' '$MANIFEST' && grep -q '^  postgres: 18' '$MANIFEST' && grep -q \"TRUSTED_REVERSE_PROXY_NETWORKS: '$pod_range'\" '$MANIFEST' && ! grep -q '{{' '$MANIFEST'"
check "no image tag of the install is left on this laptop" bash -c "! docker images --format '{{.Repository}}' | grep -q '^127.0.0.1:$REGISTRY_PORT/offmenu/$APP\$'"

step "3. alice lands signed in under her own name, with no login page"
login alice@example.com team-a alice
login bob@example.com team-b bob
check "the app answers through the gateway for alice (its health page, 200), within 120 s" wait_for 120 ready_and_answering
mfjar alice
page="$(mfcurl alice / -L || true)"
echo "alice's first page: status $(status_of_page "$page"), ended at $(final_path "$page")"
check "alice: the first request to / ends in 200" test "$(status_of_page "$page")" = 200
check "alice: she was sent on to her home page (/unread), not left on /" test "$(final_path "$page")" = /unread
check "alice: the page is not the sign-in page (no 'Sign In' title)" lacks "$page" "<title>Sign In"
check "alice: the page has no password field" lacks "$page" 'type="password"'
check "alice: Miniflux's own page names her: Username = alice@example.com" test "$(who_page alice)" = alice@example.com
akey="$(make_key alice || true)"
check "alice: she made an API key (its token is not printed)" test -n "$akey"
me_a="$(api alice "$akey" /v1/me || true)"
echo "alice's /v1/me: $(sed -E 's/"(last_login_at|entries_per_page|keyboard_shortcuts|stylesheet|custom_js|external_font_hosts|[a-z_]*rules)":("[^"]*"|[^,}]*),?//g' <<<"$me_a" | cut -c1-200)"
check "alice: /v1/me through the gateway says username alice@example.com" test "$(jget "$me_a" username)" = alice@example.com
check "alice: she is not an admin (an account made by the proxy never is)" test "$(jget "$me_a" is_admin)" = false
alice_id="$(jget "$me_a" id)"
check "alice: she has a user id" test -n "$alice_id" -a "$alice_id" != undefined
log="$(app_log)"
check "the log shows the proxy sign-in of alice, from an address Miniflux trusts" bash -c "grep -q 'User authenticated successfully' <<<\"\$1\" && grep -q 'username=alice@example.com' <<<\"\$1\"" _ "$log"
check "no request was refused for coming from an untrusted proxy" bash -c "! grep -q 'untrusted proxy' <<<\"\$1\"" _ "$log"

step "4. bob gets a separate account"
mfjar bob
bpage="$(mfcurl bob / -L || true)"
check "bob: the first request to / ends in 200" test "$(status_of_page "$bpage")" = 200
check "bob: he was sent on to /unread, and the page is not the sign-in page" bash -c '[[ "$1" == /unread && "$2" != *"<title>Sign In"* ]]' _ "$(final_path "$bpage")" "$bpage"
check "bob: Miniflux's own page names him: Username = bob@example.com" test "$(who_page bob)" = bob@example.com
bkey="$(make_key bob || true)"
me_b="$(api bob "$bkey" /v1/me || true)"
check "bob: /v1/me says username bob@example.com" test "$(jget "$me_b" username)" = bob@example.com
bob_id="$(jget "$me_b" id)"
check "bob: his id ($bob_id) is not alice's ($alice_id)" test -n "$bob_id" -a "$bob_id" != "$alice_id"
me_a2="$(api alice "$akey" /v1/me || true)"
check "alice: still alice@example.com, same id, after bob signed in" test "$(jget "$me_a2" username)/$(jget "$me_a2" id)" = "alice@example.com/$alice_id"
check "alice's key does not open bob's account: the answers differ" test "$(jget "$me_a2" username)" != "$(jget "$me_b" username)"

step "5. data survives a restart (kubectl delete pod, never rollout restart)"
made="$(api alice "$akey" /v1/categories -X POST -H 'Content-Type: application/json' -d '{"title":"alice-reading"}' || true)"
echo "alice made a category: $(cut -c1-120 <<<"$made")"
check "alice made the category (201)" contains "$made" "[201]"
cat_id="$(jget "$made" id)"
check "  ... with an id" test -n "$cat_id" -a "$cat_id" != undefined
cats_b="$(api bob "$bkey" /v1/categories || true)"
check "bob does not see alice's category" lacks "$cats_b" "alice-reading"
before_pod="$(pod_name)"
echo "pod before: $before_pod"
check "there is one pod" test -n "$before_pod"
timeout 120 mise exec -- kubectl --kubeconfig "$KCFG" --context "$CTX" -n "$APP" delete pod "$before_pod" --wait=true --timeout=100s
after_pod=""
new_pod_ready() { after_pod="$(pod_name)"; [[ -n "$after_pod" && "$after_pod" != "$before_pod" ]] && ready_and_answering; }
check "a new pod is ready and answers, within 240 s" wait_for 240 new_pod_ready
echo "pod after: $(pod_name) (before: $before_pod)"
check "the pod is a new one" test "$(pod_name)" != "$before_pod"
cats_a="$(api alice "$akey" /v1/categories || true)"
check "after the restart: alice's category is still there" contains "$cats_a" "alice-reading"
check "after the restart: alice's API key still works (her account is in the database)" test "$(jget "$(api alice "$akey" /v1/me)" username)" = alice@example.com
check "after the restart: bob's account and key are still there" test "$(jget "$(api bob "$bkey" /v1/me)" username)" = bob@example.com
check "after the restart: alice's web session still works (200 on /unread, no redirect)" test "$(status_of_page "$(mfcurl alice /unread)")" = 200
check "after the restart: it is still alice on the page that names her" test "$(who_page alice)" = alice@example.com
check "the pod's web container has not restarted (Postgres was ready before it started)" test "$(kt -n "$APP" get pods -l "app.kubernetes.io/name=$APP" -o jsonpath='{.items[0].status.containerStatuses[?(@.name=="web")].restartCount}')" = 0

step "6. a forged identity header is refused"
check "a hand-set X-User: admin and no token: 401 from the gateway" test "$(status_of none "$APP" / -H 'X-User: admin')" = 401
check "  ... also on the API: 401" test "$(status_of none "$APP" /v1/me -H 'X-User: admin')" = 401
mfjar forged bob
fpage="$(mfcurl forged / -L -H 'X-User: alice@example.com' || true)"
echo "bob's sign-in with a forged X-User of alice's: status $(status_of_page "$fpage"), ended at $(final_path "$fpage")"
check "bob's sign-in and a forged X-User: alice@example.com: 200" test "$(status_of_page "$fpage")" = 200
check "  ... and on /unread" test "$(final_path "$fpage")" = /unread
check "  ... Miniflux still says bob (the forged name is removed before the app)" test "$(who_page forged -H 'X-User: alice@example.com')" = bob@example.com
check "  ... and the answer for bob's key is bob's" test "$(jget "$(api bob "$bkey" /v1/me -H 'X-User: alice@example.com')" username)" = bob@example.com

step "7. Miniflux's own login is off"
basic="$(visit alice "$APP" /v1/me -u 'alice@example.com:not-a-password' || true)"
check "basic authentication to the API is refused (401)" contains "$basic" "[401]"
check "  ... the log says local auth is disabled" bash -c "grep -q 'local auth is disabled' <<<\"\$1\"" _ "$(app_log)"
check "the pod's settings turn the password login off (DISABLE_LOCAL_AUTH=1)" test "$(kt -n "$APP" get deploy "$APP" -o 'jsonpath={.spec.template.spec.containers[?(@.name=="web")].env[?(@.name=="DISABLE_LOCAL_AUTH")].value}')" = 1

step "8. two people in one browser profile: the limit README.md names"
sess="$(grep -o 'MinifluxSessionID[[:space:]]*[^[:space:]]*' "$work/mf-alice.jar" | awk '{print $2}' | head -1 || true)"
check "alice's Miniflux session cookie is in her jar" test -n "$sess"
swapped="$({ visit bob "$APP" /keys -b "MinifluxSessionID=$sess" || true; } | grep -o 'Username = <strong>[^<]*</strong>' | sed 's/.*<strong>//; s/<\/strong>$//' | head -1 || true)"
echo "bob's gateway sign-in with alice's Miniflux cookie: Miniflux shows: ${swapped:-nobody}"
check "bob's sign-in plus alice's cookie shows alice (Miniflux keeps its own session; README, Sign-in)" test "$swapped" = alice@example.com

step "8b. the same cookie jar: alice signs in, then the jar's identity becomes bob's"
cp "$work/mf-alice.jar" "$work/mf-shared.jar"
curl -s -o /dev/null -m 15 -b "$work/mf-shared.jar" -c "$work/mf-shared.jar" -H "Host: offmenu.localhost$SUFFIX" -H "Origin: http://offmenu.localhost$SUFFIX" \
  -d "user=bob@example.com" -d "groups=team-b" "http://127.0.0.1:$PORT/.offmenu/identity" || true
unsecure "$work/mf-shared.jar"
check "the jar now holds bob's sign-in too (the stand-in's cookie was replaced; the gateway answers 200 for it)" test "$(status_of_page "$(mfcurl shared /healthcheck || true)")" = 200
shared="$(who_page shared)"
echo "same jar, identity changed from alice to bob: Miniflux answers as: ${shared:-nobody}"
check "the same jar after the identity changed: the account that answers is alice's (the session cookie decides)" test "$shared" = alice@example.com
sharedpage="$(mfcurl shared / -L || true)"
check "  ... and GET / sends it to /unread as before" test "$(final_path "$sharedpage")" = /unread

step "8c. Miniflux's session cookie, as observed on a new sign-in"
mfjar cookie bob
rm -f "$work/hdr.txt"
mfcurl cookie / -L -D "$work/hdr.txt" -o /dev/null >/dev/null || true
setc="$(tr -d '\r' <"$work/hdr.txt" | grep -i '^set-cookie: MinifluxSessionID=' | head -1 | sed -E 's/(MinifluxSessionID=)[^;]*/\1<value>/I; s/(Expires=)[^;]*/\1<date>/I')"
echo "Set-Cookie: ${setc#*: }"
check "Miniflux sets a session cookie named MinifluxSessionID on the sign-in" test -n "$setc"
check "  ... host only: no Domain attribute" bash -c '! grep -qi "domain=" <<<"$1"' _ "$setc"
check "  ... Path=/" bash -c 'grep -qi "path=/\(;\|$\)" <<<"$1"' _ "$setc"
check "  ... HttpOnly" bash -c 'grep -qi "httponly" <<<"$1"' _ "$setc"
check "  ... SameSite=Lax" bash -c 'grep -qi "samesite=lax" <<<"$1"' _ "$setc"
echo "Secure attribute present: $(grep -qi 'secure' <<<"$setc" && echo yes || echo no)"

step "9. status and log name the recipe"
timeout 120 mise exec -- node cli/offmenu.ts status "$APP" | tee "$work/status.txt"
timeout 120 mise exec -- node cli/offmenu.ts log "$APP" | tee "$work/log.txt"
check "status: in sync" grep -q "state:     in sync" "$work/status.txt"
check "status: recipe $APP version 1 and the upstream image" bash -c "grep -q 'recipe $APP version 1, tag $TAG' '$work/status.txt' && grep -q 'upstream $UPSTREAM (linux/$arch)' '$work/status.txt'"

step "10. down; nothing of ours remains"
tags="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).images.join(" "))' "$STATE/up.json")"
timeout 300 mise exec -- node cli/offmenu.ts down
installed=0
unset OFFMENU_CONFIG
rm -f "$MANIFEST"
wrote=0
show_clean
check "no cluster, container or state folder is left" clean
for tag in $tags; do check "image tag $tag removed" bash -c "! docker image inspect '$tag' >/dev/null 2>&1"; done
check "no image tag of this installation is left on this laptop" bash -c "[[ -z \"\$(docker images --format '{{.Repository}}' | grep -E '^127\\.0\\.0\\.1:$REGISTRY_PORT/' || true)\" ]]"
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
# A new volume that a container still uses belongs to that container: every container of this installation is gone
# after down, so it is another project's (this machine runs others). Only a new volume that no container uses is ours.
leaked=""
for volume in $(comm -13 "$work/volumes-before" "$work/volumes-after"); do
  if [[ -z "$(docker ps -aq --filter "volume=$volume")" ]]; then leaked="$leaked $volume"; fi
done
echo "new volumes since the start: $(comm -13 "$work/volumes-before" "$work/volumes-after" | tr '\n' ' ')(end); not used by any container: ${leaked:-none}"
check "no new Docker volume that no container uses (none of this installation is left)" test -z "$leaked"
check "the manifest of this run is removed from examples/quickstart/apps" test -z "$(git status --short -- examples/quickstart/apps)"
