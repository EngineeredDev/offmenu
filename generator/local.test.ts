// Run: mise exec -- npx vitest run generator/local.test.ts
// The local profile, and the rule that the stand-in identity gateway can never run outside it: the shape
// check's rules for each profile, in both directions; generate() and checkInvariants refuse the
// stand-in in a cloud configuration; the local output has no Twingate object and no Google identity.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig, parseConfig } from "../config/load.ts";
import { formatSummary } from "./cli.ts";
import { checkInvariants, fetchArgs, generate, litestreamEnv, LOCAL_STORAGE, storageEgressPolicy, storageEmulatorHost, usesStorage } from "./generate.ts";
import type { InvariantEntry } from "./generate.ts";
import { LOCAL, LOCAL_PINNED, platformConfigProblems } from "./records.ts";
import { asUpWrites, generateLocal, LOCAL_TEMPLATE, localErrors, manifests, releases } from "./testdata/local/outputs.ts";

// any: edited copies of parsed JSON and output objects, reached into by key path.
type Json = any;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY_RAW: Json = JSON.parse(readFileSync(here("./platform.json"), "utf8"));
const ACME_RAW: Json = JSON.parse(readFileSync(here("../examples/config/acme.json"), "utf8"));
const LOCAL_RAW: Json = JSON.parse(readFileSync(here("../examples/config/local.json"), "utf8"));
const TODAY = loadConfig({ path: here("./platform.json") });

/** The Litestream containers' whole environment in the local profile. */
// The local profile is on its in-cluster S3 server; Litestream sends the fixed placeholder pair.
const LOCAL_S3_ENV = [
  { name: "AWS_ACCESS_KEY_ID", value: "offmenu-local-unsigned" },
  { name: "AWS_SECRET_ACCESS_KEY", value: "offmenu-local-unsigned" },
];
const LOCAL_FETCH_ARGS = ["offmenu-static-offmenu-local", "site", "http://storage.offmenu-storage.svc.cluster.local:4443", "s3"];

const withValue = (config: Json, key: string, value: unknown): Json => {
  const copy = structuredClone(config);
  const names = key.split(".");
  const last = names.pop()!;
  const holder = names.reduce((v, name) => v[name], copy);
  if (value === undefined) delete holder[last];
  else holder[last] = value;
  return copy;
};
const lines = (config: Json): string[] => {
  try {
    parseConfig(JSON.stringify(config), "test.json");
  } catch (error) {
    return error.message.split("\n");
  }
  return [];
};

// ---------------------------------------------------------------------------------------------
// The configuration.

test("the local template loads, holds every pinned value, and names the stand-in and the emulator", () => {
  const local = loadConfig({ path: here("../examples/config/local.json") });
  assert.equal(local.profile, "local");
  for (const [key, value] of Object.entries(LOCAL_PINNED)) {
    assert.deepEqual(
      key.split(".").reduce<Json>((v, name) => v[name], local),
      value,
      key,
    );
  }
  assert.equal(local.domain, "offmenu.localhost");
  assert.equal(local.registry, "registry.offmenu.localhost/offmenu");
  assert.deepEqual(local.local, { port: 80, registryPort: 5001 });
  assert.equal(local.manifests.bucket, "offmenu-manifests-offmenu-local");
  // The emulator the apps' egress policy names is the one storage.endpoint names.
  const endpoint = new URL(LOCAL.storageEndpoint);
  assert.equal(endpoint.hostname, `storage.${LOCAL_STORAGE.namespace}.svc.cluster.local`);
  assert.equal(endpoint.port, "4443");
  assert.equal(new URL(LOCAL.jwksUri).hostname, "standin.offmenu-identity.svc.cluster.local");
  // Both cloud configurations state the cloud profile and today's values for the new keys.
  for (const raw of [TODAY_RAW, ACME_RAW]) {
    assert.equal(raw.profile, "cloud");
    assert.equal(raw.forwardedProto, "https");
    assert.deepEqual(raw.storage, { endpoint: "https://storage.googleapis.com", credentials: "google" });
    assert.equal(raw.cluster.apiServerPort, 443);
    assert.equal(raw.local, undefined);
  }
});

test("the profile is required and is cloud or local; the new keys have their shapes", () => {
  assert.deepEqual(lines(withValue(ACME_RAW, "profile", undefined)), ["test.json: profile: is required"]);
  assert.match(lines(withValue(ACME_RAW, "profile", "laptop"))[0], /^test\.json: profile: must match /);
  assert.match(lines(withValue(ACME_RAW, "forwardedProto", "ftp"))[0], /^test\.json: forwardedProto: must match /);
  assert.match(lines(withValue(ACME_RAW, "storage.credentials", "key"))[0], /^test\.json: storage\.credentials: must match /);
  assert.match(lines(withValue(ACME_RAW, "storage.endpoint", "https://storage.example/path"))[0], /^test\.json: storage\.endpoint: must match /);
  assert.equal(lines(withValue(ACME_RAW, "cluster.apiServerPort", 0))[0], "test.json: cluster.apiServerPort: must be a port");
  assert.equal(lines(withValue(LOCAL_RAW, "local.port", 70000))[0], "test.json: local.port: must be a port");
  assert.deepEqual(lines(withValue(LOCAL_RAW, "local.registryPort", undefined)), ["test.json: local.registryPort: is required"]);
  assert.deepEqual(lines(withValue(LOCAL_RAW, "local.extra", 1)), ["test.json: local.extra: is not an allowed field"]);
  // Any key set URI other than https:// and the stand-in's exact one is refused by the shape.
  assert.match(lines(withValue(LOCAL_RAW, "jwt.jwksUri", "http://standin.offmenu-identity.svc.cluster.local/other.json"))[0], /jwt\.jwksUri: must match /);
});

// One case per line of the cloud profile's rules (records.ts cloudProblems): the bad value gives
// exactly that line, and the acme configuration, which holds the good value, passes.
const PUBLIC_NAME = (host: string) =>
  `jwt.jwksUri: must be https:// on a public DNS name in the cloud profile, not a host inside a cluster, on this machine, on a private network or an IP address (got ${host})`;
const CLOUD_CASES: [string, unknown, string][] = [
  ["jwt.issuer", LOCAL.issuer, 'jwt.issuer: must not be "offmenu-local" in the cloud profile: it is the local stand-in\'s issuer'],
  ["jwt.jwksUri", LOCAL.jwksUri, "jwt.jwksUri: must be https:// in the cloud profile"],
  ["jwt.jwksUri", "https://keys.acme.example:8443/jwks", "jwt.jwksUri: must use port 443 in the cloud profile (got 8443)"],
  ...[
    "standin.offmenu-identity.svc.cluster.local",
    "standin.offmenu-identity.svc",
    "standin.offmenu-identity",
    "standin.offmenu-identity.svc.cluster.local.",
    "standin.offmenu-identity.svc.",
    "standin",
    "keys.offmenu.localhost",
    "localhost.",
    "127.0.0.1.",
    "127.1",
    "10.96.20",
    "10.96.0.20",
    "010.096.000.020",
    "0x7f.1",
    "kubernetes.default",
    "x.svc.cluster.internal",
    "metadata.google.internal",
    "keys.home.arpa",
    "keys.corp",
    "keys.invalid",
  ].map((host): [string, unknown, string] => ["jwt.jwksUri", `https://${host}/jwks.json`, PUBLIC_NAME(host)]),
  ["domain", "offmenu.localhost", "domain: must not end in .localhost in the cloud profile"],
  ["registry", "registry.offmenu.localhost/offmenu", "registry: must not be a host under .localhost in the cloud profile"],
  ["storage.credentials", "none", 'storage.credentials: must be "google" in the cloud profile ("none" is the local emulator\'s)'],
  ["storage.endpoint", "https://storage.localhost", 'storage.endpoint: must be "https://storage.googleapis.com" in the cloud profile'],
  [
    "storage.endpoint",
    "https://storage.offmenu-storage.svc.cluster.local:4443",
    'storage.endpoint: must be "https://storage.googleapis.com" in the cloud profile',
  ],
  ["forwardedProto", "http", 'forwardedProto: must be "https" in the cloud profile (the Twingate Gateway serves the browser over TLS)'],
  ["local", { port: 80, registryPort: 5001 }, "local: only the local profile has this group"],
];

/** Key sets the cloud rule cannot refuse by syntax: a public wildcard DNS service answers any address. */
const KNOWN_LIMITS = ["https://10.96.0.20.nip.io/jwks.json", "https://127.0.0.1.sslip.io/jwks.json"];

test("cloud profile: each rule refuses the stand-in, the emulator or the laptop with one line naming the key, and passes a real value", () => {
  assert.deepEqual(lines(ACME_RAW), []);
  assert.deepEqual(lines(TODAY_RAW), []);
  for (const [key, value, line] of CLOUD_CASES) {
    // registry and the images in it change together, so the registry case changes only the rule's line.
    const config = key === "registry" ? withRegistry(ACME_RAW, value as string) : withValue(ACME_RAW, key, value);
    assert.deepEqual(lines(config), [`test.json: ${line}`], `${key} = ${JSON.stringify(value)}`);
  }
  // The other direction, beside acme's own values: another public https key set passes, on port 443 too.
  assert.deepEqual(lines(withValue(ACME_RAW, "jwt.jwksUri", "https://keys.acme.example:443/jwks")), []);
  assert.deepEqual(lines(withValue(ACME_RAW, "jwt.jwksUri", "https://keys.example.com./jwks")), []);
  for (const uri of KNOWN_LIMITS) assert.deepEqual(lines(withValue(ACME_RAW, "jwt.jwksUri", uri)), [], `known limit: ${uri}`);
  assert.deepEqual(lines(withValue(ACME_RAW, "jwt.issuer", "offmenu-local-2")), []);
});

const withRegistry = (config: Json, registry: string): Json => {
  const copy = structuredClone(config);
  const old = copy.registry;
  for (const key of ["staticBaseImage"]) copy[key] = copy[key].replace(old, registry);
  copy.static.image = copy.static.image.replace(old, registry);
  copy.sqlite.litestreamImage = copy.sqlite.litestreamImage.replace(old, registry);
  copy.registry = registry;
  return copy;
};

test("local profile: every pinned value, the .localhost suffixes and the local group are required, one line each; the template passes", () => {
  assert.deepEqual(lines(LOCAL_RAW), []);
  const other = (value: unknown): unknown =>
    typeof value === "boolean"
      ? !value
      : typeof value === "number"
        ? value + 1
        : typeof value === "string"
          ? value.startsWith("http://")
            ? value.replace(/^http:\/\/[^/]+/, "https://storage.acme.example")
            : /[a-z0-9]$/.test(value)
              ? value.replace(/[a-z0-9]$/, (c) => (c === "z" ? "y" : c === "9" ? "8" : String.fromCharCode(c.charCodeAt(0) + 1)))
              : `x${value}`
          : Object.fromEntries(Object.entries(value as object).map(([k, x], i) => [k, i === 0 ? other(x) : x]));
  for (const [key, value] of Object.entries(LOCAL_PINNED)) {
    const changed = ({ "storage.credentials": "google", forwardedProto: "https" } as Record<string, unknown>)[key] ?? other(value);
    const found = lines(withValue(LOCAL_RAW, key, changed));
    assert.ok(
      found.includes(`test.json: ${key}: must be ${JSON.stringify(value)} in the local profile`),
      `${key} = ${JSON.stringify(changed)}:\n${found.join("\n")}`,
    );
  }
  // A local configuration cannot name the live tenant, project, cluster, context or state folder.
  const live: [string, unknown][] = [
    ["jwt.issuer", TODAY.jwt.issuer],
    ["jwt.jwksUri", TODAY.jwt.jwksUri],
    ["storage.endpoint", "https://storage.googleapis.com"],
    ["storage.credentials", "google"],
    ["cluster.context", TODAY.cluster.context],
    ["cluster.name", TODAY.cluster.name],
    ["cluster.stateDir", TODAY.cluster.stateDir],
    ["operatorMode", true],
  ];
  for (const [key, value] of live)
    assert.ok(
      lines(withValue(LOCAL_RAW, key, value)).some((l) => l.startsWith(`test.json: ${key}: must be `)),
      key,
    );
  // The local profile has no gcp or twingate group, so the live project and tenant are refused whole.
  assert.deepEqual(lines({ ...LOCAL_RAW, gcp: TODAY.gcp }), ["test.json: gcp: no chosen provider reads this group"]);
  assert.deepEqual(lines({ ...LOCAL_RAW, twingate: TODAY.twingate }), ["test.json: twingate: no chosen provider reads this group"]);
  assert.ok(lines(withValue(LOCAL_RAW, "domain", "apps.acme.internal")).includes("test.json: domain: must end in .localhost in the local profile"));
  assert.ok(
    lines(withRegistry(LOCAL_RAW, TODAY.registry)).includes("test.json: registry: must be a host under .localhost in the local profile"),
    lines(withRegistry(LOCAL_RAW, TODAY.registry)).join("\n"),
  );
  assert.deepEqual(lines(withValue(LOCAL_RAW, "local", undefined)), ["test.json: local: is required in the local profile"]);
  // Values `offmenu up` fills in are free.
  assert.deepEqual(lines(withValue(withValue(LOCAL_RAW, "cluster.nodeRange", "172.18.0.0/16"), "cluster.apiServer", "172.18.0.2")), []);
});

// ---------------------------------------------------------------------------------------------
// The generator.

test("generate() throws for a cloud configuration whose issuer or key set was forced to the stand-in's", () => {
  for (const [key, value] of [
    ["jwt.issuer", LOCAL.issuer],
    ["jwt.jwksUri", LOCAL.jwksUri],
  ] as const) {
    const forced = withValue(TODAY, key, value);
    assert.throws(
      () => generate(manifestsFor(TODAY), forced, releases(TODAY)),
      { message: new RegExp(`^platformConfig\\.${key.replace(".", "\\.")}: must`) },
      key,
    );
  }
});

/** The local test manifests with owners in today's email domain, so today's configuration takes them. */
const manifestsFor = (config: Json) =>
  JSON.parse(JSON.stringify(manifests).replaceAll(`@${LOCAL_TEMPLATE.manifests.ownerEmailDomain}`, `@${config.manifests.ownerEmailDomain}`));

test("checkInvariants throws for a cloud output that trusts the stand-in, even when the configuration itself was forced past the shape check", () => {
  const output = generate(manifestsFor(TODAY), TODAY, releases(TODAY));
  const entries = (config: Json): InvariantEntry[] =>
    [...output.files].map(([path, text]) => {
      const object = JSON.parse(text);
      if (object.kind === "SecurityPolicy") {
        object.spec.jwt.providers[0].issuer = config.jwt.issuer;
        object.spec.jwt.providers[0].remoteJWKS.uri = config.jwt.jwksUri;
      }
      return { dir: path.split("/")[0], object };
    });
  const apps = new Set(manifests.map((m) => m.name));
  checkInvariants(entries(TODAY), TODAY, apps);
  for (const [key, value] of [
    ["jwt.issuer", LOCAL.issuer],
    ["jwt.jwksUri", LOCAL.jwksUri],
    ["jwt.jwksUri", "https://standin.offmenu-identity.svc.cluster.local/jwks.json"],
  ] as const) {
    const forced = withValue(TODAY, key, value);
    assert.throws(
      () => checkInvariants(entries(forced), forced, apps),
      /invariant: .*SecurityPolicy.*the cloud profile never trusts the local stand-in/,
      `${key} ${value}`,
    );
  }
});

test("local profile: no Twingate kind, no gcp volume, no credential annotation, no GOOGLE_* variable; routes say http; the policy is the stand-in's", () => {
  assert.deepEqual(localErrors, []);
  assert.deepEqual(manifests.map((m) => m.name).sort(), ["hello", "nightly", "notes", "portal", "site"]);
  for (const config of [LOCAL_TEMPLATE, asUpWrites()]) {
    const { files, summary } = generateLocal(config);
    const objects = [...files.values()].map((text) => JSON.parse(text));
    assert.deepEqual(
      objects.filter((o) => o.apiVersion.startsWith("twingate.com/")),
      [],
    );
    assert.deepEqual(summary.wildcardGroups, []);
    const notes = summary.apps.flatMap((app) => app.notes).join("\n");
    assert.ok(/^sqlite: /m.test(notes) && /^static: /m.test(notes), "the summary has the sqlite and static notes");
    assert.ok(
      !/terraform|grant/i.test(`${notes}\n${formatSummary(generateLocal(config))}`),
      `the summary tells a laptop user nothing of Terraform or grants:\n${notes}`,
    );
    assert.ok(![...files.keys()].some((path) => path.startsWith("platform/")));
    const text = [...files.values()].join("\n");
    for (const absent of ["projected", "gcp-credentials", "GOOGLE_", "/var/run/offmenu/gcp", "sts.googleapis.com", "twingate.com/v1beta"]) {
      assert.ok(!text.includes(absent), absent);
    }
    for (const route of objects.filter((o) => o.kind === "HTTPRoute")) {
      assert.deepEqual(route.spec.rules[0].filters[0].requestHeaderModifier.set, [{ name: "X-Forwarded-Proto", value: "http" }]);
      assert.deepEqual(route.spec.hostnames, [`${route.metadata.name}.offmenu.localhost`]);
    }
    for (const policy of objects.filter((o) => o.kind === "SecurityPolicy")) {
      assert.equal(policy.spec.jwt.providers[0].issuer, LOCAL.issuer);
      assert.equal(policy.spec.jwt.providers[0].remoteJWKS.uri, LOCAL.jwksUri);
    }
  }
  // As up writes it: every app has its Deployment, each pod still runs as its own ServiceAccount.
  const { files } = generateLocal();
  const deployment = (app: string) => JSON.parse(files.get(`${app}/deployment-${app}.yaml`)!).spec.template.spec;
  assert.equal(deployment("site").serviceAccountName, "fetcher");
  assert.equal(deployment("notes").serviceAccountName, "litestream");
  assert.equal(deployment("portal").serviceAccountName, "platform-reader");
  assert.equal(deployment("hello").serviceAccountName, undefined);
  assert.deepEqual(
    deployment("notes").initContainers.map((c: Json) => [c.name, c.env ?? null, c.volumeMounts.map((m: Json) => m.name)]),
    [
      ["backup-check", LOCAL_S3_ENV, ["data", "litestream-tmp"]],
      ["restore", LOCAL_S3_ENV, ["data", "litestream-tmp"]],
      ["litestream", LOCAL_S3_ENV, ["data", "litestream-tmp"]],
    ],
  );
  const fetch = deployment("site").initContainers[0];
  assert.deepEqual([fetch.name, fetch.args, fetch.volumeMounts.map((m: Json) => m.name)], ["fetch", LOCAL_FETCH_ARGS, ["site", "fetch-tmp"]]);
  assert.deepEqual(
    deployment("portal").containers[0].volumeMounts.map((m: Json) => m.name),
    ["tmp"],
  );
});

test("local profile: allow-storage-egress exactly in the namespaces whose pod reaches storage, and in no cloud output", () => {
  const { files } = generateLocal();
  const withPolicy = [...files.keys()].filter((p) => p.endsWith(`/networkpolicy-${LOCAL_STORAGE.policy}.yaml`)).map((p) => p.split("/")[0]);
  assert.deepEqual(
    withPolicy,
    manifests
      .filter(usesStorage)
      .map((m) => m.name)
      .sort(),
  );
  assert.deepEqual(withPolicy, ["notes", "portal", "site"]);
  assert.deepEqual(JSON.parse(files.get(`notes/networkpolicy-${LOCAL_STORAGE.policy}.yaml`)!).spec, {
    podSelector: {},
    policyTypes: ["Egress"],
    egress: [
      {
        to: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "offmenu-storage" } },
            podSelector: { matchLabels: { "app.kubernetes.io/name": "storage" } },
          },
        ],
        ports: [{ protocol: "TCP", port: 4443 }],
      },
    ],
  });
  const cloud = generate(manifestsFor(TODAY), TODAY, releases(TODAY));
  assert.ok(![...cloud.files.keys()].some((p) => p.includes(LOCAL_STORAGE.policy)));
});

test("local profile: tier 1 is refused with one line", () => {
  const tier1 = { ...manifests.find((m) => m.name === "hello")!, tier: 1 };
  // The local default is kubernetes; with providers.secrets none the refusal is its own line.
  const none = { ...asUpWrites(), providers: { ...asUpWrites().providers, secrets: "none" as const } };
  assert.throws(() => generate([tier1], none, {}), { message: "hello: tier 1 needs Secret Manager; the local profile has none" });
});

test("checkInvariants in the local profile refuses a Twingate object, a Google identity, and a storage policy that is not the platform's or not exactly where storage is used; the cloud profile refuses the storage policy", () => {
  const config = asUpWrites();
  const { files } = generateLocal(config);
  const apps = new Set(manifests.map((m) => m.name));
  const storage = new Set(manifests.filter(usesStorage).map((m) => m.name));
  const entries = (): InvariantEntry[] => [...files].map(([path, text]) => ({ dir: path.split("/")[0], object: JSON.parse(text) }));
  checkInvariants(entries(), config, apps, storage);
  const tamper = (path: string, change: (o: Json) => void, message: RegExp, cfg: Json = config) => {
    const list = entries();
    const entry = list.find((e) => `${e.dir}/${e.object.kind.toLowerCase()}-${e.object.metadata.name}.yaml` === path)!;
    change(entry.object);
    assert.throws(() => checkInvariants(list, cfg, apps, storage), message, path);
  };
  const extra = (object: Json, dir: string, message: RegExp) => {
    const list = [...entries(), { dir, object }];
    assert.throws(() => checkInvariants(list, config, apps, storage), message);
  };
  // allow-storage-egress exactly for the apps whose pod reaches storage: not for hello, never missing for notes.
  extra(storageEgressPolicy("hello", config), "hello", /allow-storage-egress only for an app whose pod reaches storage/);
  assert.throws(
    () =>
      checkInvariants(
        entries().filter((e) => !(e.dir === "notes" && e.object.metadata.name === LOCAL_STORAGE.policy)),
        config,
        apps,
        storage,
      ),
    /notes\/Namespace.*an app whose pod reaches storage \(usesStorage\) has allow-storage-egress/,
  );
  extra(
    {
      apiVersion: "twingate.com/v1beta",
      kind: "TwingateResourceAccess",
      metadata: { name: "wildcard-group-x", namespace: "offmenu-no-twingate" },
      spec: { resourceRef: { name: "none", namespace: "offmenu-no-twingate" }, principalExternalRef: { type: "group", name: "x" } },
    },
    "platform",
    /the local profile has no Twingate objects/,
  );
  tamper("notes/deployment-notes.yaml", (o) => o.spec.template.spec.volumes.push({ name: "gcp", projected: { sources: [] } }), /no projected volume/);
  tamper(
    "notes/deployment-notes.yaml",
    (o) => (o.spec.template.metadata.annotations = { [`${config.annotationPrefix}gcp-credentials`]: "{}" }),
    /no pod annotation/,
  );
  tamper(
    "notes/deployment-notes.yaml",
    (o) => (o.spec.template.spec.initContainers[2].env = [{ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/x" }]),
    /no GOOGLE_\* variable/,
  );
  tamper("site/deployment-site.yaml", (o) => o.spec.template.spec.initContainers[0].volumeMounts.push({ name: "gcp", mountPath: "/x" }), /no gcp mount/);
  tamper("notes/networkpolicy-allow-storage-egress.yaml", (o) => (o.spec.egress[0].ports[0].port = 443), /allow-storage-egress is exactly the platform's/);
  tamper("notes/networkpolicy-allow-storage-egress.yaml", (o) => (o.spec.egress[0].to[0].podSelector = {}), /allow-storage-egress is exactly the platform's/);
  // With kubernetes (the local default) a laptop may hold tier 1 apps; with none it holds none.
  const noSecrets = { ...config, providers: { ...config.providers, secrets: "none" as const } };
  tamper("notes/namespace-notes.yaml", (o) => (o.metadata.labels[`${config.annotationPrefix}tier`] = "1"), /the local profile has no tier 1 apps/, noSecrets);
  tamper(
    "notes/httproute-notes.yaml",
    (o) => (o.spec.rules[0].filters[0].requestHeaderModifier.set[0].value = "https"),
    /sets X-Forwarded-Proto: http and removes/,
  );
  // A cloud output never holds the storage policy.
  const cloud = generate(manifestsFor(TODAY), TODAY, releases(TODAY));
  const list: InvariantEntry[] = [...cloud.files].map(([path, text]) => ({ dir: path.split("/")[0], object: JSON.parse(text) }));
  list.push({ dir: "notes", object: storageEgressPolicy("notes", config) });
  assert.throws(() => checkInvariants(list, TODAY, apps), /allow-storage-egress only in the local profile/);
});

test("platformConfigProblems: the cloud rules run on the complete form too (generate()'s check)", () => {
  assert.deepEqual(platformConfigProblems(withValue(TODAY, "jwt.issuer", LOCAL.issuer), "complete", "platformConfig"), [
    'platformConfig.jwt.issuer: must not be "offmenu-local" in the cloud profile: it is the local stand-in\'s issuer',
  ]);
  assert.deepEqual(platformConfigProblems(asUpWrites(), "complete"), []);
});

// ---------------------------------------------------------------------------------------------
// The storage endpoint and the no-credentials mode in the generated pods.

test("litestreamEnv, fetchArgs: the local S3 server's placeholder pair and endpoint in the local profile; no emulator host in the cloud", () => {
  assert.equal(storageEmulatorHost(TODAY), null);
  assert.deepEqual(litestreamEnv(LOCAL_TEMPLATE), LOCAL_S3_ENV);
  assert.deepEqual(litestreamEnv(TODAY), [{ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/var/run/offmenu/gcp/credentials.json" }]);
  assert.deepEqual(fetchArgs("site", LOCAL_TEMPLATE), LOCAL_FETCH_ARGS);
  assert.deepEqual(fetchArgs("site", TODAY), ["offmenu-static-not-a-google-project", "site"]);
});

test("the cloud profile's Litestream and fetch containers are as before: the credential file variable, two arguments, no emulator", () => {
  const { files } = generate(manifestsFor(TODAY), TODAY, releases(TODAY));
  const text = [...files.values()].join("\n");
  assert.ok(!text.includes("STORAGE_EMULATOR_HOST"));
  const pods = [...files].filter(([path]) => path.includes("/deployment-")).map(([, t]) => JSON.parse(t).spec.template.spec);
  const litestream = pods.flatMap((p: Json) => p.initContainers ?? []).filter((c: Json) => ["backup-check", "restore", "litestream"].includes(c.name));
  const fetches = pods.flatMap((p: Json) => p.initContainers ?? []).filter((c: Json) => c.name === "fetch");
  assert.ok(litestream.length >= 3 && fetches.length >= 1, "the live manifests have a sqlite app and a static app");
  for (const c of litestream) assert.deepEqual(c.env, [{ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/var/run/offmenu/gcp/credentials.json" }]);
  for (const c of fetches) assert.equal(c.args.length, 2);
});

test("checkInvariants: the Litestream environment and the fetch arguments are exactly the platform's, in both profiles", () => {
  const check = (config: Json, files: Map<string, string>, apps: Set<string>, storage: Set<string>, change: (e: InvariantEntry[]) => void, message: RegExp) => {
    const list: InvariantEntry[] = [...files].map(([path, text]) => ({ dir: path.split("/")[0], object: JSON.parse(text) }));
    checkInvariants(list, config, apps, storage);
    change(list);
    assert.throws(() => checkInvariants(list, config, apps, storage), message);
  };
  const init = (list: InvariantEntry[], app: string, name: string): Json =>
    (list.find((e) => e.dir === app && e.object.kind === "Deployment")!.object as Json).spec.template.spec.initContainers.find((c: Json) => c.name === name);
  // Local.
  const config = asUpWrites();
  const local = generateLocal(config).files;
  const apps = new Set(manifests.map((m) => m.name));
  const storage = new Set(manifests.filter(usesStorage).map((m) => m.name));
  for (const name of ["backup-check", "restore", "litestream"]) {
    check(config, local, apps, storage, (l) => (init(l, "notes", name).env = []), /Litestream container's environment is exactly .*AWS_ACCESS_KEY_ID/);
    check(config, local, apps, storage, (l) => init(l, "notes", name).env.push({ name: "X", value: "1" }), /Litestream container's environment is exactly/);
    check(
      config,
      local,
      apps,
      storage,
      (l) => (init(l, "notes", name).env[0].value = "storage.googleapis.com"),
      /Litestream container's environment is exactly/,
    );
  }
  check(
    config,
    local,
    apps,
    storage,
    (l) => init(l, "site", "fetch").args.pop(),
    /fetch sidecar's arguments are exactly .*"http:\/\/storage\.offmenu-storage\.svc\.cluster\.local:4443","s3"/,
  );
  check(config, local, apps, storage, (l) => (init(l, "site", "fetch").args[2] = "https://storage.googleapis.com"), /fetch sidecar's arguments are exactly/);
  check(config, local, apps, storage, (l) => init(l, "site", "fetch").args.push("extra"), /fetch sidecar's arguments are exactly/);
  check(config, local, apps, storage, (l) => (init(l, "site", "fetch").args[1] = "other"), /fetch sidecar's arguments are exactly/);
  check(config, local, apps, storage, (l) => (init(l, "site", "fetch").env = [{ name: "X", value: "1" }]), /with no environment/);
  // Cloud.
  const cloud = generate(manifestsFor(TODAY), TODAY, releases(TODAY)).files;
  const cloudNames: string[] = manifestsFor(TODAY).map((m: Json) => m.name);
  const cloudApps = new Set(cloudNames);
  const sqliteApp = cloudNames.find((n) =>
    JSON.parse(cloud.get(`${n}/deployment-${n}.yaml`) ?? "{}").spec?.template?.spec?.initContainers?.some((c: Json) => c.name === "litestream"),
  )!;
  const staticApp = cloudNames.find((n) =>
    JSON.parse(cloud.get(`${n}/deployment-${n}.yaml`) ?? "{}").spec?.template?.spec?.initContainers?.some((c: Json) => c.name === "fetch"),
  )!;
  assert.ok(sqliteApp && staticApp);
  check(
    TODAY,
    cloud,
    cloudApps,
    new Set(),
    (l) => (init(l, sqliteApp, "litestream").env = [{ name: "STORAGE_EMULATOR_HOST", value: "x:1" }]),
    /Litestream container's environment is exactly .*GOOGLE_APPLICATION_CREDENTIALS/,
  );
  check(TODAY, cloud, cloudApps, new Set(), (l) => (init(l, sqliteApp, "restore").env = []), /Litestream container's environment is exactly/);
  check(
    TODAY,
    cloud,
    cloudApps,
    new Set(),
    (l) => init(l, staticApp, "fetch").args.push("http://storage.offmenu-storage.svc.cluster.local:4443"),
    /fetch sidecar's arguments are exactly/,
  );
});
