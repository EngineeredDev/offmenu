#!/usr/bin/env bash
# What a restore from the bucket ALONE would hold right now: restores gs://<bucket>/<app>/app.db
# into a throwaway Docker volume on this laptop, with Litestream at the platform's digest and your
# own Application Default Credentials (read-only use: list and get), then prints the rows of the
# `rows` table as JSON. The acceptance test waits on this before deleting anything.
# Nothing in GCP or the cluster changes; the volume is removed.
#
#   platform/sqlite/test/replica-rows.sh <app> [<litestream image>]
#
# Default image: the upstream image by the same digest as the configuration's sqlite.litestreamImage
# (the mirror in the registry is the same digest). The bucket and project come from the platform
# configuration ($OFFMENU_CONFIG, else generator/platform.json; platform/config.sh). Needs `gcloud auth application-default login` (the Terraform
# wrapper needs it too).
set -euo pipefail

app="${1:?app name}"
[[ "$app" =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ ]] || { echo "not an app name: $app" >&2; exit 2; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
source "$repo_root/platform/config.sh"
bucket="$(config sqlite.backupBucket)"
project="$(config gcp.project)"
litestream_image="$(config sqlite.litestreamImage)"
digest="${litestream_image#*@}"
litestream="${2:-docker.io/litestream/litestream@$digest}"
adc="${CLOUDSDK_CONFIG:-$HOME/.config/gcloud}/application_default_credentials.json"
[[ -f "$adc" ]] || { echo "no Application Default Credentials at $adc" >&2; exit 2; }
node_image="node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5"

volume="offmenu-replica-rows-$$"
trap 'docker volume rm -f "$volume" >/dev/null 2>&1 || true' EXIT
docker volume create "$volume" >/dev/null
docker run --rm --platform linux/amd64 --user 0 -v "$volume:/v" --entrypoint chown "$node_image" 10001:10001 /v
docker run --rm --platform linux/amd64 --read-only --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,size=64m -v "$volume:/data" -v "$adc:/adc.json:ro" -e GOOGLE_APPLICATION_CREDENTIALS=/adc.json \
  -e GOOGLE_CLOUD_PROJECT="$project" \
  "$litestream" restore -if-replica-exists -o /data/check.db "gs://$bucket/$app/app.db" >&2
docker run --rm --platform linux/amd64 --read-only --user 10001:10001 --cap-drop ALL -v "$volume:/data:ro" \
  --entrypoint node "$node_image" -e '
    const { existsSync } = require("node:fs");
    if (!existsSync("/data/check.db")) { console.log("[] (no replica)"); process.exit(0); }
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/data/check.db", { readOnly: true });
    console.log(JSON.stringify(db.prepare("SELECT id, body, created FROM rows ORDER BY id").all()));'
