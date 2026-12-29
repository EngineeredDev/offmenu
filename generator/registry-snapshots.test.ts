// The configuration keys of the registry and the
// snapshots. registryAuth by provider and profile, the registry's optional port, snapshots.classParameters (and how
// the class templates render it), snapshots.backupLabel (a key under annotationPrefix, read by the generator, the
// maintenance commands, the backup job and both admission rules). Each defaults to today's value.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig, parseConfig } from "../config/load.ts";
import { normalize } from "../manifest/validate.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { maintenanceKeys } from "../platform/services/maintenance.ts";
import { render, snapshotParametersYaml } from "../platform/render.ts";
import { generate } from "./generate.ts";
import { platformConfigProblems } from "./records.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
type Json = Record<string, any>;
const TODAY_RAW: Json = JSON.parse(readFileSync(here("./platform.json"), "utf8"));
const LOCAL_RAW: Json = JSON.parse(readFileSync(here("../examples/config/local.json"), "utf8"));
const lines = (raw: Json) => platformConfigProblems(raw, "file");
/** today's file on another registry: the three images it names move with it. */
const onRegistry = (raw: Json, registry: string): Json => {
  const move = (image: string) => image.replace(raw.registry, registry);
  return {
    ...raw,
    registry,
    staticBaseImage: move(raw.staticBaseImage),
    static: { ...raw.static, image: move(raw.static.image) },
    sqlite: { ...raw.sqlite, litestreamImage: move(raw.sqlite.litestreamImage) },
  };
};

test("registryAuth: defaulted by provider and profile; each other pairing is one line naming the key", () => {
  assert.equal(loadConfig().registryAuth, "gcloud");
  assert.equal(loadConfig({ path: here("../examples/config/local.json") }).registryAuth, "none");
  const oci = { ...onRegistry(TODAY_RAW, "registry.example.com/team"), providers: { registry: "oci" } };
  assert.deepEqual(lines(oci), []);
  assert.equal(parseConfig(JSON.stringify(oci), "t.json").registryAuth, "docker");
  const cases: [Json, string, string][] = [
    [
      TODAY_RAW,
      "docker",
      'registryAuth: must be "gcloud" with providers.registry "artifact-registry" in the cloud profile (got "docker"): Artifact Registry takes a Google token',
    ],
    [
      TODAY_RAW,
      "none",
      'registryAuth: must be "gcloud" with providers.registry "artifact-registry" in the cloud profile (got "none"): only the local registry container takes no sign-in',
    ],
    [
      oci,
      "gcloud",
      'registryAuth: must be "docker" with providers.registry "oci" in the cloud profile (got "gcloud"): gcloud signs in to Artifact Registry only',
    ],
    [
      oci,
      "none",
      'registryAuth: must be "docker" with providers.registry "oci" in the cloud profile (got "none"): only the local registry container takes no sign-in',
    ],
    [
      LOCAL_RAW,
      "docker",
      'registryAuth: must be "none" with providers.registry "oci" in the local profile (got "docker"): the local registry container takes no sign-in',
    ],
    [
      LOCAL_RAW,
      "gcloud",
      'registryAuth: must be "none" with providers.registry "oci" in the local profile (got "gcloud"): gcloud signs in to Artifact Registry only',
    ],
  ];
  for (const [raw, registryAuth, line] of cases)
    assert.deepEqual(lines({ ...raw, registryAuth }), [line], `${raw.profile} ${raw.providers?.registry} ${registryAuth}`);
  assert.deepEqual(lines({ ...TODAY_RAW, registryAuth: "token" }), ['registryAuth: must match /^(gcloud|docker|none)$/ (got "token")']);
  // A refused provider is its own line; the sign-in is not judged beside it.
  assert.deepEqual(lines({ ...LOCAL_RAW, providers: { registry: "artifact-registry" } }), [
    'providers.registry: must be "oci" in the local profile (got "artifact-registry")',
  ]);
});

test("the registry may name a port (1 to 65535); the cloud profile still refuses a .localhost host and the local profile requires one, port or not", () => {
  const oci = (registry: string) => ({ ...onRegistry(TODAY_RAW, registry), providers: { registry: "oci" } });
  assert.deepEqual(lines(oci("registry.example.com:5000/team")), []);
  assert.deepEqual(lines(oci("registry.example.com:65535/team/sub")), []);
  for (const port of ["0", "65536", "99999", "05000"])
    assert.deepEqual(
      lines(oci(`registry.example.com:${port}/team`)),
      [`registry: the port must be a number from 1 to 65535 without leading zeros (got ${port})`],
      port,
    );
  assert.ok(lines(oci("registry.example.com:/team")).some((l) => l.startsWith("registry: must match")));
  assert.deepEqual(lines(oci("registry.offmenu.localhost:5000/team")), ["registry: must not be a host under .localhost in the cloud profile"]);
  assert.deepEqual(lines(onRegistry(LOCAL_RAW, "registry.offmenu.localhost:5001/offmenu")), []);
  assert.deepEqual(lines(onRegistry(LOCAL_RAW, "registry.example.com:5001/offmenu")), ["registry: must be a host under .localhost in the local profile"]);
});

test("snapshots.classParameters: GKE's region and labels for GKE's driver, none for another driver (the local profile too); at most 16 label-safe keys", () => {
  assert.deepEqual(loadConfig().snapshots.classParameters, { "storage-locations": "us-central1", labels: "deployment=offmenu,keep=true,owner=platform-owner" });
  assert.deepEqual(loadConfig({ path: here("../examples/config/local.json") }).snapshots.classParameters, {});
  const other = { ...TODAY_RAW, snapshots: { ...TODAY_RAW.snapshots, driver: "ebs.csi.aws.com" } };
  assert.deepEqual(parseConfig(JSON.stringify(other), "t.json").snapshots.classParameters, {});
  const stated = { ...other, snapshots: { ...other.snapshots, classParameters: { tagSpecification_1: "team=offmenu", "example.com/zone": "a b" } } };
  assert.deepEqual(lines(stated), []);
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]));
  assert.deepEqual(lines({ ...other, snapshots: { ...other.snapshots, classParameters: many } }), ["snapshots.classParameters: must have 0 to 16 entries"]);
  assert.match(
    lines({ ...other, snapshots: { ...other.snapshots, classParameters: { "a b": "v" } } })[0],
    /^snapshots\.classParameters\.a b: is not an allowed key/,
  );
  assert.match(lines({ ...other, snapshots: { ...other.snapshots, classParameters: { k: "line\nbreak" } } })[0], /^snapshots\.classParameters\.k: must match/);
});

test("the class templates render the map: today's text exactly, plain or quoted so YAML reads each value back, {} when empty", () => {
  const today = render(loadConfig());
  for (const path of ["archive/volumesnapshotclass.yaml", "services/backup/volumesnapshotclass.yaml"])
    assert.ok(today.get(path)!.endsWith("parameters:\n  storage-locations: us-central1\n  labels: deployment=offmenu,keep=true,owner=platform-owner\n"), path);
  assert.equal(snapshotParametersYaml({}), "parameters: {}");
  assert.equal(
    snapshotParametersYaml({ a: "plain-1.2", b: "true", c: "a: b", d: "#x", e: "", f: "12", g: "x #y", h: 'say "hi"', i: "- x", j: ",a", k: "=", l: "-x" }),
    [
      "parameters:",
      "  a: plain-1.2",
      '  b: "true"',
      '  c: "a: b"',
      '  d: "#x"',
      '  e: ""',
      '  f: "12"',
      '  g: "x #y"',
      '  h: "say \\"hi\\""',
      '  i: "- x"',
      '  j: ",a"',
      '  k: "="',
      "  l: -x",
    ].join("\n"),
  );
  const other = parseConfig(JSON.stringify({ ...TODAY_RAW, snapshots: { ...TODAY_RAW.snapshots, driver: "ebs.csi.aws.com" } }), "t.json");
  assert.ok(render(other).get("archive/volumesnapshotclass.yaml")!.endsWith("deletionPolicy: Retain\nparameters: {}\n"));
  // A lone "-" is a sequence entry in YAML, and a key YAML reads as a boolean, null or number would change type.
  assert.equal(snapshotParametersYaml({ k: "-" }), 'parameters:\n  k: "-"');
  assert.equal(
    snapshotParametersYaml({ true: "a", null: "b", on: "c", y: "d", "1e3": "e", "0x1F": "f", No: "g", "2026-12-03": "h", zone: "x" }),
    ["parameters:", '  "true": a', '  "null": b', '  "on": c', '  "y": d', '  "1e3": e', '  "0x1F": f', '  "No": g', '  "2026-12-03": h', "  zone: x"].join(
      "\n",
    ),
  );
  // Each such key and value is accepted by the configuration and rendered quoted.
  const typed = { ...TODAY_RAW, snapshots: { ...TODAY_RAW.snapshots, driver: "ebs.csi.aws.com", classParameters: { true: "-", "1e3": "on" } } };
  assert.deepEqual(lines(typed), []);
  assert.ok(
    render(parseConfig(JSON.stringify(typed), "t.json"))
      .get("archive/volumesnapshotclass.yaml")!
      .endsWith('parameters:\n  "true": "-"\n  "1e3": "on"\n'),
  );
});

const pgApp = (config: ReturnType<typeof loadConfig>) =>
  normalize(
    {
      name: "pgapp",
      description: "An app with Postgres.",
      owner: `jane.doe@${config.manifests.ownerEmailDomain}`,
      tier: 0,
      source: { laptop: true },
      type: "container",
      port: 8080,
      services: { postgres: 18 },
      access: { groups: ["offmenu-users"] },
    },
    { settings: settingsFrom(config) },
  );

test("snapshots.backupLabel: today's `<annotationPrefix>backup: daily` by default; another key under annotationPrefix reaches the claim, the maintenance keys, the backup job and both admission rules", () => {
  const today = loadConfig();
  assert.deepEqual(today.snapshots.backupLabel, { key: "offmenu.dev/backup", value: "daily" });
  const raw = { ...TODAY_RAW, snapshots: { ...TODAY_RAW.snapshots, backupLabel: { key: "offmenu.dev/snapshot-plan", value: "nightly" } } };
  assert.deepEqual(lines(raw), []);
  const config = parseConfig(JSON.stringify(raw), "t.json");
  const release = { image: `${config.registry}/pgapp@sha256:${"d".repeat(64)}` };
  const claim = JSON.parse(generate([pgApp(config)], config, { pgapp: release }).files.get("pgapp/persistentvolumeclaim-data.yaml")!);
  assert.equal(claim.metadata.labels["offmenu.dev/snapshot-plan"], "nightly");
  assert.ok(!Object.hasOwn(claim.metadata.labels, "offmenu.dev/backup"));
  assert.equal(maintenanceKeys(config).backup, "offmenu.dev/snapshot-plan");
  const rendered = render(config);
  assert.match(
    rendered.get("services/backup/cronjob.yaml")!,
    /- name: OFFMENU_BACKUP_LABEL\n {18}value: "offmenu\.dev\/snapshot-plan"\n {16}- name: OFFMENU_BACKUP_VALUE\n {18}value: "nightly"\n {16}- name: OFFMENU_BACKUP_CLASS\n {18}value: "offmenu-backup"/,
  );
  assert.ok(rendered.get("services/backup/admission.yaml")!.includes("'offmenu.dev/snapshot-plan': 'scheduled'"));
  assert.ok(rendered.get("flux/admission/policy.yaml")!.includes("!('offmenu.dev/snapshot-plan' in variables.labels)"));
  for (const text of rendered.values()) assert.ok(!text.includes("offmenu.dev/backup"), "the default key is gone everywhere");
  // Today's claim keeps today's label.
  const todayClaim = JSON.parse(generate([pgApp(today)], today, { pgapp: release }).files.get("pgapp/persistentvolumeclaim-data.yaml")!);
  assert.equal(todayClaim.metadata.labels["offmenu.dev/backup"], "daily");
});

test("the backup label's key must be under annotationPrefix (threat T19): never a prefix another tool or Kubernetes writes", () => {
  const withKey = (key: string, value = "daily") => ({ ...TODAY_RAW, snapshots: { ...TODAY_RAW.snapshots, backupLabel: { key, value } } });
  const line =
    'snapshots.backupLabel.key: must be under annotationPrefix "offmenu.dev/": the platform\'s own prefix, which only the generator writes on a claim';
  for (const key of ["kubernetes.io/backup", "app.kubernetes.io/backup", "example.com/backup", "offmenu.devanic/backup"])
    assert.deepEqual(lines(withKey(key)), [line], key);
  for (const key of ["backup", "offmenu.dev/", "offmenu.dev/Back up", "offmenu.dev/a/b"])
    assert.match(lines(withKey(key))[0], /^snapshots\.backupLabel\.key: must match/, key);
  for (const value of ["", "-x", "a b", "x".repeat(64)])
    assert.match(lines(withKey("offmenu.dev/backup", value))[0], /^snapshots\.backupLabel\.value: must match/, value);
  assert.deepEqual(lines({ ...withKey("offmenu.acme.example/backup"), annotationPrefix: "offmenu.acme.example/" }), []);
});

test("the backup label is never another platform key, and the backup class is never the archive class (cloud profile); one line each", async () => {
  const { ANNOTATIONS } = await import("./objects.ts");
  const withKey = (key: string) => ({ ...TODAY_RAW, snapshots: { ...TODAY_RAW.snapshots, backupLabel: { key, value: "daily" } } });
  for (const [name, suffix] of Object.entries(ANNOTATIONS)) {
    if (name === "backup") continue;
    assert.deepEqual(
      lines(withKey(`offmenu.dev/${suffix}`)),
      [`snapshots.backupLabel.key: must not be "offmenu.dev/${suffix}": the platform writes that key as its ${name} label or annotation`],
      name,
    );
  }
  assert.deepEqual(lines(withKey("offmenu.dev/backup")), []);
  const same = { ...TODAY_RAW, snapshots: { ...TODAY_RAW.snapshots, backupClass: TODAY_RAW.snapshots.archiveClass } };
  assert.deepEqual(lines(same), [
    'snapshots.backupClass: must not be snapshots.archiveClass ("offmenu-archive"): archives keep their disk snapshots (Retain) and daily backups do not (Delete)',
  ]);
  // The local profile pins both to "none" and still loads, as do today's and acme's files.
  assert.equal(LOCAL_RAW.snapshots.archiveClass, LOCAL_RAW.snapshots.backupClass);
  for (const raw of [TODAY_RAW, LOCAL_RAW, JSON.parse(readFileSync(here("../examples/config/acme.json"), "utf8"))])
    assert.deepEqual(lines(raw), [], raw.profile);
});
