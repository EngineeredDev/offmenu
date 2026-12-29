// Helpers of per-app-rehearsal.sh, on the local profile's installation only (its state folder's
// kubeconfig, context kind-offmenu-local, and its S3 server through the CLI's own port-forward). Test-only.
//
//   node platform/flux/test/rehearsal.ts snapshot <out.json>             every app object, volume and pod, read-only
//   node platform/flux/test/rehearsal.ts compare <before> <after> [--without <namespace>]...
//   node platform/flux/test/rehearsal.ts bucket-put <key> <file>         a bucket writer's object in the manifests bucket
//   node platform/flux/test/rehearsal.ts bucket-delete <key>
//   node platform/flux/test/rehearsal.ts bucket-get <key> <file>         one object of the manifests bucket into a file
//   node platform/flux/test/rehearsal.ts bucket-list                     every key under offmenu/ with its MD5, sorted
//   node platform/flux/test/rehearsal.ts platform-pods                   pods with a restart and why their container last ended
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../../../config/load.ts";
import { laptopS3Store, withStorageForward } from "../../../infra/scripts/storage-local.ts";

const STATE = join(homedir(), ".local/state/offmenu-local");
const CONTEXT = "kind-offmenu-local";

interface Item {
  kind: string;
  apiVersion: string;
  metadata: { name: string; namespace?: string; uid: string; creationTimestamp: string; labels?: Record<string, string> };
  spec?: { claimRef?: { namespace?: string; name?: string } };
  status?: { containerStatuses?: { name: string; restartCount: number }[]; initContainerStatuses?: { name: string; restartCount: number }[] };
}

/** One object as the rehearsal compares it. */
export interface Recorded {
  uid: string;
  created: string;
  owner: string | null;
  restarts?: Record<string, number>;
}

function kubectl(args: string[]): string {
  const r = spawnSync("kubectl", ["--kubeconfig", join(STATE, "kubeconfig"), "--context", CONTEXT, "--request-timeout=30s", ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`kubectl ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

// Every kind the applier may write, the Secrets of the kubernetes secrets provider, and the pods and volumes.
const KINDS = [
  "namespaces",
  "serviceaccounts",
  "resourcequotas",
  "limitranges",
  "services",
  "persistentvolumeclaims",
  "secrets",
  "networkpolicies.networking.k8s.io",
  "deployments.apps",
  "httproutes.gateway.networking.k8s.io",
  "securitypolicies.gateway.envoyproxy.io",
  "backendtrafficpolicies.gateway.envoyproxy.io",
  "pods",
  "persistentvolumes",
];

/**
 * Every object of an app namespace, each such namespace, and the volumes they claim. An app namespace is one Flux applied
 * (labelled part-of offmenu and kustomize.toolkit.fluxcd.io/namespace flux-system, in either layout); the platform's own
 * namespaces (envoy-gateway-system also says part-of offmenu) are not what the move acts on, and platformPods reports
 * their pods' restarts apart.
 */
export function snapshot(): Record<string, Recorded> {
  const items = (JSON.parse(kubectl(["get", KINDS.join(","), "--all-namespaces", "-o", "json"])) as { items: Item[] }).items;
  const appNamespaces = new Set(
    items
      .filter(
        (i) =>
          i.kind === "Namespace" &&
          i.metadata.labels?.["app.kubernetes.io/part-of"] === "offmenu" &&
          i.metadata.labels?.["kustomize.toolkit.fluxcd.io/namespace"] === "flux-system",
      )
      .map((i) => i.metadata.name),
  );
  const out: Record<string, Recorded> = {};
  for (const i of items) {
    const ns = i.kind === "Namespace" ? i.metadata.name : i.kind === "PersistentVolume" ? (i.spec?.claimRef?.namespace ?? "") : (i.metadata.namespace ?? "");
    if (!appNamespaces.has(ns)) continue;
    // A Secret Kubernetes writes for a ServiceAccount token, if any, is not the platform's.
    const key = `${i.kind}/${i.metadata.namespace ?? ""}/${i.metadata.name}`;
    out[key] = {
      uid: i.metadata.uid,
      created: i.metadata.creationTimestamp,
      owner: i.metadata.labels?.["kustomize.toolkit.fluxcd.io/name"] ?? null,
      ...(i.kind === "Pod"
        ? {
            restarts: Object.fromEntries(
              [...(i.status?.initContainerStatuses ?? []), ...(i.status?.containerStatuses ?? [])].map((c) => [c.name, c.restartCount]),
            ),
          }
        : {}),
    };
  }
  return out;
}

/** The differences between two snapshots: objects gone, new, recreated (uid or creation time), or a pod's restarts. */
export function compare(
  before: Record<string, Recorded>,
  after: Record<string, Recorded>,
  without: string[] = [],
): { compared: number; differences: string[] } {
  const skip = (key: string) => without.some((ns) => key.split("/")[1] === ns || key === `Namespace//${ns}` || key.endsWith(`/${ns}/`));
  const differences: string[] = [];
  let compared = 0;
  for (const [key, b] of Object.entries(before)) {
    if (skip(key)) continue;
    compared++;
    const a = after[key];
    if (!a) differences.push(`${key}: gone`);
    else if (a.uid !== b.uid || a.created !== b.created) differences.push(`${key}: recreated (uid ${b.uid} -> ${a.uid}, created ${b.created} -> ${a.created})`);
    else if (JSON.stringify(a.restarts ?? {}) !== JSON.stringify(b.restarts ?? {}))
      differences.push(`${key}: restarts ${JSON.stringify(b.restarts)} -> ${JSON.stringify(a.restarts)}`);
  }
  for (const key of Object.keys(after)) if (!before[key] && !skip(key)) differences.push(`${key}: new`);
  return { compared, differences };
}

/** The platform's pods (namespaces Flux did not apply) with a restart, and why their last container ended: information. */
export function platformPods(): string[] {
  const items = (
    JSON.parse(kubectl(["get", "pods", "--all-namespaces", "-o", "json"])) as {
      items: (Item & {
        status?: {
          containerStatuses?: {
            name: string;
            restartCount: number;
            lastState?: { terminated?: { reason?: string; exitCode?: number; finishedAt?: string } };
          }[];
        };
      })[];
    }
  ).items;
  const lines: string[] = [];
  for (const pod of items) {
    for (const c of pod.status?.containerStatuses ?? []) {
      if (!c.restartCount) continue;
      const t = c.lastState?.terminated;
      lines.push(
        `${pod.metadata.namespace}/${pod.metadata.name} ${c.name}: ${c.restartCount} restart(s), last ended ${t?.reason ?? "?"} exit ${t?.exitCode ?? "?"} at ${t?.finishedAt ?? "?"}`,
      );
    }
  }
  return lines;
}

async function bucket(action: "put" | "delete" | "list" | "get", key = "", file?: string): Promise<string[]> {
  const config = loadConfig({ path: join(STATE, "config.json") });
  return withStorageForward(config, async (endpoint) => {
    const store = laptopS3Store(config, { endpoint });
    if (action === "put") await store.put(config.manifests.bucket, key, readFileSync(file!), { contentType: "application/json" });
    else if (action === "delete") await store.delete(config.manifests.bucket, key);
    else if (action === "get") {
      const read = await store.get(config.manifests.bucket, key);
      if (!read) throw new Error(`${key}: not in the bucket`);
      writeFileSync(file!, read.body);
    } else
      return (await store.list(config.manifests.bucket, "offmenu/", { recursive: true, fields: ["md5"] }))
        .map((o) => `${o.key} ${o.md5 === undefined ? "?" : Buffer.from(o.md5).toString("hex")}`)
        .sort();
    return [];
  });
}

if (process.argv[1]?.endsWith("/rehearsal.ts")) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "snapshot") {
    const shot = snapshot();
    writeFileSync(rest[0], JSON.stringify(shot, null, 2));
    const kinds = new Map<string, number>();
    for (const key of Object.keys(shot)) kinds.set(key.split("/")[0], (kinds.get(key.split("/")[0]) ?? 0) + 1);
    console.log(`recorded ${Object.keys(shot).length} objects: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(", ")}`);
  } else if (command === "compare") {
    const without: string[] = [];
    for (let i = 2; i < rest.length; i += 2) if (rest[i] === "--without") without.push(rest[i + 1]);
    const { compared, differences } = compare(JSON.parse(readFileSync(rest[0], "utf8")), JSON.parse(readFileSync(rest[1], "utf8")), without);
    console.log(`compared ${compared} objects (uid, creation time, pod restarts): ${differences.length} differences`);
    for (const line of differences) console.log(`  ${line}`);
    process.exitCode = differences.length ? 1 : 0;
  } else if (command === "platform-pods") {
    const lines = platformPods();
    console.log(`pods with a restart, every namespace (information): ${lines.length}`);
    for (const line of lines) console.log(`  ${line}`);
  } else if (command === "bucket-list") {
    for (const line of await bucket("list")) console.log(line);
  } else if (command === "bucket-get") {
    await bucket("get", rest[0], rest[1]);
    console.log(`bucket-get ${rest[0]}`);
  } else if (command === "bucket-put" || command === "bucket-delete") {
    await bucket(command === "bucket-put" ? "put" : "delete", rest[0], rest[1]);
    console.log(`${command} ${rest[0]}`);
  } else {
    console.error("usage: rehearsal.ts snapshot <out> | compare <before> <after> [--without <namespace>]... | bucket-put <key> <file> | bucket-delete <key>");
    process.exitCode = 2;
  }
}
