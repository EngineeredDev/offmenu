// The `kubernetes` secrets provider:
// a value lives in one Secret `offmenu-secrets` in the app's namespace, one key per declared name. A person
// writes it with `offmenu secret set` (server-side apply, one field manager per key, the value only on
// kubectl's standard input). Flux never writes or reads it: it is not generated, not in the bucket, and the
// applier has no Secret rights. The pod mounts exactly the declared keys read-only at the fixed path; no
// init container, no ServiceAccount, no `google` listener on the egress proxy.
//
// Refused in the cloud profile until Flux's cluster-wide Secret read is narrowed.
import { emit } from "../../generator/objects.ts";
import { SECRETS_KUBERNETES_CLOUD } from "../../generator/records.ts";
import type { Container, Volume } from "../../generator/objects.ts";
import { SECRETS_MOUNT, SECRET_NAME } from "./types.ts";
import type { SecretsProvider, Tool } from "./types.ts";

/** The one Secret per app namespace, the file mode of each key (0400: the app's group reads it through fsGroup), and the manifest's most names. */
export const KUBERNETES_SECRET = {
  secretName: "offmenu-secrets",
  defaultMode: 0o400,
  maxItems: 30,
} as const;

/** The field manager of one key: server-side apply removes only fields their own manager stops sending, so setting B never removes A. */
export const fieldManager = (name: string): string => `offmenu-secret-${name}`;

/** The one Secret volume of a tier 1 app: exactly the declared keys, each at a path of its own name. */
export const secretVolume = (names: string[]): Volume => ({
  name: SECRETS_MOUNT.volume,
  secret: {
    secretName: KUBERNETES_SECRET.secretName,
    items: names.map((name) => ({ key: name, path: name })),
    defaultMode: KUBERNETES_SECRET.defaultMode,
    optional: false,
  },
});

/** The Secret object `set` and `remove` apply: the one key it sets, or no data at all (which removes that manager's key). */
export const secretObject = (app: string, data: Record<string, string>): object => ({
  apiVersion: "v1",
  kind: "Secret",
  metadata: { name: KUBERNETES_SECRET.secretName, namespace: app },
  type: "Opaque",
  ...(Object.keys(data).length ? { data } : {}),
});

const APP_MOUNT = {
  name: SECRETS_MOUNT.volume,
  mountPath: SECRETS_MOUNT.path,
  readOnly: true,
};

const needKubectl = (tool: Tool | undefined): Tool => {
  if (!tool) throw new Error("kubernetes secrets: no kubectl bound to the installation's kubeconfig and context");
  return tool;
};

/**
 * The key names of the app's Secret, from `kubectl describe`, which prints each key of an Opaque Secret with its size
 * and never a value. null: no Secret. Describe prints the token of a Secret of type
 * `kubernetes.io/service-account-token`, so any type but Opaque is refused with a fixed line and nothing of the output.
 */
export async function secretKeys(kubectl: Tool, app: string): Promise<string[] | null> {
  const result = await kubectl(["describe", "secret", KUBERNETES_SECRET.secretName, "--namespace", app], { allowFailure: true, timeout: 60_000 });
  if (result.code !== 0) {
    if (/\(NotFound\)/.test(result.stderr)) return null;
    throw new Error(`kubectl describe secret ${KUBERNETES_SECRET.secretName} in ${app} failed: ${result.stderr.trim().split("\n")[0]}`);
  }
  const type = /^Type:[ \t]+(\S+)[ \t]*$/m.exec(result.stdout)?.[1];
  if (type !== "Opaque")
    throw new Error(`Secret ${KUBERNETES_SECRET.secretName} in ${app} is not of type Opaque; offmenu reads and writes only an Opaque Secret there`);
  const marker = "\nData\n====\n";
  const at = result.stdout.indexOf(marker);
  if (at === -1) throw new Error(`kubectl describe secret ${KUBERNETES_SECRET.secretName} in ${app}: no Data section in its output`);
  return result.stdout
    .slice(at + marker.length)
    .split("\n")
    .map((line) => /^([-._a-zA-Z0-9]+):\s+[0-9]+ bytes$/.exec(line.trim())?.[1])
    .filter((key): key is string => Boolean(key));
}

/** Applies one Secret object as the key's own field manager; the object goes on standard input, never an argument or a file. */
async function applyAs(kubectl: Tool, app: string, name: string, object: object): Promise<void> {
  const result = await kubectl(["apply", "--server-side", `--field-manager=${fieldManager(name)}`, "-f", "-"], {
    input: JSON.stringify(object),
    sensitive: true,
    allowFailure: true,
    timeout: 60_000,
  });
  if (result.code === 0) return;
  // Only these two answers are named: neither holds a value. Anything else stays withheld.
  if (/conflict/i.test(result.stderr))
    throw new Error(
      `${app}: the key ${name} of Secret ${KUBERNETES_SECRET.secretName} is held by another field manager (kubectl edit or create); remove it with that tool first`,
    );
  if (/namespaces? "[^"]*" not found/i.test(result.stderr)) throw new Error(`${app}: its namespace does not exist yet: publish the app first`);
  throw new Error(
    `kubectl apply of Secret ${KUBERNETES_SECRET.secretName} in ${app} failed (${result.code}); its output is withheld, as it may name the value`,
  );
}

export const kubernetes: SecretsProvider = Object.freeze<SecretsProvider>({
  name: "kubernetes",
  tier1: true,
  fetcher: null,
  serviceAccount: null,
  volumeType: "secret",
  proxyListener: null,
  store: `the Kubernetes Secret ${KUBERNETES_SECRET.secretName}`,
  configProblems: (config) => (config.profile === "cloud" ? [`providers.secrets: ${SECRETS_KUBERNETES_CLOUD}`] : []),
  tier1Refusal: () => "",
  podParts: (_app, names) => ({
    initContainers: [],
    volumes: [secretVolume(names)],
    appMount: { ...APP_MOUNT },
    serviceAccount: null,
    fsGroup: true,
  }),
  // As admission checks it: the one Secret volume, exactly the platform's shape, only in a tier 1
  // namespace and only in the app's own Deployment; mounted only in the app's containers (the first container, the
  // manifest's processes, the release step), read-only at the fixed path. Like admission it sees no manifest, so it
  // checks the shape of the keys, not that they are the declared names (the generator writes exactly those).
  checkPod: ({ dir, deployment, tier1, pod }, fail) => {
    const secretVolumes = (pod.volumes ?? []).filter((v) => "secret" in v);
    const named = (pod.volumes ?? []).filter((v) => v.name === SECRETS_MOUNT.volume);
    if (secretVolumes.length > 1) fail("at most one Secret volume");
    for (const volume of new Set([...secretVolumes, ...named])) {
      if (!tier1) fail("the Secret volume only in a tier 1 namespace");
      if (deployment !== dir) fail("the Secret volume only in the app's own Deployment");
      const keys = Array.isArray(volume.secret?.items) ? volume.secret!.items.map((item) => item?.key) : [];
      const exact =
        keys.length > 0 &&
        keys.length <= KUBERNETES_SECRET.maxItems &&
        new Set(keys).size === keys.length &&
        keys.every((key) => typeof key === "string" && SECRET_NAME.test(key)) &&
        emit(volume) === emit(secretVolume(keys as string[]));
      if (!exact)
        fail(
          `the Secret volume is exactly the platform's: ${SECRETS_MOUNT.volume}, Secret ${KUBERNETES_SECRET.secretName}, 1 to ${KUBERNETES_SECRET.maxItems} keys each at its own name, mode 0400, not optional`,
        );
    }
    const mounts = (c: Container) => (c.volumeMounts ?? []).filter((m) => m.name === SECRETS_MOUNT.volume);
    for (const container of pod.initContainers ?? []) {
      if (mounts(container).length && container.name !== "release") fail(`the Secret volume is mounted only in the app's containers, not in ${container.name}`);
    }
    for (const container of [...pod.containers, ...(pod.initContainers ?? [])]) {
      for (const mount of mounts(container)) {
        if (emit(mount) !== emit(APP_MOUNT)) fail(`the Secret volume is mounted read-only at ${SECRETS_MOUNT.path} only`);
      }
    }
  },
  secretId: (_app, name) => `${KUBERNETES_SECRET.secretName}/${name}`,
  set: async (app, name, value, _config, tools) => applyAs(needKubectl(tools.kubectl), app, name, secretObject(app, { [name]: value.toString("base64") })),
  list: async (app, names, _config, tools) => {
    const keys = (await secretKeys(needKubectl(tools.kubectl), app)) ?? [];
    return {
      secrets: names.map((name) => ({
        name,
        secretId: `${KUBERNETES_SECRET.secretName}/${name}`,
        state: keys.includes(name) ? "set" : "no_value",
        version: null,
        addedAt: null,
      })),
      undeclared: keys.filter((key) => !names.includes(key)).sort(),
    };
  },
  remove: async (app, name, _config, tools) => {
    const kubectl = needKubectl(tools.kubectl);
    if (!((await secretKeys(kubectl, app)) ?? []).includes(name)) return false;
    await applyAs(kubectl, app, name, secretObject(app, {}));
    if (((await secretKeys(kubectl, app)) ?? []).includes(name))
      throw new Error(`${app}: ${name} is still set: another field manager holds it (kubectl edit or create); remove it with that tool`);
    return true;
  },
});
