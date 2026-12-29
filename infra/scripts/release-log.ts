// The digests an app's release log names in
// <registry>/<app>, the only digests the `oci` registry provider deletes for it (reaper/lifecycle.ts remove). Two
// sources, both written by the platform: the deploy log (infra/scripts/deploy-log.ts, every laptop and GitHub deploy
// of a container app; a preview's records name its slot's repository and are left out), and the release-log/<app>/
// copies in the manifests bucket (written before the deploy log existed, and by the CI promote step). Read-only.
import type { PlatformConfig } from "../../generator/records.ts";
import { BucketMissing } from "../../providers/storage/types.ts";
import { readLog } from "./deploy-log.ts";
import type { Gcloud } from "./lib.ts";
import { gcloudStore } from "./storage-gcloud.ts";

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Every digest the app's release log names in <registry>/<app>, without repeats. Throws when a source cannot be read. */
export async function releaseLogDigests(config: Pick<PlatformConfig, "registry" | "deployLog" | "manifests">, app: string, gcloud: Gcloud): Promise<string[]> {
  const digests = new Set<string>();
  const { entries } = await readLog(config.deployLog.bucket, app, { limit: Number.MAX_SAFE_INTEGER, gcloud });
  for (const { record } of entries) {
    if (record && record.app === app && record.kind === "container" && record.source !== "preview") digests.add(record.digest);
  }
  const prefix = `${config.registry}/${app}@`;
  const store = gcloudStore(gcloud);
  let keys: string[];
  try {
    keys = (await store.list(config.manifests.bucket, `release-log/${app}/`, { recursive: true, fields: [] })).map((o) => o.key);
  } catch (error) {
    if (error instanceof BucketMissing) keys = [];
    else throw error;
  }
  for (const key of keys) {
    const read = await store.get(config.manifests.bucket, key);
    let body: { image?: unknown; release?: { image?: unknown } };
    try {
      body = JSON.parse(read?.body.toString("utf8") ?? "null") ?? {};
    } catch {
      continue;
    }
    for (const image of [body.image, body.release?.image]) {
      const digest = typeof image === "string" && image.startsWith(prefix) ? image.slice(prefix.length) : null;
      if (digest && DIGEST.test(digest)) digests.add(digest);
    }
  }
  return [...digests];
}
