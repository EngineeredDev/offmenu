// How the laptop's tools reach
// storage. The seam is `Gcloud` (lib.ts): every reader and writer of the manifests, release, deploy-log, record,
// static and backup buckets takes the function that runs `gcloud storage ...` as an option (`{ gcloud }`).
// storageGcloudFor() gives Cloud Storage today's runner, gcloudFor(config), so those calls stay as they were. With S3
// it gives a store runner (storage-gcloud.ts storeRunner) that carries the S3 store:
//
//   local profile   s3Store on a `kubectl port-forward` to the in-cluster S3 server (withStorageForward), signed with
//                   the installation's own key pair (localCredentials: <cluster.stateDir>/storage-credentials.json,
//                   mode 0600, which `offmenu up` writes)
//   cloud profile   s3Store on storage.endpoint, signed with the person's own AWS credentials from the environment
//
// Every writer's store reads the bucket's capability probe record before its first write (providers/storage/s3.ts,
// `writes`); `offmenu up` writes the records in the local profile, `offmenu doctor --probe-storage` anywhere.
//
// laptop reach: the S3 server has no host port. withStorageForward() runs a short-lived `kubectl port-forward` to
// Service storage in offmenu-storage, against the local profile's own kubeconfig and context only, and gives its
// loopback address as the store's endpoint.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { expandHome } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { LITESTREAM_KEY_STAND_IN, litestreamKeyOf, LOCAL_PINNED } from "../../generator/records.ts";
import { LOCAL_STORAGE } from "../../providers/storage/pod/local-egress.ts";
import type { BucketPurpose } from "../../providers/storage/probe.ts";
import { credentialsFromEnv, s3Store } from "../../providers/storage/s3.ts";
import type { S3Store, S3StoreOptions } from "../../providers/storage/s3.ts";
import type { Credentials } from "../../providers/storage/sigv4.ts";
import type { ApiFetch } from "../../providers/storage/gcs.ts";
import { gcloudFor } from "./lib.ts";
import type { Gcloud } from "./lib.ts";
import { storeRunner } from "./storage-gcloud.ts";

/** The Service (in LOCAL_STORAGE.namespace) and the port the local S3 server listens on. */
export const STORAGE_SERVICE = "storage";
export const STORAGE_PORT = 4443;
/** The installation's key pair for the in-cluster S3 server, in the state folder. */
export const CREDENTIALS_FILE = "storage-credentials.json";
/** The Secret in LOCAL_STORAGE.namespace that holds the server's sign-in (SeaweedFS's s3.json). */
export const STORAGE_SECRET = "storage-config";
/** Days the local deploy log bucket keeps every object (Object Lock), as the cloud's retention. */
export const DEPLOY_LOG_LOCK_DAYS = 400;

/** The installation's buckets by purpose (the names the derived keys give). */
export const bucketsByPurpose = (
  config: Pick<PlatformConfig, "manifests" | "static" | "deployLog" | "sqlite" | "accessLog">,
): Record<BucketPurpose, string> => ({
  manifests: config.manifests.bucket,
  static: config.static.bucket,
  deployLog: config.deployLog.bucket,
  sqliteBackups: config.sqlite.backupBucket,
  accessLog: config.accessLog.bucket,
});

/** The five buckets of an installation, sorted. */
export const localBuckets = (config: Pick<PlatformConfig, "manifests" | "static" | "deployLog" | "sqlite" | "accessLog">): string[] =>
  Object.values(bucketsByPurpose(config)).sort();

// ---------------------------------------------------------------------------------------------
// The local profile's key pair.

const ACCESS_KEY = /^OFFMENU[A-Z0-9]{16}$/;
const SECRET_KEY = /^[A-Za-z0-9]{40}$/;
const ALPHANUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const randomText = (length: number, alphabet: string): string => [...randomBytes(length)].map((b) => alphabet[b % alphabet.length]).join("");

/** <cluster.stateDir>/storage-credentials.json */
export const credentialsPath = (config: Pick<PlatformConfig, "cluster">, home?: string): string =>
  join(resolve(expandHome(config.cluster.stateDir, home)), CREDENTIALS_FILE);

/**
 * The installation's key pair: read from the state folder, which must hold it with mode 0600 and nothing else. Never
 * printed, never an argument. Throws one line naming the file (and never its content) when it is missing or not one.
 */
export function localCredentials(config: Pick<PlatformConfig, "cluster" | "profile">, home?: string): Credentials {
  if (config.profile !== "local") throw new Error("the installation's storage key pair exists only in the local profile");
  const file = credentialsPath(config, home);
  // Every message here is fixed text. A JSON.parse message quotes the characters near the fault,
  // which can be part of the secret, so neither it nor the error itself (as a cause) leaves this function.
  const refuse = (why: string): never => {
    throw new Error(`${file}: not the storage key pair offmenu up writes (${why}); run offmenu up`);
  };
  let text = "";
  try {
    if ((statSync(file).mode & 0o077) !== 0) refuse("its mode lets others read it (must be 0600)");
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${file}:`)) throw error;
    refuse(typeof error?.code === "string" && /^E[A-Z]+$/.test(error.code) ? error.code : "unreadable");
  }
  let parsed: { accessKeyId?: unknown; secretAccessKey?: unknown } = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    refuse("not JSON");
  }
  const { accessKeyId, secretAccessKey } = parsed ?? {};
  if (typeof accessKeyId !== "string" || !ACCESS_KEY.test(accessKeyId) || typeof secretAccessKey !== "string" || !SECRET_KEY.test(secretAccessKey))
    throw new Error(`${file}: not the storage key pair offmenu up writes; run offmenu up`);
  return { accessKeyId, secretAccessKey };
}

/**
 * CHANGES STATE (one file in the state folder). The installation's key pair, made once with node:crypto and kept with
 * mode 0600; a second call returns the same pair. `offmenu up` calls it before it starts the S3 server.
 */
export function ensureLocalCredentials(config: Pick<PlatformConfig, "cluster" | "profile">, home?: string): Credentials {
  const file = credentialsPath(config, home);
  if (existsSync(file)) return localCredentials(config, home);
  const credentials = { accessKeyId: `OFFMENU${randomText(16, ALPHANUM.slice(0, 26) + ALPHANUM.slice(52))}`, secretAccessKey: randomText(40, ALPHANUM) };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(credentials)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
  return localCredentials(config, home);
}

/** A new random pair for local.litestreamKey. */
export const newLitestreamKey = (): Credentials => ({
  accessKeyId: `LITESTREAM${randomText(16, ALPHANUM.slice(0, 26) + ALPHANUM.slice(52))}`,
  secretAccessKey: randomText(40, ALPHANUM),
});

/**
 * SeaweedFS's sign-in (s3.json) for the local S3 server: who may do what, by bucket.
 *   offmenu-admin  the installation's key pair: every action on every bucket (the laptop's CLI, the probe, `up`)
 *   litestream     local.litestreamKey, the pair Litestream signs with (newLitestreamKey): read, write and list on the
 *                  SQLite backup bucket only
 *   anonymous      unsigned requests: exactly what a pod reads unsigned: Flux's Bucket source reads
 *                  and lists the manifests bucket (the portal reads its index there too); the static fetcher reads the
 *                  static bucket (it lists nothing); the portal lists the deploy log (names and times, never a
 *                  record) and reads the access log's visit summary. Nothing else, and never the SQLite backups
 */
export function serverSignIn(
  config: Pick<PlatformConfig, "manifests" | "static" | "deployLog" | "sqlite" | "accessLog" | "local">,
  admin: Credentials,
): string {
  const b = bucketsByPurpose(config);
  const on = (actions: string[], buckets: string[]) => buckets.flatMap((bucket) => actions.map((action) => `${action}:${bucket}`));
  const litestream = litestreamKeyOf(config);
  if ([litestream.accessKeyId, litestream.secretAccessKey].includes(LITESTREAM_KEY_STAND_IN))
    throw new Error("local.litestreamKey is not made yet: the S3 server is never given the public stand-in; run offmenu up");
  return `${JSON.stringify(
    {
      identities: [
        {
          name: "offmenu-admin",
          credentials: [{ accessKey: admin.accessKeyId, secretKey: admin.secretAccessKey }],
          actions: ["Admin", "Read", "Write", "List", "Tagging"],
        },
        {
          name: "litestream",
          credentials: [{ accessKey: litestream.accessKeyId, secretKey: litestream.secretAccessKey }],
          actions: on(["Read", "Write", "List"], [b.sqliteBackups]),
        },
        { name: "anonymous", actions: [...on(["Read", "List"], [b.manifests]), ...on(["Read"], [b.static, b.accessLog]), ...on(["List"], [b.deployLog])] },
      ],
    },
    null,
    2,
  )}\n`;
}

/** The Secret that holds serverSignIn, as JSON for `kubectl apply -f -` (its value goes on standard input, never an argument). */
export function serverSecret(config: Parameters<typeof serverSignIn>[0], admin: Credentials): string {
  return JSON.stringify({
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: { name: STORAGE_SECRET, namespace: LOCAL_STORAGE.namespace, labels: { "app.kubernetes.io/part-of": "offmenu-local" } },
    data: { "s3.json": Buffer.from(serverSignIn(config, admin)).toString("base64") },
  });
}

// ---------------------------------------------------------------------------------------------
// The stores.

/** Whose store: a writer (gated by the probe records), the capability probe's (it writes only under storage-probe/ and creates buckets). */
export type StoreRole = "writer" | "probe";

/** The S3 store of `config` for the laptop: at `endpoint` (a port-forward in the local profile, storage.endpoint in the cloud). */
export function laptopS3Store(
  config: PlatformConfig,
  {
    endpoint,
    role = "writer",
    home,
    fetchImpl,
    env = process.env,
  }: { endpoint?: string; role?: StoreRole; home?: string; fetchImpl?: ApiFetch; env?: Record<string, string | undefined> } = {},
): S3Store {
  if (config.providers.storage !== "s3" || !config.s3) throw new Error("laptopS3Store: the configuration's storage is not s3");
  const local = config.profile === "local";
  if (local && !endpoint) throw new Error("the local S3 server is reached through a port-forward (withStorageForward): pass its address");
  const writes: S3StoreOptions["writes"] =
    role === "probe" ? "probe" : { probeRecords: config.manifests.bucket, profile: config.profile, buckets: bucketsByPurpose(config) };
  return s3Store({
    endpoint: endpoint ?? config.storage.endpoint,
    // Probe records name storage.endpoint, whichever loopback port this command's port-forward took.
    recordEndpoint: config.storage.endpoint,
    region: config.s3.region,
    pathStyle: config.s3.pathStyle,
    // The cloud's credentials are read at the first request, so a command that needs no storage needs none.
    credentials: local ? localCredentials(config, home) : async () => credentialsFromEnv(env),
    writes,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

/**
 * The runner for the configuration's storage. Cloud Storage: gcloudFor(config), today's runner. A store runner with
 * laptopS3Store; in the local profile `base` is the port-forward's address (withStorageForward). A store runner passes
 * any other gcloud call to gcloudFor(config) when the configuration has a Google provider, else refuses it.
 */
export function storageGcloudFor(config: PlatformConfig, { base, home }: { base?: string; home?: string } = {}): Gcloud {
  if (config.providers.storage !== "s3") return gcloudFor(config);
  const store = laptopS3Store(config, { endpoint: base, home });
  return storeRunner(store, config.gcp ? gcloudFor(config) : undefined);
}

// ---------------------------------------------------------------------------------------------
// The laptop's route to the local S3 server.

/** withStorageForward()'s options. */
export interface ForwardOptions {
  /**
   * The local cluster's kubeconfig; default `<cluster.stateDir>/kubeconfig`. A path outside `cluster.stateDir` is refused
   * (never ~/.kube/config): a test that has its own kubeconfig passes `testOnlyKubeconfig` instead.
   */
  kubeconfig?: string;
  /** For tests only: any kubeconfig path, outside `cluster.stateDir` too (the kind tests make their own, in a temporary folder). */
  testOnlyKubeconfig?: string;
  /** The program that runs `port-forward`; default `kubectl` on PATH. */
  kubectl?: string;
  /** Milliseconds to wait for the forward to listen. */
  timeout?: number;
}

/** The arguments of the one kubectl call, as a list: the local cluster's kubeconfig and context, the S3 server's Service, loopback only, any free port. */
export function forwardArgs(config: Pick<PlatformConfig, "cluster" | "profile">, kubeconfig: string): string[] {
  if (config.profile !== "local") throw new Error("the storage port-forward runs only in the local profile (it reaches a kind cluster, never a real one)");
  if (config.cluster.context !== LOCAL_PINNED["cluster.context"])
    throw new Error(`the storage port-forward uses only the context ${LOCAL_PINNED["cluster.context"]}, not ${config.cluster.context}`);
  return [
    "--kubeconfig",
    kubeconfig,
    "--context",
    config.cluster.context,
    "--namespace",
    LOCAL_STORAGE.namespace,
    "port-forward",
    "--address",
    "127.0.0.1",
    `service/${STORAGE_SERVICE}`,
    `:${STORAGE_PORT}`,
  ];
}

/**
 * Runs `use(base)` with a `kubectl port-forward` to the local S3 server open, then stops it, whatever `use`
 * does. `base` is `http://127.0.0.1:<port>` on a free loopback port: no other machine reaches it, and
 * nothing outlives the call. Refuses anything but the local profile and its own kubeconfig and context.
 */
export async function withStorageForward<T>(
  config: Pick<PlatformConfig, "cluster" | "profile">,
  use: (base: string) => Promise<T>,
  { kubeconfig, testOnlyKubeconfig, kubectl = "kubectl", timeout = 30_000 }: ForwardOptions = {},
): Promise<T> {
  const stateDir = resolve(expandHome(config.cluster.stateDir));
  const chosen = resolve(testOnlyKubeconfig ?? kubeconfig ?? join(stateDir, "kubeconfig"));
  if (testOnlyKubeconfig === undefined && !chosen.startsWith(`${stateDir}${sep}`))
    throw new Error(`the storage port-forward uses only a kubeconfig inside ${config.cluster.stateDir} (cluster.stateDir), not ${chosen}`);
  const args = forwardArgs(config, chosen);
  const child = spawn(kubectl, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, KUBECONFIG: chosen } });
  // A stop signal to this process stops the port-forward too, then the signal takes its course.
  const onSignal = (signal: NodeJS.Signals) => {
    child.kill("SIGTERM");
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.kill(process.pid, signal);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (data) => (stderr += data));
  try {
    const base = await new Promise<string>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(
        () => reject(new Error(`the port-forward to the local S3 server did not start in ${timeout / 1000} s: ${stderr.trim()}`)),
        timeout,
      );
      child.stdout.setEncoding("utf8").on("data", (data) => {
        out += data;
        const match = /Forwarding from 127\.0\.0\.1:(\d+) ->/.exec(out);
        if (match) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${match[1]}`);
        }
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(new Error(`${kubectl}: ${error.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`the port-forward to the local S3 server ended (${code}): ${stderr.trim()}`));
      });
    });
    return await use(base);
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    child.kill("SIGTERM");
  }
}
