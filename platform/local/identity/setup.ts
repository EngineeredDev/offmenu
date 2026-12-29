// The laptop side of the stand-in. `offmenu up`
// calls these, or runs this file, before it applies the folder's kustomization:
//
//   node platform/local/identity/setup.ts --kubeconfig <file> --context <cluster.context> --config <local configuration>
//
// It applies the namespace, the settings ConfigMap rendered from the configuration, and creates the
// signing key Secret if it is absent. The key is made in memory with node:crypto and reaches the
// cluster only through kubectl's standard input; it is never written to disk or printed. It refuses,
// before running kubectl, a configuration that is not the local profile and a context that is not the
// configuration's cluster.context. --test-only-kind-context lifts the second for a kind test cluster
// with another name (a context starting with kind-), and is for tests only.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadConfig } from "../../../config/load.ts";
import type { PlatformConfig } from "../../../config/load.ts";
import { parseSettings } from "./standin.ts";
import type { Identity, Settings } from "./standin.ts";

export const NAMESPACE = "offmenu-identity";
export const SETTINGS_CONFIGMAP = "standin-settings";
export const SETTINGS_FILE = "settings.json";
export const KEY_SECRET = "signing-key";
export const KEY_FILE = "signing-key.pem";
export const FIELD_MANAGER = "offmenu";
const LABELS = { "app.kubernetes.io/name": "standin", "app.kubernetes.io/part-of": "offmenu-local" };

/** The configuration keys the stand-in and its setup read. */
export type StandinConfig = Pick<PlatformConfig, "profile" | "domain"> & {
  jwt: Pick<PlatformConfig["jwt"], "issuer" | "audience" | "tokenHeader" | "userHeader">;
  cluster: Pick<PlatformConfig["cluster"], "context">;
};

/** The stand-in's settings from the configuration. Throws, one line per problem, for anything but a local configuration. */
export function settingsFromConfig(config: StandinConfig, presets: Identity[] = []): Settings {
  return parseSettings({
    profile: config.profile,
    domain: config.domain,
    issuer: config.jwt?.issuer,
    audience: config.jwt?.audience,
    tokenHeader: config.jwt?.tokenHeader,
    userHeader: config.jwt?.userHeader,
    presets,
  });
}

export function settingsConfigMap(settings: Settings) {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: SETTINGS_CONFIGMAP, namespace: NAMESPACE, labels: LABELS },
    data: { [SETTINGS_FILE]: `${JSON.stringify(settings, null, 2)}\n` },
  };
}

/** A new P-256 private key as PKCS #8 PEM, in memory only. */
export function newSigningKeyPem(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey.export({ format: "pem", type: "pkcs8" }) as string;
}

export function signingKeySecret(pem: string) {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: KEY_SECRET, namespace: NAMESPACE, labels: LABELS },
    type: "Opaque",
    stringData: { [KEY_FILE]: pem },
  };
}

/** Runs kubectl with `args`, `input` on its standard input. */
export type Kubectl = (args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };

export function kubectlRunner(kubeconfig: string, context: string, bin = "kubectl"): Kubectl {
  return (args, input) => {
    const result = spawnSync(bin, ["--kubeconfig", kubeconfig, "--context", context, ...args], { input, encoding: "utf8", maxBuffer: 1 << 20 });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.error ? result.error.message : (result.stderr ?? "") };
  };
}

const quiet = (text: string) =>
  text
    .replace(/-----BEGIN[^]*?-----END[^-]*-----/g, "<redacted>")
    .trim()
    .slice(0, 300);

/** Server-side applies `object` from standard input. */
export function apply(kubectl: Kubectl, object: unknown): void {
  const result = kubectl(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", "-"], JSON.stringify(object));
  if (result.status !== 0) throw new Error(`kubectl apply: ${quiet(result.stderr)}`);
}

/**
 * Creates the signing key Secret unless it exists: `kubectl create`, which fails rather than replace
 * an existing key, so a second `up` keeps the key Envoy already trusts.
 */
export function ensureSigningKey(kubectl: Kubectl, newPem: () => string = newSigningKeyPem): "created" | "kept" {
  const result = kubectl(["create", "-f", "-", "-o", "name"], JSON.stringify(signingKeySecret(newPem())));
  if (result.status === 0) return "created";
  if (/AlreadyExists|already exists/.test(result.stderr)) return "kept";
  throw new Error(`kubectl create secret: ${quiet(result.stderr)}`);
}

const NAMESPACE_YAML = fileURLToPath(new URL("./namespace.yaml", import.meta.url));

/**
 * The context setup may act on: the configuration's cluster.context (the local profile pins
 * kind-offmenu-local), or, with `testOnlyKindContext`, any kind context. Throws otherwise.
 */
export function checkContext(config: StandinConfig, context: string, testOnlyKindContext = false): void {
  if (context === config.cluster.context) return;
  if (testOnlyKindContext && /^kind-[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(context)) return;
  throw new Error(
    `context: "${context}" is not the configuration's cluster.context "${config.cluster.context}"${testOnlyKindContext ? " nor a kind context" : ""}`,
  );
}

export interface SetupOptions {
  /** The context `kubectl` acts on; it must pass checkContext. */
  context: string;
  /** Tests only: accept any kind context. */
  testOnlyKindContext?: boolean;
  print?: (line: string) => void;
  newPem?: () => string;
}

/** Namespace, settings, key: what must exist before the Deployment can start. Every check runs before the first kubectl call. */
export function setup(
  kubectl: Kubectl,
  config: StandinConfig,
  { context, testOnlyKindContext = false, print = console.log, newPem = newSigningKeyPem }: SetupOptions,
): Settings {
  const settings = settingsFromConfig(config);
  checkContext(config, context, testOnlyKindContext);
  const ns = kubectl(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", NAMESPACE_YAML]);
  if (ns.status !== 0) throw new Error(`kubectl apply namespace: ${quiet(ns.stderr)}`);
  apply(kubectl, settingsConfigMap(settings));
  print(`settings: ${NAMESPACE}/${SETTINGS_CONFIGMAP} applied (domain ${settings.domain}, issuer ${settings.issuer})`);
  print(`signing key: ${NAMESPACE}/${KEY_SECRET} ${ensureSigningKey(kubectl, newPem)}`);
  return settings;
}

if (process.argv[1]?.endsWith("/setup.ts")) {
  try {
    const { values } = parseArgs({
      options: {
        kubeconfig: { type: "string" },
        context: { type: "string" },
        config: { type: "string" },
        kubectl: { type: "string" },
        "test-only-kind-context": { type: "boolean" },
      },
      strict: true,
    });
    if (!values.kubeconfig || !values.context || !values.config)
      throw new Error("usage: node setup.ts --kubeconfig <file> --context <cluster.context> --config <file> [--test-only-kind-context]");
    const config = loadConfig({ path: values.config });
    setup(kubectlRunner(values.kubeconfig, values.context, values.kubectl), config, {
      context: values.context,
      testOnlyKindContext: values["test-only-kind-context"] === true,
    });
  } catch (error) {
    for (const line of String(error.message).split("\n")) console.error(`setup: ${line}`);
    process.exit(1);
  }
}
