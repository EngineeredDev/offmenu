#!/usr/bin/env bash
# Local proof of the restore logic, on the laptop, with no cloud: the generated pod's
# containers run as separate `docker run`s with the cluster's restrictions (uid 10001, read-only
# root, all capabilities dropped, no-new-privileges, /tmp as tmpfs), sharing a Docker volume as
# /data (the PVC) and a second volume as a `file://` replica (the bucket). The commands and
# arguments are the generator's (generator/generate.ts litestreamContainers), with the replica
# URL swapped for a file URL.
#
#   platform/sqlite/test/local-restore.sh <notes image> <litestream image>
#
# Steps: first start with an empty replica (no restore, the app creates the database); write a
# row; wait until a restore from the replica contains it; stop (app first, then Litestream); delete
# the volume; restore into a new empty volume; read the row back; stop again and start on the
# surviving volume (no restore). Removes every container and volume it created, also on failure.
set -euo pipefail

notes="${1:?notes image}" litestream="${2:?litestream image}"
run_id="offmenu-sqlite-local-$$"
data="$run_id-data" replica="$run_id-replica" check="$run_id-check"
url="file:///replica/notes/app.db"
secure=(--platform linux/amd64 --read-only --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges
  --tmpfs /tmp:rw,nosuid,nodev,size=64m --label "$run_id=1")

cleanup() {
  docker ps -aq --filter "label=$run_id=1" | xargs -r docker rm -f >/dev/null
  docker volume rm -f "$data" "$replica" "$check" >/dev/null 2>&1 || true
}
trap cleanup EXIT
step() { printf '\n== %s\n' "$*"; }

# fsGroup stand-in: the volumes belong to 10001, as the kubelet makes them with fsGroup 10001.
fresh_volume() {
  docker volume rm -f "$1" >/dev/null 2>&1 || true
  docker volume create "$1" >/dev/null
  docker run --rm --platform linux/amd64 --user 0 --label "$run_id=1" -v "$1:/v" --entrypoint chown "$notes" 10001:10001 /v
}
ls_() { docker run --rm --platform linux/amd64 --label "$run_id=1" -v "$data:/data" --entrypoint ls "$notes" -la /data; }
lite() { docker run --rm "${secure[@]}" -v "$data:/data" -v "$replica:/replica" "$litestream" "$@"; }

# The pod: init containers backup-check and restore, then the sidecar, then the app.
start_pod() {
  echo "-- init backup-check: litestream ltx -level 9 $url"
  lite ltx -level 9 "$url"
  echo "-- init restore: litestream restore -if-db-not-exists -if-replica-exists -integrity-check quick -o /data/app.db $url"
  lite restore -if-db-not-exists -if-replica-exists -integrity-check quick -o /data/app.db "$url"
  echo "-- sidecar: litestream replicate /data/app.db $url"
  docker run -d --name "$run_id-litestream" "${secure[@]}" -v "$data:/data" -v "$replica:/replica" \
    "$litestream" replicate /data/app.db "$url" >/dev/null
  echo "-- app"
  docker run -d --name "$run_id-app" "${secure[@]}" -v "$data:/data" -e DATABASE_PATH=/data/app.db \
    -e DATABASE_URL=file:/data/app.db -p 127.0.0.1::8080 "$notes" >/dev/null
  port="$(docker port "$run_id-app" 8080/tcp | head -1 | sed 's/.*://')"
  for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && return 0; sleep 1; done
  docker logs "$run_id-app"; exit 1
}
# Pod shutdown order with a native sidecar: the app gets SIGTERM and exits, then the sidecar.
stop_pod() {
  docker stop -t 10 "$run_id-app" >/dev/null
  echo "-- app log:"; docker logs "$run_id-app" 2>&1 | sed 's/^/   /'
  docker stop -t 30 "$run_id-litestream" >/dev/null
  echo "-- litestream log (last lines):"; docker logs "$run_id-litestream" 2>&1 | tail -6 | sed 's/^/   /'
  docker rm "$run_id-app" "$run_id-litestream" >/dev/null
}
# What a restore from the replica alone would contain right now (into a separate volume).
replica_rows() {
  fresh_volume "$check"
  docker run --rm "${secure[@]}" -v "$check:/data" -v "$replica:/replica" "$litestream" \
    restore -if-replica-exists -o /data/check.db "$url" >/dev/null 2>&1
  docker run --rm "${secure[@]}" -v "$check:/data" --entrypoint node "$notes" -e '
    const { existsSync } = require("node:fs");
    if (!existsSync("/data/check.db")) { console.log("[]"); process.exit(0); }
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/data/check.db", { readOnly: true });
    console.log(JSON.stringify(db.prepare("SELECT id, body FROM rows ORDER BY id").all()));'
}

step "1. first start: empty volume, empty replica (no restore; the app creates the database)"
fresh_volume "$data"
fresh_volume "$replica"
start_pod
curl -fsS "http://127.0.0.1:$port/rows"

step "2. write a row"
row="acceptance $(date -u +%Y-%m-%dT%H:%M:%SZ)"
written="$(date +%s)"
curl -fsS -X POST --data "$row" "http://127.0.0.1:$port/rows"

step "3. wait until the replica holds the row (restore from the replica alone, every second)"
for i in $(seq 1 60); do
  got="$(replica_rows)"
  if [[ "$got" == *"$row"* ]]; then echo "replica has the row after $(($(date +%s) - written)) s: $got"; break; fi
  [[ $i == 60 ]] && { echo "replica never got the row: $got"; exit 1; }
  sleep 1
done

step "4. stop the pod (app, then sidecar) and delete the volume"
stop_pod
docker volume rm "$data" >/dev/null && echo "volume $data deleted"
fresh_volume "$data"
echo "-- new empty volume:"; ls_

step "5. start on the empty volume: restore from the replica"
start_pod
echo "-- volume after restore and start:"; ls_
echo "-- GET /rows:"; got="$(curl -fsS "http://127.0.0.1:$port/rows")"; echo "$got"
[[ "$got" == *"$row"* ]] || { echo "FAIL: row missing after restore"; exit 1; }
echo "PASS: the row survived deleting the volume"

step "6. replication continues after a restore: a second row reaches the replica"
curl -fsS -X POST --data "second row" "http://127.0.0.1:$port/rows"
for i in $(seq 1 60); do
  got="$(replica_rows)"
  if [[ "$got" == *"second row"* ]]; then echo "replica: $got"; break; fi
  [[ $i == 60 ]] && { echo "replica never got the second row: $got"; exit 1; }
  sleep 1
done

step "7. stop and start on the surviving volume: no restore"
stop_pod
start_pod
got="$(curl -fsS "http://127.0.0.1:$port/rows")"; echo "$got"
[[ "$got" == *"second row"* ]] || { echo "FAIL: second row missing"; exit 1; }
stop_pod
echo
echo "PASS: all steps"
