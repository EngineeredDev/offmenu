#!/usr/bin/env bash
# `offmenu install` end to end, on a fresh `offmenu up`, on this machine's Docker.
# Like cli/test/local-mcp.sh it runs the real
# commands against the real local profile names (cluster offmenu-local, container offmenu-local-registry, folder
# ~/.local/state/offmenu-local), so it starts only when none of them exists, and leaves none behind.
#
#   timeout 1500 cli/test/local-install.sh                     ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 cli/test/local-install.sh   other laptop ports, through a copy of the template
#
# up; `offmenu install headers --name headers` in one command (the recipe's upstream image pulled by digest, checked,
# smoke-tested, pushed, recorded, published); visits as alice (200, the page shows X-User: alice@example.com), as bob
# (403), with no identity (401), with a forged X-User and no token (401) and with alice's token (still alice); the
# loader's one-line refusals of a copy of the recipe with an unpinned image and one with an unknown field, fed to the
# loader's own entry point (node recipes/recipes.ts check <folder>), which only reads; install refusing that folder's
# path; a second run that is already_installed and changes nothing; status and log; down and the clean-state checks.
# A stop from outside (TERM, INT, the timeout) is a failure: the installation is taken down.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$repo_root"
LIMIT=300
work="$(mktemp -d)"
APP=headers
UPSTREAM=docker.io/traefik/whoami@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44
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
  if ((code == 0)); then echo "local-install: passed ($pass checks)"; else echo "local-install: FAILED or not started (exit $code)"; fi
}
trap finish EXIT
trap 'exit 143' TERM INT

mcp_folders() { ls -d "${TMPDIR:-/tmp}"/offmenu-mcp-* 2>/dev/null | LC_ALL=C sort || true; }
one_line() { [[ -n "$1" && "$(wc -l <<<"$1" | tr -d ' ')" == 1 ]]; }
# A copy of recipes/headers named demo in a scratch folder, its recipe.yaml changed by a perl expression.
broken_copy() { # broken_copy <folder> <perl expression>
  mkdir -p "$1"
  cp -R recipes/headers "$1/demo"
  perl -pi -e 's/^name: headers$/name: demo/; '"$2" "$1/demo/recipe.yaml"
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

step "2. one command: offmenu install $APP --name $APP"
arch="$(docker info --format '{{.Architecture}}' | sed 's/aarch64/arm64/;s/x86_64/amd64/')"
wrote=1
start=$(date +%s)
timeout 900 mise exec -- node cli/offmenu.ts install "$APP" --name "$APP" | tee "$work/install-1.txt"
echo "install took $(($(date +%s) - start)) s"
check "it wrote the manifest into the quickstart's manifest folder" grep -q "^wrote $MANIFEST\$" "$work/install-1.txt"
check "the manifest's first line names the recipe, its version and the command" \
  test "$(head -1 "$MANIFEST")" = "# offmenu install $APP (recipe version 1): offmenu install $APP --name $APP --owner alice@example.com"
check "the image was pulled by its digest, for the node's platform (linux/$arch)" grep -q "^pull: $UPSTREAM for linux/$arch " "$work/install-1.txt"
check "the image contract ran on it" grep -q "^contract: linux/$arch, " "$work/install-1.txt"
check "the smoke test ran it as uid 10001 with a read-only root" grep -q "^smoke test passed as uid 10001, read-only root" "$work/install-1.txt"
check "it was pushed to the local registry as r1-<12 hex>, by digest" bash -c "grep -q 'pushed: registry.offmenu.localhost/offmenu/$APP@sha256:' '$work/install-1.txt' && grep -q 'image tag r1-c4717a8d1f01' '$work/install-1.txt'"
check "it rolled out" grep -q "^rolled out in" "$work/install-1.txt"
check "it printed the app's address" grep -q "^url: http://$APP.offmenu.localhost$SUFFIX/\$" "$work/install-1.txt"
check "no image tag of the install is left on this laptop" bash -c "! docker images --format '{{.Repository}}' | grep -q '^127.0.0.1:$REGISTRY_PORT/offmenu/$APP\$'"

step "3. visits: alice, bob, nobody, a forged X-User; every request to 127.0.0.1:$PORT with a Host header"
login alice@example.com team-a alice
login bob@example.com team-b bob
page="$(visit alice "$APP" /)"
echo "alice sees:"
sed 's/^/  | /' <<<"$page" | grep -v -i 'cookie' | head -20
check "alice: 200" contains "$page" "[200]"
check "alice: the page shows X-User: alice@example.com" grep -q "^X-User: alice@example.com" <<<"$page"
check "alice: the Twingate token does not reach the app" lacks "$page" "X-Twingate-Gat"
check "bob (not in access): 403" test "$(status_of bob "$APP" /)" = 403
check "no identity: 401" test "$(status_of none "$APP" /)" = 401
check "a forged X-User and no token: 401" test "$(status_of none "$APP" / -H 'X-User: alice@example.com')" = 401
forged="$(visit alice "$APP" / -H 'X-User: mallory@example.com')"
check "a forged X-User with alice's token: 200, and the app still sees alice" contains "$forged" "[200]"
check "  ... X-User: alice@example.com" grep -q "^X-User: alice@example.com" <<<"$forged"
check "  ... and not mallory" lacks "$forged" "mallory"

step "4. the loader's refusals: an unpinned image and an unknown field, one line each"
broken_copy "$work/unpinned" '$_ = "" if /^  digest: /'
out="$(timeout 60 mise exec -- node recipes/recipes.ts check "$work/unpinned/demo" 2>&1)" && status=0 || status=$?
echo "unpinned image: exit $status: $out"
check "an unpinned image (a tag, no digest) is refused" test "$status" = 1
check "  ... one line" one_line "$out"
check "  ... naming image.digest" contains "$out" "/demo/recipe.yaml: image.digest: is required. The image's digest, sha256:<64 lowercase hex>: install never pulls by tag."
broken_copy "$work/unknown" 's/^  platforms:$/  healthcheck: \/\n  platforms:/'
out="$(timeout 60 mise exec -- node recipes/recipes.ts check "$work/unknown/demo" 2>&1)" && status=0 || status=$?
echo "unknown field: exit $status: $out"
check "an unknown field is refused" test "$status" = 1
check "  ... one line" one_line "$out"
check "  ... naming image.healthcheck and the allowed fields" contains "$out" "/demo/recipe.yaml: image.healthcheck: is not an allowed field. Allowed: repository, tag, digest, platforms, allowPaths, sizeLimitMiB, smokeTest."
out="$(timeout 120 mise exec -- node cli/offmenu.ts install "$work/unknown/demo" --name demo 2>&1)" && status=0 || status=$?
echo "install <path>: exit $status: $out"
check "install refuses a recipe folder's path (only recipes/ is a source): exit 2" test "$status" = 2
check "  ... one line" one_line "$out"
check "  ... and wrote nothing" test ! -e examples/quickstart/apps/demo.yaml

step "5. the same command again: nothing to do"
sum_before="$(shasum "$MANIFEST")"
records_before="$(timeout 120 mise exec -- node cli/offmenu.ts log "$APP" | grep -c ' container ' || true)"
timeout 300 mise exec -- node cli/offmenu.ts install "$APP" --name "$APP" | tee "$work/install-2.txt"
check "the second run is already installed" grep -q "^already installed: the release of $APP names recipe $APP version 1" "$work/install-2.txt"
check "  ... it pulled and pushed nothing" bash -c "! grep -Eq '^(pull|pushed):' '$work/install-2.txt'"
check "  ... the manifest is the same file" test "$(shasum "$MANIFEST")" = "$sum_before"
doc="$(timeout 300 mise exec -- node cli/offmenu.ts install "$APP" --name "$APP" --json 2>/dev/null)"
check "  ... --json says stage already_installed, manifestWritten false" mise exec -- node -e '
  const d = JSON.parse(process.argv[1]);
  process.exit(d.ok && d.result.stage === "already_installed" && d.result.manifestWritten === false && d.result.image.startsWith("registry.offmenu.localhost/offmenu/headers@sha256:") ? 0 : 1);
' "$doc"
check "  ... the deploy log holds the same records ($records_before)" test "$(timeout 120 mise exec -- node cli/offmenu.ts log "$APP" | grep -c ' container ' || true)" = "$records_before"

step "6. status and log name the recipe"
timeout 120 mise exec -- node cli/offmenu.ts status "$APP" | tee "$work/status.txt"
timeout 120 mise exec -- node cli/offmenu.ts log "$APP" | tee "$work/log.txt"
check "status: in sync" grep -q "state:     in sync" "$work/status.txt"
check "status: recipe $APP version 1 and the upstream image" bash -c "grep -q 'recipe $APP version 1, tag r1-c4717a8d1f01' '$work/status.txt' && grep -q 'upstream $UPSTREAM (linux/$arch)' '$work/status.txt'"
check "log: one container record from a recipe, by you, with no warning" bash -c "grep -q '(1 record)' '$work/log.txt' && grep -Eq 'container .* recipe +you$' '$work/log.txt' && ! grep -q WARNING '$work/log.txt'"

step "7. down; nothing of ours remains"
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
