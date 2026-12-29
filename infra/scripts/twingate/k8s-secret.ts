#!/usr/bin/env node
// Creates or updates the Twingate operator's API-key Secret from TWINGATE_API_KEY in <repo>/.env.
//
//   node k8s-secret.ts --context <ctx> [--namespace twingate] [--name twingate-api-token] [--key token] [--dry-run]
//
// The key reaches kubectl only on stdin: never argv, env, a temp file or output. kubectl runs
// `apply --server-side`, which does not write the last-applied-configuration annotation, so the
// value is not copied into the Secret's metadata either.
//
// The defaults match the Helm values 1.4 must set:
//   twingateOperator.existingAPIKeySecret: { name: twingate-api-token, key: token }

import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { contextAllowed } from "../lib.ts";
import { KEY_NAME, TENANT_OPTIONS, fail, loadApiKey, log, redact, useTenant, warn } from "./lib.ts";

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const SECRET_KEY = /^[-._a-zA-Z0-9]+$/;
const FIELD_MANAGER = "offmenu-twingate-k8s-secret";

const USAGE =
  "usage: node k8s-secret.ts --context <the configured kube context, or one containing the cluster's name> [--namespace twingate] [--name twingate-api-token] [--key token] [--dry-run] [--config <file> [--other-tenant]]";

const { values: opts, positionals } = parseArgs({
  options: {
    context: { type: "string" },
    namespace: { type: "string", default: "twingate" },
    name: { type: "string", default: "twingate-api-token" },
    key: { type: "string", default: "token" },
    "dry-run": { type: "boolean", default: false },
    ...TENANT_OPTIONS,
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: true,
});

if (opts.help) {
  log(USAGE);
  process.exit(0);
}
if (positionals.length) fail(`unexpected arguments: ${positionals.join(" ")}\n${USAGE}`);
if (!opts.context) fail(`--context is required\n${USAGE}`);
// The key goes into a Secret for the operator of this tenant, in this installation's cluster.
const { cluster, profile } = useTenant(opts);
if (!contextAllowed(opts.context, cluster, profile))
  fail(`refusing context "${opts.context}": it is not "${cluster.context}" and its name does not contain "${cluster.name}", or it is a kind cluster's`);
if (!DNS_LABEL.test(opts.namespace)) fail(`invalid --namespace "${opts.namespace}"`);
if (!DNS_LABEL.test(opts.name)) fail(`invalid --name "${opts.name}"`);
if (!SECRET_KEY.test(opts.key)) fail(`invalid --key "${opts.key}"`);

function manifest(value: string) {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: opts.name,
      namespace: opts.namespace,
      labels: { "app.kubernetes.io/part-of": "offmenu", "app.kubernetes.io/managed-by": "k8s-secret.ts" },
    },
    type: "Opaque",
    stringData: { [opts.key]: value },
  };
}

function kubectl(args: string[], input?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn("kubectl", ["--context", opts.context!, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => fail(`cannot run kubectl: ${err.message}`));
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

const value = loadApiKey();

if (opts["dry-run"]) {
  log(`# dry run: nothing sent to any cluster. ${KEY_NAME} loaded from .env; value redacted below.`);
  log(`# would run: kubectl --context ${opts.context} apply --server-side --field-manager=${FIELD_MANAGER} -f -   (manifest on stdin)`);
  log(JSON.stringify(manifest("<redacted>"), null, 2));
  process.exit(0);
}

const contexts = await kubectl(["config", "get-contexts", "-o", "name"]);
if (contexts.code !== 0 || !contexts.stdout.split("\n").includes(opts.context)) {
  fail(`context "${opts.context}" not found in kubeconfig`);
}

const ns = await kubectl(["get", "namespace", opts.namespace, "-o", "name"]);
if (ns.code !== 0) fail(`namespace "${opts.namespace}" not found (create it with the 1.4 manifests first): ${ns.stderr.trim()}`);

const result = await kubectl(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", "-"], JSON.stringify(manifest(value)));
if (result.stdout) log(result.stdout.trimEnd());
if (result.stderr) warn(redact(result.stderr.trimEnd()));
if (result.code !== 0) fail(`kubectl apply exited with ${result.code}`);
