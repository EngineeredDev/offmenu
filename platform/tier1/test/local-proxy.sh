#!/usr/bin/env bash
# Local test of the tier 1 egress proxy with the test app. Docker only, no cluster, no
# cloud: everything it creates is named offmenu-t1-local-* and removed at the end.
#
#   platform/tier1/test/local-proxy.sh            build, run, check, clean up
#   KEEP=1 platform/tier1/test/local-proxy.sh     leave the containers for inspection
#
# The proxy runs the generator's own Envoy configuration for platform/tier1/test/apps/tier1-test.yaml
# (allowlist: example.com) in the pinned Envoy image, as the cluster runs it (uid 10001, read-only
# root, no capabilities). The app runs the test app image with the variables the generator gives
# it, on a Docker network with no route out (--internal), which stands in for its NetworkPolicy:
# only the proxy, which is also on the default network, can reach the internet. A test value in a
# tmpfs stands in for the secrets volume. Needs the internet for example.com and example.org.
# Expect: every case of GET /egress passes, and GET /secret reports the test value's sha256.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
P=offmenu-t1-local
NET="$P-net"
work="$(mktemp -d)"
chmod 755 "$work"
if docker container inspect "$P-proxy" >/dev/null 2>&1 || docker container inspect "$P-app" >/dev/null 2>&1 || docker network inspect "$NET" >/dev/null 2>&1; then
  echo "a container or network named $P-* already exists; this script did not make it and would delete it at the end. Remove it first" >&2
  exit 1
fi
cleanup() {
  if [[ "${KEEP:-}" != 1 ]]; then
    docker rm -f "$P-proxy" "$P-app" >/dev/null 2>&1 || true
    docker network rm "$NET" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

PROXY_IMAGE="$(cd "$repo_root" && mise exec -- node -p 'JSON.parse(require("fs").readFileSync("generator/platform.json","utf8")).tier1.proxyImage')"
(cd "$repo_root" && mise exec -- node --input-type=module -e "
import { readFileSync, writeFileSync } from 'node:fs';
import { egressProxyConfig, proxyEnv } from './generator/generate.ts';
import { normalize, parseYaml } from './manifest/validate.ts';
const config = JSON.parse(readFileSync('generator/platform.json', 'utf8'));
const m = normalize(parseYaml(readFileSync('platform/tier1/test/apps/tier1-test.yaml', 'utf8')));
writeFileSync('$work/envoy.json', JSON.stringify(egressProxyConfig(m.name, m.egress.hosts, m.secrets, config)));
// The app's variables, with the proxy's local name in place of its cluster Service name.
writeFileSync('$work/app.env', proxyEnv(m.name).map((e) => e.name + '=' + e.value.replace('offmenu-egress-proxy.tier1-test.svc.cluster.local', '$P-proxy')).join('\n') + '\n');
")
chmod 644 "$work/envoy.json" "$work/app.env"

docker build -q -t "$P-app:test" "$here/tier1-test" >/dev/null
docker network create --internal "$NET" >/dev/null
docker run -d --name "$P-proxy" --network bridge --user 10001 --read-only --cap-drop ALL \
  -v "$work:/etc/offmenu-egress:ro" "$PROXY_IMAGE" \
  --config-path /etc/offmenu-egress/envoy.json --disable-hot-restart --log-level warning >/dev/null
docker network connect "$NET" "$P-proxy"
docker run -d --name "$P-app" --network "$NET" --user 10001 --read-only --cap-drop ALL \
  --tmpfs /var/run/offmenu/secrets:uid=10001,mode=0700 --env-file "$work/app.env" "$P-app:test" >/dev/null
VALUE="local-test-value-$(date +%s)"
printf '%s' "$VALUE" | docker exec -i "$P-app" sh -c 'cat > /var/run/offmenu/secrets/TEST_TOKEN && chmod 0400 /var/run/offmenu/secrets/TEST_TOKEN'
sleep 3

fail=0
want="$(printf '%s' "$VALUE" | shasum -a 256 | cut -d' ' -f1)"
secret="$(docker exec "$P-app" wget -Y off -qO- http://127.0.0.1:8080/secret)"
echo "GET /secret: $secret"
if [[ "$secret" == *"\"sha256\": \"$want\""* && "$secret" != *"$VALUE"* ]]; then echo "PASS  secret hash matches, value not shown"; else echo "FAIL  secret"; fail=1; fi
egress="$(docker exec "$P-app" wget -Y off -qO- -T 120 http://127.0.0.1:8080/egress)"
printf '%s\n' "$egress"
if [[ "$egress" == *'"allPass": true'* ]]; then echo "PASS  every outbound case"; else echo "FAIL  outbound cases"; fail=1; fi
sleep 2
echo "== proxy log (offmenu-egress lines)"
docker logs "$P-proxy" 2>&1 | grep '"log_type":"offmenu-egress"' || true
[[ $fail == 0 ]] && echo "RESULT: PASS" || { echo "RESULT: FAIL"; exit 1; }
