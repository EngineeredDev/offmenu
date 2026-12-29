#!/usr/bin/env bash
# The Grafana recipe end to end, on a fresh `offmenu up`, on this machine's Docker.
# Like cli/test/local-install.sh it runs the
# real commands against the real local profile names (cluster offmenu-local, container offmenu-local-registry, folder
# ~/.local/state/offmenu-local), so it starts only when none of them exists, and leaves none behind.
#
#   timeout 1500 cli/test/local-recipe-grafana.sh                     ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 cli/test/local-recipe-grafana.sh   other laptop ports, through a copy of the template
#
# up; `offmenu install grafana --name grafana --user alice@example.com --user bob@example.com` in one command; alice (the owner) lands signed in
# under her own name with no login page; bob gets a separate account; a folder alice makes survives `kubectl delete
# pod`; a forged X-User is refused (no token: 401; with bob's token: still bob); Grafana's own login and basic auth are
# refused; a second identity in the same browser is served as that identity; down and the clean-state checks.
# Every wait is bounded. A stop from outside (TERM, INT, the timeout) is a failure: the installation is taken down.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$repo_root"
LIMIT=300
work="$(mktemp -d)"
APP=grafana
UPSTREAM=docker.io/grafana/grafana@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101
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
  if ((code == 0)); then echo "local-recipe-grafana: passed ($pass checks)"; else echo "local-recipe-grafana: FAILED or not started (exit $code)"; fi
}
trap finish EXIT
trap 'exit 143' TERM INT

mcp_folders() { ls -d "${TMPDIR:-/tmp}"/offmenu-mcp-* 2>/dev/null | LC_ALL=C sort || true; }
# The JSON text on standard input, one property by a path of keys (as "orgs.0.role"); prints it, or nothing.
jget() { mise exec -- node -e '
  let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
    try { let v = JSON.parse(s); for (const k of process.argv[1].split(".")) v = v?.[k]; if (v !== undefined && v !== null) console.log(typeof v === "object" ? JSON.stringify(v) : String(v)); } catch { /* not JSON */ }
  });' "$1"; }
eq() { [[ "$1" == "$2" ]]; }
ne() { [[ -n "$1" && "$1" != "$2" ]]; }
body_of() { sed -E 's/ \[[0-9]{3}\]$//'; }
# A Grafana API call through the gateway as <who>: prints the body, then " [<status>]".
api() { visit "$1" "$APP" "$2" -H 'Accept: application/json' "${@:3}"; }
# The pod's name and a check that a pod other than <old> is ready.
pod_name() { k -n "$APP" get pods -o jsonpath='{.items[0].metadata.name}' 2>/dev/null; }
new_pod_ready() { # new_pod_ready <old pod name>
  local now
  now="$(pod_name)"
  [[ -n "$now" && "$now" != "$1" ]] && k -n "$APP" wait --for=condition=Ready "pod/$now" --timeout=2s
}
no_grafana_cookie() { # no_grafana_cookie <cookie file>: the file has no Grafana cookie
  ! grep -qi 'grafana_session' "$1" 2>/dev/null
}
health_ok() { contains "$(api alice /api/health)" '"database": "ok"' || contains "$(api alice /api/health)" '"database":"ok"'; }
# A request from inside the Grafana container, straight to Grafana on its own loopback: no Envoy in between.
inside() { k -n "$APP" exec "deploy/$APP" -c web -- wget -q -S -O - -T 10 "$@" 2>&1 || true; }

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
mcp_folders >"$work/mcp-before"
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
check "the image was pulled by its digest, for the node's platform (linux/$arch)" grep -q "^pull: $UPSTREAM for linux/$arch " "$work/install-1.txt"
check "the image contract ran on it (the recipe's size limit applies)" grep -q "^contract: linux/$arch, " "$work/install-1.txt"
check "it rolled out" grep -q "^rolled out in" "$work/install-1.txt"
check "it printed the app's address" grep -q "^url: http://$APP.offmenu.localhost$SUFFIX/\$" "$work/install-1.txt"
check "the manifest has the owner alice and the user bob, and no secret" bash -c "grep -q 'alice@example.com' '$MANIFEST' && grep -q 'bob@example.com' '$MANIFEST' && ! grep -q '^secrets' '$MANIFEST'"

step "3. Grafana answers: wait for its database, as alice"
login alice@example.com team-a alice
login bob@example.com team-b bob
check "alice: /api/health is 200 and the database is ok (waited up to 180 s)" wait_for 180 health_ok
echo "health: $(api alice /api/health)"

step "4. alice lands signed in under her own name, with no login page"
me="$(api alice /api/user | body_of)"
echo "alice's /api/user: $me"
alice_id="$(jget id <<<"$me")"
check "alice: /api/user is 200" contains "$(api alice /api/user)" "[200]"
check "alice: the login is alice@example.com" test "$(jget login <<<"$me")" = alice@example.com
check "alice: the email is alice@example.com" test "$(jget email <<<"$me")" = alice@example.com
check "alice: she is Grafana's administrator (the owner)" test "$(jget isGrafanaAdmin <<<"$me")" = true
cp "$work/alice.jar" "$work/alice-browser.jar"
curl -s -m 15 -o /dev/null -b "$work/alice-browser.jar" -c "$work/alice-browser.jar" -H "Host: $APP.offmenu.localhost$SUFFIX" -H 'Accept: application/json' "http://127.0.0.1:$PORT/api/user"
check "alice: no Grafana session is made: a browser's cookie file holds no Grafana cookie after the visit" no_grafana_cookie "$work/alice-browser.jar"
home="$(curl -s -m 15 -b "$work/alice.jar" -H "Host: $APP.offmenu.localhost$SUFFIX" -H 'Accept: text/html' -o "$work/home.html" -w '%{http_code} redirect=%{redirect_url}' "http://127.0.0.1:$PORT/")"
echo "alice GET /: $home"
check "alice: the home page is 200 and does not redirect to a login page" test "$home" = "200 redirect="
check "alice: the page is Grafana's app page" grep -qi '<title>Grafana' "$work/home.html"
login_page="$(curl -s -m 15 -o /dev/null -b "$work/alice.jar" -H "Host: $APP.offmenu.localhost$SUFFIX" -w '%{http_code} %{redirect_url}' "http://127.0.0.1:$PORT/login")"
echo "alice GET /login: $login_page"
check "alice: /login does not show a login page: it sends her on to the home page" eq "$login_page" "302 http://127.0.0.1:$PORT/"

step "5. bob gets a separate account"
bob_me="$(api bob /api/user | body_of)"
echo "bob's /api/user: $bob_me"
bob_id="$(jget id <<<"$bob_me")"
check "bob: the login is bob@example.com" eq "$(jget login <<<"$bob_me")" bob@example.com
check "bob: the email is bob@example.com" eq "$(jget email <<<"$bob_me")" bob@example.com
check "bob: his user id ($bob_id) is not alice's ($alice_id)" ne "$bob_id" "$alice_id"
check "bob: he is not an administrator" eq "$(jget isGrafanaAdmin <<<"$bob_me")" false
check "bob: his role is Viewer (the recipe's default)" eq "$(api bob /api/user/orgs | body_of | jget 0.role)" Viewer
check "alice: her account is unchanged after bob's first visit" test "$(api alice /api/user | body_of | jget id)" = "$alice_id"
users="$(api alice '/api/users?perpage=100' | body_of)"
echo "all accounts (alice asks): $(mise exec -- node -e 'console.log(JSON.parse(process.argv[1]).map((u) => u.id + ":" + u.login).join(" "))' "$users")"
check "alice, as administrator, sees exactly two accounts: hers and bob's" test "$(mise exec -- node -e 'console.log(JSON.parse(process.argv[1]).map((u) => u.login).sort().join(","))' "$users")" = alice@example.com,bob@example.com
check "bob cannot list accounts (403)" test "$(status_of bob "$APP" '/api/users?perpage=100' -H 'Accept: application/json')" = 403

step "6. data survives a restart (kubectl delete pod, never rollout restart)"
made="$(api alice /api/folders -X POST -H 'Content-Type: application/json' -d '{"title":"kept by alice"}' | body_of)"
echo "alice creates a folder: $made"
folder_uid="$(jget uid <<<"$made")"
check "alice created a folder (uid $folder_uid)" test -n "$folder_uid"
dash="$(api alice /api/dashboards/db -X POST -H 'Content-Type: application/json' -d "{\"dashboard\":{\"title\":\"alice's dashboard\",\"panels\":[]},\"folderUid\":\"$folder_uid\",\"overwrite\":false}" | body_of)"
dash_uid="$(jget uid <<<"$dash")"
check "alice created a dashboard in it (uid $dash_uid)" test -n "$dash_uid"
old_pod="$(pod_name)"
echo "pod before: $old_pod"
k -n "$APP" delete pod "$old_pod" --wait=true --timeout=120s
check "a new pod is ready (waited up to 300 s)" wait_for 300 new_pod_ready "$old_pod"
check "Grafana answers again (waited up to 180 s)" wait_for 180 health_ok
echo "pod after: $(pod_name)"
check "the folder is still there, with its title" test "$(api alice "/api/folders/$folder_uid" | body_of | jget title)" = "kept by alice"
check "the dashboard is still there, in that folder" test "$(api alice "/api/dashboards/uid/$dash_uid" | body_of | jget meta.folderUid)" = "$folder_uid"
check "bob sees the folder too (a Viewer reads what alice made)" test "$(api bob "/api/folders/$folder_uid" | body_of | jget title)" = "kept by alice"
check "alice has the same account (id $alice_id) as before the restart" eq "$(api alice /api/user | body_of | jget id)" "$alice_id"
check "bob has the same account (id $bob_id) as before the restart" eq "$(api bob /api/user | body_of | jget id)" "$bob_id"
check "the accounts are rows of the Postgres sidecar's database (the data is there, not in the pod's /tmp)" eq "$(k -n "$APP" exec "deploy/$APP" -c postgres -- psql -h 127.0.0.1 -U app -d app -At -c 'select login from "user" order by id' | tr '\n' ' ')" "alice@example.com bob@example.com "

step "7. a forged identity header is refused"
check "X-User: admin and no token: 401 from the gateway" test "$(status_of none "$APP" /api/user -H 'X-User: admin')" = 401
check "X-User: alice@example.com and no token: 401 from the gateway" test "$(status_of none "$APP" /api/user -H 'X-User: alice@example.com')" = 401
forged="$(api bob /api/user -H 'X-User: alice@example.com' | body_of)"
echo "bob's token with a forged X-User: alice@example.com: $forged"
check "bob's token and a forged X-User: alice@example.com: Grafana still says bob" test "$(jget login <<<"$forged")" = bob@example.com
check "  ... and it is not the administrator" test "$(jget isGrafanaAdmin <<<"$forged")" = false
forged2="$(api bob /api/user -H 'X-User: admin' -H 'X-WEBAUTH-USER: alice@example.com' -H 'X_User: alice@example.com' | body_of)"
check "bob's token with X-User: admin, X-WEBAUTH-USER (Grafana's default name) and X_User: still bob" test "$(jget login <<<"$forged2")" = bob@example.com

step "8. Grafana's own login and basic auth are refused"
login_try="$(api alice /login -X POST -H 'Content-Type: application/json' -d '{"user":"alice@example.com","password":"admin"}' -c "$work/grafana-login.jar")"
echo "POST /login as alice@example.com with the default password: $login_try"
check "POST /login with the default admin password is refused: 400, the login method is not configured" contains "$login_try" "auth.client.notConfigured"
check "  ... and it set no Grafana session cookie" no_grafana_cookie "$work/grafana-login.jar"
basic="$(printf 'alice@example.com:admin' | base64)"
via_basic="$(api bob /api/user -H "Authorization: Basic $basic" | body_of)"
check "bob's token with alice's login and the default password as basic auth: still bob" test "$(jget login <<<"$via_basic")" = bob@example.com
direct_basic="$(inside --header "Authorization: Basic $basic" http://127.0.0.1:3000/api/user)"
echo "inside the pod, basic auth straight to Grafana: $(head -3 <<<"$direct_basic" | tr '\n' ' ')"
check "inside the pod, basic auth with the default password straight to Grafana is 401" contains "$direct_basic" "401"
direct_none="$(inside http://127.0.0.1:3000/api/user)"
check "inside the pod, a request with no header straight to Grafana is 401" contains "$direct_none" "401"
direct_forged="$(inside --header 'X-User: alice@example.com' http://127.0.0.1:3000/api/user)"
echo "inside the pod, a forged X-User straight to Grafana: $(head -3 <<<"$direct_forged" | tr '\n' ' ')"
check "inside the pod, a forged X-User from the pod's own address (outside the pod range) is 401" contains "$direct_forged" "401"
check "  ... and Grafana's log says why: the request ip is not in the configured accept list" contains "$(k -n "$APP" logs "deploy/$APP" -c web --tail=500 2>&1)" "auth-proxy.invalid-ip"
signup="$(visit alice "$APP" /api/user/signup -X POST -H 'Content-Type: application/json' -d '{"email":"mallory@example.com","name":"m","password":"pw"}')"
check "nobody can sign up: POST /api/user/signup says signup is disabled, 401" bash -c '[[ "$1" == *"User signup is disabled"*"[401]" ]]' _ "$signup"

step "9. a second identity in the same browser is served as that identity"
browser() { # one cookie file for everything, as a browser has: <user> <groups> chooses who the stand-in says, then /api/user
  curl -s -m 15 -o /dev/null -b "$work/shared.jar" -c "$work/shared.jar" -H "Host: offmenu.localhost$SUFFIX" -H "Origin: http://offmenu.localhost$SUFFIX" \
    -d "user=$1" -d "groups=$2" "http://127.0.0.1:$PORT/.offmenu/identity"
  curl -s -m 15 -b "$work/shared.jar" -c "$work/shared.jar" -H "Host: $APP.offmenu.localhost$SUFFIX" -H 'Accept: application/json' "http://127.0.0.1:$PORT/api/user"
}
shared_a="$(browser alice@example.com team-a)"
shared_b="$(browser bob@example.com team-b)"
echo "one browser, first alice then bob: $(jget login <<<"$shared_a") then $(jget login <<<"$shared_b")"
check "the same cookie file, first alice: Grafana says alice" test "$(jget login <<<"$shared_a")" = alice@example.com
check "the same cookie file, then bob: Grafana says bob" test "$(jget login <<<"$shared_b")" = bob@example.com
check "  ... the cookie file holds no Grafana cookie: no Grafana session can outlive the change" no_grafana_cookie "$work/shared.jar"
check "no identity again: 401 (a removed identity gets nothing from a Grafana cookie)" test "$(status_of none "$APP" /api/user)" = 401

step "10. status and log name the recipe"
timeout 120 mise exec -- node cli/offmenu.ts status "$APP" | tee "$work/status.txt"
check "status: in sync" grep -q "state:     in sync" "$work/status.txt"
check "status: recipe $APP version 1" grep -q "recipe $APP version 1" "$work/status.txt"

step "11. down; nothing of ours remains"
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
check "no offmenu-mcp-* folder was left" test "$(mcp_folders)" = "$(cat "$work/mcp-before")"
check "the manifest of this run is removed from examples/quickstart/apps" test -z "$(git status --short -- examples/quickstart/apps)"
