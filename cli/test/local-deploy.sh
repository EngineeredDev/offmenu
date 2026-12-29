#!/usr/bin/env bash
# `offmenu deploy`, `status`, `publish` and `log` on a fresh `offmenu up`, end to end, on this
# machine's Docker. Like
# cli/test/local-up-down.sh it runs the real commands against the real local profile names (cluster
# offmenu-local, container offmenu-local-registry, folder ~/.local/state/offmenu-local), so it starts only when none
# of them exists, and leaves none behind.
#
#   cli/test/local-deploy.sh                                   ports 80 and 5001 (examples/config/local.json)
#   PORT=18080 REGISTRY_PORT=15001 cli/test/local-deploy.sh    other laptop ports, through a copy of the template
#   KEEP=1 cli/test/local-deploy.sh                            stop after round 1's checks, installation kept
#
# Round 1: up from clean (timed, with the portal; limit 300 s); deploy the static sample (examples/quickstart/site)
# and the SQLite sample (platform/sqlite/test/notes) from examples/quickstart/apps; visits as alice (group team-a),
# as bob (group team-b) and with no identity, each to 127.0.0.1:<port> with a Host header; the portal's list for
# both; status and log; a second deploy of an unchanged app (no new release); a publish with nothing changed (uploads
# nothing); a redeploy of a changed static app (time to serve measured); a second up (the portal's digest is the same,
# nothing is released again); sleep and wake of notes with the controller's local annotation prefix; the refusals of
# init, secret, a template configuration and another context; down; nothing left. Round 2: up from clean again
# (timed), down.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$repo_root"
LIMIT=300
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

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

timed_up() { # timed_up <round>: up from clean with its own output, the per-step timings, the total
  local start end total
  start=$(date +%s)
  offmenu up --verbose --config "$TEMPLATE" | tee "$work/up-$1.txt"
  end=$(date +%s)
  echo "round $1: up took $((end - start)) s by the wall clock"
  grep -E '^ ?[0-9]+  ' "$work/up-$1.txt" | sed -E 's/^( ?[0-9]+  [^:]+):.*  ([0-9.]+ s)$/  timing: \1  \2/'
  total="$(sed -n 's/^up: done in \([0-9.]*\) s$/\1/p' "$work/up-$1.txt")"
  check "round $1: up finished, total $total s, under $LIMIT s" awk -v t="$total" -v l="$LIMIT" 'BEGIN { exit !(t != "" && t < l) }'
}

log_has() { offmenu log "$1" | grep -q -- "$2"; }
replicas() { k -n notes get deploy notes -o jsonpath='{.spec.replicas}'; }
has_replicas() { [[ "$(replicas)" == "$1" ]]; }
notes_answers() { [[ "$(status_of alice notes /rows)" == 200 ]]; }

step "0. preconditions: nothing of the local profile exists"
show_clean
if ! clean; then
  echo "something named offmenu-local exists already; this test touches nothing it did not create. Remove it (offmenu down) first." >&2
  exit 2
fi
docker volume ls -q | LC_ALL=C sort >"$work/volumes-before"
echo "Docker $(docker version --format '{{.Server.Version}}'), $(docker info --format '{{.OperatingSystem}} {{.Architecture}}'); ports 127.0.0.1:$PORT and 127.0.0.1:$REGISTRY_PORT; template $TEMPLATE"

step "1. round 1: up from clean (with the portal)"
timed_up 1
export OFFMENU_CONFIG="$STATE/config.json"
check "up deployed the portal through offmenu deploy portal" grep -q "portal: deployed by offmenu deploy portal; http://portal.offmenu.localhost$SUFFIX/" "$work/up-1.txt"
check "up printed the commands that deploy the two samples" grep -q "deploy notes --context platform/sqlite/test/notes" "$work/up-1.txt"
check "the portal's release is by digest, from the local registry" grep -q "pushed: registry.offmenu.localhost/offmenu/portal@sha256:" "$work/up-1.txt"
check "the portal pod is ready" test "$(k -n portal get deploy portal -o jsonpath='{.status.readyReplicas}')" = 1
login alice@example.com team-a alice
login bob@example.com team-b bob
check "the portal answers alice with 200" test "$(status_of alice portal /)" = 200
check "the portal answers with no identity 401" test "$(status_of none portal /)" = 401

step "2. deploy the static sample and the SQLite sample from examples/quickstart/apps"
start=$(date +%s)
offmenu deploy site --dist examples/quickstart/site | tee "$work/deploy-site.txt"
echo "deploy site took $(($(date +%s) - start)) s"
check "the static deploy printed its URL" grep -q "^url: http://site.offmenu.localhost$SUFFIX/$" "$work/deploy-site.txt"
check "the static deploy was recorded as local@offmenu.localhost, with no gcloud account" grep -q "deployer: local@offmenu.localhost" "$work/deploy-site.txt"
start=$(date +%s)
offmenu deploy notes --context platform/sqlite/test/notes | tee "$work/deploy-notes.txt"
echo "deploy notes took $(($(date +%s) - start)) s"
check "the SQLite deploy printed its URL" grep -q "^url: http://notes.offmenu.localhost$SUFFIX/$" "$work/deploy-notes.txt"
check "the image was built for the node's platform" grep -q "contract: linux/$(docker info --format '{{.Architecture}}' | sed 's/aarch64/arm64/;s/x86_64/amd64/')," "$work/deploy-notes.txt"
check "the push went to the local registry with no login" bash -c "grep -q 'pushed: registry.offmenu.localhost/offmenu/notes@sha256:' '$work/deploy-notes.txt' && ! grep -q 'logged in' '$work/deploy-notes.txt'"
check "Flux was asked to reconcile now" grep -q "asked Flux to reconcile now" "$work/deploy-notes.txt"
check "no image tag of the deploy is left on this laptop" bash -c "! docker images --format '{{.Repository}}' | grep -q '^127.0.0.1:$REGISTRY_PORT/offmenu/notes\$'"

step "3. visits: alice (team-a), bob (team-b), no identity; every request to 127.0.0.1:$PORT with a Host header"
echo "alice  site:  $(visit alice site / | tr '\n' ' ' | cut -c1-100)"
page="$(curl -s -m 15 -b "$work/alice.jar" -H "Host: site.offmenu.localhost$SUFFIX" -w ' [%{http_code}]' "http://127.0.0.1:$PORT/")"
check "alice: the static app answers 200 with its page" contains "$page" '<h1>offmenu sample site</h1>'
check "alice: the static app's status is 200" contains "$page" '[200]'
post="$(visit alice notes /rows -X POST -d 'a row from alice')"
echo "alice  notes POST /rows: $post"
check "alice: notes answers POST /rows (201 Created)" grep -q '\[201\]$' <<<"$post"
get="$(visit alice notes /rows)"
echo "alice  notes GET /rows:  $get"
check "alice: notes answers GET /rows with the row" contains "$get" 'a row from alice'
check "alice: that answer was 200" contains "$get" '[200]'
who="$(visit alice notes /whoami)"
echo "alice  notes GET /whoami: $who"
check "alice: the app saw X-User: alice@example.com" contains "$who" '"user":"alice@example.com"'
check "bob: the static app answers 200" test "$(status_of bob site /)" = 200
check "bob: notes answers GET 403" test "$(status_of bob notes /rows)" = 403
check "bob: notes answers POST 403" test "$(status_of bob notes /rows -X POST -d x)" = 403
check "no identity: the static app answers 401" test "$(status_of none site /)" = 401
check "no identity: notes answers 401" test "$(status_of none notes /rows)" = 401
check "a forged X-User and no identity: 401" test "$(status_of none site / -H 'X-User: alice@example.com')" = 401

step "4. the portal lists what the visitor may open"
list() { curl -s -m 15 -b "$work/$1.jar" -H "Host: portal.offmenu.localhost$SUFFIX" "http://127.0.0.1:$PORT/" | grep -o '<h2><a href="[^"]*"' | sed 's/.*href="//;s/"$//' | LC_ALL=C sort | tr '\n' ' '; }
alice_list="$(list alice)"
bob_list="$(list bob)"
echo "alice sees: $alice_list"
echo "bob sees:   $bob_list"
check "the portal lists notes, portal and site for alice, with the local URLs" test "$alice_list" = "http://notes.offmenu.localhost$SUFFIX/ http://portal.offmenu.localhost$SUFFIX/ http://site.offmenu.localhost$SUFFIX/ "
check "the portal hides the group-limited notes from bob" test "$bob_list" = "http://portal.offmenu.localhost$SUFFIX/ http://site.offmenu.localhost$SUFFIX/ "
mine="$(curl -s -m 15 -b "$work/alice.jar" -H "Host: portal.offmenu.localhost$SUFFIX" "http://127.0.0.1:$PORT/mine")"
check "the portal's /mine says 'no visit data'" contains "$mine" 'no visit data'
check "the portal's /mine shows alice's deploys" contains "$mine" 'sha256:'
check "the portal's /mine calls nothing unavailable" lacks "$mine" 'unavailable'

step "5. status and log"
for app in site notes; do
  offmenu status "$app" | tee "$work/status-$app.txt"
  offmenu log "$app" | tee "$work/log-$app.txt"
done
check "status site: in sync, with its local URL" bash -c "grep -q 'state:     in sync' '$work/status-site.txt' && grep -q 'url:       http://site.offmenu.localhost$SUFFIX/' '$work/status-site.txt'"
check "status notes: in sync, owner flux, with its local URL" bash -c "grep -q 'state:     in sync: running the recorded release' '$work/status-notes.txt' && grep -q 'owner flux' '$work/status-notes.txt' && grep -q 'url:       http://notes.offmenu.localhost$SUFFIX/' '$work/status-notes.txt'"
check "status notes: the deploy is 'by you', the Litestream backup is current" bash -c "grep -q 'by you' '$work/status-notes.txt' && grep -q 'backup current' '$work/status-notes.txt'"
check "log notes: one container record, by you" bash -c "grep -q '(1 record)' '$work/log-notes.txt' && grep -q 'container .* you' '$work/log-notes.txt'"
check "log site: one static record" grep -q "(1 record)" "$work/log-site.txt"
offmenu status | tee "$work/status-all.txt" >/dev/null
check "status with no app lists the three apps" bash -c "grep -q '^portal\$' '$work/status-all.txt' && grep -q '^site\$' '$work/status-all.txt' && grep -q '^notes\$' '$work/status-all.txt'"

step "6. a second deploy of an unchanged app, and a publish with nothing changed"
offmenu deploy notes --context platform/sqlite/test/notes | tee "$work/deploy-notes-2.txt"
check "the unchanged deploy writes no new release and no deploy record" grep -q "no new release record and no deploy record are written" "$work/deploy-notes-2.txt"
check "it uploads nothing" grep -Eq "^ *nothing to upload" "$work/deploy-notes-2.txt"
check "it ends in sync, with the same image running" grep -q "^rolled out in" "$work/deploy-notes-2.txt"
check "the log still holds one record" log_has notes '(1 record)'
check "notes still answers alice, and the row is there" contains "$(visit alice notes /rows)" 'a row from alice'
offmenu publish | tee "$work/publish-2.txt" >/dev/null
check "publish with nothing changed uploads nothing and asks Flux for nothing" bash -c "grep -q '^nothing to upload' '$work/publish-2.txt' && ! grep -q 'asked Flux' '$work/publish-2.txt'"

step "7. a redeploy of a changed static app: the time until it is served"
cp -R examples/quickstart/site "$work/site2"
built="built-$(date +%s)"
echo "<!-- $built -->" >>"$work/site2/index.html"
start=$(date +%s)
offmenu deploy site --dist "$work/site2" | tee "$work/deploy-site-2.txt"
served=$(($(date +%s) - start))
echo "the changed site was live $served s after the deploy command started (the fetcher polls every 30 s)"
check "the changed content is what the app now serves" contains "$(visit alice site /)" "$built"
check "it was served within 60 s" test "$served" -le 60
check "log site: two records now" log_has site '(2 records)'

step "8. a second up: the portal's digest is the same, nothing is released again"
portal_before="$(k -n portal get deploy portal -o jsonpath='{.spec.template.spec.containers[0].image}')"
release_before="$(offmenu log portal | grep -c ' container ')"
timed_again() {
  local start
  start=$(date +%s)
  offmenu up --verbose --config "$TEMPLATE" | tee "$work/up-again.txt" >/dev/null
  echo "the second up took $(($(date +%s) - start)) s: $(grep '^up: done' "$work/up-again.txt")"
}
timed_again
portal_after="$(k -n portal get deploy portal -o jsonpath='{.spec.template.spec.containers[0].image}')"
echo "portal image before: $portal_before"
echo "portal image after:  $portal_after"
check "the portal's image is the same digest after a second up" test "$portal_before" = "$portal_after"
check "the second up wrote no new release record for the portal" grep -q "no new release record and no deploy record are written" "$work/up-again.txt"
check "the portal's deploy log still holds the same number of records" test "$(offmenu log portal | grep -c ' container ')" = "$release_before"
check "the second up uploaded nothing for the portal" grep -Eq "^ *nothing to upload" "$work/up-again.txt"
check "alice still gets 200 from the static app after the second up" test "$(status_of alice site /)" = 200
check "alice still gets 200 from notes after the second up" notes_answers
check "alice still gets 200 from the portal after the second up" test "$(status_of alice portal /)" = 200

step "9. sleep and wake of notes: the controller reads the local annotation prefix"
check "the controller's Deployment sets OFFMENU_ANNOTATION_PREFIX to the configuration's prefix" \
  test "$(k -n offmenu-sleep get deploy controller -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="OFFMENU_ANNOTATION_PREFIX")].value}')" = offmenu.localhost/
sleep_record() { # sleep_record write | remove: through the same route the CLI uses
  mise exec -- node --input-type=module -e "
    import { loadConfig } from '$repo_root/config/load.ts';
    import { withStorageForward, storageGcloudFor } from '$repo_root/infra/scripts/storage-local.ts';
    import { deleteRecord, readSleepRecords, writeSleepRecord } from '$repo_root/infra/scripts/reaper-records.ts';
    const config = loadConfig();
    await withStorageForward(config, async (base) => {
      const gcloud = storageGcloudFor(config, { base });
      if (process.argv[1] === 'write') await writeSleepRecord(config.manifests.bucket, 'notes', { v: 1, asleepSince: new Date().toISOString(), reason: 'test', idleDays: null }, '0', { gcloud });
      else await deleteRecord(config.manifests.bucket, 'sleep', 'notes', (await readSleepRecords(config.manifests.bucket, { gcloud })).generations.notes, { gcloud });
    });
  " "$1"
}
sleep_record write
offmenu publish | grep -E 'apps changed|rsync|asked'
check "the Deployment goes to 0 replicas" wait_for 90 has_replicas 0
check "as bob (not allowed): 403" test "$(status_of bob notes /rows)" = 403
sleep 12
check "after 12 s the app is still asleep" has_replicas 0
first="$(status_of alice notes /rows)"
echo "alice's first visit to the sleeping app: $first"
check "as alice: the first visit gets Envoy's 503 (the waking page)" test "$first" = 503
check "alice's visit wakes it: 200 within 120 s" wait_for 120 notes_answers
check "the row is still there after the wake" contains "$(visit alice notes /rows)" 'a row from alice'
k -n offmenu-sleep logs deploy/controller --tail 4
sleep_record remove
offmenu publish | grep -E 'apps changed|rsync|asked'
sleep 15
check "after the record is removed and published, the Deployment keeps one replica" has_replicas 1

step "9b. tier 1 with Kubernetes Secrets, the local default"
# A tier 1 app that serves the sha256 of its one secret file; the value goes only on standard input.
T="$work/tier1-apps"
mkdir -p "$T" "$work/vault"
cp examples/quickstart/apps/*.yaml "$T/"
cat >"$T/vault.yaml" <<'MANIFEST'
name: vault
description: A tier 1 test app that reads one secret.
owner: alice@example.com
tier: 1
source:
  laptop: true
type: container
port: 8080
access:
  users:
    - alice@example.com
egress:
  hosts:
    - example.com
secrets:
  - API_TOKEN
MANIFEST
cat >"$work/vault/Dockerfile" <<'DOCKERFILE'
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm \
  /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY server.ts /app/server.ts
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["node", "/app/server.ts"]
DOCKERFILE
cat >"$work/vault/server.ts" <<'SERVER'
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
createServer((_req, res) => {
  const value = readFileSync("/var/run/offmenu/secrets/API_TOKEN");
  res.writeHead(200, { "content-type": "text/plain" }).end(createHash("sha256").update(value).digest("hex"));
}).listen(8080);
SERVER
token="local-test-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
expected="$(printf '%s' "$token" | shasum -a 256 | cut -d' ' -f1)"
check "a tier 1 manifest passes offmenu validate with providers.secrets kubernetes" offmenu validate "$T/vault.yaml"
offmenu deploy vault --context "$work/vault" --apps "$T" --no-wait | tail -3
vault_namespace() { k get namespace vault >/dev/null 2>&1; }
check "Flux created the tier 1 app's namespace" wait_for 120 vault_namespace
printf '%s' "$token" | offmenu secret set vault API_TOKEN --apps "$T" | tail -1
offmenu secret list vault --apps "$T" | tee "$work/secret-list.txt"
check "offmenu secret list shows API_TOKEN set" grep -q 'API_TOKEN' "$work/secret-list.txt"
vault_ready() { [[ "$(k -n vault get deploy vault -o jsonpath='{.status.readyReplicas}')" == 1 ]]; }
check "the tier 1 app starts once its secret has a value" wait_for 300 vault_ready
# Envoy may take a few seconds after the pod is ready to route the new host.
alice_reads_secret() { [[ "$(visit alice vault / | sed -E 's/ \[[0-9]{3}\]$//')" == "$expected" ]]; }
check "alice gets the sha256 of the value she set, from the app's secret file" wait_for 60 alice_reads_secret
check "the value is in no output of the run" bash -c "! grep -r -q -F '$token' '$work'"

step "9c. who may reach the S3 server, and with what"
# s3_status <who: none|litestream|admin> <method> <bucket purpose> [key]: the server's HTTP status through the CLI's
# own port-forward; "litestream" signs with this installation's Litestream pair, "public" with the stand-in in the source, "admin" with the
# installation's key pair from the state folder (read here, never printed). No key: a listing.
s3_status() {
  mise exec -- node --input-type=module -e "
    import { loadConfig } from '$repo_root/config/load.ts';
    import { bucketsByPurpose, localCredentials, withStorageForward } from '$repo_root/infra/scripts/storage-local.ts';
    import { signS3Request } from '$repo_root/providers/storage/sigv4.ts';
    const [who, method, purpose, key] = process.argv.slice(1);
    const config = loadConfig();
    const bucket = bucketsByPurpose(config)[purpose];
    const publicPair = { accessKeyId: 'offmenu-local-unsigned', secretAccessKey: 'offmenu-local-unsigned' };
    await withStorageForward(config, async (base) => {
      const host = new URL(base).host;
      const path = '/' + bucket + (key ? '/' + key : '');
      const search = key ? '' : '?list-type=2';
      const body = method === 'PUT' ? Buffer.from('x') : null;
      const credentials = who === 'litestream'
        ? config.local.litestreamKey
        : who === 'public' ? publicPair
        : who === 'admin' ? localCredentials(config) : null;
      const headers = credentials
        ? signS3Request({ method, host, path, search, headers: {}, body, region: config.s3.region, credentials, now: new Date() })
        : {};
      const answer = await fetch(base + path + search, { method, headers, ...(body ? { body } : {}) });
      console.log(answer.status);
    });
  " "$@"
}
check "control: an unsigned read of the generator's marker in the manifests bucket is 200" test "$(s3_status none GET manifests offmenu/.offmenu-generated)" = 200
# Signer controls, before the 403s below: if this script's own signing were wrong, every signed request would get 403
# (SignatureDoesNotMatch) and those checks would pass for the wrong reason. The SQLite backup bucket is the one both
# pairs may write, and no reader lists it outside an app's own prefix.
ok_delete() { [[ "$1" == 200 || "$1" == 204 ]]; }
check "control: a PUT signed with the installation's key pair to the SQLite backup bucket is 200" test "$(s3_status admin PUT sqliteBackups e2e-signer/admin)" = 200
check "control: deleting it with the installation's key pair succeeds" ok_delete "$(s3_status admin DELETE sqliteBackups e2e-signer/admin)"
check "control: a PUT signed with Litestream's pair to the SQLite backup bucket is 200" test "$(s3_status litestream PUT sqliteBackups e2e-signer/litestream)" = 200
check "control: deleting it with Litestream's pair succeeds" ok_delete "$(s3_status litestream DELETE sqliteBackups e2e-signer/litestream)"
check "the stand-in pair in the source is refused on the SQLite backup bucket" test "$(s3_status public PUT sqliteBackups e2e-signer/public)" = 403
check "an unsigned PUT to the manifests bucket is 403" test "$(s3_status none PUT manifests offmenu/e2e-unsigned.yaml)" = 403
for purpose in manifests static deployLog accessLog; do
  check "a PUT signed with Litestream's pair to the $purpose bucket is 403" test "$(s3_status litestream PUT "$purpose" e2e-placeholder/x)" = 403
done
check "an unsigned GET in the SQLite backup bucket is 403" test "$(s3_status none GET sqliteBackups notes/app.db/ltx/0/x)" = 403
check "an unsigned LIST of the SQLite backup bucket is 403" test "$(s3_status none GET sqliteBackups)" = 403
# reach <namespace> <port>: "open" or "closed", from a short-lived pod in that namespace (the static base image, which
# the node already holds, and its BusyBox nc), straight to the storage pod's address.
storage_ip="$(k -n offmenu-storage get pod -l app.kubernetes.io/name=storage -o jsonpath='{.items[0].status.podIP}')"
nc_image="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).staticBaseImage)' "$STATE/config.json")"
reach() {
  local name="reach-$RANDOM"
  k -n "$1" run "$name" --image="$nc_image" --restart=Never --quiet --rm -i --overrides="$(mise exec -- node -e '
    const [name, image, ip, port] = process.argv.slice(1);
    console.log(JSON.stringify({ spec: {
      automountServiceAccountToken: false,
      securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } },
      containers: [{ name, image, command: ["sh", "-c", `nc -z -w 3 ${ip} ${port} && echo open || echo closed`],
        securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
        resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { cpu: "100m", memory: "32Mi" } } }] } }));
  ' "$name" "$nc_image" "$storage_ip" "$2")" 2>/dev/null | grep -E '^(open|closed)$' | tail -1
}
echo "storage pod $storage_ip; from notes: 4443 $(reach notes 4443), 14443 $(reach notes 14443); from vault: 4443 $(reach vault 4443); from default: 4443 $(reach default 4443), 14443 $(reach default 14443)"
check "control: a pod in an app namespace with allow-storage-egress (notes) reaches the S3 port 4443" test "$(reach notes 4443)" = open
check "a pod in an app namespace with allow-storage-egress (notes) cannot reach the S3 gRPC port 14443" test "$(reach notes 14443)" = closed
check "a pod in an app namespace without allow-storage-egress (vault) cannot reach 4443" test "$(reach vault 4443)" = closed
check "a pod in a namespace that is not an app's (default) cannot reach 4443" test "$(reach default 4443)" = closed
check "a pod in a namespace that is not an app's (default) cannot reach 14443" test "$(reach default 14443)" = closed

step "10. what the local profile refuses"
for command in "init site --repo $work"; do
  out="$(offmenu $command 2>&1)" && status=0 || status=$?
  echo "offmenu $command: exit $status: $out"
  check "offmenu ${command%% *} refuses the local profile with one line" test "$status" = 2 -a "$(wc -l <<<"$out" | tr -d ' ')" = 1
done
out="$(offmenu status --config examples/config/local.json 2>&1)" && status=0 || status=$?
echo "offmenu status --config examples/config/local.json: exit $status: $out"
check "a command given the template, not the configuration up wrote, refuses with one line" test "$status" = 2 -a "$(wc -l <<<"$out" | tr -d ' ')" = 1
check "the line says which file to use" grep -q "use the file up wrote" <<<"$out"
out="$(offmenu status --kube-context offmenu 2>&1)" && status=0 || status=$?
echo "offmenu status --kube-context offmenu: exit $status: $out"
check "another kube context is refused" test "$status" = 2

if [[ "${KEEP:-}" == 1 ]]; then
  echo "KEEP=1: the installation is kept; remove it with: mise exec -- node cli/offmenu.ts down"
  exit 0
fi

step "11. down: nothing is left"
tags="$(mise exec -- node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).images.join(" "))' "$STATE/up.json")"
offmenu down | tee "$work/down-1.txt"
unset OFFMENU_CONFIG
show_clean
check "nothing of the local profile is left" clean
for tag in $tags; do check "image tag $tag removed" bash -c "! docker image inspect '$tag' >/dev/null 2>&1"; done
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
echo "volumes added since the start: $(comm -13 "$work/volumes-before" "$work/volumes-after" | tr '\n' ' ')(end)"
check "no new Docker volume" test -z "$(comm -13 "$work/volumes-before" "$work/volumes-after")"
check "no image tag of this installation is left on this laptop" bash -c "[[ -z \"\$(docker images --format '{{.Repository}}' | grep -E '^127\\.0\\.0\\.1:$REGISTRY_PORT/' || true)\" ]]"

step "12. round 2: up from clean again, then down"
timed_up 2
offmenu down
show_clean
check "round 2: nothing of the local profile is left" clean
docker volume ls -q | LC_ALL=C sort >"$work/volumes-after"
check "round 2: no new Docker volume" test -z "$(comm -13 "$work/volumes-before" "$work/volumes-after")"

echo
echo "round 1: $(grep '^up: done' "$work/up-1.txt"); round 2: $(grep '^up: done' "$work/up-2.txt"); second up: $(grep '^up: done' "$work/up-again.txt")"
echo "ok: $pass checks passed"
