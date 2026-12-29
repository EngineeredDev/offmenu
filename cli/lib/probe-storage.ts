// `offmenu doctor --probe-storage`. With S3, runs the
// capability probe (providers/storage/probe.ts) on each of the installation's buckets with the person's own credential
// (the local profile: the installation's key pair, through a port-forward to its S3 server; the cloud profile: AWS's
// environment variables), records each result in storage-probe/<bucket>.json in the manifests bucket, and prints one
// line per guarantee. Every writer reads those records before it writes. Cloud Storage needs no probe: Google
// documents these guarantees.
import { loadConfig, refuseExample } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { bucketsByPurpose, laptopS3Store, withStorageForward } from "../../infra/scripts/storage-local.ts";
import type { ApiFetch } from "../../providers/storage/gcs.ts";
import { probe, writeProbeRecord } from "../../providers/storage/probe.ts";
import type { BucketPurpose, ProbeResult } from "../../providers/storage/probe.ts";
import { UsageError } from "./deploy.ts";
import type { Report } from "./json.ts";
import { setResult } from "./json.ts";
import { requireInstallation } from "./local.ts";

type Log = (line: string) => void;

export interface ProbeStorageOptions {
  config?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Tests: the route to the local S3 server (default withStorageForward) and the fetch the stores use. */
  storageForward?: typeof withStorageForward;
  fetchImpl?: ApiFetch;
  /** Tests: the installation check of the local profile (default requireInstallation). */
  installation?: (config: PlatformConfig) => Promise<{ kubeconfig: string }>;
}

export interface ProbeStorageResult {
  provider: PlatformConfig["providers"]["storage"];
  probed: { bucket: string; purpose: BucketPurpose; ok: boolean; lines: string[] }[];
}

/** CHANGES STATE (the probe's objects and records under storage-probe/). Returns the exit code: 0 when every bucket passed. */
export async function probeStorage(options: ProbeStorageOptions, log: Log, report: Report): Promise<number> {
  const { env = process.env, home } = options;
  let config: PlatformConfig;
  try {
    config = loadConfig({ path: options.config, env });
  } catch (error) {
    throw new UsageError(error.message, { code: "config_invalid" });
  }
  const result: ProbeStorageResult = { provider: config.providers.storage, probed: [] };
  setResult(report, result);
  if (config.providers.storage !== "s3") {
    log(`storage ${config.providers.storage}: no probe needed (Google documents the guarantees the writers depend on)`);
    return 0;
  }
  if (config.profile !== "local") {
    try {
      refuseExample(config, "offmenu doctor --probe-storage");
    } catch (error) {
      throw new UsageError(error.message, { code: "config_invalid" });
    }
  }
  const run = async (endpoint?: string): Promise<ProbeResult[]> => {
    const store = laptopS3Store(config, { endpoint, role: "probe", home, env, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
    const buckets = bucketsByPurpose(config);
    const results: ProbeResult[] = [];
    for (const [purpose, bucket] of Object.entries(buckets) as [BucketPurpose, string][]) {
      const outcome = await probe(store, bucket, purpose, { profile: config.profile });
      await writeProbeRecord(store, buckets.manifests, outcome);
      result.probed.push({ bucket, purpose, ok: outcome.ok, lines: outcome.lines });
      log(`${outcome.ok ? "ok" : "FAILED"}  ${store.url(bucket, "")} (${purpose})`);
      for (const line of outcome.lines) log(`    ${line}`);
      results.push(outcome);
    }
    return results;
  };
  let results: ProbeResult[];
  if (config.profile === "local") {
    const { kubeconfig } = options.installation
      ? await options.installation(config)
      : (await requireInstallation(config, "offmenu doctor --probe-storage", { home })).paths;
    results = await (options.storageForward ?? withStorageForward)(config, run, { kubeconfig });
  } else results = await run();
  const failed = results.filter((r) => !r.ok).length;
  log(
    failed
      ? `probe: ${failed} of ${results.length} buckets failed; writers refuse them until they pass`
      : `probe: all ${results.length} buckets passed; recorded in storage-probe/`,
  );
  if (failed)
    report.failure = {
      code: "probe_failed",
      message: `${failed} of ${results.length} buckets failed the capability probe`,
      details: { buckets: result.probed.filter((p) => !p.ok).map((p) => p.bucket) },
    };
  return failed ? 1 : 0;
}
