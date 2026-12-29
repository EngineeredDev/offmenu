#!/usr/bin/env bash
# A scripted stand-in for the acceptance run. An agent with only the offmenu MCP
# server and the skill (skills/offmenu/SKILL.md) is asked to "build and deploy a small notes app". This script plays what
# that agent does, through the server, on a fresh `offmenu up`, on this machine's Docker:
#   - test/agent-setup.sh prepares an empty folder (.mcp.json and the skill); the server is started from that very entry;
#   - list_templates; new_app from node-sqlite (first with the name `notes`, which is taken, then `my-notes`);
#   - the app's code replaced by a notes app kept in test/fixtures/agent-notes/server.mjs, written from the skill alone;
#   - validate_manifest, deploy, status, deploy_log;
#   - the URL as alice (her name is in the page, a note can be added and is listed, it survives a pod restart),
#     bob (403) and nobody (401);
#   - the end of input, `down`, and the clean-state checks, as in cli/test/local-mcp.sh.
# Like that script it uses the real local profile names (cluster offmenu-local, container offmenu-local-registry, folder
# ~/.local/state/offmenu-local), so it starts only when none of them exists, and leaves none behind. Every wait has a limit.
#
#   timeout 1500 test/agent-notes.sh                          ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 test/agent-notes.sh        other laptop ports, through a copy of the template
#   TRANSCRIPT=<file> test/agent-notes.sh                     also keep the session's lines (sent and received) in <file>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/.." && pwd)"
cd "$repo_root"
LIMIT=300
work="$(mktemp -d)"
made=()
APP=my-notes
NOTE="remember the milk $$"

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
source "$repo_root/cli/test/lib.sh"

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
  if ((code == 0)); then echo "agent-notes: passed ($pass checks)"; else echo "agent-notes: FAILED or not started (exit $code)"; fi
}
trap finish EXIT
# Stopped from outside (timeout, Ctrl-C): a failure, so finish takes the installation down.
trap 'exit 143' TERM INT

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

step "2. the setup: an empty folder, the project's server entry and the skill (test/agent-setup.sh)"
mkdir "$work/agent" "$work/tmp"
test/agent-setup.sh "$work/agent" | tee "$work/setup.txt"
agent="$(cd "$work/agent" && pwd -P)"
check "agent-setup.sh wrote .mcp.json" test -f "$agent/.mcp.json"
check "agent-setup.sh installed the skill as the repository has it" cmp -s skills/offmenu/SKILL.md "$agent/.claude/skills/offmenu/SKILL.md"
check "the entry's environment names this installation's configuration" test "$(field "$(cat "$agent/.mcp.json")" mcpServers.offmenu.env.OFFMENU_CONFIG)" = "$STATE/config.json"

step "3. the server, started from the entry of .mcp.json, its standard input a pipe this script writes to"
entry=()
while IFS= read -r -d '' part; do entry+=("$part"); done < <(mise exec -- node -e '
  const e = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).mcpServers.offmenu;
  for (const part of [e.command, ...e.args]) process.stdout.write(part + "\0");
' "$agent/.mcp.json")
echo "entry: ${entry[*]}"
mkfifo "$work/mcp.in"
: >"$work/mcp.out"
# The server's temporary folder goes to a folder of this run, so the checks below see only its own.
pushd "$agent" >/dev/null
TMPDIR="$work/tmp" "${entry[@]}" <"$work/mcp.in" >"$work/mcp.out" 2>"$work/mcp.err" &
mcp_pid=$!
popd >/dev/null
exec 3>"$work/mcp.in"
send '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"agent-notes.sh","version":"1"}}}'
init="$(reply 1)"
send '{"jsonrpc":"2.0","method":"notifications/initialized"}'
check "initialize answers protocol version 2025-11-25 with the tools capability" test "$(field "$init" result.protocolVersion) $(field "$init" result.capabilities)" = '2025-11-25 {"tools":{}}'
send '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
list="$(reply 2)"
names="$(mise exec -- node -e 'console.log(JSON.parse(process.argv[1]).result.tools.map((t) => t.name).join(" "))' "$list")"
echo "tools: $names"
check "six tools: list_templates new_app validate_manifest deploy status deploy_log" test "$names" = "list_templates new_app validate_manifest deploy status deploy_log"
check "the server made its private temporary folder in this run's TMPDIR" test "$(find "$work/tmp" -maxdepth 1 -name 'offmenu-mcp-*' | wc -l | tr -d ' ')" = 1

step "4. what the agent does: list_templates, new_app (a taken name first), the code, validate_manifest"
templates="$(doc "$(call 3 list_templates '{}')")"
check "list_templates: node-sqlite is there, and it keeps data" contains "$templates" '"name":"node-sqlite"'
taken="$(doc "$(call 4 new_app '{"name":"notes","template":"node-sqlite"}')")"
echo "new_app notes: $(field "$taken" error.code): $(field "$taken" error.message)"
check "new_app with the name notes: manifest_exists, the skill's advice" test "$(field "$taken" ok) $(field "$taken" error.code)" = "false manifest_exists"
made+=("$APP")
created="$(doc "$(call 5 new_app "{\"name\":\"$APP\",\"template\":\"node-sqlite\"}")")"
echo "new_app: $(field "$created" result.nextSteps)"
dir="$(field "$created" result.dir)"
check "new_app $APP: ok" test "$(field "$created" ok)" = true
check "the app folder is in the workspace, outside this repository" test "$dir" = "$agent/$APP"
check "the manifest lets alice in, and nobody else" bash -c "grep -q '^owner: alice@example.com\$' examples/quickstart/apps/$APP.yaml && grep -q '^    - alice@example.com\$' examples/quickstart/apps/$APP.yaml && ! grep -q 'groups\|everyone' examples/quickstart/apps/$APP.yaml"
cp test/fixtures/agent-notes/server.mjs "$dir/server.mjs"
valid="$(doc "$(call 6 validate_manifest "{\"app\":\"$APP\"}")")"
check "validate_manifest: valid" test "$(field "$valid" result.valid)" = true

step "5. deploy, then status and deploy_log"
start=$(date +%s)
deployed="$(doc "$(call 7 deploy "{\"app\":\"$APP\",\"context\":\"$APP\"}" 900)")"
deploy_seconds=$(($(date +%s) - start))
echo "deploy took $deploy_seconds s; result: $(field "$deployed" result)"
url="$(field "$deployed" result.url)"
check "deploy: ok, a new release, published, rolled out" test "$(field "$deployed" ok) $(field "$deployed" result.newRelease) $(field "$deployed" result.publish) $(field "$deployed" result.rollout.ok)" = "true true uploaded true"
check "deploy: the URL it returns is the app's" test "$url" = "http://$APP.offmenu.localhost$SUFFIX/"
status="$(doc "$(call 8 status "{\"app\":\"$APP\"}")")"
check "status: in sync, the same URL" test "$(field "$status" result.apps.0.state) $(field "$status" result.apps.0.url)" = "in_sync $url"
log="$(doc "$(call 9 deploy_log "{\"app\":\"$APP\"}")")"
check "deploy_log: one record, deployed by you" test "$(field "$log" result.total) $(field "$log" result.entries.0.deployerKind)" = "1 you"

step "6. the URL: alice reads and adds a note, the note survives a pod restart; bob 403; nobody 401"
answers() { [[ "$(status_of "$1" "$2" "$3")" == 200 ]]; }
check "alice gets 200 within 60 s of the deploy's end" wait_for 60 answers alice "$APP" /
page="$(visit alice "$APP" /)"
echo "alice: $(echo "$page" | tr '\n' ' ' | cut -c1-200)"
check "the page shows alice's name" contains "$page" '<strong id="who">alice@example.com</strong>'
check "the page has no note yet" lacks "$page" "$NOTE"
check "alice adds a note: 303 back to the page" test "$(status_of alice "$APP" /notes -d "body=$NOTE" -H "Origin: http://$APP.offmenu.localhost$SUFFIX")" = 303
check "a post that says it came from another site is refused" test "$(status_of alice "$APP" /notes -d "body=evil" -H "Origin: http://evil.example")" = 403
page="$(visit alice "$APP" /)"
check "the note is listed" contains "$page" "$NOTE"
check "the note shows its author" contains "$page" "<small>alice@example.com,"
check "the other site's post left no note" lacks "$page" evil
old_pod="$(k -n "$APP" get pods -o jsonpath='{.items[*].metadata.name}')"
echo "pod before: $old_pod"
start=$(date +%s)
check "the pod is deleted within 120 s" k -n "$APP" delete pod "$old_pod" --timeout=120s
stop_seconds=$(($(date +%s) - start))
echo "the pod took $stop_seconds s to stop (the app handles SIGTERM)"
check "the pod stopped in under 30 s, not at the kill timeout" test "$stop_seconds" -lt 30
new_pod() {
  local now
  now="$(k -n "$APP" get pods -o jsonpath='{.items[*].metadata.name}')"
  [[ -n "$now" && "$now" != "$old_pod" ]]
}
check "a new pod exists within 120 s" wait_for 120 new_pod
note_back() { contains "$(visit alice "$APP" /)" "$NOTE"; }
check "after the restart alice still sees the note (within 180 s)" wait_for 180 note_back
echo "pod after: $(k -n "$APP" get pods -o jsonpath='{.items[*].metadata.name}')"
check "bob gets 403" test "$(status_of bob "$APP" /)" = 403
check "bob's post gets 403, and adds nothing" test "$(status_of bob "$APP" /notes -d "body=bob" -H "Origin: http://$APP.offmenu.localhost$SUFFIX")" = 403
check "no identity gets 401" test "$(status_of none "$APP" /)" = 401

step "7. end of input: the server exits 0, and its temporary folder is gone"
exec 3>&-
ended=0
for _ in $(seq 1 30); do
  if ! kill -0 "$mcp_pid" 2>/dev/null; then
    ended=1
    break
  fi
  sleep 1
done
check "the server ended within 30 s of the end of its input" test "$ended" = 1
server_code=0
wait "$mcp_pid" || server_code=$?
mcp_pid=""
check "the server exited 0 at the end of its input" test "$server_code" = 0
check "its temporary folder offmenu-mcp-* is removed" test -z "$(find "$work/tmp" -maxdepth 1 -name 'offmenu-mcp-*')"
check "every line on its standard output is a JSON-RPC answer" mise exec -- node -e '
  const lines = require("node:fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
  process.exit(lines.length >= 9 && lines.every((l) => { const m = JSON.parse(l); return m.jsonrpc === "2.0" && "id" in m && ("result" in m || "error" in m); }) ? 0 : 1);
' "$work/mcp.out"

step "8. down; nothing of ours remains"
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
