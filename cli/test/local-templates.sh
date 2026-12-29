#!/usr/bin/env bash
# Every starter template (templates/), made by `offmenu new` and deployed with exactly the command `new`
# printed, on a fresh `offmenu up`, end to end, on this machine's Docker. Like
# cli/test/local-deploy.sh it runs the real commands against the real local profile names (cluster offmenu-local, container
# offmenu-local-registry, folder ~/.local/state/offmenu-local), so it starts only when none of them exists, and leaves none behind.
#
#   cli/test/local-templates.sh                                   ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 cli/test/local-templates.sh    other laptop ports, through a copy of the template
#   KEEP=1 cli/test/local-templates.sh                            stop before `down`, installation kept
#
# For each template: `offmenu new` into a scratch folder (the manifest goes to examples/quickstart/apps and is removed at
# the end), the next command `new` printed, run as printed with no edit to any generated file (the time is shown); alice
# (user alice@example.com) gets 200 and her address in the page, bob gets 403, no identity gets 401, and a forged X-User
# header changes nothing. node-sqlite: a note written as alice is still there after its pod is deleted and recreated.
# static: /_offmenu/whoami answers alice's address as JSON with its fixed headers, the page's own
# script, run with that answer, shows her name, and a forged X-User next to her identity never shows: through the
# stand-in, and straight to Envoy's Service with a token signed by the stand-in's key, so Envoy's own removal is tested
# too (the stand-in removes the header first).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$repo_root"
LIMIT=300
work="$(mktemp -d)"
made=()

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
  for name in ${made[@]+"${made[@]}"}; do rm -f "$repo_root/examples/quickstart/apps/$name.yaml"; done
  if ((installed)) && [[ "${KEEP:-}" != 1 || $code -ne 0 ]]; then
    unset OFFMENU_CONFIG
    if [[ -e "$STATE/config.json" ]] && ((code != 0)); then
      OFFMENU_CONFIG="$STATE/config.json" offmenu down >/dev/null 2>&1 || true
    fi
  fi
  rm -rf "$work"
  if ((code == 0)); then echo "local-templates: passed ($pass checks)"; else echo "local-templates: FAILED or not started (exit $code)"; fi
}
trap finish EXIT

has_replicas_ready() { [[ "$(k -n "$1" get deploy "$1" -o jsonpath='{.status.readyReplicas}' 2>/dev/null)" == 1 ]]; }
answers() { [[ "$(status_of "$1" "$2" "$3")" == 200 ]]; }
page_shows() { # page_shows <page> <whoami body> <whoami content type>: what the page's script writes for the visitor
  mise exec -- node -e '
    const [page, body, type] = process.argv.slice(1);
    let text = "";
    const element = {
      set textContent(value) { text = String(value); },
      set hidden(value) {},
      replaceChildren: (...nodes) => { text = nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join(""); },
    };
    const document = { getElementById: () => element, createElement: () => ({ textContent: "" }) };
    const fetch = async (url) => (url === "/_offmenu/whoami" ? new Response(body, { headers: { "content-type": type } }) : new Response("", { status: 404 }));
    require("node:vm").runInNewContext(page.match(/<script>([\s\S]*)<\/script>/)[1], { document, fetch });
    setTimeout(() => console.log(text), 100);
  ' "$1" "$2" "$3"
}
header_of() { tr -d '\r' <"$1" | grep -i "^$2:" | tail -1 | sed -E 's/^[^:]*: *//'; }

step "0. preconditions: nothing of the local profile exists"
show_clean
if ! clean; then
  echo "something named offmenu-local exists already; this test touches nothing it did not create. Remove it (offmenu down) first." >&2
  exit 2
fi
check "no manifest of an earlier run is left in examples/quickstart/apps" test -z "$(git status --short -- examples/quickstart/apps)"
docker volume ls -q | LC_ALL=C sort >"$work/volumes-before"

step "1. up from clean (limit $LIMIT s)"
start=$(date +%s)
offmenu up --config "$TEMPLATE" | tee "$work/up.txt"
installed=1
up_seconds=$(($(date +%s) - start))
echo "up took $up_seconds s by the wall clock"
check "up finished under $LIMIT s" test "$up_seconds" -lt "$LIMIT"
export OFFMENU_CONFIG="$STATE/config.json"
login alice@example.com team-a alice
login bob@example.com team-b bob

for template in static node-sqlite python-web; do
  name="demo-$template"
  step "2. $template: new, then the command new printed, as printed"
  offmenu new "$name" --template "$template" --dir "$work/$name" | tee "$work/new-$template.txt"
  made+=("$name")
  check "$template: new wrote the manifest to the manifest folder" test -f "examples/quickstart/apps/$name.yaml"
  check "$template: new wrote the app folder, with no manifest in it" bash -c "test -d '$work/$name' && ! test -e '$work/$name/manifest.yaml' && ! test -e '$work/$name/$name.yaml'"
  check "$template: new's manifest is valid, owner alice@example.com, access limited to her" bash -c "grep -q '^owner: alice@example.com\$' examples/quickstart/apps/$name.yaml && grep -q '^    - alice@example.com\$' examples/quickstart/apps/$name.yaml"
  next="$(grep -E '^  mise exec -- ' "$work/new-$template.txt" | sed 's/^  //')"
  check "$template: new printed exactly one runnable command" test "$(wc -l <<<"$next" | tr -d ' ')" = 1
  echo "--- running as printed: $next"
  start=$(date +%s)
  eval "$next" 2>&1 | tee "$work/deploy-$template.txt"
  deploy_seconds=$(($(date +%s) - start))
  echo "deploy of $template took $deploy_seconds s"
  check "$template: the deploy printed its URL" grep -q "^url: http://$name.offmenu.localhost$SUFFIX/$" "$work/deploy-$template.txt"
  if [[ "$template" != static ]]; then
    check "$template: the image contract checks ran" grep -q '^contract: linux/.*no secret-looking files$' "$work/deploy-$template.txt"
    check "$template: the local smoke test passed as uid 10001, read-only root, no capabilities" grep -q '^smoke test passed as uid 10001, read-only root, no capabilities: TCP 8080 open$' "$work/deploy-$template.txt"
    check "$template: the contract printed no warning" bash -c "! grep -q '^warning: ' '$work/deploy-$template.txt'"
  else
    check "$template: the static folder checks ran" grep -q '^static folder: .* no secret-looking files$' "$work/deploy-$template.txt"
  fi

  step "3. $template: visits as alice, bob and nobody"
  # Envoy takes a few seconds to take in a new app's route and policy: until then every visit can be refused, so alice's first 200 is waited for.
  first=$(date +%s)
  check "$template: alice gets 200 within 60 s of the deploy's end" wait_for 60 answers alice "$name" /
  echo "alice's first 200 came $(($(date +%s) - first)) s after the deploy ended"
  page="$(visit alice "$name" /)"
  echo "alice: $(echo "$page" | tr '\n' ' ' | cut -c1-220)"
  check "$template: alice gets 200" contains "$page" '[200]'
  if [[ "$template" == static ]]; then
    check "$template: the page asks /_offmenu/whoami" contains "$page" 'fetch("/_offmenu/whoami"'
    check "$template: the page writes the name with textContent" contains "$page" '.textContent = who.user;'
    check "$template: the page never writes HTML from a string" bash -c '! grep -qE "innerHTML|outerHTML|insertAdjacentHTML|document\.write" <<<"$1"' _ "$page"
    who="$(visit alice "$name" /_offmenu/whoami -D "$work/whoami-headers")"
    echo "alice GET /_offmenu/whoami: $who"
    tr -d '\r' <"$work/whoami-headers" | sed 's/^/  /'
    check "$template: /_offmenu/whoami answers alice, exactly" test "$who" = '{"user":"alice@example.com"} [200]'
    check "$template: its content type is application/json" test "$(header_of "$work/whoami-headers" content-type)" = application/json
    check "$template: Cache-Control: no-store" test "$(header_of "$work/whoami-headers" cache-control)" = no-store
    check "$template: X-Content-Type-Options: nosniff" test "$(header_of "$work/whoami-headers" x-content-type-options)" = nosniff
    check "$template: no CORS header" bash -c '! grep -qi "^access-control-" "$1"' _ "$work/whoami-headers"
    shown="$(page_shows "$page" "${who% \[200\]}" "$(header_of "$work/whoami-headers" content-type)")"
    echo "the page's script, given that answer, writes: $shown"
    check "$template: the page's script shows alice's name" test "$shown" = 'Hello, alice@example.com.'
    forged="$(visit alice "$name" /_offmenu/whoami -H 'X-User: mallory@example.com' -H 'X-User-Id: forged' -H 'X-User-Groups: WyJhZG1pbnMiXQ==' -H 'X_User: mallory@example.com')"
    echo "alice with forged identity headers: $forged"
    check "$template: forged X-User, X-User-Id, X-User-Groups and X_User next to alice's identity: the endpoint answers alice only" test "$forged" = '{"user":"alice@example.com"} [200]'
    check "$template: bob gets 403 from /_offmenu/whoami" test "$(status_of bob "$name" /_offmenu/whoami)" = 403
    check "$template: no identity gets 401 from /_offmenu/whoami" test "$(status_of none "$name" /_offmenu/whoami)" = 401
    check "$template: a forged X-User with no identity gets 401 from /_offmenu/whoami" test "$(status_of none "$name" /_offmenu/whoami -H 'X-User: alice@example.com')" = 401

    # Past the stand-in, which removes every client identity header: straight to Envoy's Service, with a token the
    # stand-in's key signs here. The key goes from the Secret to node's standard input only; the token file is in $work.
    token_header="$(k -n offmenu-identity get secret signing-key -o jsonpath='{.data.signing-key\.pem}' | mise exec -- node --input-type=module -e "
      import { readFileSync, writeFileSync } from 'node:fs';
      const { loadKey, parseSettings, signToken } = await import('$repo_root/platform/local/identity/standin.ts');
      const settings = parseSettings(JSON.parse(process.argv.at(-1)));
      const pem = Buffer.from(readFileSync(0, 'utf8'), 'base64').toString();
      writeFileSync('$work/alice.jwt', signToken(loadKey(pem), settings, { user: 'alice@example.com', groups: ['team-a'] }), { mode: 0o600 });
      console.log(settings.tokenHeader);
    " "$(k -n offmenu-identity get configmap standin-settings -o jsonpath='{.data.settings\.json}')")"
    k -n envoy-gateway-system port-forward svc/envoy-offmenu 0:80 >"$work/port-forward" 2>&1 &
    forward=$!
    check "$template: a port-forward to Envoy's Service" wait_for 30 grep -q '^Forwarding from 127.0.0.1:' "$work/port-forward"
    envoy_port="$(sed -nE 's/^Forwarding from 127\.0\.0\.1:([0-9]+) .*/\1/p' "$work/port-forward" | head -1)"
    straight_to_envoy() { curl -s -m 15 -H "Host: $name.offmenu.localhost" -w ' [%{http_code}]' "$@" "http://127.0.0.1:$envoy_port/_offmenu/whoami"; }
    direct="$(straight_to_envoy -H "$token_header: $(cat "$work/alice.jwt")")"
    direct_forged="$(straight_to_envoy -H "$token_header: $(cat "$work/alice.jwt")" -H 'X-User: mallory@example.com' -H 'X-User-Id: forged' -H 'X-User-Groups: WyJhZG1pbnMiXQ==')"
    direct_none="$(straight_to_envoy -H 'X-User: alice@example.com')"
    kill "$forward" 2>/dev/null || true
    wait "$forward" 2>/dev/null || true
    rm -f "$work/alice.jwt"
    echo "straight to Envoy as alice: $direct; with forged identity headers: $direct_forged; forged X-User and no token: ${direct_none##* }"
    check "$template: straight to Envoy with alice's token: alice" test "$direct" = '{"user":"alice@example.com"} [200]'
    check "$template: straight to Envoy with alice's token and a forged X-User: mallory@example.com: Envoy replaces it, the endpoint answers alice" test "$direct_forged" = '{"user":"alice@example.com"} [200]'
    check "$template: straight to Envoy with a forged X-User and no token: 401" test "${direct_none##* }" = '[401]'
  else
    check "$template: alice's page contains alice@example.com" contains "$page" 'alice@example.com'
    check "$template: /whoami answers alice's address" contains "$(visit alice "$name" /whoami)" 'alice@example.com'
    forged="$(visit alice "$name" / -H 'X-User: bob@example.com')"
    check "$template: a forged X-User is replaced: alice's page still names alice" contains "$forged" 'Hello, <strong>alice@example.com</strong>'
    check "$template: a forged X-User is not shown" lacks "$forged" 'bob@example.com'
  fi
  check "$template: bob gets 403" test "$(status_of bob "$name" /)" = 403
  check "$template: bob's 403 is the authorization refusal" contains "$(visit bob "$name" /)" 'RBAC: access denied'
  check "$template: no identity gets 401" test "$(status_of none "$name" /)" = 401
  check "$template: a forged X-User with no identity gets 401" test "$(status_of none "$name" / -H 'X-User: alice@example.com')" = 401
  echo "deploy time $template: $deploy_seconds s" >>"$work/times"

  if [[ "$template" == node-sqlite ]]; then
    step "4. node-sqlite: a note survives a restart of the pod"
    post="$(visit alice "$name" /notes -X POST -H "Origin: http://$name.offmenu.localhost$SUFFIX" -d 'text=still here after the restart')"
    echo "alice POST /notes: $post"
    check "node-sqlite: alice's note was saved (303 back to the page)" contains "$post" '[303]'
    check "node-sqlite: a cross-site post is refused (403)" test "$(status_of alice "$name" /notes -X POST -H 'Origin: http://elsewhere.example' -d 'text=x')" = 403
    check "node-sqlite: the note is listed" contains "$(visit alice "$name" /)" 'still here after the restart'
    old="$(k -n "$name" get pod -l "app.kubernetes.io/name=$name" -o jsonpath='{.items[0].metadata.name}')"
    k -n "$name" delete pod "$old" --wait=true
    check "node-sqlite: a new pod is ready" wait_for 150 has_replicas_ready "$name"
    new="$(k -n "$name" get pod -l "app.kubernetes.io/name=$name" -o jsonpath='{.items[0].metadata.name}')"
    echo "pod $old -> $new"
    check "node-sqlite: it is another pod" test "$old" != "$new"
    check "node-sqlite: the app answers 200 again" wait_for 90 answers alice "$name" /
    after="$(visit alice "$name" /)"
    check "node-sqlite: the note is still there after the restart" contains "$after" 'still here after the restart'
    check "node-sqlite: bob's page would show it only if bob were allowed in: bob is still 403" test "$(status_of bob "$name" /)" = 403
  fi
done

step "5. the times"
cat "$work/times"

if [[ "${KEEP:-}" == 1 ]]; then
  echo "KEEP=1: the installation is kept; remove it with: mise exec -- node cli/offmenu.ts down"
  trap - EXIT
  for name in "${made[@]}"; do rm -f "examples/quickstart/apps/$name.yaml"; done
  rm -rf "$work"
  exit 0
fi

step "6. down; nothing of ours remains"
tags="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).images.join(" "))' "$STATE/up.json")"
offmenu down
installed=0
unset OFFMENU_CONFIG
show_clean
check "no cluster, container or state folder is left" clean
for tag in $tags; do check "image tag $tag removed" bash -c "! docker image inspect '$tag' >/dev/null 2>&1"; done
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
check "no new Docker volume" test -z "$(comm -13 "$work/volumes-before" "$work/volumes-after")"
check "no image tag of this installation is left" bash -c "[[ -z \"\$(docker images --format '{{.Repository}}' | grep -E '^127\\.0\\.0\\.1:$REGISTRY_PORT/' || true)\" ]]"
check "the cluster is gone from kind's list" bash -c "! mise exec -- kind get clusters 2>/dev/null | grep -q '^$CLUSTER\$'"
for name in "${made[@]}"; do rm -f "examples/quickstart/apps/$name.yaml"; done
check "the manifests new wrote are removed from examples/quickstart/apps" test -z "$(git status --short -- examples/quickstart/apps)"
