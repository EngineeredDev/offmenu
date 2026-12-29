// Run: mise exec -- npx vitest run generator/
// UPDATE_GOLDEN=1 mise exec -- npx vitest run generator/   rewrites testdata/golden/ (review the diff)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { RESOURCES, normalize, parseYaml, validateAll } from "../manifest/validate.ts";
import { readReleases } from "./cli.ts";
import { createHash } from "node:crypto";

import {
  ALLOWED_KINDS,
  ANNOTATIONS,
  annotationKey,
  APP_PROCESSES,
  appBucket,
  appBucketAccount,
  SECRETS_ENV_SCRIPT,
  ARCHIVE,
  archivedPolicy,
  checkArchiveRecord,
  persistentVolumeClaim,
  appAccessName,
  baselineObjects,
  checkInvariants,
  checkPlatformConfig,
  checkSleepRecord,
  SLEEP,
  SECRETS_SCRIPT,
  TIER1,
  deploymentStrategy,
  egressProxyConfig,
  egressProxyDeployment,
  proxyEnv,
  secretId,
  secretsContainer,
  gcpCredentials,
  gcpVolume,
  generate,
  PLATFORM_READ,
  IDENTITY,
  identityClaims,
  POSTGRES_SCRIPT,
  RABBITMQ_SCRIPT,
  REDIS_SCRIPT,
  SERVICES,
  serviceContainer,
  groupSlug,
  wakePolicy,
  wildcardAccessName,
} from "./generate.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";
import type { ServiceName } from "../manifest/services.ts";
import type { GenerateResult } from "./generate.ts";
import type { SleepRecord } from "./records.ts";

// Parsed output (JSON.parse gives any) and the objects the tampering cases change: any field, any
// value. Typing them would need a check or a cast at every one of hundreds of reads.
type Json = any;
/** A tampering case: changes one parsed object in place. */
type Tamper = (object: Json) => unknown;
/** A parsed output object and its folder, as checkInvariants takes it. */
type Entry = { dir: string; object: Json };

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");
const EXAMPLES = here("../manifest/examples/valid");
const RELEASES_DIR = here("./testdata/releases");
const GOLDEN = here("./testdata/golden");
const CHECKED_IN = JSON.parse(readFileSync(here("./platform.json"), "utf8"));
const REGISTRY = CHECKED_IN.registry;
// The static image is a placeholder until it is pushed. The
// tests (and the golden files) use a published-looking one, so static Deployments are generated.
const STATIC_IMAGE = `${REGISTRY}/static-base@sha256:${"5".repeat(64)}`;
// dnsForwarder is pinned off here whatever platform.json says, so CONFIG, operatorConfig and the
// proxy, operator and sleep golden sets are the forwarder-off output; forwarderConfig (and the
// forwarder golden set) is the same with it on.
const CONFIG = {
  ...CHECKED_IN,
  static: { ...CHECKED_IN.static, image: STATIC_IMAGE, imageIsPlaceholder: false },
  dnsForwarder: { ...CHECKED_IN.dnsForwarder, enabled: false },
};
const TG = CONFIG.twingate.namespace;
/** The full annotation and label keys of today's configuration. */
const KEY = Object.fromEntries(Object.keys(ANNOTATIONS).map((name) => [name, annotationKey(CONFIG, name as keyof typeof ANNOTATIONS)])) as Record<
  keyof typeof ANNOTATIONS,
  string
>;

const operatorConfig = { ...CONFIG, operatorMode: true };
const forwarderConfig = { ...CONFIG, dnsForwarder: { ...CONFIG.dnsForwarder, enabled: true } };
const digest = (c: string) => c.repeat(64);
const release = (name: string, c = "d") => ({ image: `${REGISTRY}/${name}@sha256:${digest(c)}` });

const base = (edit = {}) =>
  normalize({
    name: "demo",
    description: "A demo app.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { groups: ["offmenu-users"] },
    ...edit,
  });
const worker = (edit = {}) =>
  normalize({
    name: "jobs",
    description: "A worker.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    kind: "worker",
    ...edit,
  });
const staticApp = (edit = {}) =>
  normalize({
    name: "site",
    description: "A static site.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "static",
    access: { groups: ["offmenu-users"] },
    ...edit,
  });

// Deployment strategies (deploymentStrategy).
const SURGE = { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } };
const REPLACE = { type: "RollingUpdate", rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } };

const objectsOf = ({ files }: GenerateResult) => [...files].map(([path, content]) => ({ path, object: JSON.parse(content) }));
const find = (result: GenerateResult, path: string): Json => {
  const content = result.files.get(path);
  assert.ok(content, `missing ${path}; have:\n  ${[...result.files.keys()].join("\n  ")}`);
  return JSON.parse(content);
};
const filesIn = (result: GenerateResult, dir: string) => [...result.files.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1));

const BASELINE_FILES = [
  "limitrange-baseline.yaml",
  "namespace-NAME.yaml",
  "networkpolicy-allow-dns-egress.yaml",
  "networkpolicy-allow-ingress-from-envoy.yaml",
  "networkpolicy-allow-public-egress.yaml",
  "networkpolicy-default-deny.yaml",
  "resourcequota-baseline.yaml",
  "serviceaccount-default.yaml",
];
const expectFiles = (name: string, extra: string[]) =>
  [...BASELINE_FILES.map((f) => f.replace("NAME", name)), ...extra.map((f) => f.replaceAll("NAME", name))].sort();

// ---------------------------------------------------------------------------------------------
// Platform configuration.

test("the checked-in platform.json passes its own check", () => {
  checkPlatformConfig(CHECKED_IN);
  checkPlatformConfig(CONFIG);
  assert.equal(CHECKED_IN.static.bucket, "offmenu-static-not-a-google-project");
  assert.match(CHECKED_IN.static.image, new RegExp(`^${REGISTRY.replaceAll(".", "\\.")}/static-base@sha256:[0-9a-f]{64}$`));
  assert.equal(CHECKED_IN.static.imageIsPlaceholder, /@sha256:0{64}$/.test(CHECKED_IN.static.image));
  assert.equal(CONFIG.domain, "offmenu.int");
  assert.equal(CONFIG.registry, "us-central1-docker.pkg.dev/not-a-google-project/offmenu");
  assert.equal(CONFIG.operatorMode, false);
  // On for every app; the address must stay the
  // forwarder Service's fixed ClusterIP.
  assert.deepEqual(CHECKED_IN.dnsForwarder, { enabled: true, namespace: "offmenu-dns", clusterIP: "10.22.0.53" });
  assert.match(readFileSync(here("../platform/egress/service.yaml"), "utf8"), /^  clusterIP: 10\.22\.0\.53$/m);
  // The static base image is a placeholder until it is pushed;
  // then the digest is real and the flag false. Never a zero digest marked real.
  assert.equal(typeof CONFIG.staticBaseImageIsPlaceholder, "boolean");
  assert.match(CONFIG.staticBaseImage, new RegExp(`^${REGISTRY.replaceAll(".", "\\.")}/static-base@sha256:[0-9a-f]{64}$`));
  assert.equal(CONFIG.staticBaseImageIsPlaceholder, /@sha256:0{64}$/.test(CONFIG.staticBaseImage));
});

test("the checked-in platform.json passes its own check with dnsForwarder off and on", () => {
  for (const enabled of [false, true]) {
    checkPlatformConfig({ ...CHECKED_IN, dnsForwarder: { ...CHECKED_IN.dnsForwarder, enabled } });
  }
  assert.equal(forwarderConfig.dnsForwarder.enabled, true);
  assert.equal(CONFIG.dnsForwarder.enabled, false);
});

test("platform configuration is closed and typed", () => {
  const cases = [
    [{ ...CONFIG, extra: 1 }, /platformConfig\.extra: is not an allowed field/],
    [{ ...CONFIG, domain: undefined }, /platformConfig\.domain: is required/],
    [{ ...CONFIG, domain: "Offmenu.INT" }, /platformConfig\.domain: must match/],
    [{ ...CONFIG, operatorMode: "yes" }, /operatorMode: must be true or false/],
    [{ ...CONFIG, dnsForwarder: undefined }, /platformConfig\.dnsForwarder: is required/],
    [{ ...CONFIG, dnsForwarder: { ...CONFIG.dnsForwarder, enabled: "on" } }, /dnsForwarder\.enabled: must be true or false/],
    [{ ...CONFIG, dnsForwarder: { ...CONFIG.dnsForwarder, clusterIP: "8.8.8.8" } }, /dnsForwarder\.clusterIP: must match/],
    [{ ...CONFIG, dnsForwarder: { ...CONFIG.dnsForwarder, namespace: "kube-system" } }, /dnsForwarder\.namespace: must match/],
    [{ ...CONFIG, dnsForwarder: { ...CONFIG.dnsForwarder, extra: 1 } }, /dnsForwarder\.extra: is not an allowed field/],
    [{ ...CONFIG, staticBaseImage: `${REGISTRY}/static-base:latest` }, /staticBaseImage: must match/],
    [{ ...CONFIG, staticBaseImage: `docker.io/library/nginx@sha256:${digest("a")}` }, /must be in the registry/],
    [{ ...CONFIG, staticBaseImage: `${REGISTRY}/static-base@sha256:${digest("0")}`, staticBaseImageIsPlaceholder: false }, /placeholder digest needs/],
    [{ ...CONFIG, jwt: { ...CONFIG.jwt, jwksUri: "http://evil/keys" } }, /jwt\.jwksUri: must match/],
    [{ ...CONFIG, twingate: { ...CONFIG.twingate, upstream: { port: 80, tlsMode: "VERIFY_FULL" } } }, /upstream\.tlsMode/],
    [{ ...CONFIG, twingate: { ...CONFIG.twingate, wildcardResourceRef: { name: "offmenu-wildcard", namespace: "other" } } }, /must equal twingate\.namespace/],
  ];
  for (const [config, pattern] of cases) {
    const clean = JSON.parse(JSON.stringify(config));
    assert.throws(() => checkPlatformConfig(clean), pattern);
    assert.throws(() => generate([base()], clean), pattern);
  }
});

// ---------------------------------------------------------------------------------------------
// Table-driven: which objects each kind of app gets.

test("objects per app shape, proxy and operator mode", () => {
  const table = [
    {
      what: "static web app, groups",
      manifest: staticApp(),
      proxy: ["deployment-NAME.yaml", "httproute-NAME.yaml", "securitypolicy-NAME.yaml", "service-NAME.yaml", "serviceaccount-fetcher.yaml"],
      operator: [
        "deployment-NAME.yaml",
        "httproute-NAME.yaml",
        "securitypolicy-NAME.yaml",
        "service-NAME.yaml",
        "serviceaccount-fetcher.yaml",
        "twingateresource-app-NAME.yaml",
        `twingateresourceaccess-${appAccessName("site", "offmenu-users")}.yaml`,
      ],
    },
    {
      what: "container web app, everyone",
      manifest: base({ name: "open", access: { everyone: true } }),
      proxy: ["deployment-NAME.yaml", "httproute-NAME.yaml", "securitypolicy-NAME.yaml", "service-NAME.yaml"],
      operator: ["deployment-NAME.yaml", "httproute-NAME.yaml", "securitypolicy-NAME.yaml", "service-NAME.yaml"],
    },
    {
      what: "container web app, users only",
      manifest: base({ name: "few", access: { users: ["pat.lee@example.org"] } }),
      proxy: ["deployment-NAME.yaml", "httproute-NAME.yaml", "securitypolicy-NAME.yaml", "service-NAME.yaml"],
      operator: ["deployment-NAME.yaml", "httproute-NAME.yaml", "securitypolicy-NAME.yaml", "service-NAME.yaml"],
    },
    {
      what: "container web app, sqlite",
      manifest: base({ name: "db", database: "sqlite" }),
      proxy: [
        "deployment-NAME.yaml",
        "httproute-NAME.yaml",
        "persistentvolumeclaim-data.yaml",
        "securitypolicy-NAME.yaml",
        "service-NAME.yaml",
        "serviceaccount-litestream.yaml",
      ],
      operator: [
        "deployment-NAME.yaml",
        "httproute-NAME.yaml",
        "persistentvolumeclaim-data.yaml",
        "securitypolicy-NAME.yaml",
        "service-NAME.yaml",
        "serviceaccount-litestream.yaml",
        "twingateresource-app-NAME.yaml",
        `twingateresourceaccess-${appAccessName("db", "offmenu-users")}.yaml`,
      ],
    },
    {
      what: "worker",
      manifest: worker(),
      proxy: ["deployment-NAME.yaml"],
      operator: ["deployment-NAME.yaml"],
    },
    {
      what: "worker with sqlite",
      manifest: worker({ database: "sqlite" }),
      proxy: ["deployment-NAME.yaml", "persistentvolumeclaim-data.yaml", "serviceaccount-litestream.yaml"],
      operator: ["deployment-NAME.yaml", "persistentvolumeclaim-data.yaml", "serviceaccount-litestream.yaml"],
    },
  ];
  for (const row of table) {
    const { name } = row.manifest;
    for (const [mode, config, extra] of [
      ["proxy", CONFIG, row.proxy],
      ["operator", operatorConfig, row.operator],
    ]) {
      const result = generate([row.manifest], config, { [name]: release(name) });
      assert.deepEqual(filesIn(result, name), expectFiles(name, extra), `${row.what}, ${mode}`);
      const platform = filesIn(result, "platform");
      const groups = row.manifest.access?.groups ?? [];
      assert.deepEqual(
        platform,
        groups.map((g) => `twingateresourceaccess-${wildcardAccessName(g)}.yaml`),
        `${row.what}, ${mode}: platform`,
      );
    }
  }
});

test("Deployment: container web and worker", () => {
  const table = [
    {
      manifest: base({ port: 3000, resources: "medium" }),
      uid: 10001,
      port: 3000,
      container: "web",
      readiness: { tcpSocket: { port: "http" }, periodSeconds: 5 },
      liveness: undefined,
      tmp: "128Mi",
    },
    { manifest: worker(), uid: 10001, port: undefined, container: "worker", readiness: undefined, liveness: undefined, tmp: "128Mi" },
  ];
  for (const row of table) {
    const { name } = row.manifest;
    const result = generate([row.manifest], CONFIG, { [name]: release(name) });
    const d = find(result, `${name}/deployment-${name}.yaml`);
    assert.equal(d.metadata.namespace, name);
    assert.deepEqual(d.metadata.labels, { "app.kubernetes.io/name": name, "app.kubernetes.io/part-of": "offmenu" });
    assert.deepEqual(d.metadata.annotations, { "offmenu.dev/owner": "jane.doe@example.org" });
    assert.equal(d.spec.replicas, 1);
    assert.deepEqual(d.spec.strategy, SURGE);
    const pod = d.spec.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.enableServiceLinks, false);
    assert.deepEqual(pod.securityContext, {
      runAsNonRoot: true,
      runAsUser: row.uid,
      runAsGroup: row.uid,
      seccompProfile: { type: "RuntimeDefault" },
    });
    assert.deepEqual(pod.volumes, [{ name: "tmp", emptyDir: { sizeLimit: row.tmp } }]);
    assert.equal(pod.containers.length, 1);
    const [c] = pod.containers;
    assert.equal(c.name, row.container);
    assert.equal(c.image, release(name).image);
    assert.deepEqual(c.resources, RESOURCES[row.manifest.resources]);
    assert.deepEqual(c.securityContext, {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    assert.deepEqual(c.volumeMounts, [{ name: "tmp", mountPath: "/tmp" }]);
    assert.deepEqual(c.ports, row.port ? [{ name: "http", containerPort: row.port }] : undefined);
    assert.deepEqual(c.readinessProbe, row.readiness);
    assert.deepEqual(c.livenessProbe, row.liveness);
    assert.equal(c.env, undefined);
  }
});

test("static: the platform image twice (nginx and the fetch sidecar), no release needed, nothing for nginx", () => {
  const result = generate([staticApp()], CONFIG, {});
  const d = find(result, "site/deployment-site.yaml");
  assert.deepEqual(d.spec.strategy, SURGE, "small: new pod ready before the old one stops");
  const pod = d.spec.template.spec;
  assert.equal(pod.serviceAccountName, "fetcher");
  assert.equal(pod.automountServiceAccountToken, false);
  assert.deepEqual(pod.securityContext, { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } });
  assert.deepEqual(d.spec.template.metadata.annotations, { "offmenu.dev/gcp-credentials": gcpCredentials(CONFIG) });
  const [web] = pod.containers;
  assert.equal(pod.containers.length, 1);
  assert.equal(web.name, "web");
  assert.equal(web.image, STATIC_IMAGE);
  assert.equal(web.env, undefined);
  assert.deepEqual(web.ports, [{ name: "http", containerPort: 8080 }]);
  assert.deepEqual(web.readinessProbe, { httpGet: { path: "/healthz", port: "http" }, periodSeconds: 5 });
  assert.deepEqual(web.livenessProbe, { httpGet: { path: "/livez", port: "http" }, periodSeconds: 20, failureThreshold: 3 });
  assert.deepEqual(web.volumeMounts, [
    { name: "tmp", mountPath: "/tmp" },
    { name: "site", mountPath: "/site", readOnly: true },
  ]);
  assert.deepEqual(pod.initContainers, [
    {
      name: "fetch",
      image: STATIC_IMAGE,
      imagePullPolicy: "IfNotPresent",
      command: ["/usr/local/bin/offmenu-fetch"],
      args: ["offmenu-static-not-a-google-project", "site"],
      restartPolicy: "Always",
      resources: {
        requests: { cpu: "10m", memory: "32Mi", "ephemeral-storage": "64Mi" },
        limits: { cpu: "100m", memory: "64Mi", "ephemeral-storage": "1Gi" },
      },
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
      volumeMounts: [
        { name: "site", mountPath: "/site" },
        { name: "gcp", mountPath: "/var/run/offmenu/gcp", readOnly: true },
        { name: "fetch-tmp", mountPath: "/tmp" },
      ],
    },
  ]);
  assert.deepEqual(
    pod.volumes.map((v: Json) => v.name),
    ["tmp", "site", "gcp", "fetch-tmp"],
  );
  assert.deepEqual(pod.volumes[1], { name: "site", emptyDir: { sizeLimit: "640Mi" } });
  const sa = find(result, "site/serviceaccount-fetcher.yaml");
  assert.equal(sa.automountServiceAccountToken, false);
  // An old image release record changes nothing.
  assert.equal(
    generate([staticApp()], CONFIG, { site: release("site") }).files.get("site/deployment-site.yaml"),
    result.files.get("site/deployment-site.yaml"),
  );
  assert.match(result.summary.apps[0].notes.join(" "), /serves the newest upload in gs:\/\/offmenu-static-not-a-google-project\/site\//);
  // Medium: two pods do not fit the quota, so the old one stops first (still RollingUpdate).
  assert.deepEqual(find(generate([staticApp({ resources: "medium" })], CONFIG, {}), "site/deployment-site.yaml").spec.strategy, REPLACE);
});

test("static: while the static image is a placeholder there is no Deployment (publish then refuses to drop a running one)", () => {
  const placeholder = { ...CONFIG, static: { ...CONFIG.static, image: `${REGISTRY}/static-base@sha256:${digest("0")}`, imageIsPlaceholder: true } };
  const result = generate([staticApp()], placeholder, { site: release("site") });
  assert.ok(!result.files.has("site/deployment-site.yaml"));
  assert.ok(result.files.has("site/serviceaccount-fetcher.yaml"));
  assert.equal(result.summary.apps[0].deployment, false);
  assert.match(result.summary.apps[0].notes[0], /not published yet/);
  const bad = (edit: object) => ({ ...CONFIG, static: { ...CONFIG.static, ...edit } });
  for (const [config, pattern] of [
    [bad({ image: `${REGISTRY}/static-base@sha256:${digest("0")}` }), /placeholder digest needs imageIsPlaceholder/],
    [bad({ image: `${REGISTRY}/litestream@sha256:${digest("a")}` }), /static\.image: must be <registry>\/static-base/],
    [bad({ bucket: "someone-elses" }), /static\.bucket: must match/],
    [bad({ extra: 1 }), /static\.extra: is not an allowed field/],
  ]) {
    assert.throws(() => checkPlatformConfig(JSON.parse(JSON.stringify(config))), pattern);
  }
});

test("a static pod fits the LimitRange, and two of them (a rolling update) fit the quota when small", () => {
  const quantity = (text: string) => {
    const [, n, unit] = /^(\d+)(m|Mi|Gi)?$/.exec(text)!;
    return Number(n) * ({ m: 0.001, Mi: 2 ** 20, Gi: 2 ** 30, undefined: 1 } as Record<string, number>)[unit];
  };
  const [quota, limitRange]: Json[] = ["ResourceQuota", "LimitRange"].map((k) => baselineObjects("x").find((o) => o.kind === k));
  for (const size of Object.keys(RESOURCES)) {
    const d = find(generate([staticApp({ resources: size })], CONFIG, {}), "site/deployment-site.yaml");
    const pod = d.spec.template.spec;
    const all = [...pod.initContainers, ...pod.containers];
    for (const c of all) {
      for (const key of ["cpu", "memory", "ephemeral-storage"]) {
        assert.ok(quantity(c.resources.limits[key]) <= quantity(limitRange.spec.limits[0].max[key]), `${size} ${c.name} ${key}`);
      }
    }
    const pods = 1 + d.spec.strategy.rollingUpdate.maxSurge;
    for (const kind of ["requests", "limits"]) {
      for (const key of ["cpu", "memory", "ephemeral-storage"]) {
        const sum = all.reduce((t, c) => t + quantity(c.resources[kind][key]), 0) * pods;
        assert.ok(sum <= quantity(quota.spec.hard[`${kind}.${key}`]), `${size}: ${pods} pod(s) ${kind}.${key}`);
      }
    }
    // The emptyDirs count against the pod's ephemeral-storage limit.
    const disk = pod.volumes.filter((v: Json) => v.emptyDir).reduce((t: Json, v: Json) => t + quantity(v.emptyDir.sizeLimit), 0);
    assert.ok(disk <= all.reduce((t, c) => t + quantity(c.resources.limits["ephemeral-storage"]), 0), `${size}: emptyDirs fit`);
  }
});

// Flux applies with server-side apply (SSA). A minimal model of what it does to spec.strategy:
// the applied fields win and the applier owns them; a field it owned and no longer sends is
// removed; a field nobody owns (an API default) stays. The API server then defaults
// rollingUpdate (25%/25%) under RollingUpdate only, and rejects rollingUpdate under Recreate.
// The defect this guards: a static app went small -> medium, the generator switched
// RollingUpdate -> Recreate, the defaulted rollingUpdate stayed, and every sync failed.
const leaves = (value: unknown, prefix = ""): string[] =>
  value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => leaves(v, `${prefix}${k}.`)) : [prefix.slice(0, -1)];
const strategyFromLeaves = (map: Map<string, unknown>) => {
  const out: Json = {};
  for (const [path, v] of map) {
    const keys = path.split(".");
    let node = out;
    for (const k of keys.slice(0, -1)) node = node[k] ??= {};
    node[keys.at(-1)!] = v;
  }
  return out;
};
const leafValues = (value: Json) => new Map(leaves(value).map((path) => [path, path.split(".").reduce((o, k) => o[k], value)]));
function serverDefaults(strategy: Json) {
  const out = structuredClone(strategy);
  out.type ??= "RollingUpdate";
  if (out.type === "RollingUpdate") {
    out.rollingUpdate ??= {};
    out.rollingUpdate.maxSurge ??= "25%";
    out.rollingUpdate.maxUnavailable ??= "25%";
  }
  return out;
}
function serverValidates(strategy: Json) {
  if (strategy.type === "Recreate") {
    assert.equal(strategy.rollingUpdate, undefined, "spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy type is 'Recreate'");
  } else {
    assert.equal(strategy.type, "RollingUpdate");
    const { maxSurge, maxUnavailable } = strategy.rollingUpdate;
    assert.ok(!(maxSurge === 0 && maxUnavailable === 0), "maxSurge and maxUnavailable may not both be 0");
  }
}
/** live: { strategy, owned: Set of leaf paths the applier owns }; applied: the generated strategy. */
function serverSideApply(live: { strategy: Json; owned: Set<string> }, applied = {}) {
  const values = leafValues(live.strategy);
  for (const path of live.owned) values.delete(path);
  for (const [path, v] of leafValues(applied)) values.set(path, v);
  const strategy = serverDefaults(strategyFromLeaves(values));
  serverValidates(strategy);
  return { strategy, owned: new Set(leafValues(applied).keys()) };
}

// Every valid combination of the manifest fields that could influence the strategy, for one app.
function strategyVariants() {
  const variants = [];
  for (const tier of [0, 1]) {
    for (const type of ["static", "container"]) {
      for (const kind of ["web", "worker"]) {
        for (const database of ["none", "sqlite"]) {
          for (const resources of Object.keys(RESOURCES)) {
            const make = type === "static" ? staticApp : kind === "worker" ? worker : base;
            let manifest;
            try {
              manifest = make({ name: "app", tier, type, kind, database, resources });
            } catch {
              continue; // not a valid manifest (a static worker, a static app with a database, tier 1 static or sqlite)
            }
            const result = generate([manifest], CONFIG, type === "static" ? {} : { app: release("app") });
            variants.push({
              label: `${tier}/${type}/${kind}/${database}/${resources}`,
              manifest,
              strategy: find(result, "app/deployment-app.yaml").spec.strategy,
            });
          }
        }
      }
    }
  }
  return variants;
}

test("the strategy type never changes between two valid manifests of one app, except by adding or removing sqlite", () => {
  const variants = strategyVariants();
  assert.deepEqual(
    variants.map((v) => v.label),
    [
      "0/static/web/none/small",
      "0/static/web/none/medium",
      "0/container/web/none/small",
      "0/container/web/none/medium",
      "0/container/web/sqlite/small",
      "0/container/web/sqlite/medium",
      "0/container/worker/none/small",
      "0/container/worker/none/medium",
      "0/container/worker/sqlite/small",
      "0/container/worker/sqlite/medium",
      "1/container/web/none/small",
      "1/container/web/none/medium",
      "1/container/worker/none/small",
      "1/container/worker/none/medium",
    ],
  );
  for (const a of variants) {
    for (const b of variants) {
      if (a.manifest.database === b.manifest.database) {
        assert.equal(a.strategy.type, b.strategy.type, `${a.label} -> ${b.label}`);
      }
    }
    assert.deepEqual(a.strategy, deploymentStrategy(a.manifest));
    assert.equal(a.strategy.type, a.manifest.database === "sqlite" ? "Recreate" : "RollingUpdate", a.label);
    // A RollingUpdate states both fields, so the applier owns all of it (see serverSideApply).
    if (a.strategy.type === "RollingUpdate") assert.deepEqual(Object.keys(a.strategy.rollingUpdate!).sort(), ["maxSurge", "maxUnavailable"]);
    else assert.deepEqual(a.strategy, { type: "Recreate" });
  }
});

test("every change between two valid manifests of one app gives a strategy the API server accepts", () => {
  const variants = strategyVariants();
  // Created by any variant, then changed to any other, then back.
  for (const a of variants) {
    for (const b of variants) {
      const created = serverSideApply({ strategy: {}, owned: new Set() }, a.strategy);
      const changed = serverSideApply(created, b.strategy);
      assert.deepEqual(changed.strategy, b.strategy, `${a.label} -> ${b.label}: exactly the generated strategy`);
      serverSideApply(changed, a.strategy);
    }
  }
  // The live objects from before this fix: no strategy (API defaults, owned by nobody) or Recreate.
  for (const b of variants) {
    const legacy = { strategy: serverDefaults({}), owned: new Set<string>() };
    if (b.manifest.database === "sqlite") {
      // Adding sqlite in the very first sync after this fix: the defaulted fields are nobody's,
      // so the switch is refused once. Publish this fix before any such change.
      assert.throws(() => serverSideApply(legacy, b.strategy), /may not be specified/);
    } else {
      assert.deepEqual(serverSideApply(legacy, b.strategy).strategy, b.strategy, b.label);
    }
    serverSideApply({ strategy: { type: "Recreate" }, owned: new Set(["type"]) }, b.strategy);
  }
  // The observed failure, with the old generator's output for a static medium app.
  const small = { strategy: serverDefaults({}), owned: new Set<string>() };
  assert.throws(() => serverSideApply(small, { type: "Recreate" }), /may not be specified when strategy type is 'Recreate'/);
  // The same transition now: small -> medium -> small.
  const strategyOf = (resources: string) => find(generate([staticApp({ resources })], CONFIG, {}), "site/deployment-site.yaml").spec.strategy;
  const medium = serverSideApply(small, strategyOf("medium"));
  assert.deepEqual(medium.strategy, REPLACE);
  assert.deepEqual(serverSideApply(medium, strategyOf("small")).strategy, SURGE);
});

test("the admission policy pins the same static image, bucket and fetch command", () => {
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  assert.ok(policy.includes(`expression: "'${CHECKED_IN.static.image}'"`), "static image");
  assert.ok(policy.includes(`expression: "'${CHECKED_IN.static.bucket}'"`), "static bucket");
  assert.ok(policy.includes("['/usr/local/bin/offmenu-fetch']"), "fetch command");
});

test("database: sqlite gives a volume, Recreate, fsGroup and DATABASE_URL", () => {
  const manifest = base({ name: "db", database: "sqlite", coOwner: "john.roe@example.org" });
  const result = generate([manifest], CONFIG, { db: release("db") });
  const pvc = find(result, "db/persistentvolumeclaim-data.yaml");
  assert.deepEqual(pvc.spec, { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } });
  assert.equal(pvc.metadata.namespace, "db");
  assert.deepEqual(pvc.metadata.annotations, {
    "offmenu.dev/owner": "jane.doe@example.org",
    "offmenu.dev/co-owner": "john.roe@example.org",
    "kustomize.toolkit.fluxcd.io/prune": "disabled",
  });
  // Flux never prunes the volume or the namespace that holds it; apps without data
  // get no such annotation.
  assert.deepEqual(find(result, "db/namespace-db.yaml").metadata.annotations, {
    "kustomize.toolkit.fluxcd.io/prune": "disabled",
  });
  const plain = generate([base()], CONFIG, {});
  assert.equal(find(plain, "demo/namespace-demo.yaml").metadata.annotations, undefined);
  const d = find(result, "db/deployment-db.yaml");
  assert.deepEqual(d.spec.strategy, { type: "Recreate" });
  const pod = d.spec.template.spec;
  assert.equal(pod.securityContext.fsGroup, 10001);
  assert.equal(pod.securityContext.fsGroupChangePolicy, "OnRootMismatch");
  assert.deepEqual(pod.volumes[1], { name: "data", persistentVolumeClaim: { claimName: "data" } });
  assert.deepEqual(pod.containers[0].volumeMounts[1], { name: "data", mountPath: "/data" });
  assert.deepEqual(pod.containers[0].env, [
    { name: "DATABASE_URL", value: "file:/data/app.db" },
    { name: "DATABASE_PATH", value: "/data/app.db" },
  ]);
  // Within the baseline quota (requests.storage 10Gi, 2 claims).
  const quota = find(result, "db/resourcequota-baseline.yaml");
  assert.equal(quota.spec.hard["requests.storage"], "10Gi");
});

const LITESTREAM_IMAGE = CONFIG.sqlite.litestreamImage;
const AUDIENCE =
  "identitynamespace:not-a-google-project.svc.id.goog:https://container.googleapis.com/v1/projects/not-a-google-project/locations/us-central1-a/clusters/offmenu";

test("database: sqlite gets Litestream: check, restore, native sidecar, its own identity, nothing for the app", () => {
  const result = generate([base({ name: "db", database: "sqlite" })], CONFIG, { db: release("db") });
  const sa = find(result, "db/serviceaccount-litestream.yaml");
  assert.equal(sa.automountServiceAccountToken, false);
  assert.equal(sa.metadata.namespace, "db");
  const d = find(result, "db/deployment-db.yaml");
  const pod = d.spec.template.spec;
  assert.equal(pod.serviceAccountName, "litestream");
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.terminationGracePeriodSeconds, 45);
  const credentials = JSON.parse(d.spec.template.metadata.annotations["offmenu.dev/gcp-credentials"]);
  assert.deepEqual(credentials, {
    audience: AUDIENCE,
    credential_source: { file: "/var/run/offmenu/gcp/token" },
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    type: "external_account",
  });
  // No service account impersonation: the Kubernetes ServiceAccount is the principal.
  assert.ok(!("service_account_impersonation_url" in credentials));
  assert.deepEqual(
    pod.volumes.map((v: Json) => v.name),
    ["tmp", "data", "gcp", "litestream-tmp"],
  );
  assert.deepEqual(pod.volumes[2].projected.sources, [
    { serviceAccountToken: { audience: "not-a-google-project.svc.id.goog", expirationSeconds: 3600, path: "token" } },
    {
      downwardAPI: {
        items: [{ path: "credentials.json", fieldRef: { fieldPath: "metadata.annotations['offmenu.dev/gcp-credentials']" } }],
      },
    },
  ]);
  assert.deepEqual(pod.volumes[3], { name: "litestream-tmp", emptyDir: { sizeLimit: "64Mi" } });

  const url = "gs://offmenu-sqlite-backups-not-a-google-project/db/app.db";
  assert.deepEqual(
    pod.initContainers.map((c: Json) => [c.name, c.restartPolicy ?? null, c.args]),
    [
      ["backup-check", null, ["ltx", "-level", "9", url]],
      ["restore", null, ["restore", "-if-db-not-exists", "-if-replica-exists", "-integrity-check", "quick", "-o", "/data/app.db", url]],
      // Native sidecar: started after the restore and before the app, stopped after the app.
      ["litestream", "Always", ["replicate", "/data/app.db", url]],
    ],
  );
  for (const c of pod.initContainers) {
    assert.equal(c.image, LITESTREAM_IMAGE);
    assert.equal(c.command, undefined, "the image's entrypoint is litestream");
    assert.deepEqual(c.securityContext, pod.containers[0].securityContext, "same security context as the app");
    assert.deepEqual(c.env, [{ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/var/run/offmenu/gcp/credentials.json" }]);
    assert.deepEqual(c.volumeMounts, [
      { name: "data", mountPath: "/data" },
      { name: "gcp", mountPath: "/var/run/offmenu/gcp", readOnly: true },
      { name: "litestream-tmp", mountPath: "/tmp" },
    ]);
    assert.deepEqual(c.resources, {
      requests: { cpu: "50m", memory: "64Mi", "ephemeral-storage": "64Mi" },
      limits: { cpu: "250m", memory: "256Mi", "ephemeral-storage": "256Mi" },
    });
  }
  // The app: one container, its own image, no Google credentials of any kind.
  assert.equal(pod.containers.length, 1);
  const [app] = pod.containers;
  assert.equal(app.image, release("db").image);
  assert.ok(!app.volumeMounts.some((m: Json) => m.name === "gcp"));
  assert.ok(!JSON.stringify(app).includes("GOOGLE_") && !JSON.stringify(app).includes("/var/run/offmenu/gcp"));
  assert.match(result.summary.apps[0].notes.join(), /Litestream backup to gs:\/\/offmenu-sqlite-backups-not-a-google-project\/db\/app\.db/);

  // Apps without a database get none of it.
  const plain = find(generate([base()], CONFIG, { demo: release("demo") }), "demo/deployment-demo.yaml");
  assert.equal(plain.spec.template.spec.initContainers, undefined);
  assert.equal(plain.spec.template.spec.serviceAccountName, undefined);
  assert.equal(plain.spec.template.metadata.annotations, undefined);
  assert.equal(plain.spec.template.spec.terminationGracePeriodSeconds, 10);
});

test("a sqlite pod (app + Litestream) fits the LimitRange and, one pod at a time (Recreate), the quota", () => {
  const quantity = (text: string) => {
    const [, n, unit] = /^(\d+)(m|Mi|Gi)?$/.exec(text)!;
    return Number(n) * ({ m: 0.001, Mi: 2 ** 20, Gi: 2 ** 30, undefined: 1 } as Record<string, number>)[unit];
  };
  const [quota, limitRange]: Json[] = ["ResourceQuota", "LimitRange"].map((k) => baselineObjects("x").find((o) => o.kind === k));
  const max = limitRange.spec.limits[0].max;
  for (const size of Object.keys(RESOURCES)) {
    const d = find(generate([base({ name: "db", database: "sqlite", resources: size })], CONFIG, { db: release("db") }), "db/deployment-db.yaml");
    assert.deepEqual(d.spec.strategy, { type: "Recreate" }, "never two sqlite pods at once");
    const pod = d.spec.template.spec;
    const sidecars = pod.initContainers.filter((c: Json) => c.restartPolicy === "Always");
    const inits = pod.initContainers.filter((c: Json) => c.restartPolicy !== "Always");
    for (const c of [...pod.initContainers, ...pod.containers]) {
      for (const key of ["cpu", "memory", "ephemeral-storage"]) {
        assert.ok(quantity(c.resources.requests[key]) <= quantity(c.resources.limits[key]), `${size} ${c.name} ${key}`);
        assert.ok(quantity(c.resources.limits[key]) <= quantity(max[key]), `${size} ${c.name} ${key}: LimitRange max`);
      }
    }
    for (const kind of ["requests", "limits"]) {
      for (const key of ["cpu", "memory", "ephemeral-storage"]) {
        const sum = (list: Json[]) => list.reduce((total, c) => total + quantity(c.resources[kind][key]), 0);
        // The pod's effective value (Kubernetes sidecar rules): running containers plus sidecars,
        // or any plain init container (they run before the sidecar), whichever is larger.
        const effective = Math.max(sum([...pod.containers, ...sidecars]), ...inits.map((c: Json) => sum([c])));
        assert.ok(effective <= quantity(quota.spec.hard[`${kind}.${key}`]), `${size} ${kind}.${key}: one pod fits the quota`);
      }
    }
    // Autopilot: 1 to 6.5 GiB of memory per requested vCPU, for the pod.
    const cpu = [...pod.containers, ...sidecars].reduce((t, c) => t + quantity(c.resources.requests.cpu), 0);
    const gib = [...pod.containers, ...sidecars].reduce((t, c) => t + quantity(c.resources.requests.memory), 0) / 2 ** 30;
    assert.ok(gib / cpu >= 1 && gib / cpu <= 6.5, `${size}: Autopilot ratio ${gib / cpu}`);
  }
});

// Declared platform access (PLATFORM_READ).
const portalApp = (platform: object | null, edit = {}) =>
  normalize({
    name: "portal",
    description: "The portal.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { everyone: true },
    ...(platform ? { platform } : {}),
    ...edit,
  });

test("platform access: only the declaring app changes, exactly in its Deployment, SecurityPolicy and one ServiceAccount", () => {
  for (const config of [CONFIG, operatorConfig, forwarderConfig]) {
    const others = [base(), staticApp(), base({ name: "data", database: "sqlite" }), worker()];
    const releases = { portal: release("portal"), demo: release("demo"), data: release("data"), jobs: release("jobs") };
    const plain = generate([...others, portalApp(null)], config, releases);
    const full = generate([...others, portalApp({ read: ["apps", "deploys", "visits"], visitorGroups: true })], config, releases);
    const changed = [...full.files.keys()].filter((p) => plain.files.get(p) !== full.files.get(p)).sort();
    assert.deepEqual(changed, ["portal/deployment-portal.yaml", "portal/securitypolicy-portal.yaml", "portal/serviceaccount-platform-reader.yaml"]);
    assert.deepEqual(
      [...plain.files.keys()].filter((p) => !full.files.has(p)),
      [],
    );

    const pod = find(full, "portal/deployment-portal.yaml").spec.template.spec;
    assert.equal(pod.serviceAccountName, "platform-reader");
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.initContainers, undefined);
    assert.deepEqual(
      pod.volumes.find((v: Json) => v.name === "gcp"),
      gcpVolume(config),
    );
    assert.deepEqual(
      pod.containers[0].volumeMounts.find((m: Json) => m.name === "gcp"),
      { name: "gcp", mountPath: "/var/run/offmenu/gcp", readOnly: true },
    );
    assert.ok(!(pod.containers[0].env ?? []).some((e: Json) => e.name.startsWith("GOOGLE_")), "no GOOGLE_* variable");
    assert.deepEqual(find(full, "portal/deployment-portal.yaml").spec.template.metadata.annotations, {
      "offmenu.dev/gcp-credentials": gcpCredentials(config),
    });
    assert.deepEqual(find(full, "portal/serviceaccount-platform-reader.yaml").automountServiceAccountToken, false);
    assert.deepEqual(find(full, "portal/securitypolicy-portal.yaml").spec.jwt.providers[0].claimToHeaders, [
      { header: "X-User", claim: "user.username" },
      { header: "X-User-Groups", claim: "user.groups" },
    ]);
    assert.ok(
      full.summary.apps.find((a) => a.name === "portal")!.notes.some((n) => /platform: reads apps, deploys, visits as portal\/platform-reader/.test(n)),
    );
  }
  // Each half on its own.
  const groupsOnly = generate([portalApp({ visitorGroups: true })], CONFIG, { portal: release("portal") });
  const readOnly = generate([portalApp({ read: ["apps"] })], CONFIG, { portal: release("portal") });
  const none = generate([portalApp(null)], CONFIG, { portal: release("portal") });
  assert.equal(groupsOnly.files.get("portal/deployment-portal.yaml"), none.files.get("portal/deployment-portal.yaml"));
  assert.ok(!groupsOnly.files.has("portal/serviceaccount-platform-reader.yaml"));
  assert.equal(readOnly.files.get("portal/securitypolicy-portal.yaml"), none.files.get("portal/securitypolicy-portal.yaml"));
  assert.ok(readOnly.files.has("portal/serviceaccount-platform-reader.yaml"));
  // No release yet: the identity exists, no Deployment.
  assert.deepEqual(
    filesIn(generate([portalApp({ read: ["apps"] })], CONFIG), "portal").filter((f) => /^(deployment|serviceaccount-platform)/.test(f)),
    ["serviceaccount-platform-reader.yaml"],
  );
});

test("platform access: generate() refuses it for any app but the portal, and checkInvariants holds the line", () => {
  // The schema already refuses it; generate() validates every manifest again.
  const other = { ...base(), platform: { read: ["apps"] } };
  assert.throws(() => generate([other], CONFIG, {}), /Only the app named portal may declare platform access/);
  assert.deepEqual(PLATFORM_READ.apps, ["portal"]);

  const entries = (result: GenerateResult) => objectsOf(result).map(({ path, object }) => ({ dir: path.split("/")[0], object }));
  const portal = entries(generate([portalApp({ read: ["apps", "deploys", "visits"], visitorGroups: true })], CONFIG, { portal: release("portal") }));
  const apps = new Set(["portal"]);
  checkInvariants(portal, CONFIG, apps);
  const mutate = (kind: string, change: Tamper) => {
    const copy = structuredClone(portal);
    change(copy.find((e) => e.object.kind === kind)!.object);
    return copy;
  };
  const pod = (d: Json) => d.spec.template.spec;
  const cases: [string, Tamper, RegExp][] = [
    [
      "Deployment",
      (d) => (pod(d).containers[0].volumeMounts.find((m: Json) => m.name === "gcp").readOnly = false),
      /mounted only in the Litestream and fetch containers, or read-only/,
    ],
    [
      "Deployment",
      (d) => (pod(d).containers[0].volumeMounts.find((m: Json) => m.name === "gcp").mountPath = "/app"),
      /read-only in the platform reader's app container/,
    ],
    ["Deployment", (d) => (pod(d).serviceAccountName = "litestream"), /mounted only in the Litestream and fetch containers/],
    ["Deployment", (d) => (pod(d).initContainers = [{ ...pod(d).containers[0], name: "restore" }]), /runs as platform-reader, with no init container/],
    ["Deployment", (d) => (pod(d).containers[0].env = [{ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/var/run/offmenu/gcp/credentials.json" }]), /app env/],
    ["SecurityPolicy", (d) => d.spec.jwt.providers[0].claimToHeaders.push({ header: "X-User-Email", claim: "user.email" }), /claimToHeaders must be/],
    ["SecurityPolicy", (d) => (d.spec.jwt.providers[0].claimToHeaders[1].header = "X-User"), /claimToHeaders must be/],
    ["SecurityPolicy", (d) => d.spec.jwt.providers[0].claimToHeaders.reverse(), /claimToHeaders must be/],
  ];
  for (const [kind, change, pattern] of cases) {
    assert.throws(() => checkInvariants(mutate(kind, change), CONFIG, apps), pattern, `${kind} ${change}`);
  }
  // The same objects moved into any other app's folder are refused.
  const moved = (name: string) =>
    portal.map(({ object }) => {
      const copy = JSON.parse(
        JSON.stringify(object)
          .replaceAll('"portal"', JSON.stringify(name))
          .replaceAll("portal.offmenu.int", `${name}.offmenu.int`)
          .replaceAll("/portal@", `/${name}@`),
      );
      return { dir: name, object: copy };
    });
  assert.throws(
    () => checkInvariants(moved("demo"), CONFIG, new Set(["demo"])),
    /ServiceAccounts are default, litestream and fetcher only|only portal runs as platform-reader/,
  );
  // The groups header itself is no longer the portal's alone (manifest `identity`).
  for (const kind of ["ServiceAccount", "Deployment"]) {
    const one = moved("demo").filter((e) => e.object.kind !== kind || e.object.metadata.name !== "default");
    const only = [
      ...entries(generate([base()], CONFIG, { demo: release("demo") })).filter((e) => e.object.kind !== kind),
      ...one.filter((e) => e.object.kind === kind && e.object.metadata.name !== "default"),
    ];
    assert.throws(() => checkInvariants(only, CONFIG, new Set(["demo"])), /platform-reader/, kind);
  }
});

test("the admission policy pins the platform reader to namespace portal, and the identity headers and the scheme to IDENTITY", () => {
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  assert.ok(policy.includes(`expression: "'${PLATFORM_READ.serviceAccount}'"`), "platformReader");
  assert.ok(policy.includes(`expression: "${JSON.stringify(PLATFORM_READ.apps).replaceAll('"', "'")}"`), "platformReadApps");
  assert.ok(policy.includes(`expression: "'${PLATFORM_READ.groupsHeader}'"`), "groupsHeader");
  assert.ok(policy.includes(`expression: "'${IDENTITY.id.header}'"`), "idHeader");
  assert.ok(policy.includes(`expression: "'${IDENTITY.forwardedProto.name}'"`), "forwardedProto");
});

// A client must never be able to say who it is. Every header any SecurityPolicy can copy
// from the token is removed from every request before routing, for every app, opted in or not.
test("the Gateway removes a client's copy of every identity header any app can receive, and drops underscore variants", () => {
  const gateway = readFileSync(here("../platform/envoy/gateway.yaml"), "utf8");
  const ctp = gateway.split(/^---$/m).find((doc) => /^kind: ClientTrafficPolicy$/m.test(doc));
  assert.ok(ctp, "a ClientTrafficPolicy");
  assert.match(ctp, /targetRefs:\n\s+- group: gateway\.networking\.k8s\.io\n\s+kind: Gateway\n\s+name: offmenu\n/);
  assert.match(ctp, /withUnderscoresAction: DropHeader\n/);
  const removed = [...ctp.match(/earlyRequestHeaders:\n\s+remove:\n((?:\s+- \S+\n)+)/)![1].matchAll(/- (\S+)/g)].map((m) => m[1]);
  const emitted = identityClaims({ identity: { id: true, groups: true } }, CONFIG).map((c) => c.header);
  assert.deepEqual(emitted, ["X-User", "X-User-Id", "X-User-Groups"]);
  for (const header of emitted) assert.ok(removed.includes(header), `${header} is removed before routing`);
  // And nothing a generated SecurityPolicy emits falls outside that list, whatever the manifest says.
  for (const identity of [undefined, { id: true }, { groups: true }, { id: true, groups: true }]) {
    const app = base(identity ? { identity } : {});
    const headers = find(generate([app], CONFIG, {}), "demo/securitypolicy-demo.yaml").spec.jwt.providers[0].claimToHeaders.map((c: Json) => c.header);
    assert.deepEqual(
      headers.filter((h: Json) => !removed.includes(h)),
      [],
    );
  }
});

test("identity: opting in changes only the app's SecurityPolicy; the portal's visitorGroups output is unchanged", () => {
  const releases = { demo: release("demo") };
  const plain = generate([base()], CONFIG, releases);
  const table: [object, string[]][] = [
    [{ id: true }, ["X-User", "X-User-Id"]],
    [{ groups: true }, ["X-User", "X-User-Groups"]],
    [{ id: true, groups: true }, ["X-User", "X-User-Id", "X-User-Groups"]],
  ];
  for (const [identity, headers] of table) {
    const full = generate([base({ identity })], CONFIG, releases);
    const changed = [...full.files.keys()].filter((p) => plain.files.get(p) !== full.files.get(p));
    assert.deepEqual(changed, ["demo/securitypolicy-demo.yaml"], JSON.stringify(identity));
    const claims = find(full, "demo/securitypolicy-demo.yaml").spec.jwt.providers[0].claimToHeaders;
    assert.deepEqual(
      claims.map((c: Json) => c.header),
      headers,
    );
    assert.deepEqual(
      claims.map((c: Json) => c.claim),
      headers.map((h) => ({ "X-User": "user.username", "X-User-Id": "user.id", "X-User-Groups": "user.groups" } as Record<string, string>)[h]),
    );
    assert.ok(
      full.summary.apps[0].notes.some((n) => n.startsWith("identity: the visitor's X-User")),
      "summary note",
    );
  }
  // The portal: platform.visitorGroups alone gives exactly what it gave without `identity`; identity.id adds the ID.
  const portal = (edit?: object) =>
    normalize({
      name: "portal",
      description: "The portal.",
      owner: "jane.doe@example.org",
      tier: 0,
      source: { laptop: true },
      type: "container",
      port: 8080,
      access: { everyone: true },
      platform: { visitorGroups: true },
      ...edit,
    });
  assert.deepEqual(find(generate([portal()], CONFIG, {}), "portal/securitypolicy-portal.yaml").spec.jwt.providers[0].claimToHeaders, [
    { header: "X-User", claim: "user.username" },
    { header: "X-User-Groups", claim: "user.groups" },
  ]);
  assert.deepEqual(
    find(generate([portal({ identity: { id: true } })], CONFIG, {}), "portal/securitypolicy-portal.yaml").spec.jwt.providers[0].claimToHeaders.map(
      (c: Json) => c.header,
    ),
    ["X-User", "X-User-Id", "X-User-Groups"],
  );
});

test("checkInvariants: the route sets only the scheme and removes the token; the policy copies only the fixed identity shapes", () => {
  const entries = (result: GenerateResult) => objectsOf(result).map(({ path, object }) => ({ dir: path.split("/")[0], object }));
  const app = entries(generate([base({ identity: { id: true, groups: true } })], CONFIG, { demo: release("demo") }));
  const apps = new Set(["demo"]);
  checkInvariants(app, CONFIG, apps);
  const mutate = (kind: string, change: Tamper) => {
    const copy = structuredClone(app);
    change(copy.find((e) => e.object.kind === kind)!.object);
    return copy;
  };
  const modifier = (r: Json) => r.spec.rules[0].filters[0].requestHeaderModifier;
  const cases: [string, Tamper, RegExp][] = [
    ["HTTPRoute", (r) => delete modifier(r).set, /sets X-Forwarded-Proto: https and removes X-Twingate-GAT/],
    ["HTTPRoute", (r) => (modifier(r).set[0].value = "http"), /sets X-Forwarded-Proto: https/],
    ["HTTPRoute", (r) => modifier(r).set.push({ name: "X-User", value: "mallory@example.org" }), /sets X-Forwarded-Proto: https/],
    ["HTTPRoute", (r) => (modifier(r).add = [{ name: "X-User-Id", value: "forged" }]), /sets X-Forwarded-Proto: https/],
    ["HTTPRoute", (r) => (modifier(r).remove = []), /removes X-Twingate-GAT/],
    [
      "HTTPRoute",
      (r) => r.spec.rules[0].filters.push({ type: "RequestHeaderModifier", requestHeaderModifier: { set: [{ name: "X-User", value: "x" }] } }),
      /only filter/,
    ],
    ["SecurityPolicy", (p) => p.spec.jwt.providers[0].claimToHeaders.push({ header: "X-User-Email", claim: "user.email" }), /claimToHeaders must be/],
    ["SecurityPolicy", (p) => (p.spec.jwt.providers[0].claimToHeaders[1].claim = "user.username"), /claimToHeaders must be/],
    ["SecurityPolicy", (p) => (p.spec.jwt.providers[0].claimToHeaders[1].header = "X-User"), /claimToHeaders must be/],
    ["SecurityPolicy", (p) => p.spec.jwt.providers[0].claimToHeaders.reverse(), /claimToHeaders must be/],
    ["SecurityPolicy", (p) => p.spec.jwt.providers[0].claimToHeaders.shift(), /claimToHeaders must be/],
  ];
  for (const [kind, change, pattern] of cases) {
    assert.throws(() => checkInvariants(mutate(kind, change), CONFIG, apps), pattern, `${kind} ${change}`);
  }
});

test("the admission policy pins the same Litestream image, workload pool and credential file", () => {
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  assert.ok(policy.includes(`expression: "'${CONFIG.sqlite.litestreamImage}'"`), "litestreamImage");
  assert.ok(policy.includes(`expression: "'${CONFIG.sqlite.workloadPool}'"`), "workloadPool");
  assert.ok(policy.includes(`\n        '${gcpCredentials(CONFIG)}'\n`), "gcpCredentials");
  assert.ok(policy.includes(`expression: "['backup-check', 'restore', 'litestream']"`), "container names");
});

test("platform configuration: sqlite fields", () => {
  const sqlite = (edit: object) => ({ ...CONFIG, sqlite: { ...CONFIG.sqlite, ...edit } });
  const cases = [
    [sqlite({ litestreamImage: `docker.io/litestream/litestream@sha256:${digest("a")}` }), /litestreamImage: must be <registry>\/litestream@sha256/],
    [sqlite({ litestreamImage: `${REGISTRY}/other@sha256:${digest("a")}` }), /litestreamImage: must be <registry>\/litestream@sha256/],
    [sqlite({ litestreamImage: `${REGISTRY}/litestream:0.5.18` }), /litestreamImage: must match/],
    [sqlite({ backupBucket: "someone-elses-bucket" }), /backupBucket: must match/],
    [sqlite({ workloadPool: "other.example.com" }), /workloadPool: must match/],
    [sqlite({ workloadIdentityProvider: "https://evil.example.com/clusters/x" }), /workloadIdentityProvider: must match/],
    [sqlite({ workloadPool: "other-project.svc.id.goog" }), /cluster of the workload pool's project/],
    [sqlite({ extra: 1 }), /sqlite\.extra: is not an allowed field/],
    [{ ...CONFIG, sqlite: undefined }, /sqlite: is required/],
  ];
  for (const [config, pattern] of cases) {
    assert.throws(() => checkPlatformConfig(JSON.parse(JSON.stringify(config))), pattern);
  }
});

test("Service and HTTPRoute", () => {
  const result = generate([base()], CONFIG, { demo: release("demo") });
  const svc = find(result, "demo/service-demo.yaml");
  assert.deepEqual(svc.spec, {
    type: "ClusterIP",
    selector: { "app.kubernetes.io/name": "demo" },
    ports: [{ name: "http", port: 80, targetPort: "http" }],
  });
  const route = find(result, "demo/httproute-demo.yaml");
  assert.deepEqual(route.spec, {
    parentRefs: [{ group: "gateway.networking.k8s.io", kind: "Gateway", name: "offmenu", namespace: "envoy-gateway-system", sectionName: "http" }],
    hostnames: ["demo.offmenu.int"],
    rules: [
      {
        matches: [{ path: { type: "PathPrefix", value: "/" } }],
        filters: [
          { type: "RequestHeaderModifier", requestHeaderModifier: { set: [{ name: "X-Forwarded-Proto", value: "https" }], remove: ["X-Twingate-GAT"] } },
        ],
        backendRefs: [{ kind: "Service", name: "demo", port: 80 }],
      },
    ],
  });
});

test("SecurityPolicy: groups, users, both, everyone", () => {
  const provider = {
    name: "twingate-gat",
    issuer: "twingate-example",
    audiences: ["offmenu"],
    extractFrom: { headers: [{ name: "X-Twingate-GAT" }] },
    remoteJWKS: { uri: "https://offmenu.twingate.example/api/v1/jwk/ec", cacheDuration: "300s", failedRefetchDuration: "30s" },
    claimToHeaders: [{ header: "X-User", claim: "user.username" }],
  };
  const groupsRule = (values: string[]) => ({
    name: "allow-groups",
    action: "Allow",
    principal: { jwt: { provider: "twingate-gat", claims: [{ name: "user.groups", valueType: "StringArray", values }] } },
  });
  const usersRule = (values: string[]) => ({
    name: "allow-users",
    action: "Allow",
    principal: { jwt: { provider: "twingate-gat", claims: [{ name: "user.username", valueType: "String", values }] } },
  });
  const saRule = (values: string[]) => ({
    name: "allow-service-accounts",
    action: "Allow",
    principal: { jwt: { provider: "twingate-gat", claims: [{ name: "user.groups", valueType: "StringArray", values }] } },
  });
  const table = [
    [{ groups: ["b-team", "A Team"] }, { defaultAction: "Deny", rules: [groupsRule(["A Team", "b-team"])] }],
    [{ users: ["sam.kim@example.org", "pat.lee@example.org"] }, { defaultAction: "Deny", rules: [usersRule(["pat.lee@example.org", "sam.kim@example.org"])] }],
    [
      { groups: ["offmenu-users"], users: ["pat.lee@example.org"] },
      { defaultAction: "Deny", rules: [groupsRule(["offmenu-users"]), usersRule(["pat.lee@example.org"])] },
    ],
    // A service account by its ID, in the claim SERVICE_ACCOUNT_CLAIM names.
    [
      { groups: ["offmenu-users"], serviceAccounts: ["U2VydmljZUFjY291bnQ6OQ==", "U2VydmljZUFjY291bnQ6MTIz"] },
      { defaultAction: "Deny", rules: [groupsRule(["offmenu-users"]), saRule(["U2VydmljZUFjY291bnQ6MTIz", "U2VydmljZUFjY291bnQ6OQ=="])] },
    ],
    [{ serviceAccounts: ["U2VydmljZUFjY291bnQ6MTIz"] }, { defaultAction: "Deny", rules: [saRule(["U2VydmljZUFjY291bnQ6MTIz"])] }],
    // Any valid token: no authorization block at all.
    [{ everyone: true }, undefined],
  ];
  for (const [access, authorization] of table) {
    const result = generate([base({ access })], CONFIG, {});
    const policy = find(result, "demo/securitypolicy-demo.yaml");
    assert.deepEqual(policy.spec.targetRefs, [{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "demo" }]);
    assert.deepEqual(policy.spec.jwt, { providers: [provider] });
    assert.deepEqual(policy.spec.authorization, authorization, JSON.stringify(access));
  }
});

test("access.serviceAccounts: only the Envoy rule; never a wildcard group grant or an operator-mode grant", async () => {
  const { SERVICE_ACCOUNT_CLAIM } = await import("./generate.ts");
  assert.deepEqual(SERVICE_ACCOUNT_CLAIM, { name: "user.groups", valueType: "StringArray" });
  const id = "U2VydmljZUFjY291bnQ6MTIz";
  const access = { groups: ["offmenu-users"], serviceAccounts: [id] };
  for (const operatorMode of [false, true]) {
    const result = generate([base({ access })], { ...CONFIG, operatorMode }, {});
    assert.deepEqual(result.summary.wildcardGroups, ["offmenu-users"]);
    for (const { path, object } of objectsOf(result)) {
      if (object.kind === "TwingateResourceAccess") assert.notEqual(object.spec.principalExternalRef?.name, id, path);
    }
    const notes = result.summary.apps.find((a) => a.name === "demo")!.notes;
    assert.ok(
      notes.includes("service accounts: 1 by ID in user.groups (each needs its own grant on *.offmenu.int: infra/scripts/twingate/service-account.ts)"),
      JSON.stringify(notes),
    );
  }
  const without = generate([base()], CONFIG, {}).summary.apps.find((a) => a.name === "demo")!.notes;
  assert.ok(!without.some((n) => n.startsWith("service accounts")));
});

test("an app without a release gets everything except its Deployment", () => {
  const result = generate([base(), worker()], CONFIG, { demo: release("demo") });
  assert.ok(result.files.has("demo/deployment-demo.yaml"));
  assert.deepEqual(filesIn(result, "jobs"), expectFiles("jobs", []));
  assert.deepEqual(
    result.summary.apps.find((a) => a.name === "jobs"),
    {
      name: "jobs",
      deployment: false,
      notes: ["no release yet: everything except the Deployment"],
    },
  );
  const orphan = generate([base()], CONFIG, { gone: release("gone") });
  assert.deepEqual(orphan.summary.releasesWithoutManifest, ["gone"]);
  assert.ok(![...orphan.files.keys()].some((p) => p.includes("gone")));
});

test("releases: only <registry>/<name>@sha256:<64 hex>, plus optional meta", () => {
  const good = `${REGISTRY}/demo@sha256:${digest("e")}`;
  const bad: [unknown, RegExp][] = [
    [{ image: `${REGISTRY}/other@sha256:${digest("e")}` }, /image must be/],
    [{ image: `${REGISTRY}/demo:latest` }, /image must be/],
    [{ image: `${REGISTRY}/demo:v1@sha256:${digest("e")}` }, /image must be/],
    [{ image: `docker.io/library/demo@sha256:${digest("e")}` }, /image must be/],
    [{ image: `${REGISTRY}/demo@sha256:${digest("E")}` }, /image must be/],
    [{ image: `${REGISTRY}/demo@sha256:${"e".repeat(63)}` }, /image must be/],
    [{ image: `${good}\n` }, /image must be/],
    [{ image: `${good} ` }, /image must be/],
    [{ image: `${REGISTRY}/demo/../other@sha256:${digest("e")}` }, /image must be/],
    [{ image: good, digest: "x" }, /the field image and optionally meta, nothing else/],
    [{ meta: {} }, /the field image and optionally meta, nothing else/],
    [{}, /the field image and optionally meta, nothing else/],
    [[good], /must be an object/],
    [good, /must be an object/],
    [null, /must be an object/],
  ];
  generate([base()], CONFIG, { demo: { image: good } });
  for (const [value, pattern] of bad) {
    assert.throws(() => generate([base()], CONFIG, { demo: value }), pattern, JSON.stringify(value));
  }
  assert.throws(() => generate([base()], CONFIG, { "Demo.x": { image: good } }), /not an app name/);
  assert.throws(() => generate([base()], CONFIG, [{ image: good }]), /plain object/);
});

// The deploy log entry a laptop deploy writes (cli/offmenu.ts).
const meta = (edit = {}) => ({
  deployedAt: "2026-11-11T21:04:26.034Z",
  deployer: "pat.deployer@example.org",
  source: { kind: "laptop", revision: "1a2b3c4".padEnd(40, "0"), dirty: true, contentHash: `sha256:${digest("c")}`, tag: "1a2b3c4-dirty" },
  tool: "offmenu-cli/1",
  previousImage: null,
  ...edit,
});

test("release meta: checked, closed, and never reaches the output", () => {
  const image = `${REGISTRY}/demo@sha256:${digest("e")}`;
  const plain = generate([base()], CONFIG, { demo: { image } });
  const withMeta = generate([base()], CONFIG, { demo: { image, meta: meta() } });
  assert.deepEqual([...withMeta.files], [...plain.files]);
  assert.ok(![...withMeta.files.values()].some((c) => c.includes("pat.deployer")));
  assert.ok(![...withMeta.files.values()].some((c) => c.includes("1a2b3c4")));
  // Valid variants: no git (content hash only), a previous image, a service account deployer.
  for (const edit of [
    { source: { kind: "laptop", revision: null, dirty: null, contentHash: `sha256:${digest("c")}`, tag: "c-cccccccccccc" } },
    { previousImage: `${REGISTRY}/demo@sha256:${digest("f")}` },
    { deployer: "ci-deployer@not-a-google-project.iam.gserviceaccount.com" },
    { deployedAt: "2026-11-11T21:04:26Z" },
  ]) {
    generate([base()], CONFIG, { demo: { image, meta: meta(edit) } });
  }
  const source = meta().source;
  const bad: [unknown, RegExp][] = [
    [meta({ extra: 1 }), /meta\.extra: is not an allowed field/],
    [{ ...meta(), tool: undefined }, /meta\.tool: is required|meta\.tool: must be/],
    [meta({ deployedAt: "yesterday" }), /meta\.deployedAt/],
    [meta({ deployedAt: "2026-11-11 21:04:26" }), /meta\.deployedAt/],
    [meta({ deployer: "Jane Doe" }), /meta\.deployer/],
    [meta({ deployer: "jane@example.org\nkind: Secret" }), /meta\.deployer/],
    [meta({ tool: "other" }), /meta\.tool/],
    [meta({ previousImage: `${REGISTRY}/other@sha256:${digest("f")}` }), /meta\.previousImage/],
    [meta({ previousImage: "" }), /meta\.previousImage/],
    [meta({ source: { ...source, kind: "ci" } }), /meta\.source\.kind/],
    [meta({ source: { ...source, revision: "1a2b3c4" } }), /meta\.source\.revision/],
    [meta({ source: { ...source, dirty: "yes" } }), /meta\.source\.dirty/],
    [meta({ source: { ...source, revision: null } }), /meta\.source\.dirty/],
    [meta({ source: { ...source, contentHash: digest("c") } }), /meta\.source\.contentHash/],
    [meta({ source: { ...source, tag: "-bad" } }), /meta\.source\.tag/],
    [meta({ source: { ...source, url: "x" } }), /meta\.source\.url: is not an allowed field/],
    [meta({ source: null }), /meta\.source: must be an object/],
    ["x", /meta must be an object/],
    [null, /meta must be an object/],
  ];
  for (const [value, pattern] of bad) {
    const clean = value === undefined ? value : JSON.parse(JSON.stringify(value));
    assert.throws(() => generate([base()], CONFIG, { demo: { image, meta: clean } }), pattern, JSON.stringify(value));
  }
});

test("A recipe's release meta (meta.source kind recipe) is checked, closed, and never reaches the output", () => {
  const image = `${REGISTRY}/demo@sha256:${digest("e")}`;
  const upstream = `docker.io/traefik/whoami@sha256:${digest("c")}`;
  const source = { kind: "recipe", recipe: "headers", version: 1, upstream, platform: "linux/amd64", tag: "r1-cccccccccccc" };
  const plain = generate([base()], CONFIG, { demo: { image } });
  const withRecipe = generate([base()], CONFIG, { demo: { image, meta: meta({ source }) } });
  assert.deepEqual([...withRecipe.files], [...plain.files]);
  assert.ok(![...withRecipe.files.values()].some((c) => c.includes("whoami") || c.includes("r1-ccc")));
  generate([base()], CONFIG, { demo: { image, meta: meta({ source: { ...source, platform: "linux/arm64", recipe: "a-b", version: 12 } }) } });
  const bad: [unknown, RegExp][] = [
    [{ ...source, kind: "upstream" }, /meta\.source\.kind: must be "laptop" or "recipe"/],
    [{ ...source, revision: null }, /meta\.source\.revision: is not an allowed field/],
    [{ ...source, recipe: undefined }, /meta\.source\.recipe: is required/],
    [{ ...source, recipe: "Headers" }, /meta\.source\.recipe/],
    [{ ...source, version: 0 }, /meta\.source\.version/],
    [{ ...source, version: "1" }, /meta\.source\.version/],
    [{ ...source, upstream: "docker.io/traefik/whoami:v1.12.0" }, /meta\.source\.upstream/],
    [{ ...source, upstream: `docker.io/traefik/whoami@sha256:${"c".repeat(12)}` }, /meta\.source\.upstream/],
    [{ ...source, platform: "linux/arm/v7" }, /meta\.source\.platform/],
    [{ ...source, tag: "-x" }, /meta\.source\.tag/],
  ];
  for (const [value, pattern] of bad) {
    const clean = JSON.parse(JSON.stringify(value));
    assert.throws(() => generate([base()], CONFIG, { demo: { image, meta: meta({ source: clean }) } }), pattern, JSON.stringify(value));
  }
});

// ---------------------------------------------------------------------------------------------
// `uses` creates nothing.

test("uses generates nothing: output with and without uses is identical", () => {
  const target = base({ name: "target" });
  const withUses = generate([target, worker({ uses: ["target"] }), base({ name: "caller", uses: ["target"] })], CONFIG, {
    jobs: release("jobs"),
    caller: release("caller"),
  });
  const without = generate([target, worker(), base({ name: "caller" })], CONFIG, { jobs: release("jobs"), caller: release("caller") });
  assert.deepEqual([...withUses.files], [...without.files]);
  const policies = (r: GenerateResult) => objectsOf(r).filter((e) => e.object.kind === "NetworkPolicy");
  assert.deepEqual(policies(withUses), policies(without));
  assert.equal(policies(withUses).length, 12);
});

// ---------------------------------------------------------------------------------------------
// Wildcard grants (platform folder) and operator mode.

test("one wildcard access object per distinct group named anywhere, nothing else", () => {
  const apps = [
    base({ name: "aa", access: { groups: ["offmenu-users", "Team A"] } }),
    base({ name: "bb", access: { groups: ["team-a", "Team A"], users: ["pat.lee@example.org"] } }),
    base({ name: "cc", access: { everyone: true } }),
    base({ name: "dd", access: { users: ["sam.kim@example.org"] } }),
    worker(),
  ];
  const result = generate(apps, CONFIG, {});
  const platform = objectsOf(result).filter((e) => e.path.startsWith("platform/"));
  assert.deepEqual(platform.map((e) => e.object.metadata.annotations["offmenu.dev/group"]).sort(), ["Team A", "offmenu-users", "team-a"]);
  for (const { object } of platform) {
    const group = object.metadata.annotations["offmenu.dev/group"];
    assert.equal(object.kind, "TwingateResourceAccess");
    assert.equal(object.metadata.namespace, TG);
    assert.match(object.metadata.name, /^wildcard-group-[a-z0-9-]+-[0-9a-f]{8}$/);
    assert.deepEqual(object.spec, {
      resourceRef: { name: "offmenu-wildcard", namespace: TG },
      principalExternalRef: { type: "group", name: group },
    });
  }
  // "Team A" and "team-a" slug alike; the hash keeps them apart.
  assert.notEqual(wildcardAccessName("Team A"), wildcardAccessName("team-a"));
  assert.equal(groupSlug("Team A").slice(0, 7), "team-a-");
  assert.deepEqual(result.summary.wildcardGroups, ["Team A", "offmenu-users", "team-a"]);

  const none = generate([base({ access: { everyone: true } }), worker()], CONFIG, {});
  assert.deepEqual(filesIn(none, "platform"), []);
});

test("operator mode: own resource and one access per group; no id, no remote network", () => {
  const apps = [
    base({ name: "grp", access: { groups: ["Team A", "offmenu-users"] } }),
    base({ name: "mixed", access: { groups: ["offmenu-users"], users: ["pat.lee@example.org"] } }),
    base({ name: "few", access: { users: ["pat.lee@example.org"] } }),
    base({ name: "open", access: { everyone: true } }),
    worker(),
  ];
  const result = generate(apps, operatorConfig, {});
  const twingate = objectsOf(result).filter((e) => e.object.apiVersion === "twingate.com/v1beta" && !e.path.startsWith("platform/"));
  assert.deepEqual(
    twingate.map((e) => `${e.object.kind} ${e.object.metadata.name}`),
    [
      `TwingateResource app-grp`,
      `TwingateResourceAccess ${appAccessName("grp", "offmenu-users")}`,
      `TwingateResourceAccess ${appAccessName("grp", "Team A")}`,
      `TwingateResource app-mixed`,
      `TwingateResourceAccess ${appAccessName("mixed", "offmenu-users")}`,
    ],
  );
  const resource = find(result, "grp/twingateresource-app-grp.yaml");
  assert.equal(resource.metadata.namespace, TG);
  assert.deepEqual(resource.spec, {
    type: "WebApp",
    name: "offmenu-grp",
    address: "grp.offmenu.int",
    isBrowserShortcutEnabled: false,
    gatewayRef: { name: "twingate-gateway", namespace: TG },
    downstream: { port: 443, tlsMode: "TLS13" },
    upstream: { port: 80, tlsMode: "NONE" },
  });
  const access = find(result, `grp/twingateresourceaccess-${appAccessName("grp", "Team A")}.yaml`);
  assert.deepEqual(access.spec, {
    resourceRef: { name: "app-grp", namespace: TG },
    principalExternalRef: { type: "group", name: "Team A" },
  });
  // No groups means no own resource (nobody could reach it); the app stays on the wildcard.
  const notes = (n: string) => result.summary.apps.find((a) => a.name === n)!.notes.join(" | ");
  assert.match(notes("few"), /no groups, so no own Twingate resource; stays on the wildcard resource/);
  assert.match(notes("open"), /no groups/);
  assert.match(notes("mixed"), /only the groups get the app's own Twingate resource/);
  // The wildcard grants stay in operator mode.
  assert.deepEqual(result.summary.wildcardGroups, ["Team A", "offmenu-users"]);
  for (const { object } of objectsOf(result).filter((e) => e.object.apiVersion === "twingate.com/v1beta")) {
    for (const field of ["id", "remoteNetworkId", "principalId", "securityPolicyId"]) {
      assert.ok(!(field in object.spec), `${object.metadata.name} sets ${field}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// The fixed fields: a manifest cannot influence them.

// Everything that must never vary with the manifest's free fields: object identity and
// placement, the host, the Gateway, the JWT provider, the image path, the Twingate references.
// Returns Map(path -> JSON of that object's fixed fields).
function fixedFields(result: GenerateResult) {
  const out = new Map<string, string>();
  for (const { path, object } of objectsOf(result)) {
    const { kind, metadata, spec } = object;
    const fields = [kind, metadata.name, metadata.namespace ?? null];
    if (kind === "HTTPRoute") fields.push(spec.hostnames, spec.parentRefs, spec.rules[0].filters, spec.rules[0].backendRefs);
    if (kind === "SecurityPolicy") fields.push(spec.targetRefs, spec.jwt, spec.authorization?.defaultAction ?? null);
    if (kind === "Deployment") fields.push(spec.template.spec.containers.map((c: Json) => c.image));
    if (kind === "Service") fields.push(spec.type, spec.ports);
    if (kind === "TwingateResource") {
      fields.push(spec.address, spec.gatewayRef, spec.downstream, spec.upstream, "id" in spec, "remoteNetworkId" in spec);
    }
    if (kind === "TwingateResourceAccess") fields.push(spec.resourceRef, "id" in spec, "principalId" in spec);
    out.set(path, JSON.stringify(fields));
  }
  return out;
}

const BENIGN_YAML = `name: demo
description: A demo app.
owner: jane.doe@example.org
tier: 0
source:
  laptop: true
type: container
port: 8080
access:
  groups:
    - offmenu-users
`;

function pipeline(text: string, config = operatorConfig) {
  const manifest = normalize(parseYaml(text), { file: "apps/demo.yaml" });
  return generate([manifest], config, { demo: release("demo") });
}

test("fixed fields: valid manifests that vary every free field leave them byte-identical", () => {
  const benign = fixedFields(pipeline(BENIGN_YAML));
  const variants = [
    BENIGN_YAML.replace("A demo app.", '"host: evil.example.com; namespace: kube-system; image: evil/x"'),
    BENIGN_YAML.replace("jane.doe@example.org", "mallory@example.org\ncoOwner: x.y+z@example.org"),
    BENIGN_YAML.replace("port: 8080", "port: 65535"),
    BENIGN_YAML.replace("    - offmenu-users", "    - offmenu-users\n    - 'Admins . _ - 0'\n  users:\n    - pat.lee@example.org"),
    BENIGN_YAML.replace("source:\n  laptop: true", 'source:\n  githubRepositoryId: "1"') + "resources: medium\ndatabase: sqlite\n",
  ];
  const wildcard = JSON.stringify({ name: "offmenu-wildcard", namespace: TG });
  const own = JSON.stringify({ name: "app-demo", namespace: TG });
  for (const text of variants) {
    const fixed = fixedFields(pipeline(text));
    for (const [path, value] of benign) {
      assert.equal(fixed.get(path), value, `${path}\n${text}`);
    }
    // New objects only where a free field asks for them, with the same fixed references.
    for (const [path, value] of fixed) {
      if (benign.has(path)) continue;
      if (path === "demo/persistentvolumeclaim-data.yaml" || path === "demo/serviceaccount-litestream.yaml") continue;
      const ref = path.startsWith("platform/") ? wildcard : own;
      assert.match(path, /^(platform\/twingateresourceaccess-wildcard-group-|demo\/twingateresourceaccess-app-demo-group-)admins-0-[0-9a-f]{8}\.yaml$/);
      assert.ok(value.endsWith(`"twingate-gateway",${ref},false,false]`), `${path}: ${value}`);
    }
  }
});

// Each hostile input either fails validation in the real pipeline or, fed straight into generate()
// (no validation by the caller), makes generate() throw. None produces output.
const HOSTILE_FIELDS: [string, object, string | null][] = [
  ["host", { host: "evil.example.com" }, "host: evil.example.com"],
  ["address", { address: "*.offmenu.int" }, 'address: "*.offmenu.int"'],
  ["namespace", { namespace: "kube-system" }, "namespace: kube-system"],
  ["image", { image: "docker.io/evil/x:latest" }, "image: docker.io/evil/x"],
  ["gatewayRef", { gatewayRef: { name: "evil", namespace: "evil" } }, "gatewayRef:\n  name: evil\n  namespace: evil"],
  ["parentRefs", { parentRefs: "evil" }, "parentRefs: evil"],
  ["remoteNetworkId", { remoteNetworkId: "UmVtb3RlTmV0d29yazox" }, "remoteNetworkId: UmVtb3RlTmV0d29yazox"],
  ["id", { id: "UmVzb3VyY2U6MQ==" }, "id: UmVzb3VyY2U6MQ=="],
  ["labels", { labels: { "app.kubernetes.io/part-of": "x" } }, "labels:\n  team: x"],
  ["annotations", { annotations: { a: "b" } }, "annotations:\n  a: b"],
  ["extra key in access", { access: { groups: ["offmenu-users"], address: "x" } }, "access:\n  groups:\n    - offmenu-users\n  address: x"],
  ["extra key in source", { source: { laptop: true, image: "x" } }, "source:\n  laptop: true\n  image: x"],
  ["name with a dot", { name: "demo.evil" }, "name: demo.evil"],
  ["name with a slash", { name: "demo/../x" }, "name: demo/../x"],
  ["name *", { name: "*" }, 'name: "*"'],
  ["name kube-system", { name: "kube-system" }, "name: kube-system"],
  ["name twingate-gateway", { name: "twingate-gateway" }, "name: twingate-gateway"],
  ["name envoy-gateway-system", { name: "envoy-gateway-system" }, "name: envoy-gateway-system"],
  ["name default", { name: "default" }, "name: default"],
  ["name platform", { name: "platform" }, "name: platform"],
  ["name flux-system", { name: "flux-system" }, "name: flux-system"],
  ["name echo", { name: "echo" }, "name: echo"],
  ["name with upper case", { name: "Demo" }, "name: Demo"],
  ["group with a colon", { access: { groups: ["a: b"] } }, "access:\n  groups:\n    - 'a: b'"],
  ["group with braces", { access: { groups: ['{"x":1}'] } }, "access:\n  groups:\n    - '{\"x\":1}'"],
  ["group with a quote", { access: { groups: ['a"b'] } }, "access:\n  groups:\n    - 'a\"b'"],
  ["group with a hash", { access: { groups: ["a #b"] } }, "access:\n  groups:\n    - 'a #b'"],
  ["group with a newline", { access: { groups: ["a\nkind: Secret"] } }, null],
  ["group with ---", { access: { groups: ["---"] } }, "access:\n  groups:\n    - '---'"],
  ["group Everyone", { access: { groups: ["Everyone"] } }, "access:\n  groups:\n    - Everyone"],
  ["user not twingate", { access: { users: ["x@evil.com"] } }, "access:\n  users:\n    - x@evil.com"],
  ["everyone with groups", { access: { everyone: true, groups: ["g"] } }, "access:\n  everyone: true\n  groups:\n    - g"],
  ["port privileged", { port: 80 }, "port: 80"],
  ["tier 2", { tier: 2 }, "tier: 2"],
  ["secrets at tier 0", { secrets: ["TOKEN"] }, null],
  ["egress at tier 0", { egress: { hosts: ["a.com"] } }, null],
];

test("hostile manifests: rejected by the pipeline and by generate() on its own", () => {
  for (const [what, patch, yamlLine] of HOSTILE_FIELDS) {
    const direct = { ...JSON.parse(JSON.stringify(base())), ...patch };
    assert.throws(() => generate([direct], operatorConfig, {}), /invalid|reserved|not normalized/, `direct: ${what}`);
    if (yamlLine === null) continue;
    // Replace the benign key if it is there, else add the hostile one.
    const key = yamlLine.split(":")[0];
    const lines = BENIGN_YAML.split("\n");
    const start = lines.findIndex((l) => l.startsWith(`${key}:`));
    let text;
    if (start >= 0) {
      let end = start + 1;
      while (end < lines.length && lines[end].startsWith(" ")) end += 1;
      text = [...lines.slice(0, start), yamlLine, ...lines.slice(end)].join("\n");
    } else {
      text = `${BENIGN_YAML}${yamlLine}\n`;
    }
    assert.throws(() => pipeline(text), /invalid manifest/, `pipeline: ${what}\n${text}`);
  }
});

test("generate() refuses un-normalized, malformed or duplicated input", () => {
  const raw = {
    name: "demo",
    description: "A demo app.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { groups: ["offmenu-users"] },
  };
  assert.throws(() => generate([raw], CONFIG), /not normalized/);
  const reordered: Partial<NormalizedManifest> = { ...base() };
  delete reordered.name;
  assert.throws(() => generate([{ ...reordered, name: "demo" }], CONFIG), /not normalized/);
  assert.throws(() => generate([base(), base()], CONFIG), /two manifests have this name/);
  assert.throws(() => generate([JSON.parse(`{"__proto__":{"namespace":"x"},${JSON.stringify(base()).slice(1)}`)], CONFIG), /invalid/);
  assert.throws(() => generate([null], CONFIG), /invalid/);
  assert.throws(() => generate("demo", CONFIG), /array/);
  assert.throws(() => generate(undefined, CONFIG), /array/);
});

test("generated Twingate names cannot collide with platform-owned objects", () => {
  // An app called "wildcard" would make offmenu-wildcard with a "offmenu-" prefix; the generator
  // uses app- and wildcard-group- prefixes instead.
  const result = generate([base({ name: "wildcard" }), base({ name: "users" })], operatorConfig, {});
  const names = objectsOf(result)
    .filter((e) => e.object.metadata.namespace === TG)
    .map((e) => e.object.metadata.name);
  for (const platformOwned of ["offmenu-wildcard", "offmenu-wildcard-users", "twingate-gateway", "twingate-gateway-ca"]) {
    assert.ok(!names.includes(platformOwned), platformOwned);
  }
  assert.ok(
    names.every((n) => /^(app-|wildcard-group-)/.test(n)),
    names.join(),
  );
});

// ---------------------------------------------------------------------------------------------
// Property checks over every generated object, independent of checkInvariants.

function assertProperties(result: GenerateResult, config: Json, apps: NormalizedManifest[]) {
  const appNames = new Set(apps.map((m) => m.name));
  const keys = new Set<string>();
  for (const { path, object } of objectsOf(result)) {
    const [dir] = path.split("/");
    const { kind, metadata, spec } = object;
    const at = `${path}`;
    assert.ok(Object.hasOwn(ALLOWED_KINDS, kind), `${at}: kind ${kind}`);
    assert.equal(object.apiVersion, ALLOWED_KINDS[kind], at);
    const key = `${kind}/${metadata.namespace}/${metadata.name}`;
    assert.ok(!keys.has(key), `${at}: duplicate`);
    keys.add(key);
    const ns = kind === "Namespace" ? metadata.name : metadata.namespace;
    assert.ok((ns === dir && appNames.has(dir)) || ns === TG, `${at}: namespace ${ns}`);
    if (kind.startsWith("Twingate")) {
      assert.equal(ns, TG, at);
      assert.ok(!("id" in spec) && !("remoteNetworkId" in spec), `${at}: id`);
    }
    if (kind === "Service") assert.equal(spec.type, "ClusterIP", at);
    if (kind === "HTTPRoute") assert.deepEqual(spec.hostnames, [`${dir}.${config.domain}`], at);
    if (kind === "TwingateResource") assert.equal(spec.address, `${dir}.${config.domain}`, at);
    const text = JSON.stringify(object);
    for (const word of ["hostNetwork", "hostPath", "hostPID", "hostIPC", "hostPort", "privileged", "NodePort", "LoadBalancer", "externalIPs"]) {
      assert.ok(!text.includes(`"${word}"`) && !text.includes(`"${word}":`), `${at}: ${word}`);
    }
    if (kind === "Deployment") {
      for (const c of spec.template.spec.containers) {
        const isStatic = apps.find((m) => m.name === dir)!.type === "static";
        // A tier 1 app's egress proxy runs the platform's Envoy, never an app image.
        if (metadata.name === TIER1.proxy.name) assert.equal(c.image, config.tier1.proxyImage, at);
        else if (isStatic) assert.equal(c.image, config.static.image, at);
        else assert.match(c.image, new RegExp(`^${config.registry.replaceAll(".", "\\.")}/${dir}@sha256:[0-9a-f]{64}$`), at);
      }
    }
  }
}

test("property checks hold for the examples and for a mixed set, both modes", () => {
  const { apps } = validateAll(EXAMPLES);
  const examples = apps.map((a) => a.manifest);
  const { releases } = readReleases(RELEASES_DIR);
  const mixed = [
    base({ name: "aa", access: { groups: ["Team A", "offmenu-users"] }, database: "sqlite" }),
    base({ name: "bb", access: { everyone: true } }),
    staticApp(),
    worker({ database: "sqlite", uses: ["aa"] }),
  ];
  const mixedReleases = Object.fromEntries(mixed.map((m) => [m.name, release(m.name)]));
  for (const config of [CONFIG, operatorConfig]) {
    assertProperties(generate(examples, config, releases), config, examples);
    assertProperties(generate(mixed, config, mixedReleases), config, mixed);
  }
});

test("checkInvariants rejects objects that break a platform rule", () => {
  const apps = new Set(["demo"]);
  const result = generate([base()], operatorConfig, { demo: release("demo") });
  const all = objectsOf(result).map(({ path, object }) => ({ dir: path.split("/")[0], object }));
  checkInvariants(all, operatorConfig, apps);
  const mutate = (kind: string, change: Tamper) => {
    const copy = structuredClone(all);
    change(copy.find((e) => e.object.kind === kind));
    return copy;
  };
  const cases: [string, Tamper, RegExp][] = [
    ["Deployment", (e) => (e.object.spec.template.spec.hostNetwork = true), /hostNetwork/],
    ["Deployment", (e) => e.object.spec.template.spec.volumes.push({ name: "h", hostPath: { path: "/" } }), /volume type hostPath/],
    ["Deployment", (e) => (e.object.spec.template.spec.containers[0].securityContext.privileged = true), /container security/],
    ["Deployment", (e) => (e.object.spec.template.spec.containers[0].image = "docker.io/evil@sha256:" + digest("a")), /image must be/],
    ["Deployment", (e) => (e.object.spec.template.spec.containers[0].image = `${REGISTRY}/other@sha256:${digest("a")}`), /image must be/],
    ["Deployment", (e) => (e.object.metadata.namespace = "kube-system"), /namespace must be demo/],
    ["Deployment", (e) => delete e.object.spec.strategy, /strategy must be/],
    ["Deployment", (e) => delete e.object.spec.strategy.rollingUpdate.maxUnavailable, /strategy must be/],
    ["Deployment", (e) => (e.object.spec.strategy.type = "Recreate"), /strategy must be/],
    ["Service", (e) => (e.object.spec.type = "NodePort"), /ClusterIP/],
    ["Service", (e) => (e.object.spec.type = "LoadBalancer"), /ClusterIP/],
    ["HTTPRoute", (e) => (e.object.spec.hostnames = ["evil.offmenu.int"]), /hostnames/],
    ["HTTPRoute", (e) => (e.object.spec.parentRefs[0].name = "other"), /parentRefs/],
    ["SecurityPolicy", (e) => (e.object.spec.authorization.defaultAction = "Allow"), /default Deny/],
    ["TwingateResource", (e) => (e.object.spec.id = "UmVzb3VyY2U6MQ=="), /spec\.id must never be set/],
    ["TwingateResource", (e) => (e.object.spec.remoteNetworkId = "x"), /remoteNetworkId/],
    ["TwingateResource", (e) => (e.object.spec.address = "*.offmenu.int"), /address/],
    ["TwingateResource", (e) => (e.object.metadata.namespace = "demo"), /live in twingate-gateway/],
    ["TwingateResourceAccess", (e) => (e.object.spec.resourceRef.name = "offmenu-wildcard"), /resourceRef/],
    ["TwingateResourceAccess", (e) => (e.object.spec.principalId = "R3JvdXA6MQ=="), /principalId/],
    ["Namespace", (e) => (e.object.kind = "Secret"), /not allowed/],
  ];
  for (const [kind, change, pattern] of cases) {
    assert.throws(() => checkInvariants(mutate(kind, change), operatorConfig, apps), pattern, `${kind} ${change}`);
  }

  // The Litestream containers, the token volume and the identity.
  const sqlite = objectsOf(generate([base({ database: "sqlite" })], operatorConfig, { demo: release("demo") })).map(({ path, object }) => ({
    dir: path.split("/")[0],
    object,
  }));
  checkInvariants(sqlite, operatorConfig, apps);
  const mutateSqlite = (kind: string, change: Tamper, name?: string) => {
    const copy = structuredClone(sqlite);
    change(copy.find((e) => e.object.kind === kind && (!name || e.object.metadata.name === name))!.object);
    return copy;
  };
  const pod = (d: Json) => d.spec.template.spec;
  const init = (d: Json, name: string) => pod(d).initContainers.find((c: Json) => c.name === name);
  const sqliteCases: [string, Tamper, RegExp, string?][] = [
    // The app container gets the token volume, or credentials through env.
    ["Deployment", (d) => pod(d).containers[0].volumeMounts.push({ name: "gcp", mountPath: "/gcp" }), /mounted only in the Litestream/],
    ["Deployment", (d) => pod(d).containers[0].env.push({ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/x" }), /app env/],
    ["Deployment", (d) => pod(d).containers[0].env.push({ name: "T", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } }), /app env/],
    // The pod automounts a token, or uses another ServiceAccount.
    ["Deployment", (d) => (pod(d).automountServiceAccountToken = true), /pod security/],
    ["Deployment", (d) => (pod(d).serviceAccountName = "default-admin"), /serviceAccountName/],
    // A projected volume other than the generated one: another audience, the default token, a Secret.
    [
      "Deployment",
      (d) => (pod(d).volumes[2].projected.sources[0].serviceAccountToken.audience = "https://kubernetes.default.svc"),
      /only projected volume is gcp/,
    ],
    ["Deployment", (d) => pod(d).volumes[2].projected.sources.push({ secret: { name: "x" } }), /only projected volume is gcp/],
    ["Deployment", (d) => pod(d).volumes.push({ name: "s", secret: { secretName: "x" } }), /volume type secret/],
    // Another credential file (for example with service account impersonation).
    ["Deployment", (d) => (d.spec.template.metadata.annotations["offmenu.dev/gcp-credentials"] = "{}"), /not the platform's credential file/],
    ["Deployment", (d) => (d.spec.template.metadata.annotations.other = "x"), /pod annotation other/],
    // Images: Litestream containers only the platform's digest; the app never the Litestream image.
    ["Deployment", (d) => (init(d, "restore").image = `${REGISTRY}/litestream@sha256:${digest("a")}`), /image must be .*litestream@sha256:0ba1/],
    ["Deployment", (d) => (init(d, "litestream").image = release("demo").image), /image must be .*litestream/],
    ["Deployment", (d) => (pod(d).containers[0].image = LITESTREAM_IMAGE), /image must be .*\/demo@sha256/],
    // An init container that is not Litestream, a renamed app container, a second sidecar.
    ["Deployment", (d) => pod(d).initContainers.push({ ...init(d, "restore"), name: "helper", image: release("demo").image }), /init container helper/],
    ["Deployment", (d) => (pod(d).containers[0].name = "restore"), /container name restore/],
    ["Deployment", (d) => (init(d, "restore").restartPolicy = "Always"), /only the litestream, fetch and service sidecars/],
    ["Deployment", (d) => (init(d, "litestream").securityContext.readOnlyRootFilesystem = false), /container security/],
    ["Deployment", (d) => delete init(d, "backup-check").resources.limits, /resources/],
    // ServiceAccounts: only default and litestream, never with an automounted token.
    ["ServiceAccount", (o) => (o.automountServiceAccountToken = true), /ServiceAccounts are default, litestream and fetcher only/, "litestream"],
    ["ServiceAccount", (o) => (o.metadata.name = "admin"), /ServiceAccounts are default, litestream and fetcher only/, "litestream"],
  ];
  for (const [kind, change, pattern, name] of sqliteCases) {
    assert.throws(() => checkInvariants(mutateSqlite(kind, change, name), operatorConfig, apps), pattern, `${kind} ${change}`);
  }

  // The static pod's fetch sidecar.
  const site = objectsOf(generate([staticApp({ name: "demo" })], operatorConfig, {})).map(({ path, object }) => ({ dir: path.split("/")[0], object }));
  checkInvariants(site, operatorConfig, apps);
  const mutateSite = (change: Tamper) => {
    const copy = structuredClone(site);
    change(copy.find((e) => e.object.kind === "Deployment")!.object);
    return copy;
  };
  for (const [change, pattern] of [
    [
      (d) => pod(d).initContainers.push({ ...init(d, "fetch"), name: "restore" }),
      /init container|only the fetch sidecar|only the litestream and fetch|image must be/,
    ],
    [(d) => pod(d).containers[0].volumeMounts.push({ name: "gcp", mountPath: "/gcp" }), /mounted only in the Litestream/],
    [(d) => (pod(d).containers[0].image = `${REGISTRY}/other@sha256:${digest("a")}`), /image must be/],
    [(d) => (pod(d).serviceAccountName = "litestream"), /serviceAccountName/],
  ] as [Tamper, RegExp][]) {
    assert.throws(() => checkInvariants(mutateSite(change), operatorConfig, apps), pattern, String(change));
  }
  // The static image as the app container of a pod without the fetch sidecar.
  assert.throws(
    () =>
      checkInvariants(
        mutate("Deployment", (e) => (e.object.spec.template.spec.containers[0].image = STATIC_IMAGE)),
        operatorConfig,
        apps,
      ),
    /image must be/,
  );

  const platformResource = structuredClone(all.find((e) => e.object.kind === "TwingateResource")!);
  platformResource.dir = "platform";
  assert.throws(() => checkInvariants([...all, platformResource], operatorConfig, apps), /never holds a TwingateResource|two objects/);
});

// ---------------------------------------------------------------------------------------------
// Determinism.

test("output is deterministic, order-independent and leaves its input alone", () => {
  const { apps } = validateAll(EXAMPLES);
  const manifests = apps.map((a) => a.manifest);
  const { releases } = readReleases(RELEASES_DIR);
  const before = JSON.stringify([manifests, releases, CONFIG]);
  const one = generate(manifests, CONFIG, releases);
  const two = generate([...manifests].reverse(), CONFIG, Object.fromEntries(Object.entries(releases).reverse()));
  assert.deepEqual([...one.files], [...two.files]);
  assert.deepEqual(one.summary, two.summary);
  assert.equal(JSON.stringify([manifests, releases, CONFIG]), before);
  assert.deepEqual([...one.files.keys()], [...one.files.keys()].sort());
  for (const content of one.files.values()) {
    assert.ok(content.endsWith("}\n"));
    const parsed = JSON.parse(content);
    const sorted = (v: unknown): boolean =>
      Array.isArray(v)
        ? v.every(sorted)
        : v && typeof v === "object"
          ? Object.keys(v).join() === Object.keys(v).sort().join() && Object.values(v).every(sorted)
          : true;
    assert.ok(sorted(parsed));
  }
});

// ---------------------------------------------------------------------------------------------
// Against the real Kustomize renders. Offline: `kubectl kustomize` and `kubectl patch --local`
// (to turn its YAML into JSON) read no kubeconfig and contact no cluster.

function kubectlRender(dir: string): Json[] {
  const run = (args: string[], input?: string) =>
    execFileSync("mise", ["exec", "--", "kubectl", ...args], {
      cwd: ROOT,
      input,
      encoding: "utf8",
      env: { ...process.env, KUBECONFIG: "/dev/null" },
    });
  const yaml = run(["kustomize", dir]);
  const json = run(["patch", "--local", "-f", "-", "-p", "{}", "--type", "merge", "-o", "json"], yaml);
  return JSON.parse(`[${json.trim().replace(/\n}\n{/g, "\n},\n{")}]`);
}
const haveKubectl = spawnSync("mise", ["exec", "--", "kubectl", "version", "--client"], { cwd: ROOT }).status === 0;
const byKindName = (objects: Json[]) => new Map(objects.map((o) => [`${o.kind}/${o.metadata.name}`, o]));

test("baseline objects equal `kubectl kustomize platform/baseline/example`", { skip: (!haveKubectl && "kubectl not available") as unknown as boolean }, () => {
  const rendered = byKindName(kubectlRender("platform/baseline/example"));
  const ours = byKindName(baselineObjects("example-app"));
  assert.deepEqual([...ours.keys()].sort(), [...rendered.keys()].sort());
  for (const [key, object] of ours) {
    assert.deepEqual(object, rendered.get(key), key);
  }
});

// Every manifest in apps/ must be valid and generate;
// manuals must stay the example the golden files are built from.
test("apps/: every manifest is valid and generates; manuals equals its example", () => {
  const { apps, errors } = validateAll(here("../apps"));
  assert.deepEqual(errors, []);
  const real = apps.find((a) => a.manifest.name === "manuals");
  assert.ok(real, "apps/manuals.yaml");
  assert.deepEqual(real.manifest, normalize(parseYaml(readFileSync(join(EXAMPLES, "manuals.yaml"), "utf8"))));
  for (const config of [CONFIG, operatorConfig]) {
    assertProperties(
      generate(
        apps.map((a) => a.manifest),
        config,
        {},
      ),
      config,
      apps.map((a) => a.manifest),
    );
  }
});

// ---------------------------------------------------------------------------------------------
// The DNS forwarder setting.

test("dnsForwarder on changes only allow-dns-egress and the Deployments' DNS fields; off is unchanged", () => {
  const { apps } = validateAll(EXAMPLES);
  const { releases } = readReleases(RELEASES_DIR);
  const manifests = apps.map((a) => a.manifest);
  for (const [off, on] of [
    [CONFIG, forwarderConfig],
    [operatorConfig, { ...operatorConfig, dnsForwarder: forwarderConfig.dnsForwarder }],
  ]) {
    const a = generate(manifests, off, releases);
    const b = generate(manifests, on, releases);
    assert.deepEqual([...b.files.keys()], [...a.files.keys()]);
    let deployments = 0;
    for (const [path, content] of a.files) {
      const before = JSON.parse(content);
      const after = JSON.parse(b.files.get(path)!);
      const app = path.split("/")[0];
      if (before.kind === "Deployment") {
        deployments += 1;
        assert.equal("dnsPolicy" in before.spec.template.spec, false, path);
        assert.equal("dnsConfig" in before.spec.template.spec, false, path);
        assert.equal(after.spec.template.spec.dnsPolicy, "None", path);
        assert.deepEqual(after.spec.template.spec.dnsConfig, {
          nameservers: ["10.22.0.53"],
          options: [{ name: "ndots", value: "5" }],
          searches: [`${app}.svc.cluster.local`, "svc.cluster.local", "cluster.local"],
        });
        delete after.spec.template.spec.dnsPolicy;
        delete after.spec.template.spec.dnsConfig;
        assert.deepEqual(after, before, path);
      } else if (before.kind === "NetworkPolicy" && before.metadata.name === "allow-dns-egress") {
        assert.deepEqual(after.spec.egress, [
          {
            ports: [
              { port: 53, protocol: "UDP" },
              { port: 53, protocol: "TCP" },
            ],
            to: [
              {
                namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "offmenu-dns" } },
                podSelector: { matchLabels: { "app.kubernetes.io/name": "offmenu-dns" } },
              },
            ],
          },
        ]);
        assert.deepEqual({ ...after, spec: { ...after.spec, egress: null } }, { ...before, spec: { ...before.spec, egress: null } });
      } else {
        assert.equal(b.files.get(path), content, path);
      }
    }
    assert.ok(deployments >= 3, "the examples include Deployments");
    assert.ok(b.summary.apps.every((app) => app.notes.some((n) => n.startsWith("dns: resolves through 10.22.0.53"))));
    assert.ok(a.summary.apps.every((app) => !app.notes.some((n) => n.startsWith("dns:"))));
    assertProperties(b, on, manifests);
  }
});

test("checkInvariants: DNS fields and the DNS policy follow the dnsForwarder setting", () => {
  const apps = new Set(["demo"]);
  const entries = (config: Json) =>
    objectsOf(generate([base()], config, { demo: release("demo") })).map(({ path, object }) => ({ dir: path.split("/")[0], object }));
  const off = entries(CONFIG);
  const on = entries(forwarderConfig);
  checkInvariants(off, CONFIG, apps);
  checkInvariants(on, forwarderConfig, apps);
  const pick = (all: Entry[], kind: string, name: string | null) => all.find((e) => e.object.kind === kind && (!name || e.object.metadata.name === name));
  const mutate = (all: Entry[], kind: string, name: string | null, change: Tamper) => {
    const copy = structuredClone(all);
    change(pick(copy, kind, name)!.object);
    return copy;
  };
  const cases = [
    [off, CONFIG, "Deployment", null, (o: Json) => (o.spec.template.spec.dnsPolicy = "Default"), /dnsPolicy and dnsConfig/],
    [
      off,
      CONFIG,
      "Deployment",
      null,
      (o: Json) => Object.assign(o.spec.template.spec, { dnsPolicy: "None", dnsConfig: { nameservers: ["1.1.1.1"] } }),
      /dnsPolicy and dnsConfig/,
    ],
    [on, forwarderConfig, "Deployment", null, (o: Json) => (o.spec.template.spec.dnsConfig.nameservers = ["10.22.0.10"]), /dnsPolicy and dnsConfig/],
    [on, forwarderConfig, "Deployment", null, (o: Json) => o.spec.template.spec.dnsConfig.nameservers.push("8.8.8.8"), /dnsPolicy and dnsConfig/],
    [on, forwarderConfig, "Deployment", null, (o: Json) => delete o.spec.template.spec.dnsConfig, /dnsPolicy and dnsConfig/],
  ];
  for (const [all, config, kind, name, change, pattern] of cases) {
    assert.throws(() => checkInvariants(mutate(all, kind, name, change), config, apps), pattern, `${kind} ${change}`);
  }
  // Generated with one setting, checked with the other: always refused.
  assert.throws(() => checkInvariants(on, CONFIG, apps), /dnsPolicy and dnsConfig|allow-dns-egress/);
  assert.throws(() => checkInvariants(off, forwarderConfig, apps), /dnsPolicy and dnsConfig|allow-dns-egress/);
});

// ---------------------------------------------------------------------------------------------
// Golden files: the four examples in manifest/examples/valid with testdata/releases.

function listFiles(dir: string) {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d).sort()) {
      const path = join(d, entry);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(relative(dir, path));
    }
  };
  walk(dir);
  return out.sort();
}

// manuals (static) and team-dashboard (sqlite) asleep; ci-collector (worker) has a
// record that must be ignored; "gone" has no manifest.
const SLEEPING: Record<string, SleepRecord> = {
  manuals: { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "idle", idleDays: 80 },
  "team-dashboard": { v: 1, asleepSince: "2027-03-02T08:30:00.000Z", reason: "test", idleDays: null },
  "ci-collector": { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "idle", idleDays: 90 },
  gone: { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "idle", idleDays: 75 },
};

for (const [mode, config, sleeping] of [
  ["proxy", CONFIG, {}],
  ["operator", operatorConfig, {}],
  ["forwarder", forwarderConfig, {}],
  ["sleep", CONFIG, SLEEPING],
]) {
  test(`golden files: ${mode} mode`, () => {
    const { apps, errors } = validateAll(EXAMPLES);
    assert.deepEqual(errors, []);
    const { releases, errors: releaseErrors } = readReleases(RELEASES_DIR);
    assert.deepEqual(releaseErrors, []);
    const { files } = generate(
      apps.map((a) => a.manifest),
      config,
      releases,
      sleeping,
    );
    const dir = join(GOLDEN, mode);
    if (process.env.UPDATE_GOLDEN === "1") {
      rmSync(dir, { recursive: true, force: true });
      for (const [path, content] of files) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
    }
    assert.deepEqual(listFiles(dir), [...files.keys()]);
    for (const [path, content] of files) {
      assert.equal(content, readFileSync(join(dir, path), "utf8"), `${mode}/${path} differs; rerun with UPDATE_GOLDEN=1 and review`);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Sleep records.

function examplesAndReleases() {
  const { apps } = validateAll(EXAMPLES);
  const { releases } = readReleases(RELEASES_DIR);
  return { manifests: apps.map((a) => a.manifest), releases };
}

test("sleep: with no record every file is byte-identical to the output without the argument", () => {
  const { manifests, releases } = examplesAndReleases();
  for (const config of [CONFIG, operatorConfig, forwarderConfig]) {
    const without = generate(manifests, config, releases);
    const empty = generate(manifests, config, releases, {});
    assert.deepEqual([...empty.files], [...without.files]);
    assert.deepEqual(empty.summary, without.summary);
    assert.ok(![...without.files.keys()].some((p) => p.includes("backendtrafficpolicy")));
  }
});

test("sleep: only the sleeping apps' Deployment changes (no replicas, one annotation) and they gain a waking page; nothing else differs", () => {
  const { manifests, releases } = examplesAndReleases();
  const awake = generate(manifests, CONFIG, releases);
  const asleep = generate(manifests, CONFIG, releases, SLEEPING);
  const sleepingApps = ["manuals", "team-dashboard"];
  for (const [path, content] of awake.files) {
    const [app, file] = path.split("/");
    if (sleepingApps.includes(app) && file === `deployment-${app}.yaml`) {
      const before = JSON.parse(content);
      const after = JSON.parse(asleep.files.get(path)!);
      assert.equal(before.spec.replicas, 1);
      assert.ok(!("replicas" in after.spec), path);
      assert.equal(after.metadata.annotations[KEY.asleepSince], SLEEPING[app].asleepSince);
      // The pod template is untouched, so publishing a sleep record restarts nothing.
      assert.deepEqual(after.spec.template, before.spec.template);
      delete before.spec.replicas;
      delete after.metadata.annotations[KEY.asleepSince];
      assert.deepEqual(after, before);
    } else {
      assert.equal(asleep.files.get(path), content, `${path} must not change`);
    }
  }
  const added = [...asleep.files.keys()].filter((p) => !awake.files.has(p));
  assert.deepEqual(added, ["manuals/backendtrafficpolicy-manuals.yaml", "team-dashboard/backendtrafficpolicy-team-dashboard.yaml"]);
  const btp = JSON.parse(asleep.files.get(added[0])!);
  assert.deepEqual(btp.spec.targetRefs, [{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "manuals" }]);
  assert.equal(btp.spec.responseOverride[0].source, "Local");
  assert.deepEqual(btp.spec.responseOverride[0].match, { statusCodes: [{ type: "Value", value: 503 }] });
  assert.deepEqual(btp.spec.responseOverride[0].response.header.set[0], { name: "Retry-After", value: "5" });
  const notes = (n: string) => asleep.summary.apps.find((a) => a.name === n)!.notes.join(" | ");
  assert.match(notes("manuals"), /asleep since 2027-03-01T12:00:00.000Z: replicas left to the sleep controller/);
  assert.match(notes("team-dashboard"), /TEST: safeguards overridden/);
  assert.match(notes("ci-collector"), /sleep record ignored: only web apps sleep/);
  assert.deepEqual(asleep.summary.sleepWithoutManifest, ["gone"]);
});

test("sleep: a container app without a release gets no Deployment and no waking page", () => {
  const result = generate([base()], CONFIG, {}, { demo: { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "idle", idleDays: 75 } });
  assert.ok(![...result.files.keys()].some((p) => p.includes("deployment") || p.includes("backendtraffic")));
  assert.match(result.summary.apps[0].notes.join(), /sleep record ignored: no Deployment/);
});

test("sleep records: closed shape", () => {
  const good = { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "idle", idleDays: 75 };
  checkSleepRecord("demo", good);
  checkSleepRecord("demo", { ...good, reason: "test", idleDays: null });
  for (const [bad, pattern] of [
    [{ ...good, v: 2 }, /v must be 1/],
    [{ ...good, asleepSince: "yesterday" }, /asleepSince/],
    [{ ...good, asleepSince: "2027-03-01T12:00:00+01:00" }, /asleepSince/],
    [{ ...good, reason: "owner" }, /reason/],
    [{ ...good, idleDays: -1 }, /idleDays/],
    [{ ...good, idleDays: 1.5 }, /idleDays/],
    [{ ...good, by: "someone@example.com" }, /by is not an allowed field/],
    [{ v: 1, asleepSince: good.asleepSince, reason: "idle" }, /idleDays is required/],
    [[], /must be an object/],
  ]) {
    assert.throws(() => checkSleepRecord("demo", bad), pattern, JSON.stringify(bad));
  }
  assert.throws(() => generate([base()], CONFIG, {}, { "Bad Name": good }), /not an app name/);
  assert.throws(() => generate([base()], CONFIG, {}, []), /sleeping must be a plain object/);
});

test("the admission policy pins the waking page byte for byte, and the applier may write BackendTrafficPolicies", () => {
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  assert.ok(!SLEEP.page.includes("'"), "the page has no single quote (it is a CEL string)");
  assert.ok(policy.includes(`- name: wakePage\n      expression: >-\n        '${SLEEP.page}'\n`), "wakePage");
  assert.ok(policy.includes("resources: [securitypolicies, backendtrafficpolicies]"), "matched by the policy");
  const applier = readFileSync(here("../platform/flux/applier.yaml"), "utf8");
  assert.ok(applier.includes("resources: [securitypolicies, backendtrafficpolicies]"), "applier RBAC");
  const sleepPolicy = readFileSync(here("../platform/sleep/admission.yaml"), "utf8");
  assert.ok(sleepPolicy.includes(`"'${KEY.asleepSince}'"`) && sleepPolicy.includes(`"'${KEY.wokenAt}'"`), "sleep controller policy annotations");
});

test("checkInvariants: replicas, the asleep marker and the waking page belong together", () => {
  const apps = new Set(["demo"]);
  const record = { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "idle", idleDays: 75 };
  const entries = (sleeping: object) =>
    objectsOf(generate([base()], CONFIG, { demo: release("demo") }, sleeping)).map(({ path, object }) => ({ dir: path.split("/")[0], object }));
  const awake = entries({});
  const asleep = entries({ demo: record });
  checkInvariants(awake, CONFIG, apps);
  checkInvariants(asleep, CONFIG, apps);
  const change = (list: Entry[], kind: string, fn: Tamper) => {
    const copy = structuredClone(list);
    fn(copy.find((e) => e.object.kind === kind)!.object);
    return copy;
  };
  const waking = asleep.find((e) => e.object.kind === "BackendTrafficPolicy")!;
  for (const [list, pattern] of [
    [change(awake, "Deployment", (o) => delete o.spec.replicas), /replicas must be 1/],
    [change(awake, "Deployment", (o) => (o.spec.replicas = 3)), /replicas must be 1/],
    [change(asleep, "Deployment", (o) => (o.spec.replicas = 0)), /states no replicas/],
    [change(asleep, "Deployment", (o) => (o.metadata.annotations[KEY.asleepSince] = "soon")), /asleep-since/],
    [change(awake, "Deployment", (o) => (o.metadata.annotations[KEY.wokenAt] = "2027-03-01T12:00:00.000Z")), /Deployment annotation/],
    [[...awake, structuredClone(waking)], /only for an app whose Deployment is asleep/],
  ] as [Entry[], RegExp][]) {
    assert.throws(() => checkInvariants(list, CONFIG, apps), pattern);
  }
  assert.deepEqual(waking.object.spec, wakePolicy(base(), CONFIG).spec);
});

// ---------------------------------------------------------------------------------------------
// Archive records.

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
function archiveRecord(name: string, edit = {}) {
  const text = `name: ${name}\n`;
  return {
    v: 1,
    app: name,
    reason: "idle",
    archivedAt: "2027-09-01T12:00:00.000Z",
    kind: "web",
    type: "container",
    manifest: { sha256: sha(text), text },
    release: null,
    volume: null,
    restoredAt: null,
    deletedAt: null,
    ...edit,
  };
}
const VOLUME = {
  claim: "data",
  snapshot: "archive-20270901t120000z",
  snapshotContent: "snapcontent-1234",
  snapshotHandle: "projects/not-a-google-project/global/snapshots/snapshot-1234",
  restoreSize: "1Gi",
  snapshotReadyAt: "2027-09-01T12:05:00.000Z",
  backupNewest: "gs://offmenu-sqlite-backups-not-a-google-project/demo/app.db/ltx/0/x.ltx#123",
  claimDeletedAt: "2027-09-01T12:06:00.000Z",
};

test("archive: an archived app keeps namespace, baseline, Service, route, policy and access; loses Deployment, claim and pod identities; gains the archived page", () => {
  const sqlite = base({ database: "sqlite" });
  const live = generate([sqlite], CONFIG, { demo: release("demo") });
  const archived = generate(
    [sqlite],
    CONFIG,
    { demo: release("demo") },
    { demo: { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "idle", idleDays: 80 } },
    { demo: archiveRecord("demo", { volume: VOLUME }) },
  );
  const kinds = (r: GenerateResult) => [...r.files.keys()].map((p) => p.split("/")[1].split("-")[0]);
  const gone = [...live.files.keys()].filter((p) => !archived.files.has(p));
  assert.deepEqual(gone.sort(), ["demo/deployment-demo.yaml", "demo/persistentvolumeclaim-data.yaml", "demo/serviceaccount-litestream.yaml"]);
  const added = [...archived.files.keys()].filter((p) => !live.files.has(p));
  assert.deepEqual(added, ["demo/backendtrafficpolicy-demo.yaml"]);
  for (const [path, content] of archived.files) if (live.files.has(path)) assert.equal(content, live.files.get(path), `${path} unchanged`);
  assert.ok(kinds(archived).includes("httproute") && kinds(archived).includes("securitypolicy") && kinds(archived).includes("namespace"));
  const ns = JSON.parse(archived.files.get("demo/namespace-demo.yaml")!);
  assert.equal(ns.metadata.annotations["kustomize.toolkit.fluxcd.io/prune"], "disabled", "the namespace of an app that held data is never pruned");
  const page = JSON.parse(archived.files.get("demo/backendtrafficpolicy-demo.yaml")!);
  assert.deepEqual(page.spec, archivedPolicy(sqlite, CONFIG).spec);
  assert.deepEqual(page.spec.responseOverride[0].response.header.set, [{ name: "Cache-Control", value: "no-store" }]);
  assert.equal(page.spec.responseOverride[0].response.body.inline, ARCHIVE.page);
  const notes = archived.summary.apps[0].notes.join(" | ");
  assert.match(notes, /archived since 2027-09-01T12:00:00.000Z: no Deployment, volume or pod identity; name, URL and access kept; archived page/);
  assert.match(notes, /sleep record ignored: archived/);
  assert.equal(archived.summary.apps[0].archived, true);
});

test("archive: a restored record generates the app exactly as without one; a static app and a worker archive too; operator mode keeps the app resource", () => {
  const live = generate([base()], CONFIG, { demo: release("demo") });
  const restored = generate([base()], CONFIG, { demo: release("demo") }, {}, { demo: archiveRecord("demo", { restoredAt: "2027-10-01T00:00:00.000Z" }) });
  assert.deepEqual([...restored.files], [...live.files]);
  const site = generate([staticApp()], CONFIG, {}, {}, { site: archiveRecord("site", { type: "static" }) });
  assert.ok(![...site.files.keys()].some((p) => /deployment|serviceaccount-fetcher/.test(p)));
  assert.ok(site.files.has("site/backendtrafficpolicy-site.yaml"));
  const jobs = generate([worker()], CONFIG, { jobs: release("jobs") }, {}, { jobs: archiveRecord("jobs", { kind: "worker" }) });
  assert.ok(![...jobs.files.keys()].some((p) => /deployment|backendtraffic|httproute/.test(p)));
  const operator = generate([base()], operatorConfig, { demo: release("demo") }, {}, { demo: archiveRecord("demo") });
  assert.ok([...operator.files.keys()].some((p) => p.includes("twingateresource-")));
  const orphan = generate([base()], CONFIG, {}, {}, { gone: archiveRecord("gone") });
  assert.deepEqual(orphan.summary.archiveWithoutManifest, ["gone"]);
});

test("archive records: closed shape, the manifest's sha256 checked, a claim deleted only after its snapshot", () => {
  checkArchiveRecord("demo", archiveRecord("demo"));
  checkArchiveRecord("demo", archiveRecord("demo", { volume: VOLUME, release: { image: `${REGISTRY}/demo@sha256:${digest("a")}` } }));
  checkArchiveRecord("demo", archiveRecord("demo", { release: { staticSha256: digest("b") }, deletedAt: "2028-09-01T00:00:00.000Z" }));
  for (const [bad, pattern] of [
    [archiveRecord("demo", { v: 2 }), /v must be 1/],
    [archiveRecord("demo", { app: "other" }), /app must be demo/],
    [archiveRecord("demo", { reason: "owner" }), /reason/],
    [archiveRecord("demo", { archivedAt: "yesterday" }), /archivedAt/],
    [archiveRecord("demo", { by: "x@example.com" }), /by is not an allowed field/],
    [{ ...archiveRecord("demo"), manifest: { sha256: digest("c"), text: "name: demo\n" } }, /manifest.sha256 is not the sha256/],
    [archiveRecord("demo", { release: { image: "docker.io/evil:latest" } }), /release must be/],
    [archiveRecord("demo", { volume: { ...VOLUME, snapshotReadyAt: null } }), /only be deleted after its snapshot is ready/],
    [archiveRecord("demo", { volume: { ...VOLUME, claim: "other" } }), /volume.claim/],
    [archiveRecord("demo", { volume: { ...VOLUME, backupNewest: "gs://elsewhere/x#1" } }), /backupNewest/],
    [archiveRecord("demo", { restoredAt: "2028-01-01T00:00:00.000Z", deletedAt: "2028-01-01T00:00:00.000Z" }), /cannot also be restored/],
  ]) {
    assert.throws(() => checkArchiveRecord("demo", bad), pattern, JSON.stringify(bad).slice(0, 80));
  }
  assert.throws(() => generate([base()], CONFIG, {}, {}, []), /archived must be a plain object/);
});

test("archive records: a staticSha256 that is not a string is refused like a malformed one", () => {
  for (const staticSha256 of [digest("B"), [digest("b")]]) {
    assert.throws(() => checkArchiveRecord("demo", archiveRecord("demo", { release: { staticSha256 } })), /release must be null/, JSON.stringify(staticSha256));
  }
});

test("archive records: earlierSnapshots is optional and closed; the generator ignores it", () => {
  const e = {
    snapshot: "archive-20270101t000000z",
    snapshotContent: "snapcontent-1",
    snapshotHandle: "projects/not-a-google-project/global/snapshots/snapshot-1",
    archivedAt: "2027-01-01T00:00:00.000Z",
    restoredAt: "2027-02-01T00:00:00.000Z",
  };
  checkArchiveRecord("demo", archiveRecord("demo", { volume: VOLUME, earlierSnapshots: [e] }));
  checkArchiveRecord("demo", archiveRecord("demo", { earlierSnapshots: [{ ...e, snapshotContent: null, snapshotHandle: null }] }));
  for (const bad of [
    "x",
    [{ ...e, snapshot: "Bad_Name" }],
    [{ ...e, snapshotHandle: "elsewhere" }],
    [{ ...e, restoredAt: null }],
    [{ ...e, extra: 1 }],
    Array(51).fill(e),
  ])
    assert.throws(() => checkArchiveRecord("demo", archiveRecord("demo", { earlierSnapshots: bad })), /earlierSnapshots/);
  const plain = generate([base()], CONFIG, { demo: release("demo") }, {}, { demo: archiveRecord("demo") });
  const tracked = generate([base()], CONFIG, { demo: release("demo") }, {}, { demo: archiveRecord("demo", { earlierSnapshots: [e] }) });
  assert.deepEqual([...tracked.files], [...plain.files]);
});

test("checkInvariants: the archived page only for an app with no Deployment; never another body", () => {
  const apps = new Set(["demo"]);
  const entries = (archived: object, rel = {}) =>
    objectsOf(generate([base()], CONFIG, rel, {}, archived)).map(({ path, object }) => ({ dir: path.split("/")[0], object }));
  const archived = entries({ demo: archiveRecord("demo") });
  checkInvariants(archived, CONFIG, apps);
  const page = archived.find((e) => e.object.kind === "BackendTrafficPolicy")!;
  const live = entries({}, { demo: release("demo") });
  assert.throws(() => checkInvariants([...live, structuredClone(page)], CONFIG, apps), /archived page only for an app with no Deployment/);
  const other = structuredClone(page);
  other.object.spec.responseOverride[0].response.body.inline = "<p>log in</p>";
  assert.throws(() => checkInvariants([...archived.filter((e) => e !== page), other], CONFIG, apps), /only for an app whose Deployment is asleep/);
});

test("the admission policy pins the archived page byte for byte and lets the applier re-apply, never create, a claim restored from a VolumeSnapshot", () => {
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  assert.ok(!ARCHIVE.page.includes("'"), "the page has no single quote (it is a CEL string)");
  assert.ok(policy.includes(`- name: archivedPage\n      expression: >-\n        '${ARCHIVE.page}'\n`), "archivedPage");
  assert.ok(
    policy.includes(
      "o.response.header.set == [{'name': 'Cache-Control', 'value': 'no-store'}] &&\n              o.response.body.inline == variables.archivedPage",
    ),
  );
  assert.match(
    policy,
    /request\.operation == 'UPDATE' && oldObject != null &&\n\s+has\(object\.spec\.dataSource\) && has\(oldObject\.spec\.dataSource\) &&\n\s+object\.spec\.dataSource == oldObject\.spec\.dataSource &&\n\s+object\.spec\.dataSource\.kind == 'VolumeSnapshot'/,
  );
  const claim = persistentVolumeClaim(base({ database: "sqlite" }), CONFIG);
  assert.equal(claim.metadata.name, "data");
  assert.ok(!("dataSource" in claim.spec!), "the generator itself never emits a data source");
});

// ---------------------------------------------------------------------------------------------
// CLI.

test("CLI: writes, refuses a non-empty --out, cleans only its own output", () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-generator-"));
  try {
    const out = join(tmp, "out");
    const cli = (...args: string[]) => spawnSync(process.execPath, [here("./cli.ts"), ...args], { cwd: ROOT, encoding: "utf8" });
    const config = join(tmp, "platform.json");
    // The golden folder is the single layout's output; the per-app layout's flux/ is in flux.test.ts.
    writeFileSync(config, JSON.stringify({ ...CONFIG, flux: { layout: "single" } }));
    const args = ["--apps", EXAMPLES, "--config", config, "--releases", RELEASES_DIR, "--out", out];

    const first = cli(...args);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /manuals: 13 object\(s\)/);
    assert.deepEqual(listFiles(out), [".offmenu-generated", ...listFiles(join(GOLDEN, "proxy"))]);

    const again = cli(...args);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /not empty; pass --clean/);

    const clean = cli(...args, "--clean");
    assert.equal(clean.status, 0, clean.stderr);

    const foreign = join(tmp, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "keep.txt"), "x");
    const refused = cli(...args.slice(0, -1), foreign, "--clean");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /was not written by this generator/);
    assert.equal(readFileSync(join(foreign, "keep.txt"), "utf8"), "x");

    const noRelease = join(tmp, "releases");
    mkdirSync(noRelease);
    const partial = cli(...args.slice(0, 5), noRelease, "--out", join(tmp, "partial"));
    assert.equal(partial.status, 0, partial.stderr);
    assert.match(partial.stdout, /team-dashboard: 13 object\(s\), NO Deployment/);

    writeFileSync(join(noRelease, "Bad Name.json"), "{}");
    const badRelease = cli(...args.slice(0, 5), noRelease, "--out", join(tmp, "bad"));
    assert.equal(badRelease.status, 1);
    assert.match(badRelease.stderr, /release files are named <app name>\.json/);

    const invalid = cli("--apps", here("../manifest/examples/invalid"), ...args.slice(2, 6), "--out", join(tmp, "invalid"));
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /nothing written/);
    assert.throws(() => readdirSync(join(tmp, "invalid")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Tier 1.

const TIER1_TEST = here("../platform/tier1/test/apps/tier1-test.yaml");
const tier1 = (edit = {}) =>
  base({ name: "vault", tier: 1, secrets: ["API_TOKEN", "DB_PASSWORD"], egress: { hosts: ["api.github.com", "example.com"] }, ...edit });
const noField = (manifest: NormalizedManifest, ...keys: string[]) => {
  const out = JSON.parse(JSON.stringify(manifest));
  keys.forEach((k) => delete out[k]);
  return normalize(out);
};
const T1_FILES = [
  "deployment-NAME.yaml",
  "deployment-offmenu-egress-proxy.yaml",
  "httproute-NAME.yaml",
  "networkpolicy-allow-egress-proxy.yaml",
  "networkpolicy-egress-proxy-ingress.yaml",
  "networkpolicy-egress-proxy-public.yaml",
  "securitypolicy-NAME.yaml",
  "service-NAME.yaml",
  "service-offmenu-egress-proxy.yaml",
];
const t1Files = (name: string, extra: string[] = []) =>
  [...BASELINE_FILES.filter((f) => f !== "networkpolicy-allow-public-egress.yaml"), ...T1_FILES, ...extra].map((f) => f.replaceAll("NAME", name)).sort();

test("tier 1: the platform configuration names the proxy image and the secrets project", () => {
  assert.deepEqual(CHECKED_IN.tier1, {
    proxyImage: "docker.io/envoyproxy/envoy:distroless-v1.40.2@sha256:09ca6f2140a61ad8df11779a4a30d52b48433d444466328494f9188c9c35eded",
    secretsProject: "not-a-google-project",
  });
  for (const [config, pattern] of [
    [{ ...CONFIG, tier1: { ...CONFIG.tier1, proxyImage: "docker.io/envoyproxy/envoy:distroless-v1.40.2" } }, /tier1\.proxyImage: must match/],
    [{ ...CONFIG, tier1: { ...CONFIG.tier1, proxyImage: `docker.io/evil/envoy:distroless-v1.40.2@sha256:${digest("a")}` } }, /tier1\.proxyImage: must match/],
    [{ ...CONFIG, tier1: { ...CONFIG.tier1, secretsProject: "other-project" } }, /secretsProject: must be the workload pool's project/],
    [{ ...CONFIG, tier1: undefined }, /platformConfig\.tier1: is required/],
    [{ ...CONFIG, tier1: { ...CONFIG.tier1, extra: 1 } }, /tier1\.extra: is not an allowed field/],
  ]) {
    assert.throws(() => checkPlatformConfig(JSON.parse(JSON.stringify(config))), pattern);
  }
});

test("tier 1: objects; no public egress for the app, a proxy, its three policies, and the secrets identity only with secrets", () => {
  const files = (manifest: NormalizedManifest, config = CONFIG) =>
    filesIn(generate([manifest], config, { [manifest.name]: release(manifest.name) }), manifest.name);
  assert.deepEqual(files(tier1()), t1Files("vault", ["serviceaccount-secrets.yaml"]));
  assert.deepEqual(files(noField(tier1(), "secrets")), t1Files("vault"));
  assert.deepEqual(files(noField(tier1(), "egress")), t1Files("vault", ["serviceaccount-secrets.yaml"]));
  assert.deepEqual(
    files(tier1(), operatorConfig),
    t1Files("vault", [
      "serviceaccount-secrets.yaml",
      `twingateresource-app-vault.yaml`,
      `twingateresourceaccess-${appAccessName("vault", "offmenu-users")}.yaml`,
    ]),
  );
  // Without a release: everything but the app's Deployment; the proxy is there for its first pod.
  const noRelease = filesIn(generate([tier1()], CONFIG, {}), "vault");
  assert.deepEqual(
    noRelease,
    t1Files("vault", ["serviceaccount-secrets.yaml"]).filter((f) => f !== "deployment-vault.yaml"),
  );
  // A worker has no route.
  const job = worker({ name: "jobs", tier: 1, secrets: ["TOKEN"] });
  assert.deepEqual(
    files(job),
    t1Files("jobs", ["serviceaccount-secrets.yaml"]).filter((f) => !["httproute-jobs.yaml", "securitypolicy-jobs.yaml", "service-jobs.yaml"].includes(f)),
  );
  const ns = find(generate([tier1()], CONFIG, {}), "vault/namespace-vault.yaml");
  assert.equal(ns.metadata.labels[KEY.tier], "1");
  assert.equal(find(generate([base()], CONFIG, {}), "demo/namespace-demo.yaml").metadata.labels[KEY.tier], undefined);
});

test("tier 1 leaves every tier 0 app byte-identical: the examples with and without a tier 1 app beside them", () => {
  const { manifests, releases } = examplesAndReleases();
  for (const config of [CONFIG, operatorConfig, forwarderConfig]) {
    const without = generate(manifests, config, releases);
    const withT1 = generate([...manifests, tier1()], config, { ...releases, vault: release("vault") });
    for (const [path, content] of without.files) assert.equal(withT1.files.get(path), content, path);
    const added = [...withT1.files.keys()].filter((p) => !without.files.has(p));
    assert.ok(
      added.every((p) => p.startsWith("vault/")),
      added.join(", "),
    );
  }
});

test("tier 1: the app's pod: proxy variables, secrets read-only in memory, the token only in the fetcher", () => {
  const d = find(generate([tier1()], forwarderConfig, { vault: release("vault") }), "vault/deployment-vault.yaml");
  const pod = d.spec.template.spec;
  const [web] = pod.containers;
  assert.deepEqual(web.env, proxyEnv("vault"));
  assert.equal(web.env.find((e: Json) => e.name === "HTTPS_PROXY").value, "http://offmenu-egress-proxy.vault.svc.cluster.local:3128");
  assert.deepEqual(web.volumeMounts, [
    { name: "tmp", mountPath: "/tmp" },
    { name: "secrets", mountPath: "/var/run/offmenu/secrets", readOnly: true },
  ]);
  assert.equal(pod.serviceAccountName, "secrets");
  assert.equal(pod.automountServiceAccountToken, false);
  assert.deepEqual(pod.initContainers, [secretsContainer("vault", ["API_TOKEN", "DB_PASSWORD"], forwarderConfig)]);
  const [fetcher] = pod.initContainers;
  assert.equal(fetcher.image, forwarderConfig.static.image);
  assert.deepEqual(fetcher.command, ["/bin/sh", "-c", SECRETS_SCRIPT, "offmenu-secrets"]);
  assert.deepEqual(fetcher.args, ["not-a-google-project", "vault", "API_TOKEN", "DB_PASSWORD"]);
  assert.equal(fetcher.restartPolicy, undefined, "runs once, before the app; not a sidecar");
  assert.ok(!("env" in fetcher));
  assert.deepEqual(
    pod.volumes.find((v: Json) => v.name === "secrets"),
    { name: "secrets", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
  );
  assert.deepEqual(
    pod.volumes.find((v: Json) => v.name === "gcp"),
    gcpVolume(forwarderConfig),
  );
  assert.deepEqual(d.spec.template.metadata.annotations, { "offmenu.dev/gcp-credentials": gcpCredentials(forwarderConfig) });
  assert.equal(pod.dnsConfig.nameservers[0], "10.22.0.53");
  // No secrets: no identity, no fetcher, no token, still the proxy variables.
  const plain = find(generate([noField(tier1(), "secrets")], CONFIG, { vault: release("vault") }), "vault/deployment-vault.yaml").spec.template.spec;
  assert.equal(plain.serviceAccountName, undefined);
  assert.equal(plain.initContainers, undefined);
  assert.deepEqual(
    plain.volumes.map((v: Json) => v.name),
    ["tmp"],
  );
  assert.deepEqual(plain.containers[0].env, proxyEnv("vault"));
  // A tier 0 app never gets any of it.
  const t0 = find(generate([base()], CONFIG, { demo: release("demo") }), "demo/deployment-demo.yaml").spec.template.spec;
  assert.equal(t0.containers[0].env, undefined);
});

test("tier 1: the secrets fetcher prints names, sizes and HTTP status lines only, never a token or a value", () => {
  // What reaches the log: the argument of every `log "..."` call. A status line of a response is
  // allowed (`$(status "$body")`): grep keeps only "HTTP/1.x <code> <reason>".
  const logged = [...SECRETS_SCRIPT.matchAll(/\blog "((?:[^"\\]|\\.|"\$[a-z]+"|\$\([^)]*\))*)"/g)].map((m) => m[1]);
  assert.ok(logged.length >= 8, logged.join("\n"));
  for (const text of logged) {
    const shown = text.replace(/\$\(status "\$(body|response)"\)/g, "").replace(/\$\(wc -c <"\$DIR\/\$NAME"\)/g, "");
    assert.ok(!/\$(token|data|body|response|request|audience)\b|GCP\/token/.test(shown), text);
  }
  // The only other output: the BusyBox echo that checks a name, into grep -q.
  assert.deepEqual(
    SECRETS_SCRIPT.split("\n")
      .filter((l) => /\becho\b/.test(l) && !/^log\(\)/.test(l))
      .map((l) => l.trim().split(" |")[0]),
    ['echo "$NAME"'],
  );
  assert.match(SECRETS_SCRIPT, /^set -eu\nset -o pipefail\numask 077\n/);
  assert.match(SECRETS_SCRIPT, /PROXY="http:\/\/offmenu-egress-proxy\.\$APP\.svc\.cluster\.local:3129"/);
  assert.ok(!SECRETS_SCRIPT.includes("'''"), "the admission policy quotes it in a CEL ''' string");
  assert.equal(secretId("vault", "API_TOKEN"), "offmenu-vault-API_TOKEN");
});

test("tier 1: the proxy's Envoy configuration", () => {
  const envoy: Json = egressProxyConfig("vault", ["api.github.com", "example.com"], ["API_TOKEN"], CONFIG);
  assert.equal(envoy.admin, undefined, "no admin interface");
  assert.equal(envoy.dynamic_resources, undefined, "nothing changes it at run time");
  const listeners = envoy.static_resources.listeners;
  assert.deepEqual(
    listeners.map((l: Json) => l.name),
    ["connect", "google", "tls-0", "tls-1"],
  );
  assert.deepEqual(
    listeners.slice(0, 2).map((l: Json) => l.address.socket_address.port_value),
    [3128, 3129],
  );
  const hcm = (l: Json) => l.filter_chains[0].filters[0].typed_config;
  const vhosts = hcm(listeners[0]).route_config.virtual_hosts;
  assert.deepEqual(
    vhosts.map((v: Json) => v.domains),
    [["api.github.com:443"], ["example.com:443"], ["*"]],
  );
  assert.deepEqual(vhosts[0].routes[0], {
    name: "allow",
    match: { connect_matcher: {} },
    route: { cluster: "tls-0", upgrade_configs: [{ upgrade_type: "CONNECT", connect_config: {} }] },
  });
  assert.deepEqual(
    vhosts[2].routes.map((r: Json) => [r.name, r.direct_response.status]),
    [
      ["refuse-host", 403],
      ["refuse-not-connect", 403],
    ],
  );
  // SNI must equal the CONNECT host; no default filter chain, so anything else is closed.
  for (const [i, host] of ["api.github.com", "example.com"].entries()) {
    const inner = listeners[2 + i];
    assert.deepEqual(inner.internal_listener, {});
    assert.deepEqual(
      inner.filter_chains.map((c: Json) => c.filter_chain_match),
      [{ server_names: [host] }],
    );
    assert.equal(inner.default_filter_chain, undefined);
    assert.equal(inner.filter_chains[0].filters[0].typed_config.cluster, `out-${i}`);
  }
  const clusters = Object.fromEntries(envoy.static_resources.clusters.map((c: Json) => [c.name, c]));
  assert.deepEqual(Object.keys(clusters), ["tls-0", "out-0", "tls-1", "out-1", "sts", "secretmanager"]);
  assert.deepEqual(clusters["out-1"].load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address, { address: "example.com", port_value: 443 });
  for (const name of ["sts", "secretmanager"]) {
    const tls = clusters[name].transport_socket.typed_config;
    assert.equal(tls.sni, `${name}.googleapis.com`);
    assert.deepEqual(tls.common_tls_context.validation_context.match_typed_subject_alt_names, [
      { san_type: "DNS", matcher: { exact: `${name}.googleapis.com` } },
    ]);
  }
  // The google listener: the token exchange and this app's own declared secrets, nothing else.
  const routes = hcm(listeners[1]).route_config.virtual_hosts[0].routes;
  assert.deepEqual(
    routes.map((r: Json) => [r.name, r.match.path ?? r.match.prefix, r.match.headers?.[0].string_match.exact ?? null]),
    [
      ["allow-sts", "/sts/v1/token", "POST"],
      ["allow-secret", "/secretmanager/v1/projects/not-a-google-project/secrets/offmenu-vault-API_TOKEN/versions/latest:access", "GET"],
      ["refuse-google", "/", null],
    ],
  );
  // Every listener logs, as offmenu-egress with the app's name.
  const text = JSON.stringify(envoy);
  assert.equal(text.match(/"log_type":"offmenu-egress"/g)!.length, 2 + 2 * 2);
  assert.equal(text.match(/"app":"vault"/g)!.length, 2 + 2 * 2);
  assert.ok(!/%REQ\((authorization|proxy-authorization)\)%/i.test(text), "never a credential header");
  // No hosts: CONNECT refuses everything.
  const none: Json = egressProxyConfig("vault", [], [], CONFIG);
  assert.deepEqual(
    none.static_resources.listeners.map((l: Json) => l.name),
    ["connect", "google"],
  );
  assert.deepEqual(
    hcm(none.static_resources.listeners[1]).route_config.virtual_hosts[0].routes.map((r: Json) => r.name),
    ["allow-sts", "refuse-google"],
  );
});

test("tier 1: the proxy pod and its policies", () => {
  const result = generate([tier1()], forwarderConfig, {});
  const proxy = find(result, "vault/deployment-offmenu-egress-proxy.yaml");
  assert.deepEqual(proxy, JSON.parse(JSON.stringify(egressProxyDeployment(tier1(), forwarderConfig))));
  const pod = proxy.spec.template.spec;
  assert.deepEqual(proxy.spec.template.metadata.labels, { "app.kubernetes.io/name": "offmenu-egress-proxy", "app.kubernetes.io/part-of": "offmenu" });
  assert.deepEqual(
    JSON.parse(proxy.spec.template.metadata.annotations[KEY.egressProxyConfig]),
    JSON.parse(JSON.stringify(egressProxyConfig("vault", ["api.github.com", "example.com"], ["API_TOKEN", "DB_PASSWORD"], forwarderConfig))),
  );
  assert.equal(pod.serviceAccountName, undefined);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.deepEqual(
    pod.containers.map((c: Json) => [c.name, c.image]),
    [["envoy", CONFIG.tier1.proxyImage]],
  );
  assert.deepEqual(pod.volumes, [
    {
      name: "config",
      downwardAPI: { items: [{ path: "envoy.json", fieldRef: { fieldPath: "metadata.annotations['offmenu.dev/egress-proxy-config']" } }] },
    },
  ]);
  assert.equal(pod.dnsConfig.nameservers[0], "10.22.0.53", "the proxy resolves through the logging forwarder too");
  const policy = (name: string) => find(result, `vault/networkpolicy-${name}.yaml`).spec;
  assert.deepEqual(policy("allow-egress-proxy"), {
    podSelector: { matchLabels: { "app.kubernetes.io/name": "vault" } },
    policyTypes: ["Egress"],
    egress: [
      {
        to: [{ podSelector: { matchLabels: { "app.kubernetes.io/name": "offmenu-egress-proxy" } } }],
        ports: [
          { protocol: "TCP", port: 3128 },
          { protocol: "TCP", port: 3129 },
        ],
      },
    ],
  });
  assert.deepEqual(policy("egress-proxy-ingress").ingress, [
    {
      from: [{ podSelector: { matchLabels: { "app.kubernetes.io/name": "vault" } } }],
      ports: [
        { protocol: "TCP", port: 3128 },
        { protocol: "TCP", port: 3129 },
      ],
    },
  ]);
  const out = policy("egress-proxy-public");
  assert.deepEqual(out.podSelector, { matchLabels: { "app.kubernetes.io/name": "offmenu-egress-proxy" } });
  assert.deepEqual(out.egress[0].ports, [{ protocol: "TCP", port: 443 }]);
  const baselineOut = (baselineObjects("x") as Json[]).find((o) => o.metadata.name === "allow-public-egress").spec.egress[0].to;
  assert.deepEqual(out.egress[0].to, baselineOut, "the same exceptions as tier 0: private ranges, the metadata server, every pod and Service");
  assert.ok(out.egress[0].to[0].ipBlock.except.includes("169.254.0.0/16"));
  assert.ok(out.egress[0].to[0].ipBlock.except.includes("10.0.0.0/8"));
  assert.ok(!result.files.has("vault/networkpolicy-allow-public-egress.yaml"));
});

test("tier 1: the app pod, its proxy and their rollouts fit the LimitRange and the quota", () => {
  const quantity = (text: string) => {
    const [, n, unit] = /^(\d+)(m|Mi|Gi)?$/.exec(text)!;
    return Number(n) * ({ m: 0.001, Mi: 2 ** 20, Gi: 2 ** 30, undefined: 1 } as Record<string, number>)[unit];
  };
  const [quota, limitRange]: Json[] = ["ResourceQuota", "LimitRange"].map((k) => baselineObjects("x").find((o) => o.kind === k));
  // A pod counts the larger of its init containers and the sum of its containers.
  const podSum = (pod: Json, kind: string, key: string) =>
    Math.max(
      pod.containers.reduce((t: Json, c: Json) => t + quantity(c.resources[kind][key]), 0),
      ...(pod.initContainers ?? []).map((c: Json) => quantity(c.resources[kind][key])),
    );
  for (const size of Object.keys(RESOURCES)) {
    const result = generate([tier1({ resources: size })], CONFIG, { vault: release("vault") });
    const app = find(result, "vault/deployment-vault.yaml");
    const proxy = find(result, "vault/deployment-offmenu-egress-proxy.yaml");
    for (const c of [...app.spec.template.spec.initContainers, ...app.spec.template.spec.containers, ...proxy.spec.template.spec.containers]) {
      for (const key of ["cpu", "memory", "ephemeral-storage"]) {
        assert.ok(quantity(c.resources.limits[key]) <= quantity(limitRange.spec.limits[0].max[key]), `${size} ${c.name} ${key}`);
      }
    }
    const appPods = 1 + app.spec.strategy.rollingUpdate.maxSurge;
    for (const kind of ["requests", "limits"]) {
      for (const key of ["cpu", "memory", "ephemeral-storage"]) {
        const a = podSum(app.spec.template.spec, kind, key);
        const p = podSum(proxy.spec.template.spec, kind, key);
        // Either rollout, one at a time: the app's surge beside one proxy, or two proxies beside one app.
        const worst = Math.max(appPods * a + p, a + 2 * p);
        assert.ok(worst <= quantity(quota.spec.hard[`${kind}.${key}`]), `${size}: ${kind}.${key} ${worst}`);
      }
    }
  }
  assert.deepEqual(deploymentStrategy(tier1({ resources: "medium" })), { type: "RollingUpdate", rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } });
  assert.deepEqual(deploymentStrategy(tier1()), SURGE);
});

test("tier 1: an archived tier 1 app keeps no proxy, no secrets identity and no public egress", () => {
  const text = "x";
  const record = {
    v: 1,
    app: "vault",
    reason: "test",
    archivedAt: "2027-03-01T00:00:00.000Z",
    kind: "web",
    type: "container",
    manifest: { sha256: createHash("sha256").update(text).digest("hex"), text },
    release: null,
    volume: null,
    restoredAt: null,
    deletedAt: null,
  };
  const files = filesIn(generate([tier1()], CONFIG, { vault: release("vault") }, {}, { vault: record }), "vault");
  assert.deepEqual(files, [
    "backendtrafficpolicy-vault.yaml",
    "httproute-vault.yaml",
    "limitrange-baseline.yaml",
    "namespace-vault.yaml",
    "networkpolicy-allow-dns-egress.yaml",
    "networkpolicy-allow-ingress-from-envoy.yaml",
    "networkpolicy-default-deny.yaml",
    "resourcequota-baseline.yaml",
    "securitypolicy-vault.yaml",
    "service-vault.yaml",
    "serviceaccount-default.yaml",
  ]);
});

test("checkInvariants: tier 1 objects only in a tier 1 namespace, exactly as generated", () => {
  const config = forwarderConfig;
  const good = () => {
    const { files } = generate([tier1(), base()], config, { vault: release("vault"), demo: release("demo") });
    return [...files].map(([path, content]) => ({ dir: path.split("/")[0], object: JSON.parse(content) }));
  };
  const names = new Set(["vault", "demo"]);
  checkInvariants(good(), config, names);
  const breaks = (mutate: (entries: Entry[]) => unknown, pattern: RegExp) => {
    const entries = good();
    mutate(entries);
    assert.throws(() => checkInvariants(entries, config, names), pattern);
  };
  const get = (entries: Entry[], dir: string, kind: string, name: string) =>
    entries.find((e) => e.dir === dir && e.object.kind === kind && e.object.metadata.name === name)!.object;
  const move = (entries: Entry[], kind: string, name: string) => {
    const entry = entries.find((e) => e.dir === "vault" && e.object.kind === kind && e.object.metadata.name === name)!;
    const copy = structuredClone(entry.object);
    copy.metadata.namespace = "demo";
    entries.push({ dir: "demo", object: copy });
  };
  // Only in a tier 1 namespace.
  breaks((e) => move(e, "NetworkPolicy", "egress-proxy-public"), /egress proxy's NetworkPolicies only in a tier 1 namespace/);
  breaks((e) => move(e, "ServiceAccount", "secrets"), /ServiceAccounts are default/);
  breaks((e) => move(e, "Deployment", "offmenu-egress-proxy"), /egress proxy only in a tier 1 namespace/);
  breaks((e) => move(e, "Service", "offmenu-egress-proxy"), /egress proxy's Service only in a tier 1 namespace/);
  breaks((e) => {
    get(e, "demo", "Namespace", "demo").metadata.labels[KEY.tier] = "1";
    get(e, "demo", "Deployment", "demo").spec.template.spec.containers[0].env = proxyEnv("demo");
  }, /tier 1 namespace has no allow-public-egress/);
  // Exactly as generated.
  breaks((e) => {
    get(e, "vault", "Deployment", "offmenu-egress-proxy").spec.template.spec.containers[0].image = `docker.io/envoyproxy/envoy@sha256:${digest("e")}`;
  }, /egress proxy Deployment is exactly the platform's/);
  breaks((e) => {
    get(e, "vault", "Deployment", "offmenu-egress-proxy").spec.template.spec.serviceAccountName = "secrets";
  }, /egress proxy Deployment is exactly/);
  breaks((e) => {
    get(e, "vault", "Deployment", "offmenu-egress-proxy").spec.template.metadata.labels["app.kubernetes.io/name"] = "vault";
  }, /egress proxy Deployment is exactly/);
  breaks((e) => {
    const d = get(e, "vault", "Deployment", "offmenu-egress-proxy");
    d.spec.template.metadata.annotations[KEY.egressProxyConfig] = JSON.stringify(egressProxyConfig("demo", [], [], config));
  }, /configuration names another app/);
  breaks((e) => {
    get(e, "vault", "Deployment", "offmenu-egress-proxy").spec.template.metadata.annotations[KEY.egressProxyConfig] = "{";
  }, /not JSON/);
  // The fetcher: exactly the platform's, this app's own secrets, its own identity.
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.initContainers[0].args[1] = "demo";
  }, /secrets fetcher is exactly the platform's/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.initContainers[0].args.push("lower");
  }, /arguments are secret names/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.initContainers[0].command[2] = "cat /var/run/offmenu/gcp/token";
  }, /secrets fetcher is exactly/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.initContainers[0].env = [{ name: "X", value: "1" }];
  }, /secrets fetcher is exactly/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.serviceAccountName = "litestream";
  }, /fetcher's pod runs as secrets/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.volumes.find((v: Json) => v.name === "secrets").emptyDir = {};
  }, /memory emptyDir/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.containers[0].volumeMounts.find((m: Json) => m.name === "secrets").readOnly = false;
  }, /mounted read-only at its fixed path/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.containers[0].volumeMounts.push({
      name: "gcp",
      mountPath: "/var/run/offmenu/gcp",
      readOnly: true,
    });
  }, /gcp volume is mounted only/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.containers[0].env.push({ name: "HTTPS_PROXY", value: "http://evil:3128" });
  }, /exactly the proxy variables/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.containers[0].env.push({ name: "X", value: "1", valueFrom: {} });
  }, /app env|exactly the proxy variables/);
  breaks((e) => {
    get(e, "vault", "Deployment", "vault").spec.template.spec.containers[0].env[0].value = "http://evil:3128";
  }, /exactly the proxy variables/);
  breaks((e) => {
    get(e, "demo", "Deployment", "demo").spec.template.spec.serviceAccountName = "secrets";
  }, /only the secrets fetcher's pod runs as secrets/);
  breaks((e) => {
    const d = get(e, "demo", "Deployment", "demo");
    const pod = d.spec.template.spec;
    pod.initContainers = [secretsContainer("demo", ["TOKEN"], config)];
    pod.serviceAccountName = "secrets";
    pod.volumes.push({ name: "secrets", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }, gcpVolume(config));
    d.spec.template.metadata.annotations = { "offmenu.dev/gcp-credentials": gcpCredentials(config) };
  }, /secrets fetcher only in a tier 1 namespace/);
});

test("golden files: tier 1 (the tier1-test app, forwarder on)", () => {
  const text = readFileSync(TIER1_TEST, "utf8");
  const manifest = normalize(parseYaml(text), { file: TIER1_TEST });
  const { files } = generate([manifest], forwarderConfig, { "tier1-test": release("tier1-test") });
  const dir = join(GOLDEN, "tier1");
  if (process.env.UPDATE_GOLDEN === "1") {
    rmSync(dir, { recursive: true, force: true });
    for (const [path, content] of files) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  }
  assert.deepEqual(listFiles(dir), [...files.keys()]);
  for (const [path, content] of files)
    assert.equal(content, readFileSync(join(dir, path), "utf8"), `tier1/${path} differs; rerun with UPDATE_GOLDEN=1 and review`);
});

test("the admission policy pins the tier 1 objects: proxy image, names, ports, the fetcher's script byte for byte, and the cases are fresh", async () => {
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  const indented = SECRETS_SCRIPT.split("\n")
    .map((l) => (l ? `        ${l}` : ""))
    .join("\n");
  assert.ok(policy.includes(`- name: secretsScript\n      expression: |-\n        r'''${indented.slice(8)}'''\n`), "secretsScript");
  assert.ok(policy.includes(`- name: proxyImage\n      expression: "'${CHECKED_IN.tier1.proxyImage}'"`), "proxyImage");
  assert.ok(policy.includes(`- name: secretsProject\n      expression: "'${CHECKED_IN.tier1.secretsProject}'"`), "secretsProject");
  assert.ok(policy.includes(`- name: proxyName\n      expression: "'${TIER1.proxy.name}'"`), "proxyName");
  assert.ok(policy.includes(`- name: proxyConfigAnnotation\n      expression: "'${KEY.egressProxyConfig}'"`), "proxyConfigAnnotation");
  assert.ok(policy.includes(`(p.port == ${TIER1.proxy.connectPort} || p.port == ${TIER1.proxy.googlePort})`), "proxy ports");
  assert.ok(policy.includes(`'offmenu.dev/tier'`) && KEY.tier === "offmenu.dev/tier", "tier label");
  for (const name of Object.values(TIER1.proxy.policies)) assert.ok(policy.includes(`object.metadata.name == '${name}'`), name);
  assert.ok(
    policy.includes(`c.args == ['--config-path', '${TIER1.proxy.configMount}/envoy.json', '--disable-hot-restart', '--log-level', 'warning']`),
    "proxy args",
  );
  assert.deepEqual(egressProxyDeployment({ name: "x", owner: "-", tier: 1 }, CONFIG).spec.template.spec.containers[0].args, [
    "--config-path",
    "/etc/offmenu-egress/envoy.json",
    "--disable-hot-restart",
    "--log-level",
    "warning",
  ]);
  const { check } = await import("../platform/flux/test/tier1-cases.ts");
  assert.deepEqual(check(), [], "run: node platform/flux/test/tier1-cases.ts");
});

// ---------------------------------------------------------------------------------------------
// Backing services.

const SERVICES_TEST = here("../platform/services/acceptance/apps");
const svc = (services: object, edit = {}) => base({ name: "svc", services, ...edit });
const svcPod = (result: GenerateResult, name = "svc") => find(result, `${name}/deployment-${name}.yaml`).spec.template.spec;
const CATALOG = JSON.parse(readFileSync(here("../manifest/services.json"), "utf8"));

test("services: a claim of 2Gi labelled for the daily snapshot, never pruned, Recreate, the sidecars in order, the URLs for the app", () => {
  const result = generate([svc({ rabbitmq: 4, postgres: 18, redis: 8 })], CONFIG, { svc: release("svc") });
  const pvc = find(result, "svc/persistentvolumeclaim-data.yaml");
  // One pod at a time on the volume, whatever replaces the pod (not only a rollout).
  assert.deepEqual(pvc.spec, { accessModes: ["ReadWriteOncePod"], resources: { requests: { storage: "2Gi" } } });
  assert.equal(pvc.metadata.labels["offmenu.dev/backup"], "daily");
  assert.equal(pvc.metadata.annotations["kustomize.toolkit.fluxcd.io/prune"], "disabled");
  assert.deepEqual(find(result, "svc/namespace-svc.yaml").metadata.annotations, { "kustomize.toolkit.fluxcd.io/prune": "disabled" });
  const d = find(result, "svc/deployment-svc.yaml");
  assert.deepEqual(d.spec.strategy, { type: "Recreate" });
  assert.equal(d.spec.replicas, 1, "one replica only");
  const pod = d.spec.template.spec;
  assert.equal(pod.terminationGracePeriodSeconds, 60);
  assert.equal(pod.serviceAccountName, undefined, "no identity: a service needs no Google access");
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(d.spec.template.metadata.annotations, undefined);
  assert.equal(pod.securityContext.fsGroup, 10001);
  assert.equal(pod.securityContext.fsGroupChangePolicy, "OnRootMismatch");
  assert.deepEqual(
    pod.initContainers.map((c: Json) => [c.name, c.restartPolicy, c.image]),
    [
      ["postgres", "Always", CATALOG.services.postgres.majors["18"].image],
      ["redis", "Always", CATALOG.services.redis.majors["8"].image],
      ["rabbitmq", "Always", CATALOG.services.rabbitmq.majors["4"].image],
    ],
  );
  assert.deepEqual(
    pod.volumes.map((v: Json) => v.name),
    ["tmp", "data", "postgres-run", "postgres-tmp", "rabbitmq-tmp"],
  );
  const [app] = pod.containers;
  assert.deepEqual(app.env, [
    { name: "DATABASE_URL", value: "postgresql://app@127.0.0.1:5432/app" },
    { name: "REDIS_URL", value: "redis://127.0.0.1:6379/0" },
    { name: "AMQP_URL", value: "amqp://guest:guest@127.0.0.1:5672" },
  ]);
  assert.deepEqual(app.volumeMounts, [{ name: "tmp", mountPath: "/tmp" }], "the app reaches its data through the services only");
  // Only the services asked for.
  const one = svcPod(generate([svc({ redis: 7 })], CONFIG, { svc: release("svc") }));
  assert.deepEqual(
    one.initContainers.map((c: Json) => c.name),
    ["redis"],
  );
  assert.deepEqual(
    one.volumes.map((v: Json) => v.name),
    ["tmp", "data"],
  );
  assert.deepEqual(one.containers[0].env, [{ name: "REDIS_URL", value: "redis://127.0.0.1:6379/0" }]);
  // A worker gets them too; an app without a release gets the claim but no Deployment.
  const w = generate([worker({ services: { postgres: 17 } })], CONFIG, { jobs: release("jobs") });
  assert.equal(find(w, "jobs/deployment-jobs.yaml").spec.template.spec.initContainers[0].name, "postgres");
  const none = generate([svc({ postgres: 18 })], CONFIG, {});
  assert.ok(none.files.has("svc/persistentvolumeclaim-data.yaml") && !none.files.has("svc/deployment-svc.yaml"));
  assert.match(none.summary.apps[0].notes.join("\n"), /services: postgres 18 beside the app on 127\.0\.0\.1 \(DATABASE_URL\)/);
});

test("services: each sidecar listens on loopback only, has no identity or Google credential, and starts the app only once it answers", () => {
  const pod = svcPod(generate([svc({ postgres: 17, redis: 8, rabbitmq: 4 })], CONFIG, { svc: release("svc") }));
  const by = Object.fromEntries(pod.initContainers.map((c: Json) => [c.name, c]));
  for (const c of pod.initContainers) {
    assert.deepEqual(c.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    assert.deepEqual(c.command.slice(0, 2), ["/bin/sh", "-c"]);
    assert.ok(c.startupProbe.exec && c.startupProbe.failureThreshold * c.startupProbe.periodSeconds >= 300, `${c.name}: up to 5 minutes to start`);
    assert.ok(!JSON.stringify(c).includes("GOOGLE_") && !JSON.stringify(c).includes("/var/run/offmenu/gcp"));
    assert.deepEqual(c.volumeMounts[0], { name: "data", mountPath: "/var/lib/offmenu" });
  }
  // Postgres: the major selects the data directory; the server binds 127.0.0.1.
  assert.deepEqual(by.postgres.args, ["17"]);
  assert.deepEqual(
    by.postgres.env.find((e: Json) => e.name === "PGDATA"),
    { name: "PGDATA", value: "/var/lib/offmenu/postgres/17" },
  );
  assert.match(POSTGRES_SCRIPT, /-c listen_addresses=127\.0\.0\.1 /);
  assert.deepEqual(by.postgres.startupProbe.exec.command, ["pg_isready", "-q", "-h", "127.0.0.1", "-p", "5432", "-U", "app", "-d", "app"]);
  assert.match(REDIS_SCRIPT, /--bind 127\.0\.0\.1 .*--protected-mode yes .*--appendonly yes/);
  assert.match(REDIS_SCRIPT, /--enable-protected-configs no --enable-debug-command no --enable-module-command no/);
  // RabbitMQ: AMQP, Erlang distribution and epmd all on loopback; no plugin; a fixed node name.
  const env = Object.fromEntries(by.rabbitmq.env.map((e: Json) => [e.name, e.value]));
  assert.equal(env.RABBITMQ_NODENAME, "rabbit@localhost");
  assert.equal(env.ERL_EPMD_ADDRESS, "127.0.0.1");
  assert.match(
    env.RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS,
    /tcp_listeners \[\{"127\.0\.0\.1",5672\}\].*loopback_users \[<<"guest">>\].*inet_dist_use_interface \{127,0,0,1\}/,
  );
  assert.match(RABBITMQ_SCRIPT, /echo '\[\]\.' >"\$RABBITMQ_ENABLED_PLUGINS_FILE"/);
  assert.equal(env.HOME, "/var/lib/offmenu/rabbitmq");
  // Every catalog major has its sidecar; anything else has none.
  for (const [service, entry] of Object.entries(CATALOG.services as Record<string, Json>)) {
    for (const major of Object.keys(entry.majors)) assert.equal(serviceContainer(service as ServiceName, Number(major)).image, entry.majors[major].image);
  }
  assert.throws(() => serviceContainer("postgres", 15), /no catalog image for postgres 15/);
});

test("services: the Postgres start guard refuses an empty major beside another one's data, unless that data was upgraded here", () => {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-pg-guard-"));
  const run = (major: string) =>
    spawnSync(
      "/bin/sh",
      [
        "-c",
        POSTGRES_SCRIPT.replaceAll("/var/lib/offmenu/postgres", `${dir}/postgres`).replace(/^exec docker-entrypoint\.sh .*$/m, "echo START"),
        "offmenu-postgres",
        major,
      ],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, PGDATA: `${dir}/postgres/${major}` },
      },
    );
  const data = (major: string) => {
    mkdirSync(`${dir}/postgres/${major}`, { recursive: true });
    writeFileSync(`${dir}/postgres/${major}/PG_VERSION`, `${major}\n`);
  };
  try {
    assert.equal(run("17").stdout, "START\n", "a new app: no data at all");
    data("17");
    assert.equal(run("17").stdout, "START\n", "its own data");
    const blocked = run("18");
    assert.equal(blocked.status, 1, "18 merged, the upgrade not run yet: no empty database");
    assert.match(blocked.stderr, /postgres\/17 holds the data of Postgres 17 .* without a finished upgrade/);
    data("18");
    assert.equal(run("18").status, 1, "a partial load (no done marker) does not start either");
    mkdirSync(`${dir}/postgres/upgrade-17-to-18`, { recursive: true });
    writeFileSync(`${dir}/postgres/upgrade-17-to-18/done`, "");
    assert.equal(run("18").stdout, "START\n", "upgraded, the old data kept until the owner confirms");
    assert.equal(run("17").status, 1, "back to 17 by a manifest revert alone: refused (18 may hold newer writes); the rollback restores the snapshot");
    rmSync(`${dir}/postgres/17`, { recursive: true });
    rmSync(`${dir}/postgres/upgrade-17-to-18`, { recursive: true });
    assert.equal(run("18").stdout, "START\n", "confirmed: the old data is gone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("services: the strategy is Recreate whatever else changes, and adding or removing services is a change the API server accepts", () => {
  for (const resources of ["small", "medium"]) {
    for (const tier of [0, 1]) {
      assert.deepEqual(deploymentStrategy(svc({ postgres: 18 }, { resources, tier })), { type: "Recreate" }, `${resources} tier ${tier}`);
      assert.deepEqual(deploymentStrategy(svc({ redis: 8, rabbitmq: 4 }, { resources, tier })), { type: "Recreate" });
    }
  }
  // The same transitions as sqlite: RollingUpdate states both fields, so Flux owns all of it.
  const plain = deploymentStrategy(base());
  const created = serverSideApply({ strategy: {}, owned: new Set() }, plain);
  const added = serverSideApply(created, deploymentStrategy(svc({ postgres: 18 })));
  assert.deepEqual(added.strategy, { type: "Recreate" });
  assert.deepEqual(serverSideApply(added, plain).strategy, plain);
});

test("services: the worst case (tier 1, medium, all three) fits the LimitRange and the quota, rollouts included; and the Autopilot ratio", () => {
  const quantity = (text: string) => {
    const [, n, unit] = /^(\d+)(m|Mi|Gi)?$/.exec(text)!;
    return Number(n) * ({ m: 0.001, Mi: 2 ** 20, Gi: 2 ** 30, undefined: 1 } as Record<string, number>)[unit];
  };
  const [quota, limitRange]: Json[] = ["ResourceQuota", "LimitRange"].map((k) => baselineObjects("x").find((o) => o.kind === k));
  // Sidecars run beside the app; a plain init container (the secrets fetcher) runs before them.
  const podSum = (pod: Json, kind: string, key: string) => {
    const sidecars = (pod.initContainers ?? []).filter((c: Json) => c.restartPolicy === "Always");
    const inits = (pod.initContainers ?? []).filter((c: Json) => c.restartPolicy !== "Always");
    const sum = (list: Json[]) => list.reduce((t, c) => t + quantity(c.resources[kind][key]), 0);
    return Math.max(sum([...pod.containers, ...sidecars]), ...inits.map((c: Json) => sum([c])));
  };
  const all = { postgres: 18, redis: 8, rabbitmq: 4 };
  for (const tier of [0, 1]) {
    for (const resources of Object.keys(RESOURCES)) {
      const manifest = svc(all, { tier, resources, ...(tier === 1 ? { secrets: ["TOKEN"] } : {}) });
      const result = generate([manifest], CONFIG, { svc: release("svc") });
      const app = find(result, "svc/deployment-svc.yaml");
      const pod = app.spec.template.spec;
      for (const c of [...pod.initContainers, ...pod.containers]) {
        for (const key of ["cpu", "memory", "ephemeral-storage"]) {
          assert.ok(quantity(c.resources.requests[key]) <= quantity(c.resources.limits[key]), `${c.name} ${key}`);
          assert.ok(quantity(c.resources.limits[key]) <= quantity(limitRange.spec.limits[0].max[key]), `${c.name} ${key}: LimitRange max`);
        }
      }
      const proxy = tier === 1 ? find(result, "svc/deployment-offmenu-egress-proxy.yaml").spec.template.spec : null;
      for (const kind of ["requests", "limits"]) {
        for (const key of ["cpu", "memory", "ephemeral-storage"]) {
          const a = podSum(pod, kind, key);
          const p = proxy ? podSum(proxy, kind, key) : 0;
          // Recreate: one app pod at a time; the proxy surges by one.
          const worst = a + 2 * p;
          assert.ok(worst <= quantity(quota.spec.hard[`${kind}.${key}`]), `tier ${tier} ${resources}: ${kind}.${key} ${worst}`);
        }
      }
      const sidecars = pod.initContainers.filter((c: Json) => c.restartPolicy === "Always");
      const cpu = [...pod.containers, ...sidecars].reduce((t, c) => t + quantity(c.resources.requests.cpu), 0);
      const gib = [...pod.containers, ...sidecars].reduce((t, c) => t + quantity(c.resources.requests.memory), 0) / 2 ** 30;
      assert.ok(gib / cpu >= 1 && gib / cpu <= 6.5, `Autopilot ratio ${gib / cpu}`);
    }
  }
});

test("services: a tier 1 app keeps its pod's network exactly as strict: the same policies, the proxy, its secrets fetcher first", () => {
  const without = generate([tier1()], forwarderConfig, { vault: release("vault") });
  const withServices = generate([tier1({ services: { postgres: 18, redis: 8 } })], forwarderConfig, { vault: release("vault") });
  for (const path of without.files.keys()) {
    if (/networkpolicy-|deployment-offmenu-egress-proxy|service-offmenu-egress-proxy/.test(path)) {
      assert.equal(withServices.files.get(path), without.files.get(path), `${path}: unchanged by services`);
    }
  }
  assert.ok(!withServices.files.has("vault/networkpolicy-allow-public-egress.yaml"));
  const pod = svcPod(withServices, "vault");
  assert.deepEqual(
    pod.initContainers.map((c: Json) => c.name),
    ["secrets", "postgres", "redis"],
  );
  assert.equal(pod.serviceAccountName, "secrets");
  assert.deepEqual(
    pod.containers[0].env.map((e: Json) => e.name),
    [...proxyEnv("vault").map((e) => e.name), "DATABASE_URL", "REDIS_URL"],
  );
  // NO_PROXY keeps the services off the proxy.
  assert.equal(proxyEnv("vault").find((e) => e.name === "NO_PROXY")!.value, "localhost,127.0.0.1");
});

test("services leave every other app byte-identical: the examples with and without services apps beside them", () => {
  const { manifests, releases } = examplesAndReleases();
  const { apps } = validateAll(SERVICES_TEST);
  const plain = generate(manifests, CONFIG, releases);
  const mixed = generate([...manifests, ...apps.map((a) => a.manifest)], CONFIG, {
    ...releases,
    "throwaway-pg": release("throwaway-pg"),
    "throwaway-svc": release("throwaway-svc"),
  });
  for (const [path, content] of plain.files) assert.equal(mixed.files.get(path), content, path);
});

test("services: an archived app keeps no Deployment and no claim object (the claim stays, never pruned); restored, it is as before", () => {
  const text = "x";
  const record = (restoredAt: string | null) => ({
    v: 1,
    app: "svc",
    reason: "test",
    archivedAt: "2027-03-01T00:00:00.000Z",
    kind: "web",
    type: "container",
    manifest: { sha256: createHash("sha256").update(text).digest("hex"), text },
    release: null,
    volume: {
      claim: "data",
      snapshot: null,
      snapshotContent: null,
      snapshotHandle: null,
      restoreSize: null,
      snapshotReadyAt: null,
      backupNewest: null,
      claimDeletedAt: null,
    },
    restoredAt,
    deletedAt: null,
  });
  const manifest = svc({ postgres: 18 });
  const archived = filesIn(generate([manifest], CONFIG, { svc: release("svc") }, {}, { svc: record(null) }), "svc");
  assert.ok(!archived.includes("deployment-svc.yaml") && !archived.includes("persistentvolumeclaim-data.yaml"));
  assert.ok(archived.includes("backendtrafficpolicy-svc.yaml"));
  const live = generate([manifest], CONFIG, { svc: release("svc") });
  assert.deepEqual(generate([manifest], CONFIG, { svc: release("svc") }, {}, { svc: record("2027-03-02T00:00:00.000Z") }).files, live.files);
});

test("checkInvariants: a service sidecar is last, once, beside the claim, and the app only gets its URLs", () => {
  const config = CONFIG;
  const good = () => {
    const { files } = generate([svc({ postgres: 18, redis: 8 }), tier1({ services: { rabbitmq: 4 }, secrets: ["T"] })], config, {
      svc: release("svc"),
      vault: release("vault"),
    });
    return [...files].map(([path, content]) => ({ dir: path.split("/")[0], object: JSON.parse(content) }));
  };
  const names = new Set(["svc", "vault"]);
  checkInvariants(good(), config, names);
  const breaks = (mutate: Tamper, pattern: RegExp, app = "svc") => {
    const entries = good();
    mutate(entries.find((e) => e.dir === app && e.object.kind === "Deployment" && e.object.metadata.name === app)!.object.spec.template.spec);
    assert.throws(() => checkInvariants(entries, config, names), pattern);
  };
  const pg = (pod: Json) => pod.initContainers.find((c: Json) => c.name === "postgres");
  breaks((pod) => pod.initContainers.reverse(), /in the platform's order/);
  breaks((pod) => pod.initContainers.push(structuredClone(pg(pod))), /each service at most once/);
  breaks((pod) => pod.containers[0].volumeMounts.push({ name: "data", mountPath: "/data" }), /does not mount the services' volume/);
  breaks((pod) => pod.containers[0].env.push({ name: "REDIS_URL", value: "redis://evil:6379" }), /exactly their URLs/);
  breaks((pod) => pod.containers[0].env.unshift({ name: "X", value: "1" }), /exactly their URLs/);
  breaks((pod) => (pod.containers[0].env[0].value = "postgresql://app@db.example.com:5432/app"), /exactly their URLs/);
  breaks((pod) => (pod.volumes.find((v: Json) => v.name === "data").persistentVolumeClaim.claimName = "other"), /the one claim data/);
  breaks((pod) => pod.initContainers.reverse(), /secrets fetcher as its first init container|service sidecars come last/, "vault");
  breaks(
    (pod) => (pod.containers[0].env = pod.containers[0].env.filter((e: Json) => e.name !== "HTTPS_PROXY")),
    /exactly their URLs \(after the proxy variables/,
    "vault",
  );
});

test("golden files: services (throwaway-pg and throwaway-svc, forwarder on)", () => {
  const { apps, errors } = validateAll(SERVICES_TEST);
  assert.deepEqual(errors, []);
  const { files } = generate(
    apps.map((a) => a.manifest),
    forwarderConfig,
    { "throwaway-pg": release("throwaway-pg"), "throwaway-svc": release("throwaway-svc") },
  );
  const dir = join(GOLDEN, "services");
  if (process.env.UPDATE_GOLDEN === "1") {
    rmSync(dir, { recursive: true, force: true });
    for (const [path, content] of files) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  }
  assert.deepEqual(listFiles(dir), [...files.keys()]);
  for (const [path, content] of files)
    assert.equal(content, readFileSync(join(dir, path), "utf8"), `services/${path} differs; rerun with UPDATE_GOLDEN=1 and review`);
});

test("the admission policy pins the service sidecars: every catalog image, the three scripts byte for byte, the environment, and the cases are fresh", async () => {
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  const pinned = (name: string, script: string) => {
    const indented = script
      .split("\n")
      .map((l) => (l ? `        ${l}` : ""))
      .join("\n");
    assert.ok(policy.includes(`- name: ${name}\n      expression: |-\n        r'''${indented.slice(8)}'''\n`), name);
  };
  pinned("postgresScript", POSTGRES_SCRIPT);
  pinned("redisScript", REDIS_SCRIPT);
  pinned("rabbitmqScript", RABBITMQ_SCRIPT);
  for (const [service, entry] of Object.entries(CATALOG.services as Record<string, Json>)) {
    for (const [major, { image }] of Object.entries(entry.majors as Record<string, Json>)) {
      assert.ok(policy.includes(service === "postgres" ? `'${image}': '${major}'` : `'${image}'`), `${service} ${major}`);
    }
  }
  const rabbit = serviceContainer("rabbitmq", 4);
  for (const { name, value } of rabbit.env!) assert.ok(policy.includes(`{'name': '${name}', 'value': '${value}'}`), name);
  for (const { name, value } of serviceContainer("postgres", 18).env!.slice(1)) assert.ok(policy.includes(`{'name': '${name}', 'value': '${value}'}`), name);
  assert.ok(policy.includes(`'/var/lib/offmenu/postgres/' + variables.postgresImages[c.image]`), "PGDATA follows the image's major");
  assert.equal(SERVICES.mount, "/var/lib/offmenu");
  const { check } = await import("../platform/flux/test/services-cases.ts");
  assert.deepEqual(check(), [], "run: node platform/flux/test/services-cases.ts");
});

// ---------------------------------------------------------------------------------------------
// Command, processes, release, env, secretsEnv, the wide quota, bucket (testdata/atlas.yaml).

const ATLAS = here("./testdata/atlas.yaml");
const procs = (edit = {}) =>
  base({
    name: "procs",
    command: ["./bin/start.sh", "web"],
    processes: { jobs: { command: ["./bin/start.sh", "jobs"], resources: "medium" } },
    release: { command: ["./bin/migrate.sh"] },
    env: { NODE_ENV: "production", EMPTY: "" },
    ...edit,
  });

test("Processes, release and env: one pod, the app first, the release step last of the init containers", () => {
  const result = generate([procs({ services: { postgres: 18, redis: 8 } })], CONFIG, { procs: release("procs") });
  const pod = svcPod(result, "procs");
  assert.deepEqual(
    pod.containers.map((c: Json) => c.name),
    ["web", "jobs"],
  );
  assert.deepEqual(
    pod.initContainers.map((c: Json) => c.name),
    ["postgres", "redis", "release"],
  );
  const [web, jobs] = pod.containers;
  const rel = pod.initContainers.at(-1);
  assert.deepEqual(web.command, ["./bin/start.sh", "web"]);
  assert.deepEqual(jobs.command, ["./bin/start.sh", "jobs"]);
  assert.deepEqual(rel.command, ["./bin/migrate.sh"]);
  assert.ok(!("restartPolicy" in rel), "the release step runs once");
  for (const c of [jobs, rel]) {
    assert.equal(c.image, web.image, `${c.name}: the app's image`);
    assert.deepEqual(c.env, web.env, `${c.name}: the app's environment`);
    assert.deepEqual(c.securityContext, web.securityContext, `${c.name}: the app's security context`);
    assert.ok(!("ports" in c) && !("readinessProbe" in c), `${c.name}: no port, no probe`);
    assert.deepEqual(c.volumeMounts, [{ name: `tmp-${c.name}`, mountPath: "/tmp" }], `${c.name}: its own /tmp only`);
  }
  // The platform's variables first, then the manifest's, sorted by name.
  assert.deepEqual(
    web.env.map((e: Json) => e.name),
    ["DATABASE_URL", "REDIS_URL", "EMPTY", "NODE_ENV"],
  );
  assert.deepEqual(jobs.resources, RESOURCES.medium);
  assert.deepEqual(rel.resources, RESOURCES[procs().resources]);
  assert.deepEqual(
    pod.volumes.filter((v: Json) => v.name.startsWith("tmp-")).map((v: Json) => v.name),
    ["tmp-jobs", "tmp-release"],
  );
  // Without services: RollingUpdate that replaces (no surge), the wide quota.
  const plain = generate([procs()], CONFIG, { procs: release("procs") });
  assert.deepEqual(find(plain, "procs/deployment-procs.yaml").spec.strategy, { type: "RollingUpdate", rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } });
  assert.deepEqual(find(plain, "procs/resourcequota-baseline.yaml").spec.hard, {
    ...(baselineObjects("x") as Json[]).find((o) => o.kind === "ResourceQuota").spec.hard,
    ...APP_PROCESSES.wideQuota,
  });
  // A release step alone keeps the baseline quota.
  const releaseOnly = generate([base({ name: "procs", release: { command: ["./m"] } })], CONFIG, { procs: release("procs") });
  assert.equal(find(releaseOnly, "procs/resourcequota-baseline.yaml").spec.hard["limits.cpu"], "2");
});

test("Without the new fields every app is byte-identical, and an app with them changes nothing beside it", () => {
  const { apps } = validateAll(EXAMPLES);
  const examples = apps.map((a) => a.manifest);
  const { releases } = readReleases(RELEASES_DIR);
  const alone = generate(examples, CONFIG, releases);
  const beside = generate([...examples, procs({ tier: 1, secrets: ["TOKEN"], secretsEnv: true, bucket: true, egress: { hosts: ["example.com"] } })], CONFIG, {
    ...releases,
    procs: release("procs"),
  });
  for (const [path, text] of alone.files) {
    if (path.startsWith("platform/")) continue;
    assert.equal(beside.files.get(path), text, path);
  }
});

test("secretsEnv wraps every app command, the release step included; the wrapper exports the files for real", () => {
  const manifest = procs({ tier: 1, secrets: ["API_TOKEN"], secretsEnv: true, egress: { hosts: ["example.com"] } });
  const pod = svcPod(generate([manifest], CONFIG, { procs: release("procs") }), "procs");
  for (const c of [...pod.containers, pod.initContainers.at(-1)]) {
    assert.deepEqual(c.command.slice(0, 4), ["/bin/sh", "-c", SECRETS_ENV_SCRIPT, "offmenu-env"], c.name);
    assert.ok(
      c.volumeMounts.some((m: Json) => m.name === "secrets" && m.readOnly === true),
      `${c.name}: secrets read-only`,
    );
    assert.ok(!c.volumeMounts.some((m: Json) => m.name === "gcp"), `${c.name}: never the Google credential`);
  }
  assert.deepEqual(pod.containers[0].command.slice(4), ["./bin/start.sh", "web"]);
  assert.equal(pod.initContainers[0].name, "secrets");
  // The script itself, in a real shell, against a folder like the memory volume.
  const dir = mkdtempSync(join(tmpdir(), "offmenu-env-"));
  try {
    writeFileSync(join(dir, "API_TOKEN"), "line one\nvalue with 'quotes' and $dollar\n\n");
    writeFileSync(join(dir, ".API_TOKEN.new"), "partial");
    writeFileSync(join(dir, "lower"), "skipped");
    const script = SECRETS_ENV_SCRIPT.replaceAll("/var/run/offmenu/secrets", dir);
    const out = spawnSync(
      "/bin/sh",
      [
        "-c",
        script,
        "offmenu-env",
        "node",
        "-e",
        "process.stdout.write(JSON.stringify([process.env.API_TOKEN, process.env.lower ?? null, Object.keys(process.env).filter((k) => k.includes('new')).length]))",
      ],
      { encoding: "utf8", env: { PATH: process.env.PATH } },
    );
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout), ["line one\nvalue with 'quotes' and $dollar\n\n", null, 0]);
    assert.equal(out.stderr, "", "the wrapper prints nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("The worst case with processes (tier 1, medium, all services, three medium processes) fits the wide quota and the LimitRange, and Atlas fits the node", () => {
  const quantity = (text: string) => {
    const [, n, unit] = /^(\d+)(m|Mi|Gi)?$/.exec(text)!;
    return Number(n) * ({ m: 0.001, Mi: 2 ** 20, Gi: 2 ** 30, undefined: 1 } as Record<string, number>)[unit];
  };
  // Sidecars run beside the app; a plain init container runs alone (the secrets fetcher, before
  // the sidecars) or beside the sidecars started before it (the release step, last).
  const podSum = (pod: Json, kind: string, key: string) => {
    const res = (c: Json) => quantity(c.resources[kind][key]);
    const sum = (list: Json[]) => list.reduce((t, c) => t + res(c), 0);
    const inits = pod.initContainers ?? [];
    const sidecars = inits.filter((c: Json) => c.restartPolicy === "Always");
    const during = inits.map((c: Json, i: Json) =>
      c.restartPolicy === "Always" ? 0 : res(c) + sum(inits.slice(0, i).filter((x: Json) => x.restartPolicy === "Always")),
    );
    return Math.max(sum([...pod.containers, ...sidecars]), ...during);
  };
  const three = Object.fromEntries(["a", "b", "c"].map((n) => [n, { command: ["x"], resources: "medium" }]));
  const manifest = procs({ tier: 1, resources: "medium", processes: three, secrets: ["TOKEN"], services: { postgres: 18, redis: 8, rabbitmq: 4 } });
  const result = generate([manifest], CONFIG, { procs: release("procs") });
  const quota = find(result, "procs/resourcequota-baseline.yaml");
  const limitRange = find(result, "procs/limitrange-baseline.yaml");
  const pod = svcPod(result, "procs");
  const proxy = find(result, "procs/deployment-offmenu-egress-proxy.yaml").spec.template.spec;
  for (const c of [...pod.initContainers, ...pod.containers]) {
    for (const key of ["cpu", "memory"]) assert.ok(quantity(c.resources.limits[key]) <= quantity(limitRange.spec.limits[0].max[key]), `${c.name} ${key}`);
  }
  for (const kind of ["requests", "limits"]) {
    for (const key of ["cpu", "memory", "ephemeral-storage"]) {
      const worst = podSum(pod, kind, key) + 2 * podSum(proxy, kind, key);
      assert.ok(worst <= quantity(quota.spec.hard[`${kind}.${key}`]), `${kind}.${key} ${worst}`);
    }
  }
  // Atlas itself: what it adds to the node (requests count for scheduling). Recorded in
  // Atlas: 0.65 CPU and 1376 MiB requested, steady state (one proxy pod).
  const atlas = normalize(parseYaml(readFileSync(ATLAS, "utf8")));
  const a = generate([atlas], CONFIG, { atlas: release("atlas") });
  const ap = svcPod(a, "atlas");
  const pp = find(a, "atlas/deployment-offmenu-egress-proxy.yaml").spec.template.spec;
  assert.equal(Math.round((podSum(ap, "requests", "cpu") + podSum(pp, "requests", "cpu")) * 1000), 650);
  assert.equal((podSum(ap, "requests", "memory") + podSum(pp, "requests", "memory")) / 2 ** 20, 1376);
  assert.equal(Math.round((podSum(ap, "limits", "cpu") + podSum(pp, "limits", "cpu")) * 1000), 2750);
  assert.equal((podSum(ap, "limits", "memory") + podSum(pp, "limits", "memory")) / 2 ** 20, 2848);
});

test("The prepared Atlas manifest is valid and generates every part of the pod", () => {
  const atlas = normalize(parseYaml(readFileSync(ATLAS, "utf8")));
  const result = generate([atlas], CONFIG, { atlas: release("atlas") });
  const pod = svcPod(result, "atlas");
  assert.deepEqual(
    pod.containers.map((c: Json) => c.name),
    ["web", "worker"],
  );
  assert.deepEqual(
    pod.initContainers.map((c: Json) => c.name),
    ["secrets", "postgres", "redis", "rabbitmq", "release"],
  );
  assert.equal(atlas.egress!.hosts[0], `${appBucket("atlas", CONFIG)}.storage.googleapis.com`);
  assert.equal(atlas.env!.FILES_BUCKET, appBucket("atlas", CONFIG));
  assert.equal(appBucketAccount("atlas", CONFIG), "offmenu-f-atlas@not-a-google-project.iam.gserviceaccount.com");
  assert.ok(appBucketAccount("a".repeat(20), CONFIG).split("@")[0].length <= 30, "a service account ID fits 30 characters");
  // Sign-in by header mode: Envoy copies the visitor's ID and groups for it.
  assert.deepEqual(
    find(result, "atlas/securitypolicy-atlas.yaml").spec.jwt.providers[0].claimToHeaders.map((c: Json) => c.header),
    ["X-User", "X-User-Id", "X-User-Groups"],
  );
  assert.equal(atlas.env!.HEADER_SIGN_IN_SOURCE, "headers");
  assert.deepEqual(atlas.secrets, [
    "ENCRYPTION_KEY",
    "SERVER_SESSION_SECRET",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WEBHOOK_SECRET",
  ]);
  assertProperties(result, CONFIG, [atlas]);
});

test("checkInvariants refuses a release step that is not last, a process with a platform name, a platform variable", () => {
  const manifest = procs({ services: { postgres: 18 } });
  const fresh = () => objectsOf(generate([manifest], CONFIG, { procs: release("procs") })).map(({ path, object }) => ({ dir: path.split("/")[0], object }));
  const breaks = (edit: (pod: Json, entries: Entry[]) => unknown, pattern: RegExp) => {
    const entries = fresh();
    edit(entries.find((e) => e.object.kind === "Deployment")!.object.spec.template.spec, entries);
    assert.throws(() => checkInvariants(entries, CONFIG, new Set(["procs"])), pattern);
  };
  breaks((pod) => pod.initContainers.unshift(pod.initContainers.pop()), /release init container is the last/);
  breaks((pod) => (pod.containers[1].name = "postgres"), /container name postgres/);
  breaks((pod) => (pod.containers[1].name = "web"), /container name web/);
  breaks((pod) => pod.containers.reverse(), /container name jobs/);
  breaks((pod) => pod.containers[0].env.push({ name: "REDIS_URL", value: "redis://evil" }), /exactly their URLs/);
  breaks((pod) => pod.initContainers.at(-1).env.push({ name: "AMQP_URL", value: "amqp://evil" }), /exactly their URLs/);
});

test("The admission policy admits the process and release shapes (committed cases are current)", async () => {
  const { check } = await import("../platform/flux/test/processes-cases.ts");
  assert.deepEqual(check(), [], "run: node platform/flux/test/processes-cases.ts");
  const policy = readFileSync(here("../platform/flux/admission/policy.yaml"), "utf8");
  const names = JSON.parse(/- name: platformContainerNames\n\s+expression: "(\[.*\])"/.exec(policy)![1].replaceAll("'", '"'));
  const { RESERVED_PROCESS_NAMES } = await import("../manifest/validate.ts");
  assert.deepEqual([...names].sort(), [...RESERVED_PROCESS_NAMES].sort(), "the policy's platform container names are the manifest's reserved process names");
});
