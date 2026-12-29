// The `kubernetes` secrets provider's test configuration, apps and admission cases. The
// same cases run offline against checkInvariants (providers/secrets/kubernetes.test.ts) and in kind against the
// admission policy rendered for this configuration (platform/flux/test/local-secrets-kind.sh), so the two layers
// are held to the same lines. Dev-only.
//
//   node providers/secrets/testdata/kubernetes.ts --out <dir> [--image <reference>]
//     writes config.json, apps/<app>/<file> (the generated objects with Flux's labels) and cases/<name>.json
//     (each with its expected rules), for the kind script
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { generate } from "../../../generator/generate.ts";
import type { InvariantEntry, KubeObject } from "../../../generator/generate.ts";
import type { PlatformConfig } from "../../../generator/records.ts";
import { asUpWrites, manifests as localManifests, releases as localReleases } from "../../../generator/testdata/local/outputs.ts";
import { settingsFrom } from "../../../manifest/settings.ts";
import { normalize, parseYaml } from "../../../manifest/validate.ts";
import type { NormalizedManifest } from "../../../manifest/manifest-types.ts";

/** The local profile as `offmenu up` writes it, with providers.secrets kubernetes. */
export const kubernetesConfig = (): PlatformConfig => ({ ...asUpWrites(), providers: { ...asUpWrites().providers, secrets: "kubernetes" } });

/** A tier 1 app with two secrets, a process, a release step and a service sidecar: every container that may or may not mount them. */
export const VAULT_YAML = `name: vault
description: A tier 1 test app that reads two secrets.
owner: alice@example.com
tier: 1
source:
  laptop: true
type: container
kind: worker
secrets:
  - API_TOKEN
  - DB_PASSWORD
egress:
  hosts:
    - api.github.com
processes:
  helper:
    command:
      - /bin/sh
      - "-c"
      - sleep 3600
release:
  command:
    - /bin/sh
    - "-c"
    - test -r /var/run/offmenu/secrets/API_TOKEN
command:
  - /bin/sh
  - "-c"
  - sleep 3600
services:
  redis: 8
`;

/** The tier 1 app the kind script runs: two secrets, nothing else that needs an image from outside (no service, no process). */
export const READER_YAML = `name: reader
description: A tier 1 test app the kind script runs, to read its secrets from their files.
owner: alice@example.com
tier: 1
source:
  laptop: true
type: container
kind: worker
secrets:
  - API_TOKEN
  - DB_PASSWORD
egress:
  hosts:
    - api.github.com
command:
  - /bin/sh
  - "-c"
  - while true; do sleep 3600; done
`;

export const FLUX_LABELS = { "kustomize.toolkit.fluxcd.io/name": "offmenu-apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system" };

/** The apps: the local test apps (tier 0: a container app, a worker, a sqlite app, the portal, a static site), vault and reader. */
export function kubernetesManifests(config: PlatformConfig = kubernetesConfig()): NormalizedManifest[] {
  return [...localManifests, ...[VAULT_YAML, READER_YAML].map((text) => normalize(parseYaml(text), { settings: settingsFrom(config) }))];
}

/** The generated output as entries, with a release per container app (reader's image may be given, for kind). */
export function kubernetesEntries(config: PlatformConfig = kubernetesConfig(), readerImage?: string): InvariantEntry[] {
  const manifests = kubernetesManifests(config);
  const releases: Record<string, unknown> = {
    ...localReleases(config),
    vault: { image: `${config.registry}/vault@sha256:${"a".repeat(64)}` },
    reader: { image: readerImage ?? `${config.registry}/reader@sha256:${"b".repeat(64)}` },
  };
  const { files } = generate(manifests, config, releases);
  return [...files].map(([path, text]) => ({ dir: path.split("/")[0], object: JSON.parse(text) as KubeObject }));
}

/** One case: the tampered object, the admission rules any one of which may refuse it, and checkInvariants' line. */
export interface SecretsCase {
  name: string;
  /** The entry the case replaces (or adds, when no entry has its kind, namespace and name). */
  entry: InvariantEntry;
  /** Admission: refused by RBAC (`forbidden`) or by a rule named in brackets; any one of these. */
  rules: string[];
  /** checkInvariants' message, or null for what only the cluster sees (an operation on a Secret). */
  invariant: RegExp | null;
}

type Json = any; // the cases edit generated objects freely

const find = (entries: InvariantEntry[], dir: string, kind: string, name: string): Json =>
  structuredClone(entries.find((e) => e.dir === dir && e.object.kind === kind && e.object.metadata.name === name)!.object);
const pod = (deployment: Json) => deployment.spec.template.spec;
const secretVolume = (entries: InvariantEntry[]): Json => pod(find(entries, "vault", "Deployment", "vault")).volumes.find((v: Json) => v.name === "secrets");
const MOUNT = { name: "secrets", mountPath: "/var/run/offmenu/secrets", readOnly: true };

/** Every refusal, as the generator's own objects with one change each. */
export function kubernetesCases(entries: InvariantEntry[] = kubernetesEntries()): SecretsCase[] {
  const cases: SecretsCase[] = [];
  const add = (name: string, dir: string, object: Json, rules: string[], invariant: RegExp | null) => cases.push({ name, entry: { dir, object }, rules, invariant });
  const vault = () => find(entries, "vault", "Deployment", "vault");
  const edit = (change: (d: Json) => void, from: Json = vault()) => {
    change(from);
    return from;
  };
  const volume = secretVolume(entries);

  // A tier 0 pod, a Deployment other than the app's own, the egress proxy: never the Secret volume.
  add(
    "tier0-pod",
    "hello",
    edit((d) => {
      pod(d).volumes.push(structuredClone(volume));
      pod(d).containers[0].volumeMounts.push({ ...MOUNT });
    }, find(entries, "hello", "Deployment", "hello")),
    ["[secret-volume]"],
    /the Secret volume only in a tier 1 namespace/,
  );
  add(
    "other-deployment",
    "vault",
    edit((d) => {
      d.metadata.name = "vault-copy";
    }),
    ["[secret-volume]"],
    /the Secret volume only in the app's own Deployment/,
  );
  add(
    "proxy",
    "vault",
    edit((d) => {
      pod(d).volumes.push(structuredClone(volume));
    }, find(entries, "vault", "Deployment", "offmenu-egress-proxy")),
    ["[tier1-proxy]", "[secret-volume]"],
    /the egress proxy Deployment is exactly the platform's/,
  );
  // Mounted in a platform container: a service sidecar, Litestream, the static fetcher.
  add(
    "service-mount",
    "vault",
    edit((d) => pod(d).initContainers.find((c: Json) => c.name === "redis").volumeMounts.push({ ...MOUNT })),
    ["[secret-mount]", "[services]"],
    /the Secret volume is mounted only in the app's containers, not in redis/,
  );
  const litestream = pod(find(entries, "notes", "Deployment", "notes")).initContainers.find((c: Json) => c.name === "litestream");
  add(
    "litestream-mount",
    "vault",
    edit((d) => {
      const p = pod(d);
      // Without the release step and the service sidecar, which each refuse Litestream beside them first.
      p.initContainers = p.initContainers.filter((c: Json) => c.name !== "release" && c.name !== "redis");
      const own = structuredClone(litestream);
      // The copy backs up to this app's folder, so that only the mount is wrong.
      own.args = own.args.map((arg: string) => arg.replace("/notes/", "/vault/"));
      p.initContainers.push({ ...own, volumeMounts: [...litestream.volumeMounts, { ...MOUNT }] });
      p.volumes.push({ name: "litestream-tmp", emptyDir: { sizeLimit: "64Mi" } });
    }),
    ["[secret-mount]"],
    /the Secret volume is mounted only in the app's containers, not in litestream/,
  );
  add(
    "fetcher-mount",
    "vault",
    edit((d) => {
      const site = pod(find(entries, "site", "Deployment", "site"));
      const fetch = structuredClone(site.initContainers[0]);
      fetch.args[1] = "vault";
      fetch.volumeMounts.push({ ...MOUNT });
      Object.assign(pod(d), { serviceAccountName: "fetcher", initContainers: [fetch], containers: structuredClone(site.containers) });
      pod(d).volumes = [...structuredClone(site.volumes), structuredClone(volume)];
    }),
    ["[secret-mount]"],
    /the Secret volume is mounted only in the app's containers, not in fetch/,
  );
  // The mount itself: writable, another path, a sub-path.
  add(
    "writable-mount",
    "vault",
    edit((d) => (pod(d).containers[0].volumeMounts.find((m: Json) => m.name === "secrets").readOnly = false)),
    ["[secret-mount]"],
    /mounted read-only at \/var\/run\/offmenu\/secrets only/,
  );
  add(
    "other-path",
    "vault",
    edit((d) => (pod(d).containers[1].volumeMounts.find((m: Json) => m.name === "secrets").mountPath = "/etc/secrets")),
    ["[secret-mount]"],
    /mounted read-only at \/var\/run\/offmenu\/secrets only/,
  );
  add(
    "sub-path",
    "vault",
    edit((d) => (pod(d).containers[0].volumeMounts.find((m: Json) => m.name === "secrets").subPath = "API_TOKEN")),
    ["[secret-mount]"],
    /mounted read-only at \/var\/run\/offmenu\/secrets only/,
  );
  // The volume's shape.
  const volumeEdit = (change: (v: Json) => void) => edit((d) => change(pod(d).volumes.find((v: Json) => v.name === "secrets")));
  add(
    "other-secret",
    "vault",
    volumeEdit((v) => (v.secret.secretName = "other")),
    ["[secret-volume]"],
    /the Secret volume is exactly the platform's/,
  );
  add(
    "optional",
    "vault",
    volumeEdit((v) => (v.secret.optional = true)),
    ["[secret-volume]"],
    /the Secret volume is exactly the platform's/,
  );
  add(
    "other-mode",
    "vault",
    volumeEdit((v) => (v.secret.defaultMode = 420)),
    ["[secret-volume]"],
    /the Secret volume is exactly the platform's/,
  );
  add(
    "key-elsewhere",
    "vault",
    volumeEdit((v) => (v.secret.items[0].path = "OTHER")),
    ["[secret-volume]"],
    /the Secret volume is exactly the platform's/,
  );
  add(
    "all-keys",
    "vault",
    volumeEdit((v) => delete v.secret.items),
    ["[secret-volume]"],
    /the Secret volume is exactly the platform's/,
  );
  add(
    "other-volume-name",
    "vault",
    edit((d) => pod(d).volumes.push({ ...structuredClone(volume), name: "keys" })),
    ["[secret-volume]"],
    /at most one Secret volume/,
  );
  // A Secret by any other way: env, envFrom, a projected source, a pull credential.
  add(
    "value-from",
    "vault",
    edit((d) => pod(d).containers[0].env.push({ name: "TOKEN", valueFrom: { secretKeyRef: { name: "offmenu-secrets", key: "API_TOKEN" } } })),
    ["[litestream]", "[secret-refs]"],
    /app env|the app's environment with services/,
  );
  add(
    "env-from",
    "vault",
    edit((d) => (pod(d).containers[0].envFrom = [{ secretRef: { name: "offmenu-secrets" } }])),
    ["[litestream]", "[secret-refs]"],
    /no envFrom and no env valueFrom/,
  );
  add(
    "env-from-sidecar",
    "vault",
    edit((d) => (pod(d).initContainers.find((c: Json) => c.name === "redis").envFrom = [{ secretRef: { name: "offmenu-secrets" } }])),
    ["[litestream]", "[services]", "[secret-refs]"],
    /no envFrom and no env valueFrom/,
  );
  add(
    "projected-secret",
    "vault",
    edit((d) => pod(d).volumes.push({ name: "keys", projected: { sources: [{ secret: { name: "offmenu-secrets" } }] } })),
    ["[gcp-volume]", "[aws-volume]", "[secret-refs]"],
    /projected volume/,
  );
  add(
    "image-pull-secrets",
    "vault",
    edit((d) => (pod(d).imagePullSecrets = [{ name: "offmenu-secrets" }])),
    ["[secret-refs]"],
    /pod spec sets imagePullSecrets/,
  );
  // Secret Manager's fetcher and identity have no place here.
  add(
    "fetcher-account",
    "vault",
    edit((d) => (pod(d).serviceAccountName = "secrets")),
    ["[pod]", "[secrets-fetcher]"],
    /serviceAccountName/,
  );
  add(
    "secrets-account",
    "vault",
    { ...find(entries, "vault", "ServiceAccount", "default"), metadata: { ...find(entries, "vault", "ServiceAccount", "default").metadata, name: "secrets" } },
    ["[secrets-fetcher]"],
    /ServiceAccounts are default/,
  );
  // The applier and Secret objects: refused by RBAC, and by admission where RBAC would allow it.
  const secret = { apiVersion: "v1", kind: "Secret", metadata: { name: "offmenu-secrets", namespace: "vault", labels: { ...FLUX_LABELS } }, type: "Opaque" };
  add("secret-object", "vault", secret, ["forbidden", "[secret-objects]"], /kind v1 Secret is not allowed/);
  return cases.map((c) => ({ ...c, entry: { dir: c.entry.dir, object: withFlux(c.entry.object) } }));
}

/** The labels Flux puts on every object it applies ([owned] requires them). */
export const withFlux = (object: KubeObject): KubeObject => ({
  ...object,
  metadata: { ...object.metadata, labels: { ...object.metadata.labels, ...FLUX_LABELS } },
});

/** The entries with one case's object in place of the one of the same kind, namespace and name (or beside them). */
export function withCase(entries: InvariantEntry[], c: SecretsCase): InvariantEntry[] {
  const same = (e: InvariantEntry) =>
    e.dir === c.entry.dir && e.object.kind === c.entry.object.kind && e.object.metadata.name === c.entry.object.metadata.name;
  return entries.some(same) ? entries.map((e) => (same(e) ? c.entry : e)) : [...entries, c.entry];
}

if (process.argv[1]?.endsWith("/providers/secrets/testdata/kubernetes.ts")) {
  const { values } = parseArgs({ options: { out: { type: "string" }, image: { type: "string" } }, strict: true });
  if (!values.out) throw new Error("usage: node providers/secrets/testdata/kubernetes.ts --out <dir> [--image <reference>]");
  const config = kubernetesConfig();
  const entries = kubernetesEntries(config, values.image);
  writeFileSync(join(values.out, "config.json"), JSON.stringify(config, null, 2));
  for (const { dir, object } of entries) {
    mkdirSync(join(values.out, "apps", dir), { recursive: true });
    writeFileSync(join(values.out, "apps", dir, `${object.kind.toLowerCase()}-${object.metadata.name}.json`), JSON.stringify(withFlux(object), null, 2));
  }
  mkdirSync(join(values.out, "cases"), { recursive: true });
  for (const c of kubernetesCases(entries)) writeFileSync(join(values.out, "cases", `${c.name}.json`), JSON.stringify({ rules: c.rules, object: c.entry.object }, null, 2));
}
