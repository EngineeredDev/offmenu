#!/usr/bin/env bash
# Local test of the tier 1 secrets fetcher. Docker and Node
# only, no cluster, no cloud. The fetcher runs exactly as generated (the script, its arguments, uid
# 10001, read-only root, no capabilities) in the static image's base (nginx-unprivileged
# alpine-slim, the same BusyBox), against fake-google.ts standing in for the proxy's google
# listener. Checks: the file holds the value byte for byte (newline and UTF-8 included), mode 0400;
# a missing secret, a refused token exchange and a bad name each fail with only a name and an HTTP
# status in the log; the value never appears in the output. The project comes from the platform
# configuration; fake-google.ts answers for the default configuration only (a fixture).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
export OFFMENU_EXAMPLE_CONFIG_OK=1 # Docker only: no cloud is reached
source "$repo_root/platform/config.sh"
secrets_project="$(config tier1.secretsProject)"
IMAGE=docker.io/nginxinc/nginx-unprivileged:1.30.6-alpine-slim@sha256:5d8bb9437d74a600ec5dbf90c035451c724dc33eac8d3a71078f6f8612c345f6
PORT=13129
work="$(mktemp -d)"
mkdir -p "$work/gcp" "$work/out"
chmod 755 "$work" "$work/gcp"
chmod 777 "$work/out"
fake=""
cleanup() { [[ -n "$fake" ]] && kill "$fake" 2>/dev/null; rm -rf "$work"; }
trap cleanup EXIT

printf 'line one\nlíne two %s' "$RANDOM$RANDOM" >"$work/value"
printf 'projected-token' >"$work/gcp/token"
(cd "$repo_root" && mise exec -- node --input-type=module -e "
import { writeFileSync } from 'node:fs';
import { loadConfig } from './config/load.ts';
import { gcpCredentials, SECRETS_SCRIPT } from './generator/generate.ts';
writeFileSync('$work/gcp/credentials.json', gcpCredentials(loadConfig()));
writeFileSync('$work/script.sh', SECRETS_SCRIPT);
")
chmod 644 "$work/gcp/"* "$work/script.sh"
(cd "$repo_root" && exec mise exec -- node "$here/fake-google.ts" "$PORT" projected-token offmenu-tier1-test-TEST_TOKEN "$work/value") 2>"$work/fake.log" &
fake=$!
sleep 1

fetch() {
  docker run --rm --user 10001 --read-only --cap-drop ALL \
    --add-host "offmenu-egress-proxy.tier1-test.svc.cluster.local:host-gateway" \
    -v "$work/gcp:/var/run/offmenu/gcp:ro" -v "$work/out:/var/run/offmenu/secrets" \
    --entrypoint /bin/sh "$IMAGE" -c "$(cat "$work/script.sh" | sed "s/:3129\"/:$PORT\"/")" offmenu-secrets "$secrets_project" tier1-test "$@" 2>&1
}
fail=0
check() { if eval "$2"; then echo "PASS  $1"; else echo "FAIL  $1"; fail=1; fi; }

out="$(fetch TEST_TOKEN)"; rc=$?
echo "$out"
check "fetched: exit 0" "[[ $rc == 0 ]]"
check "the file is the value byte for byte" "cmp -s '$work/value' '$work/out/TEST_TOKEN'"
check "mode 0400" "[[ \$(stat -f %Lp '$work/out/TEST_TOKEN' 2>/dev/null || stat -c %a '$work/out/TEST_TOKEN') == 400 ]]"
check "the value is not in the output" "! grep -qF \"\$(cat '$work/value' | head -1)\" <<<\"\$out\""
out="$(fetch MISSING)" || true
echo "$out"
check "a secret with no value fails with its status" "grep -q 'MISSING: reading secret offmenu-tier1-test-MISSING failed: HTTP/1.1 404' <<<\"\$out\""
out="$(fetch bad-name)" || true
check "a bad name is refused" "grep -q 'not a secret name: bad-name' <<<\"\$out\""
printf 'wrong' >"$work/gcp/token"
out="$(fetch TEST_TOKEN)" || true
echo "$out"
check "a refused token exchange fails at once with its status" "grep -q 'token exchange refused: HTTP/1.1 400' <<<\"\$out\""
echo "== requests the fake saw"; sort "$work/fake.log" | uniq -c
[[ $fail == 0 ]] && echo "RESULT: PASS" || { echo "RESULT: FAIL"; exit 1; }
