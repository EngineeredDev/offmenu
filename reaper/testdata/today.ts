// The buckets of the default configuration (generator/platform.json), spelled out: the tests of the
// reaper keep today's values as fixtures. reaper/acme.test.ts runs the same code on another installation.
import type { Buckets } from "../sources.ts";

export const ACCESS_LOG_BUCKET = "offmenu-access-log-not-a-google-project";
export const SUMMARY_URL = `gs://${ACCESS_LOG_BUCKET}/state/summary.json`;
export const DEPLOY_LOG_BUCKET = "offmenu-deploy-log-not-a-google-project";
export const MANIFESTS_BUCKET = "offmenu-manifests-not-a-google-project";
export const RELEASES_PREFIX = `gs://${MANIFESTS_BUCKET}/releases/`;
export const SLEEP_PREFIX = `gs://${MANIFESTS_BUCKET}/sleep/`;
export const ARCHIVE_PREFIX = `gs://${MANIFESTS_BUCKET}/archive/`;
export const WARNINGS_PREFIX = `gs://${MANIFESTS_BUCKET}/warnings/`;
export const STATIC_BUCKET = "offmenu-static-not-a-google-project";
export const SQLITE_BACKUP_BUCKET = "offmenu-sqlite-backups-not-a-google-project";
export const BUCKETS: Buckets = {
  accessLog: ACCESS_LOG_BUCKET,
  deployLog: DEPLOY_LOG_BUCKET,
  manifests: MANIFESTS_BUCKET,
  static: STATIC_BUCKET,
  sqliteBackup: SQLITE_BACKUP_BUCKET,
};
