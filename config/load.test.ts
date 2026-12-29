import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { checkPlatformConfig, DERIVED_KEYS } from "../generator/records.ts";
import { closure } from "../infra/scripts/deploy-action-build.ts";
import { inventoryRows, SHARED_ROWS } from "./assumptions.ts";
import { CONFIG_ENV, configPath, DEFAULT_CONFIG, expandHome, loadConfig, parseConfig } from "./load.ts";

// any: edited copies of parsed JSON, reached into by key path.
type Json = any;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");
const ACME = here("../examples/config/acme.json");
const TODAY_RAW: Json = JSON.parse(readFileSync(DEFAULT_CONFIG, "utf8"));
const ACME_RAW: Json = JSON.parse(readFileSync(ACME, "utf8"));
const CONFIGS: [string, Json][] = [
  ["generator/platform.json", TODAY_RAW],
  ["examples/config/acme.json", ACME_RAW],
];
// Maps: their keys are the installation's own, so a missing entry is not a missing key.
const MAPS = new Set(["gcp.labels"]);
// What a file may leave out: the derived keys, and the groups that hold nothing else.
const OPTIONAL = new Set([...DERIVED_KEYS, "deployLog", "accessLog"]);
// Groups a cloud configuration may hold or not; without one, it loads without it.
const OPTIONAL_GROUPS = new Set(["previews", "example"]);

const at = (path: string, key: string) => (path ? `${path}.${key}` : key);
const copy = (value: Json): Json => structuredClone(value);
const parent = (config: Json, key: string): [Json, string] => {
  const names = key.split(".");
  const last = names.pop()!;
  return [names.reduce((value, name) => value[name], config), last];
};
const edited = (config: Json, key: string, edit: (holder: Json, last: string) => void) => {
  const result = copy(config);
  edit(...parent(result, key));
  return result;
};
const without = (config: Json, key: string) => edited(config, key, (holder, last) => delete holder[last]);
const withValue = (config: Json, key: string, value: unknown) => edited(config, key, (holder, last) => (holder[last] = value));
/** Every key path of a parsed configuration, groups before their fields; maps and lists are leaves. */
const keysOf = (value: Json, path = ""): string[] =>
  Object.entries(value).flatMap(([name, sub]) => {
    const key = at(path, name);
    const deeper = sub && typeof sub === "object" && !Array.isArray(sub) && !MAPS.has(key);
    return [key, ...(deeper ? keysOf(sub, key) : [])];
  });
const valueAt = (config: Json, key: string): unknown => key.split(".").reduce((value, name) => value?.[name], config);
const isGroup = (value: unknown) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const groupsOf = (config: Json) => ["", ...keysOf(config).filter((key) => !MAPS.has(key) && isGroup(valueAt(config, key)))];
const rejection = (config: Json): string => {
  try {
    parseConfig(JSON.stringify(config), "test.json");
  } catch (error) {
    return error.message;
  }
  return "(accepted)";
};

// ---------------------------------------------------------------------------------------------

// The defaulted providers group, which today's file leaves out (providers-design.md).
const CLOUD_PROVIDERS = { identity: "twingate", storage: "gcs", secrets: "secret-manager", registry: "artifact-registry" };
// The other defaulted keys the loader fills in for today's file.
const TODAY_DEFAULTED = {
  registryAuth: "gcloud",
  snapshots: {
    ...TODAY_RAW.snapshots,
    classParameters: { "storage-locations": "us-central1", labels: "deployment=offmenu,keep=true,owner=platform-owner" },
    backupLabel: { key: "offmenu.dev/backup", value: "daily" },
  },
};

test("both configurations pass the shape check, and today's loads exactly as written, with the defaulted providers filled in", () => {
  checkPlatformConfig(TODAY_RAW);
  assert.deepEqual(loadConfig(), { ...TODAY_RAW, providers: CLOUD_PROVIDERS, ...TODAY_DEFAULTED });
  assert.deepEqual(loadConfig({ path: DEFAULT_CONFIG }), { ...TODAY_RAW, providers: CLOUD_PROVIDERS, ...TODAY_DEFAULTED });
  const acme = loadConfig({ path: ACME });
  checkPlatformConfig(acme);
  for (const key of DERIVED_KEYS) assert.equal(valueAt(ACME_RAW, key), undefined, `acme.json states the derived key ${key}`);
  assert.equal(acme.static.bucket, "offmenu-static-acme-offmenu");
  assert.equal(acme.sqlite.workloadIdentityProvider, "https://container.googleapis.com/v1/projects/acme-offmenu/locations/europe-west1-b/clusters/acme-tools");
  assert.equal(acme.twingate!.apiUrl, "https://acme.twingate.acme.example/api/graphql/");
  assert.equal(acme.cluster.kubeconfig, "~/.config/acme-tools/kubeconfig");
  // The complete form, which generate() checks, needs the derived keys: callers use the loader.
  assert.throws(() => checkPlatformConfig(ACME_RAW), { message: /^platformConfig\.twingate\.apiUrl: is required$/m });
});

test("a missing key is refused with one line naming it; only derived keys may be left out", () => {
  for (const [name, raw] of CONFIGS) {
    const full = loadConfig({ path: join(ROOT, name) });
    for (const key of keysOf(raw)) {
      const config = without(raw, key);
      if (key === "flux" || key === "flux.layout") {
        // The layout is defaulted, not derived: without it a configuration is the single layout.
        assert.equal(parseConfig(JSON.stringify(without(raw, "flux")), "test.json").flux.layout, "single", `${name}: flux is defaulted`);
      } else if (OPTIONAL_GROUPS.has(key)) {
        assert.deepEqual(parseConfig(JSON.stringify(config), "test.json"), without(full, key), `${name}: ${key} is optional`);
      } else if (OPTIONAL.has(key)) {
        assert.deepEqual(parseConfig(JSON.stringify(config), "test.json"), full, `${name}: ${key} is derived`);
        assert.throws(() => checkPlatformConfig(config), { message: new RegExp(`^platformConfig\\.${key.replaceAll(".", "\\.")}: is required$`, "m") });
      } else {
        assert.equal(rejection(config), `test.json: ${key}: is required`, `${name} without ${key}`);
      }
    }
  }
});

test("a cluster name needs 3 characters, so a context that merely contains it is a real match", () => {
  for (const name of ["a", "ab"]) assert.match(rejection(withValue(ACME_RAW, "cluster.name", name)), /^test\.json: cluster\.name: must match /);
  assert.equal(rejection(withValue(ACME_RAW, "cluster.name", "abc")).startsWith("test.json: cluster.name"), false);
});

test("an unknown key is refused with one line naming it", () => {
  for (const [name, raw] of CONFIGS) {
    for (const group of groupsOf(raw)) {
      const key = at(group, "extra");
      assert.equal(rejection(withValue(raw, key, 1)), `test.json: ${key}: is not an allowed field`, `${name}: ${key}`);
    }
    assert.equal(
      rejection(withValue(raw, "gcp.labels.Owner", "x")),
      "test.json: gcp.labels.Owner: is not an allowed key (keys must match /^[a-z][a-z0-9_-]{0,62}$/)",
    );
  }
  assert.throws(() => checkPlatformConfig({ ...TODAY_RAW, extra: 1 }), { message: /^platformConfig\.extra: is not an allowed field$/ });
});

test("a derived key may be left out but never stated differently", () => {
  for (const key of DERIVED_KEYS) {
    // A derived key of an optional group today's file does not hold is tried on acme's.
    const base = valueAt(TODAY_RAW, key) === undefined ? ACME_RAW : TODAY_RAW;
    const value = (valueAt(TODAY_RAW, key) ?? valueAt(loadConfig({ path: ACME }), key)) as string;
    const changed = value
      .replace("not-a-google-project", "other-project")
      .replace("offmenu.twingate.example", "other.twingate.example")
      .replace("offmenu/kubeconfig", "other/kubeconfig")
      .replace("*/15 * * * *", "*/30 * * * *");
    assert.notEqual(changed, value, key);
    const message = rejection(withValue(base, key, changed));
    assert.ok(message.split("\n").includes(`test.json: ${key}: must be ${JSON.stringify(value)} (derived from ${derivedFrom(key)})`), `${key}:\n${message}`);
  }
  assert.equal(
    rejection(withValue(ACME_RAW, "static.bucket", "offmenu-static-not-a-google-project")),
    'test.json: static.bucket: must be "offmenu-static-acme-offmenu" (derived from gcp.project)',
  );
});

const derivedFrom = (key: string) =>
  ({
    "twingate.apiUrl": "twingate.network, twingate.tenantHost",
    "sqlite.workloadIdentityProvider": "gcp.project, gcp.zone, cluster.name",
    "cluster.kubeconfig": "cluster.stateDir",
    "previews.stepCron": "previews.stepMinutes",
  })[key] ?? "gcp.project";

test("a branch name stays plain text where a workflow file holds it unquoted: one line naming the key", () => {
  for (const key of ["manifests.branch", "github.deployBranch"]) {
    for (const name of ["main", "trunk", "release/1.2", "v1.10", "feature/on", "2.x", "1e3x", "yes-we-can"]) {
      for (const [label, raw] of [
        ["today", TODAY_RAW],
        ["acme", ACME_RAW],
      ] as const) {
        assert.equal(rejection(withValue(raw, key, name)), "(accepted)", `${label} ${key} ${name}`);
      }
    }
    for (const name of ["1.10", "0x10", "1e3", "true", "null", "on", "Off", "YES", "12", "1_000", "0o17", "0b101", "1.5", "2026-12-01"]) {
      const line = rejection(withValue(ACME_RAW, key, name));
      assert.equal(
        line,
        `test.json: ${key}: must not be a name YAML reads as a number, a boolean or null (got ${JSON.stringify(name)}): workflow files hold it unquoted`,
        `${key} ${name}`,
      );
    }
  }
});

test("the Remote Network names the Connector's Kubernetes object, so it is a DNS label: one line naming the key", () => {
  for (const name of ["offmenu-gke", "acme-tools-cluster", "a", `a${"b".repeat(60)}`])
    assert.equal(rejection(withValue(ACME_RAW, "twingate.remoteNetwork", name)), "(accepted)", name);
  for (const name of ["Tools Cluster", "tools_cluster", "-tools", "tools-", `a${"b".repeat(61)}`]) {
    assert.match(rejection(withValue(ACME_RAW, "twingate.remoteNetwork", name)), /^test\.json: twingate\.remoteNetwork: must match .* \(got ".*"\)$/, name);
  }
});

test("values that must agree with each other: one line naming the key", () => {
  const cases: [string, unknown, string][] = [
    ["gcp.zone", "europe-west2-b", "gcp.zone: must be a zone of gcp.region"],
    ["dnsForwarder.clusterIP", "10.97.0.53", "dnsForwarder.clusterIP: must be in cluster.serviceRange"],
    ["cluster.kubeDns", "10.80.0.10", "cluster.kubeDns: must be in cluster.serviceRange"],
    ["cluster.podRange", "10.80.0.0/17", "cluster.podRange: must not overlap cluster.nodeRange"],
    ["cluster.nodeRange", "10.80.0.1/22", "cluster.nodeRange: must be a network address (no host bits set)"],
    ["twingate.platformGroup", "Everyone", "twingate.platformGroup: must not be Everyone"],
    ["reaper.realActionsFrom", "2027-13-01T00:00:00.000Z", 'reaper.realActionsFrom: must be a real time (got "2027-13-01T00:00:00.000Z")'],
    ["reaper.realActionsFrom", "2027-02-30T00:00:00.000Z", 'reaper.realActionsFrom: must be a real time (got "2027-02-30T00:00:00.000Z")'],
    ["manifests.codeOwners", ["acme-security", "acme-security"], "manifests.codeOwners: must not repeat a value"],
    ["manifests.codeOwners", [], "manifests.codeOwners: must be a list of 1 to 20 values"],
    ["staticBaseImage", "docker.io/library/nginx@sha256:" + "a".repeat(64), "staticBaseImage: must be in the registry"],
    [
      "github.workloadIdentityPool",
      "acme-github",
      'github.workloadIdentityPool: must start with "offmenu-" (the plan validator requires it of every resource name)',
    ],
    ["gcp.nodeServiceAccount", "acme-nodes", 'gcp.nodeServiceAccount: must start with "offmenu-" (the plan validator requires it of every resource name)'],
    ["dnsForwarder.namespace", "offmenu-other", 'dnsForwarder.namespace: must be "offmenu-dns" (platform/egress and the admission policy name it)'],
    [
      "reaper.realActionsFrom",
      "2030-01-01",
      'reaper.realActionsFrom: must match /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$/ (got "2030-01-01")',
    ],
  ];
  for (const [key, value, line] of cases) assert.equal(rejection(withValue(ACME_RAW, key, value)), `test.json: ${line}`, key);
});

// ---------------------------------------------------------------------------------------------
// The defaulted providers group.

const LOCAL_RAW: Json = JSON.parse(readFileSync(here("../examples/config/local.json"), "utf8"));
// The local profile is on S3 with Kubernetes Secrets.
const LOCAL_PROVIDERS = { identity: "dev", storage: "s3", secrets: "kubernetes", registry: "oci" };

test("providers: left out, each file gets its profile's defaults; stating them gives the same configuration", () => {
  assert.equal(TODAY_RAW.providers, undefined);
  assert.equal(ACME_RAW.providers, undefined);
  assert.equal(LOCAL_RAW.providers, undefined);
  assert.deepEqual(loadConfig({ path: ACME }).providers, CLOUD_PROVIDERS);
  assert.deepEqual(parseConfig(JSON.stringify(LOCAL_RAW), "local.json").providers, LOCAL_PROVIDERS);
  assert.deepEqual(parseConfig(JSON.stringify({ ...TODAY_RAW, providers: CLOUD_PROVIDERS }), "t.json"), loadConfig());
  assert.deepEqual(parseConfig(JSON.stringify({ ...LOCAL_RAW, providers: LOCAL_PROVIDERS }), "l.json"), parseConfig(JSON.stringify(LOCAL_RAW), "l.json"));
  for (const key of Object.keys(CLOUD_PROVIDERS)) {
    const one = { ...TODAY_RAW, providers: { [key]: CLOUD_PROVIDERS[key as keyof typeof CLOUD_PROVIDERS] } };
    assert.deepEqual(parseConfig(JSON.stringify(one), "t.json"), loadConfig(), key);
  }
  // Beside the optional previews group: its derived key and the defaulted providers both fill in.
  const withPreviews = parseConfig(JSON.stringify({ ...TODAY_RAW, previews: { stepMinutes: 10 } }), "p.json");
  assert.deepEqual(withPreviews.providers, CLOUD_PROVIDERS);
  assert.equal(typeof withPreviews.previews?.stepCron, "string");
  assert.deepEqual({ ...withPreviews, previews: undefined }, { ...loadConfig(), previews: undefined });
  // The complete form (generate()) counts a missing defaulted key as its default.
  checkPlatformConfig(TODAY_RAW);
  checkPlatformConfig(loadConfig());
});

test("providers: dev in a cloud file and twingate in a local file are each one line; nothing falls back", () => {
  assert.equal(
    rejection({ ...TODAY_RAW, providers: { identity: "dev" } }),
    'test.json: providers.identity: must be "twingate" in the cloud profile (got "dev")',
  );
  assert.equal(
    rejection({ ...ACME_RAW, providers: { identity: "dev" } }),
    'test.json: providers.identity: must be "twingate" in the cloud profile (got "dev")',
  );
  assert.equal(
    rejection({ ...LOCAL_RAW, providers: { identity: "twingate" } }),
    'test.json: providers.identity: must be "dev" in the local profile (got "twingate")',
  );
  // The cloud profile may choose oci; the local profile never Artifact Registry.
  assert.equal(rejection({ ...TODAY_RAW, providers: { registry: "oci" } }), "(accepted)");
  const cases: [Json, string, string][] = [
    [LOCAL_RAW, "registry", 'test.json: providers.registry: must be "oci" in the local profile (got "artifact-registry")'],
  ];
  for (const [raw, key, line] of cases) {
    const other = raw === TODAY_RAW ? LOCAL_PROVIDERS : CLOUD_PROVIDERS;
    assert.equal(rejection({ ...raw, providers: { [key]: other[key as keyof typeof other] } }), line, `${raw.profile} ${key}`);
  }
  // The cloud profile may say none and refuses kubernetes, the local
  // profile may say kubernetes and refuses secret-manager, each refusal with its own line. The defaults stay.
  assert.equal(rejection({ ...TODAY_RAW, providers: { secrets: "none" } }), "(accepted)");
  assert.equal(rejection({ ...LOCAL_RAW, providers: { secrets: "kubernetes" } }), "(accepted)");
  assert.equal(
    rejection({ ...TODAY_RAW, providers: { secrets: "kubernetes" } }),
    `test.json: providers.secrets: "kubernetes" is refused in the cloud profile until Flux's cluster-wide Secret read is narrowed: Flux's controllers could read every value`,
  );
  assert.equal(
    rejection({ ...LOCAL_RAW, providers: { secrets: "secret-manager" } }),
    'test.json: providers.secrets: "secret-manager" needs Google Cloud, which the local profile has not: use "kubernetes" or "none"',
  );
  assert.equal(
    rejection({ ...TODAY_RAW, providers: { secrets: "vault" } }),
    'test.json: providers.secrets: must match /^(secret-manager|none|kubernetes)$/ (got "vault")',
  );
  // S3 is a storage provider; today's file with it lacks the s3 group, and its secret-manager needs gcs.
  // An unknown or misspelt name is the shape's one line, for every key.
  assert.equal(
    rejection({ ...TODAY_RAW, providers: { storage: "s3" } }),
    'test.json: providers.secrets: secret-manager needs providers.storage "gcs" (its fetcher signs in with the Google pod credential)\ntest.json: s3: is required',
  );
  assert.equal(rejection({ ...TODAY_RAW, providers: { storage: "azure" } }), 'test.json: providers.storage: must match /^(gcs|s3)$/ (got "azure")');
  assert.equal(
    rejection({ ...TODAY_RAW, providers: { identity: "Twingate" } }),
    'test.json: providers.identity: must match /^(twingate|dev)$/ (got "Twingate")',
  );
  assert.equal(
    rejection({ ...TODAY_RAW, providers: { identity: "oidc-proxy" } }),
    'test.json: providers.identity: must match /^(twingate|dev)$/ (got "oidc-proxy")',
  );
  assert.equal(rejection({ ...TODAY_RAW, providers: { identity: null } }), "test.json: providers.identity: must match /^(twingate|dev)$/ (got null)");
  assert.equal(rejection({ ...TODAY_RAW, providers: { extra: "x" } }), "test.json: providers.extra: is not an allowed field");
  assert.equal(rejection({ ...TODAY_RAW, providers: "twingate" }), "test.json: providers: must be an object");
  assert.throws(() => checkPlatformConfig({ ...loadConfig(), providers: { identity: "dev" } }), {
    message: 'platformConfig.providers.identity: must be "twingate" in the cloud profile (got "dev")',
  });
});

// ---------------------------------------------------------------------------------------------
// acme.json names nothing of this installation. Every row is applied
// with its own pattern and git grep flags, to the file and to the loaded configuration (derived
// keys filled in), except SHARED_ROWS (config/assumptions.ts): values every installation on these
// providers shares.

const ROWS = inventoryRows();
// Rows a configuration file may match besides SHARED_ROWS.
const CONFIG_ROWS: Record<string, string> = { B8: "storage.endpoint: Google's Cloud Storage API, the same for every installation on Google Cloud" };

test("acme.json and its loaded form contain none of the values config/example-values.json lists", () => {
  assert.equal(ROWS.length, 65, "every row of the inventory is read");
  assert.deepEqual(
    Object.keys(SHARED_ROWS).filter((id) => !ROWS.some((row) => row.id === id)),
    [],
  );
  const texts = { "acme.json": readFileSync(ACME, "utf8"), "loaded acme": JSON.stringify(loadConfig({ path: ACME }), null, 2) };
  const today = JSON.stringify(TODAY_RAW, null, 2);
  for (const row of ROWS) {
    if (row.id in SHARED_ROWS || row.id in CONFIG_ROWS) continue;
    for (const [what, text] of Object.entries(texts)) {
      assert.doesNotMatch(text, row.regex, `${what} matches row ${row.id} (git grep -l${row.flags} -e '${row.pattern}')`);
    }
  }
  // The test can fail: today's configuration matches the rows that name its values.
  for (const id of ["A1", "A2", "A13", "C1", "C2", "C5", "C9", "C13", "D2", "D3", "F1", "F2", "F7"]) {
    assert.match(today, ROWS.find((row) => row.id === id)!.regex, id);
  }
});

// A made-up installation must not name a host someone else can own: its tools would send requests, and
// perhaps a key, there. Every host name in acme.json is under a reserved name, or a provider's own.
const RESERVED = [".example", ".internal", ".invalid", ".test"];
const PROVIDER_HOSTS: Record<string, string> = {
  "docker.pkg.dev": "Google Artifact Registry's host, the same for every installation on Google Cloud",
  "docker.io": "Docker Hub, where the upstream Envoy image lives (tier1.proxyImage)",
  "svc.id.goog": "GKE's workload identity pool suffix, derived from the project",
  "googleapis.com": "Google's API hosts, in the derived workload identity provider",
};

test("every host name in acme.json is under a reserved name or is a provider's own", () => {
  const hosts: [string, string][] = [];
  const walk = (value: Json, path: string) => {
    if (typeof value === "string") {
      const url = /^https?:\/\/([^/:]+)/.exec(value);
      const image = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*)\/[^\s]*$/.exec(value);
      if (url) hosts.push([path, url[1]]);
      else if (image) hosts.push([path, image[1]]);
    } else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
  };
  const acme = loadConfig({ path: ACME });
  walk(acme, "");
  hosts.push(
    ["domain", acme.domain],
    ["twingate.tenantHost", acme.twingate!.tenantHost],
    ["manifests.ownerEmailDomain", acme.manifests.ownerEmailDomain],
    ["sqlite.workloadPool", acme.sqlite.workloadPool!],
  );
  assert.ok(hosts.length >= 8, "the hosts are found");
  const bad = hosts.filter(
    ([, host]) =>
      !RESERVED.some((r) => host.endsWith(r)) && !Object.keys(PROVIDER_HOSTS).some((p) => host === p || host.endsWith(`.${p}`) || host.endsWith(`-${p}`)),
  );
  assert.deepEqual(bad, []);
  assert.ok(
    hosts.some(([, host]) => host.endsWith("acme.example")),
    "the check sees acme's own hosts",
  );
  assert.deepEqual(
    hosts.filter(([key]) => ["domain", "twingate.tenantHost", "jwt.jwksUri"].includes(key)).map(([, host]) => host),
    ["acme.twingate.acme.example", "apps.acme.internal", "twingate.acme.example"],
  );
});

// Values acme.json shares with today's configuration on purpose. Every other string differs.
const SAME_ON_PURPOSE: Record<string, string> = {
  "gatewayParentRef.group": "Gateway API's group",
  "gatewayParentRef.kind": "Gateway API's kind",
  "gatewayParentRef.name": "the platform's own Gateway (platform/envoy/gateway.yaml)",
  "gatewayParentRef.namespace": "Envoy Gateway's namespace",
  "gatewayParentRef.sectionName": "the Gateway's listener",
  "jwt.cacheDuration": "a tuning value",
  "jwt.failedRefetchDuration": "a tuning value",
  "jwt.userHeader": "the header every app reads (the platform's contract)",
  "twingate.downstream.tlsMode": "the only value the shape allows",
  "twingate.upstream.tlsMode": "the only value the shape allows",
  "dnsForwarder.namespace": "a platform namespace (platform/egress)",
  "tier1.proxyImage": "the upstream Envoy image, pinned by digest",
  "manifests.branch": "GitHub's default branch",
  "github.deployBranch": "GitHub's default branch",
  "snapshots.driver": "GKE's snapshot driver",
  profile: "both are real installations",
  forwardedProto: "both serve https through the Twingate Gateway",
  "storage.endpoint": "Google's Cloud Storage API",
  "storage.credentials": "both use Google credentials",
  "providers.identity": "the cloud profile's default: both use Twingate",
  "providers.storage": "the default: both use Cloud Storage",
  "providers.secrets": "the cloud profile's default: both use Secret Manager",
  "providers.registry": "the cloud profile's default: both use Artifact Registry",
  registryAuth: "Artifact Registry's only sign-in, a gcloud token",
  "snapshots.backupLabel.value": "the default value of the backup label (its key follows annotationPrefix)",
};

test("every string value of acme differs from today's, except the ones shared on purpose", () => {
  const today = loadConfig();
  const acme = loadConfig({ path: ACME });
  const leaves = (value: Json, path = ""): [string, unknown][] =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value).flatMap(([name, sub]) => leaves(sub, at(path, name))) : [[path, value]];
  const todayLeaves = new Map(leaves(today));
  const same = leaves(acme)
    .filter(([key, value]) => typeof value === "string" && todayLeaves.get(key) === value)
    .map(([key]) => key);
  assert.deepEqual(same.sort(), Object.keys(SAME_ON_PURPOSE).sort());
});

// ---------------------------------------------------------------------------------------------
// Finding the file.

test("the file: an explicit path, else $OFFMENU_CONFIG, else generator/platform.json", () => {
  assert.equal(CONFIG_ENV, "OFFMENU_CONFIG");
  assert.equal(DEFAULT_CONFIG, join(ROOT, "generator/platform.json"));
  assert.equal(configPath({ path: "a.json", env: { OFFMENU_CONFIG: "b.json" } }), "a.json");
  assert.equal(configPath({ env: { OFFMENU_CONFIG: "b.json" } }), "b.json");
  assert.equal(configPath({ env: { OFFMENU_CONFIG: "" } }), DEFAULT_CONFIG);
  assert.equal(configPath({ env: {} }), DEFAULT_CONFIG);
  assert.equal(loadConfig({ env: { OFFMENU_CONFIG: ACME } }).gcp!.project, "acme-offmenu");
  assert.equal(loadConfig({ env: {} }).gcp!.project, "not-a-google-project");
});

test("an unreadable or malformed file is one line naming it", () => {
  assert.throws(() => loadConfig({ path: "/nonexistent/offmenu.json" }), {
    message: /^\/nonexistent\/offmenu\.json: cannot read the platform configuration \(ENOENT\)$/,
  });
  assert.throws(() => parseConfig("{", "broken.json"), { message: /^broken\.json: not valid JSON: [^\n]+$/ });
  assert.throws(() => parseConfig("[]", "list.json"), { message: /^list\.json: must be an object$/ });
});

test("expandHome replaces a leading ~ only", () => {
  assert.equal(expandHome("~/.config/acme-tools/kubeconfig", "/home/a"), "/home/a/.config/acme-tools/kubeconfig");
  assert.equal(expandHome("~", "/home/a"), "/home/a");
  assert.equal(expandHome("/srv/~/x", "/home/a"), "/srv/~/x");
  assert.equal(expandHome("~other/x", "/home/a"), "~other/x");
});

// ---------------------------------------------------------------------------------------------
// The loader travels: the export builders (infra/scripts/deploy-action-build.ts closure, also used
// by manifest-repo-build.ts) take it with the configuration it reads by default, and it runs there.

test("the loader and what it reads are node:-only and run from a copy at the same relative paths", () => {
  const files = closure(["config/load.ts"]);
  assert.deepEqual(files, ["config/load.ts", "generator/platform.json", "generator/records.ts"]);
  for (const file of files.filter((f) => f.endsWith(".ts"))) {
    for (const [, specifier] of readFileSync(join(ROOT, file), "utf8").matchAll(/\bfrom\s+["']([^"'.][^"']*)["']/g)) {
      assert.match(specifier, /^node:/, `${file} imports ${specifier}`);
    }
  }
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "offmenu-config-")));
  try {
    for (const file of [...files, "examples/config/acme.json"]) {
      mkdirSync(dirname(join(tree, file)), { recursive: true });
      copyFileSync(join(ROOT, file), join(tree, file));
    }
    const run = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(process.execPath, [join(tree, "config/load.ts"), ...args], { cwd: tree, encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
    const plain = run([]);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(plain.stdout, `${join(tree, "generator/platform.json")}: ok\n`);
    const fromEnv = run([], { OFFMENU_CONFIG: "examples/config/acme.json" });
    assert.equal(fromEnv.stdout, "examples/config/acme.json: ok\n");
    const bad = run(["generator/records.ts"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^generator\/records\.ts: not valid JSON: [^\n]+\n$/);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
