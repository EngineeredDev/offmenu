// The pure parts of the services maintenance commands (act.ts): the Postgres upgrade
// pod and its two scripts, snapshot names and labels. No I/O.
import type { Container, PodSpec } from "../../generator/generate.ts";
import { SERVICES, annotationKey } from "../../generator/generate.ts";
import { backupLabelOf } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { serviceImage } from "../../manifest/services.ts";

/** backupSnapshot(): a VolumeSnapshot of the app's claim `data`. */
export interface VolumeSnapshot {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace: string; labels: Record<string, string> };
  spec: { volumeSnapshotClassName: string; source: { persistentVolumeClaimName: string } };
}

/** upgradePod(): the one-off Postgres upgrade pod. */
export interface UpgradePod {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace: string; labels: Record<string, string> };
  spec: PodSpec & { restartPolicy: string; initContainers: Container[] };
}

/** The annotation and label keys and the snapshot class these commands use, from the configuration. */
export interface MaintenanceKeys {
  /** On Flux's Kustomization while a command has it suspended: which app and action. */
  maintenance: string;
  /** On a backup VolumeSnapshot: its kind (SNAPSHOT_KINDS). */
  backup: string;
  postgresFrom: string;
  postgresTo: string;
  asleepSince: string;
  /** platform/services/backup/volumesnapshotclass.yaml: deletionPolicy Delete, so deleting a backup VolumeSnapshot deletes its disk snapshot (archive snapshots use snapshots.archiveClass, Retain). */
  backupClass: string;
}

export function maintenanceKeys(config: Pick<PlatformConfig, "annotationPrefix" | "snapshots">): MaintenanceKeys {
  return {
    maintenance: annotationKey(config, "maintenance"),
    // The key of snapshots.backupLabel, which the backup job and its admission policy read too.
    backup: backupLabelOf(config).key,
    postgresFrom: annotationKey(config, "postgresFrom"),
    postgresTo: annotationKey(config, "postgresTo"),
    asleepSince: annotationKey(config, "asleepSince"),
    backupClass: config.snapshots.backupClass,
  };
}

// Kinds of snapshots in an app's namespace (the label's value). scheduled: the daily job's
// (platform/services/backup); manual: --backup-now and the safety snapshot a restore takes first;
// pre-upgrade: taken by --pg-upgrade with the app stopped, deleted by --pg-confirm or --pg-rollback.
export const SNAPSHOT_KINDS: string[] = ["scheduled", "manual", "pre-upgrade"];

const stamp = (now: number) =>
  new Date(now)
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[^0-9TZ]/g, "")
    .toLowerCase();
export const manualSnapshotName = (now: number): string => `manual-${stamp(now)}`;
export const preUpgradeName = (from: number, to: number): string => `pre-upgrade-${from}-to-${to}`;
export const upgradePodName = (from: number, to: number): string => `pg-upgrade-${from}-to-${to}`;

/** A VolumeSnapshot of claim `data` in the backup class, with its kind label (and labels). */
export function backupSnapshot(keys: MaintenanceKeys, app: string, name: string, kind: string, labels: Record<string, string> = {}): VolumeSnapshot {
  if (!SNAPSHOT_KINDS.includes(kind)) throw new Error(`not a snapshot kind: ${kind}`);
  return {
    apiVersion: "snapshot.storage.k8s.io/v1",
    kind: "VolumeSnapshot",
    metadata: { name, namespace: app, labels: { "app.kubernetes.io/part-of": "offmenu", [keys.backup]: kind, ...labels } },
    spec: { volumeSnapshotClassName: keys.backupClass, source: { persistentVolumeClaimName: "data" } },
  };
}

// Run as `bash -c DUMP_SCRIPT offmenu-pg-dump <from> <to>` in the OLD major's catalog image, with
// the app stopped: starts that server on its own data (socket only, no TCP), dumps every database
// and role with its own pg_dumpall, stops it. Idempotent: a finished dump is kept.
export const DUMP_SCRIPT = String.raw`set -euo pipefail
FROM=$1
TO=$2
BASE=/var/lib/offmenu/postgres
WORK="$BASE/upgrade-$FROM-to-$TO"
log() { echo "offmenu-pg-upgrade: $*" >&2; }
if [ -f "$WORK/dump.done" ]; then log "the dump of Postgres $FROM is already there"; exit 0; fi
[ "$(cat "$BASE/$FROM/PG_VERSION" 2>/dev/null)" = "$FROM" ] || { log "no Postgres $FROM data in $BASE/$FROM"; exit 1; }
mkdir -p "$WORK"
export PGDATA="$BASE/$FROM" POSTGRES_USER=app POSTGRES_DB=app POSTGRES_HOST_AUTH_METHOD=trust
# The image's own functions, as its entrypoint runs them (they expect unset variables to be empty).
set +u
. /usr/local/bin/docker-entrypoint.sh
docker_setup_env
docker_temp_server_start
pg_dumpall --username=app --no-password --file="$WORK/dump.sql.part"
docker_temp_server_stop
mv "$WORK/dump.sql.part" "$WORK/dump.sql"
touch "$WORK/dump.done"
log "dumped Postgres $FROM: $(wc -c <"$WORK/dump.sql") bytes"`;

// Run as `bash -c LOAD_SCRIPT offmenu-pg-load <from> <to>` in the NEW major's catalog image: a
// fresh data directory initialised exactly as the sidecar's first start would (same user, same
// pg_hba.conf), the dump loaded, then the done marker that lets the new sidecar start
// (generator POSTGRES_SCRIPT). The old data directory is never touched. The only error the load may
// report is the bootstrap role existing already; anything else stops the upgrade.
export const LOAD_SCRIPT = String.raw`set -euo pipefail
FROM=$1
TO=$2
BASE=/var/lib/offmenu/postgres
WORK="$BASE/upgrade-$FROM-to-$TO"
log() { echo "offmenu-pg-upgrade: $*" >&2; }
if [ -f "$WORK/done" ]; then log "already loaded into Postgres $TO"; exit 0; fi
[ -f "$WORK/dump.done" ] || { log "no finished dump in $WORK"; exit 1; }
# A partial load of an interrupted run has no done marker: start again from an empty directory.
rm -rf "$BASE/$TO"
export PGDATA="$BASE/$TO" POSTGRES_USER=app POSTGRES_DB=app POSTGRES_HOST_AUTH_METHOD=trust
set +u
. /usr/local/bin/docker-entrypoint.sh
docker_setup_env
docker_create_db_directories
docker_init_database_dir
pg_setup_hba_conf
docker_temp_server_start
set +e
psql -X --username=app --no-password --dbname=postgres -v ON_ERROR_STOP=0 --file="$WORK/dump.sql" >"$WORK/load.log" 2>"$WORK/load.err"
set -e
unexpected=$(grep 'ERROR:' "$WORK/load.err" | grep -v 'role "app" already exists' || true)
tables=$(psql -XAt --username=app --no-password --dbname=app -c "select count(*) from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema')" 2>/dev/null || echo "?")
docker_temp_server_stop
if [ -n "$unexpected" ]; then log "the load reported errors (the old data is untouched):"; echo "$unexpected" >&2; exit 1; fi
touch "$WORK/done"
log "loaded into Postgres $TO: $tables table(s) in database app; Postgres $FROM's data stays in $BASE/$FROM until --pg-confirm"`;

const POD_SECURITY = {
  runAsNonRoot: true,
  runAsUser: 10001,
  runAsGroup: 10001,
  fsGroup: 10001,
  fsGroupChangePolicy: "OnRootMismatch",
  seccompProfile: { type: "RuntimeDefault" },
};
const CONTAINER_SECURITY = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };
const STEP_RESOURCES = {
  requests: { cpu: "50m", memory: "128Mi", "ephemeral-storage": "64Mi" },
  limits: { cpu: "500m", memory: "384Mi", "ephemeral-storage": "256Mi" },
};

/**
 * The one-off pod that moves an app's Postgres data from major `from` to `to`, run by
 * act.ts --pg-upgrade while the app is scaled to zero (it uses the app's claim). Restricted Pod
 * Security, no identity, no network use: an init container dumps with the old image, the container
 * loads with the new one.
 */
export function upgradePod(keys: MaintenanceKeys, app: string, from: number, to: number): UpgradePod {
  const images = [serviceImage("postgres", from), serviceImage("postgres", to)];
  if (images.includes(null)) throw new Error(`Postgres ${from} and ${to} must both be in the catalog`);
  const step = (name: string, image: string, script: string): Container => ({
    name,
    image,
    imagePullPolicy: "IfNotPresent",
    command: ["/bin/bash", "-c", script, `offmenu-pg-${name}`],
    args: [String(from), String(to)],
    resources: structuredClone(STEP_RESOURCES),
    securityContext: structuredClone(CONTAINER_SECURITY),
    volumeMounts: [
      { name: "data", mountPath: SERVICES.mount },
      { name: SERVICES.postgres.runVolume, mountPath: SERVICES.postgres.runMount },
      { name: SERVICES.postgres.tmpVolume, mountPath: "/tmp" },
    ],
  });
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: upgradePodName(from, to),
      namespace: app,
      labels: { "app.kubernetes.io/part-of": "offmenu", [keys.maintenance]: "pg-upgrade" },
    },
    spec: {
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      terminationGracePeriodSeconds: 60,
      securityContext: structuredClone(POD_SECURITY),
      // Both images are non-null: checked above.
      initContainers: [step("dump", images[0]!, DUMP_SCRIPT)],
      containers: [step("load", images[1]!, LOAD_SCRIPT)],
      volumes: [
        { name: "data", persistentVolumeClaim: { claimName: "data" } },
        { name: SERVICES.postgres.runVolume, emptyDir: { sizeLimit: SERVICES.runSize } },
        { name: SERVICES.postgres.tmpVolume, emptyDir: { sizeLimit: SERVICES.tmpSize } },
      ],
    },
  };
}
