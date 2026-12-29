#!/usr/bin/env bash
# `offmenu mcp` end to end, on a fresh `offmenu up`, on this machine's Docker.
# Like cli/test/local-templates.sh it runs the real commands against the real local profile names (cluster offmenu-local,
# container offmenu-local-registry, folder ~/.local/state/offmenu-local), so it starts only when none of them exists, and
# leaves none behind.
#
#   cli/test/local-mcp.sh                                   ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 cli/test/local-mcp.sh    other laptop ports, through a copy of the template
#   TRANSCRIPT=<file> cli/test/local-mcp.sh                 also keep the session's lines (sent and received) in <file>
#
# One MCP session over standard input, from one server process for the whole run: initialize, server/discover, tools/list,
# list_templates, new_app (template python-web, whose page names the visitor on the server side), validate_manifest, deploy,
# status, deploy_log. The URL deploy returns answers alice (user alice@example.com) with 200 and her address in the page,
# bob with 403 and no identity with 401. In the same session: a broken manifest gives the validator's one-line error, an
# invalid name gives it too, a manifest made tier 1 is refused (tier_refused) and so is one that lets bob in
# (access_change_refused), and nothing was deployed by either. Every line the server wrote on standard output is a JSON-RPC
# message, and it exits 0 at the end of its input. Then `down`, and the clean-state checks.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$repo_root"
LIMIT=300
work="$(mktemp -d)"
made=()
APP=mcp-demo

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
mcp_pid=""
finish() {
  local code=$?
  exec 3>&- 2>/dev/null || true
  if [[ -n "$mcp_pid" ]] && kill -0 "$mcp_pid" 2>/dev/null; then kill "$mcp_pid" 2>/dev/null || true; fi
  for name in ${made[@]+"${made[@]}"}; do rm -f "$repo_root/examples/quickstart/apps/$name.yaml"; done
  if ((installed)) && ((code != 0)) && [[ -e "$STATE/config.json" ]]; then
    echo "--- the server's standard error (last 40 lines):"
    tail -40 "$work/mcp.err" 2>/dev/null || true
    unset OFFMENU_CONFIG
    OFFMENU_CONFIG="$STATE/config.json" offmenu down >/dev/null 2>&1 || true
  fi
  if [[ -n "${TRANSCRIPT:-}" && -e "$work/transcript" ]]; then cp "$work/transcript" "$TRANSCRIPT"; fi
  rm -rf "$work"
  if ((code == 0)); then echo "local-mcp: passed ($pass checks)"; else echo "local-mcp: FAILED or not started (exit $code)"; fi
}
trap finish EXIT
# Stopped from outside: a failure, so finish takes the installation down.
trap 'exit 143' TERM INT

# A field of a JSON document, by a dotted path ("result.structuredContent.error.code"); strings print bare.
field() {
  mise exec -- node -e '
    let v = JSON.parse(process.argv[1]);
    for (const k of process.argv[2].split(".")) if (k) v = v?.[/^\d+$/.test(k) ? Number(k) : k];
    console.log(typeof v === "string" ? v : JSON.stringify(v));
  ' "$1" "$2"
}
send() { # send <one JSON-RPC message>: to the server's standard input, and to the transcript
  printf '%s\n' "$1" >&3
  printf '>>> %s\n' "$1" >>"$work/transcript"
}
reply() { # reply <id> [seconds]: waits for the server's answer to <id> and prints it
  local id="$1" limit="${2:-60}" line="" until
  until=$(($(date +%s) + limit))
  while (($(date +%s) < until)); do
    line="$(grep -m1 -E "^\{\"jsonrpc\":\"2\.0\",\"id\":$id[,}]" "$work/mcp.out" || true)"
    [[ -n "$line" ]] && break
    sleep 1
  done
  [[ -n "$line" ]] || {
    echo "no answer to request $id in $limit s" >&2
    return 1
  }
  printf '<<< %s\n' "$line" >>"$work/transcript"
  printf '%s\n' "$line"
}
call() { # call <id> <tool> <arguments as JSON> [seconds]: one tools/call; prints the answer
  send "{\"jsonrpc\":\"2.0\",\"id\":$1,\"method\":\"tools/call\",\"params\":{\"name\":\"$2\",\"arguments\":$3}}"
  reply "$1" "${4:-60}"
}
doc() { field "$1" result.structuredContent; }
records() { field "$(call "$1" deploy_log "{\"app\":\"$APP\"}")" result.structuredContent.result.total; }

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

step "2. the server: one process, its standard input a pipe this script writes to"
mkdir "$work/ws"
mkfifo "$work/mcp.in"
: >"$work/mcp.out"
offmenu mcp --workspace "$work/ws" <"$work/mcp.in" >"$work/mcp.out" 2>"$work/mcp.err" &
mcp_pid=$!
exec 3>"$work/mcp.in"

step "3. the handshake, discovery and the tool list"
send '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local-mcp.sh","version":"1"}}}'
init="$(reply 1)"
send '{"jsonrpc":"2.0","method":"notifications/initialized"}'
check "initialize answers protocol version 2025-11-25 with the tools capability" test "$(field "$init" result.protocolVersion) $(field "$init" result.capabilities)" = '2025-11-25 {"tools":{}}'
send '{"jsonrpc":"2.0","id":2,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
discover="$(reply 2)"
check "server/discover (2026-07-28, per-request _meta) lists both versions" test "$(field "$discover" result.supportedVersions)" = '["2026-07-28","2025-11-25"]'
send '{"jsonrpc":"2.0","id":3,"method":"tools/list"}'
list="$(reply 3)"
names="$(mise exec -- node -e 'console.log(JSON.parse(process.argv[1]).result.tools.map((t) => t.name).join(" "))' "$list")"
echo "tools: $names"
check "six tools: list_templates new_app validate_manifest deploy status deploy_log" test "$names" = "list_templates new_app validate_manifest deploy status deploy_log"
check "every input schema is closed" test "$(mise exec -- node -e 'console.log(JSON.parse(process.argv[1]).result.tools.every((t) => t.inputSchema.additionalProperties === false))' "$list")" = true

step "4. list_templates, new_app, validate_manifest"
templates="$(doc "$(call 4 list_templates '{}')")"
check "list_templates: ok, python-web is one" contains "$templates" '"name":"python-web"'
made+=("$APP")
created="$(doc "$(call 5 new_app "{\"name\":\"$APP\",\"template\":\"python-web\"}")")"
echo "new_app: $(field "$created" result.nextSteps)"
check "new_app: ok" test "$(field "$created" ok)" = true
check "new_app: the app folder is in the server's workspace" test "$(field "$created" result.dir)" = "$(cd "$work/ws" && pwd -P)/$APP"
check "new_app: the manifest is in the manifest folder, owner alice, open to her only" bash -c "grep -q '^owner: alice@example.com\$' examples/quickstart/apps/$APP.yaml && grep -q '^    - alice@example.com\$' examples/quickstart/apps/$APP.yaml && ! grep -q 'groups\|everyone' examples/quickstart/apps/$APP.yaml"
valid="$(doc "$(call 6 validate_manifest "{\"app\":\"$APP\"}")")"
check "validate_manifest: valid" test "$(field "$valid" result.valid)" = true

step "5. deploy, through the server"
start=$(date +%s)
deployed="$(doc "$(call 7 deploy "{\"app\":\"$APP\",\"context\":\"$APP\"}" 900)")"
deploy_seconds=$(($(date +%s) - start))
echo "deploy took $deploy_seconds s; result: $(field "$deployed" result)"
url="$(field "$deployed" result.url)"
check "deploy: ok" test "$(field "$deployed" ok)" = true
check "deploy: a new release, published, rolled out" test "$(field "$deployed" result.newRelease) $(field "$deployed" result.publish) $(field "$deployed" result.rollout.ok)" = "true uploaded true"
check "deploy: the URL it returns is the app's" test "$url" = "http://$APP.offmenu.localhost$SUFFIX/"
status="$(doc "$(call 8 status "{\"app\":\"$APP\"}")")"
check "status: in sync, the same URL" test "$(field "$status" result.apps.0.state) $(field "$status" result.apps.0.url)" = "in_sync $url"
log="$(doc "$(call 9 deploy_log "{\"app\":\"$APP\"}")")"
check "deploy_log: one record, deployed by you, no address" test "$(field "$log" result.total) $(field "$log" result.entries.0.deployerKind) $(field "$log" result.entries.0.deployer)" = "1 you null"

step "6. the URL, as alice, bob and nobody"
answers() { [[ "$(status_of "$1" "$2" "$3")" == 200 ]]; }
check "alice gets 200 within 60 s of the deploy's end" wait_for 60 answers alice "$APP" /
page="$(visit alice "$APP" /)"
echo "alice: $(echo "$page" | tr '\n' ' ' | cut -c1-200)"
check "the page names alice" contains "$page" 'Hello, <strong>alice@example.com</strong>'
check "bob gets 403" test "$(status_of bob "$APP" /)" = 403
check "no identity gets 401" test "$(status_of none "$APP" /)" = 401

step "7. in the same session: a broken manifest, an invalid name"
made+=(mcp-broken)
printf 'name: mcp-broken\ndescription: A broken manifest.\nowner: someone@example.net\ntier: 0\nsource:\n  laptop: true\ntype: static\naccess:\n  everyone: true\n' >examples/quickstart/apps/mcp-broken.yaml
broken="$(doc "$(call 10 validate_manifest '{"app":"mcp-broken"}')")"
line="$(field "$broken" error.details.errors.0.line)"
echo "validate_manifest: $(field "$broken" error.code): $line"
human_line="$(offmenu validate "$repo_root/examples/quickstart/apps/mcp-broken.yaml" 2>&1 | head -1 || true)"
check "the broken manifest: ok false, validation_failed" test "$(field "$broken" ok) $(field "$broken" error.code)" = "false validation_failed"
check "its one line is the validator's own (offmenu validate prints the same)" test "$line" = "$human_line"
check "the line names the field and what is allowed" contains "$line" 'mcp-broken.yaml: owner: has the wrong format'
blocked="$(doc "$(call 11 deploy "{\"app\":\"$APP\",\"context\":\"$APP\"}")")"
check "while it is there, a deploy is refused: the folder has a manifest the server did not make (review_required)" test "$(field "$blocked" error.code)" = review_required
rm examples/quickstart/apps/mcp-broken.yaml
badname="$(doc "$(call 12 new_app '{"name":"Bad_Name","template":"static"}')")"
echo "new_app Bad_Name: $(field "$badname" error.message)"
check "an invalid name: invalid_manifest, the validator's one line, nothing written" bash -c "[[ '$(field "$badname" error.code)' == invalid_manifest ]] && [[ ! -e examples/quickstart/apps/Bad_Name.yaml && ! -e '$work/ws/Bad_Name' ]]"

step "8. in the same session: tier 1 and an access change are refused"
cp "examples/quickstart/apps/$APP.yaml" "$work/manifest-before"
sed -e 's/^tier: 0$/tier: 1/' "$work/manifest-before" >"examples/quickstart/apps/$APP.yaml"
printf 'egress:\n  hosts:\n    - api.github.com\n' >>"examples/quickstart/apps/$APP.yaml"
tier1="$(doc "$(call 13 deploy "{\"app\":\"$APP\",\"context\":\"$APP\"}")")"
echo "deploy of a tier 1 manifest: $(field "$tier1" error.code): $(field "$tier1" error.message)"
check "tier 1: refused, tier_refused, one line" test "$(field "$tier1" error.code)" = tier_refused
check "tier 1: the reason names the tier" contains "$(field "$tier1" error.message)" "$APP.yaml is tier 1"
cp "$work/manifest-before" "examples/quickstart/apps/$APP.yaml"
awk '{ print } /^    - alice@example\.com$/ { print "    - bob@example.com" }' "$work/manifest-before" >"examples/quickstart/apps/$APP.yaml"
access="$(doc "$(call 14 deploy "{\"app\":\"$APP\",\"context\":\"$APP\"}")")"
echo "deploy that lets bob in: $(field "$access" error.code): $(field "$access" error.message)"
check "letting bob in: refused, access_change_refused" test "$(field "$access" error.code)" = access_change_refused
cp "$work/manifest-before" "examples/quickstart/apps/$APP.yaml"
check "neither refusal deployed anything: still one deploy record" test "$(records 15)" = 1
check "bob still gets 403" test "$(status_of bob "$APP" /)" = 403

step "9. end of input: the server exits 0; standard output held only protocol messages"
exec 3>&-
ended=0
for _ in $(seq 1 30); do
  if ! kill -0 "$mcp_pid" 2>/dev/null; then
    ended=1
    break
  fi
  sleep 1
done
check "the server ended within 30 s of the end of its input (its standard input is a FIFO)" test "$ended" = 1
server_code=0
wait "$mcp_pid" || server_code=$?
mcp_pid=""
check "the server exited 0 at the end of its input" test "$server_code" = 0
check "every line on its standard output is a JSON-RPC answer" mise exec -- node -e '
  const lines = require("node:fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
  const ok = lines.length === 15 && lines.every((l) => { const m = JSON.parse(l); return m.jsonrpc === "2.0" && "id" in m && ("result" in m || "error" in m); });
  process.exit(ok ? 0 : 1);
' "$work/mcp.out"
check "the command's progress lines went to its standard error" grep -q '^--- rollout' "$work/mcp.err"
echo "--- the server's notes on standard error:"
grep '^mcp: \|^offmenu mcp: ' "$work/mcp.err"

step "10. down; nothing of ours remains"
tags="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).images.join(" "))' "$STATE/up.json")"
offmenu down
installed=0
unset OFFMENU_CONFIG
show_clean
check "no cluster, container or state folder is left" clean
for tag in $tags; do check "image tag $tag removed" bash -c "! docker image inspect '$tag' >/dev/null 2>&1"; done
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
check "no new Docker volume" test -z "$(comm -13 "$work/volumes-before" "$work/volumes-after")"
check "the cluster is gone from kind's list" bash -c "! mise exec -- kind get clusters 2>/dev/null | grep -q '^$CLUSTER\$'"
for name in "${made[@]}"; do rm -f "examples/quickstart/apps/$name.yaml"; done
check "the manifests of this run are removed from examples/quickstart/apps" test -z "$(git status --short -- examples/quickstart/apps)"
