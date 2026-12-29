// Writes the preview admission cases (admission/{allow,deny}/*preview*.yaml) from the generator's
// own output for a parent `notes` with previews, so they follow the
// generator and the policy (generator test "the preview admission cases are fresh" fails when the committed cases
// are stale).
//
//   node platform/flux/test/previews-cases.ts           write them
//   node platform/flux/test/previews-cases.ts --check   exit 1 if any committed case differs
//
// Each case is submitted by test/admission.sh as the Flux applier with a server-side dry run. "needs: notes-pv1":
// the preview namespace notes-pv1 created by Flux with preview-of: notes (local-kind.sh creates it; on the live
// cluster it exists only while a preview of notes is in slot 1). "needs: notes" and "needs: static-test" as for the
// other cases.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG, loadConfig } from "../../../config/load.ts";
import type { KubeObject } from "../../../generator/generate.ts";
import { annotationKey, generate, PRUNE_ANNOTATION } from "../../../generator/generate.ts";
import type { PlatformConfig, PreviewRecord } from "../../../generator/records.ts";
import { normalize } from "../../../manifest/validate.ts";
import type { AdmissionCase, CaseHeader, DeploymentObject } from "./tier1-cases.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ADMISSION = here("./admission");
const FLUX = { "kustomize.toolkit.fluxcd.io/name": "offmenu-apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system" };
const T0 = "2026-12-02T10:00:00.000Z";
/** The preview namespace the cases run in: slot 1 of notes. */
export const PREVIEW_NAMESPACE = "notes-pv1";

type Claim = KubeObject & { spec: { dataSource?: unknown } };

/** The parent `notes` in one of three shapes, with previews, and one live record in slot 1. */
function previewOutput(config: PlatformConfig, shape: "sqlite" | "static" | "services") {
  const fields: Record<string, unknown> = {
    name: "notes",
    description: "The admission cases' preview parent.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { laptop: true },
    access: { groups: [config.twingate!.platformGroup] },
    previews: true,
  };
  if (shape === "static") Object.assign(fields, { type: "static" });
  else Object.assign(fields, { type: "container", port: 8080 }, shape === "sqlite" ? { database: "sqlite" } : { services: { postgres: 18 } });
  const manifest = normalize(fields);
  const kind = shape === "static" ? "static" : "container";
  const record: PreviewRecord = {
    v: 1,
    app: "notes",
    number: 12,
    slot: 1,
    kind,
    image: kind === "container" ? `${config.registry}/${PREVIEW_NAMESPACE}@sha256:${"e".repeat(64)}` : null,
    site: kind === "static" ? `sha256:${"f".repeat(64)}` : null,
    updatedAt: T0,
    deletedAt: null,
    prunedAt: null,
    meta: { createdAt: T0, tool: "offmenu-cli/1", reason: null, source: { kind: "laptop", deployer: "jane.doe@example.org", revision: null, dirty: null } },
  };
  const releases = kind === "container" ? { notes: { image: `${config.registry}/notes@sha256:${"a".repeat(64)}` } } : {};
  return generate([manifest], config, releases, {}, {}, { "notes/12": record }).files;
}

export function cases(): AdmissionCase[] {
  const config = loadConfig({ path: DEFAULT_CONFIG });
  const outputs = { sqlite: previewOutput(config, "sqlite"), static: previewOutput(config, "static"), services: previewOutput(config, "services") };
  const get = <T extends KubeObject = KubeObject>(shape: keyof typeof outputs, path: string): T => {
    const object = JSON.parse(outputs[shape].get(path)!) as T;
    object.metadata.labels = { ...object.metadata.labels, ...FLUX };
    return object;
  };
  const ns = PREVIEW_NAMESPACE;
  const previewOf = annotationKey(config, "previewOf");
  const idle = annotationKey(config, "idleMinutes");
  const out: AdmissionCase[] = [];
  const add = (dir: string, name: string, header: CaseHeader, object: KubeObject) => out.push({ file: `${dir}/${name}.yaml`, header, object });
  const allow = (name: string, why: string, object: KubeObject, { op = "apply", needs = "notes-pv1" }: { op?: string; needs?: string } = {}) =>
    add("allow", name, { op, needs, expect: "allow", why }, object);
  const deny = (name: string, expect: string, why: string, object: KubeObject, { op = "apply", needs = "notes-pv1" }: { op?: string; needs?: string } = {}) =>
    add("deny", name, { op, needs, expect, why }, object);

  // Allowed: every generated preview object, applied as generated.
  const newNamespace = get("sqlite", `${ns}/namespace-${ns}.yaml`);
  newNamespace.metadata.name = "notes-pv3";
  allow("namespace-preview-new", "a preview's slot namespace, naming its parent in preview-of", newNamespace, { op: "create", needs: "none" });
  allow(
    "deployment-preview-sqlite",
    "a SQLite preview: the data claim at /data, no Litestream, asleep-since and idle-minutes",
    get("sqlite", `${ns}/deployment-${ns}.yaml`),
  );
  allow("deployment-preview-static", "a static preview: the fetcher on the slot's own folder", get("static", `${ns}/deployment-${ns}.yaml`));
  allow("deployment-preview-postgres", "a preview of an app with Postgres: the sidecar on a fresh claim", get("services", `${ns}/deployment-${ns}.yaml`));
  allow("persistentvolumeclaim-preview", "a preview's claim: no prune protection, no backup label", get("services", `${ns}/persistentvolumeclaim-data.yaml`));
  allow("httproute-preview", "the preview's route at notes-pr-12", get("sqlite", `${ns}/httproute-${ns}.yaml`));
  allow("securitypolicy-preview", "the preview's policy: the parent's access", get("sqlite", `${ns}/securitypolicy-${ns}.yaml`));
  allow("backendtrafficpolicy-preview", "the waking page on the preview's own route", get("sqlite", `${ns}/backendtrafficpolicy-${ns}.yaml`));
  allow("serviceaccount-preview-fetcher", "the static preview's fetcher identity", get("static", `${ns}/serviceaccount-fetcher.yaml`));

  // Denied: the namespace.
  const namespaceCase = (name: string, why: string, edit: (o: KubeObject) => void, expect = "[preview-namespace]") => {
    const object = get("sqlite", `${ns}/namespace-${ns}.yaml`);
    object.metadata.name = "notes-pv3";
    edit(object);
    deny(name, expect, why, object, { op: "create", needs: "none" });
  };
  namespaceCase("namespace-preview-no-annotation", "a slot namespace that names no parent", (o) => delete o.metadata.annotations);
  namespaceCase("namespace-preview-other-parent", "a slot namespace that names another parent", (o) => (o.metadata.annotations![previewOf] = "site"));
  namespaceCase(
    "namespace-preview-tier-label",
    "a slot namespace with the tier label (a tier 1 preview)",
    (o) => (o.metadata.labels![annotationKey(config, "tier")] = "1"),
  );
  namespaceCase("namespace-preview-prune-disabled", "a slot namespace kept after its record", (o) => (o.metadata.annotations![PRUNE_ANNOTATION] = "disabled"));
  namespaceCase("namespace-preview-of-on-app", "an app namespace that says preview-of", (o) => (o.metadata.name = "newapp"));
  namespaceCase(
    "namespace-preview-slot-6",
    "a namespace ending in -pv6, which no app or preview may have",
    (o) => (o.metadata.name = "notes-pv6"),
    "[namespace]",
  );
  namespaceCase("namespace-preview-host-form", "a namespace ending in -pr-<digits>, a preview's host", (o) => (o.metadata.name = "notes-pr-12"), "[namespace]");

  // Denied: the route's host.
  const routeCase = (name: string, host: string) => {
    const object = get("sqlite", `${ns}/httproute-${ns}.yaml`) as KubeObject & { spec: { hostnames: string[] } };
    object.spec.hostnames = [host];
    deny(name, "[route-hostname]", `a preview's route at ${host}`, object);
  };
  routeCase("httproute-preview-parent-host", `notes.${config.domain}`);
  routeCase("httproute-preview-slot-host", `${ns}.${config.domain}`);
  routeCase("httproute-preview-other-parent", `site-pr-12.${config.domain}`);
  routeCase("httproute-preview-number-zero", `notes-pr-0.${config.domain}`);
  routeCase("httproute-preview-number-long", `notes-pr-1234567.${config.domain}`);
  routeCase("httproute-preview-other-domain", "notes-pr-12.example.com");

  // Denied: the pod.
  const parent = get<DeploymentObject>("sqlite", `notes/deployment-notes.yaml`);
  const litestream = get<DeploymentObject>("sqlite", `${ns}/deployment-${ns}.yaml`);
  litestream.spec.template.spec = structuredClone(parent.spec.template.spec);
  litestream.spec.template.metadata.annotations = structuredClone(parent.spec.template.metadata.annotations);
  litestream.spec.template.spec.containers[0].image = `${config.registry}/${ns}@sha256:${"e".repeat(64)}`;
  litestream.spec.template.spec.dnsConfig!.searches[0] = `${ns}.svc.cluster.local`;
  deny("deployment-preview-litestream", "[preview-pod]", "a preview pod with Litestream and its identity (a restore of the parent's backup)", litestream);
  const noIdle = get<DeploymentObject>("sqlite", `${ns}/deployment-${ns}.yaml`);
  delete noIdle.metadata.annotations![idle];
  deny("deployment-preview-no-idle", "[preview-pod]", "a preview Deployment that never sleeps (no idle-minutes)", noIdle);
  const longIdle = get<DeploymentObject>("sqlite", `${ns}/deployment-${ns}.yaml`);
  longIdle.metadata.annotations![idle] = "600";
  deny("deployment-preview-idle-other", "[preview-pod]", "a preview Deployment with another idle time", longIdle);
  const outside = get<DeploymentObject>("static", `${ns}/deployment-${ns}.yaml`);
  outside.metadata.namespace = "static-test";
  outside.metadata.name = "static-test";
  outside.spec.selector.matchLabels["app.kubernetes.io/name"] = "static-test";
  outside.spec.template.metadata.labels["app.kubernetes.io/name"] = "static-test";
  outside.spec.template.spec.initContainers![0].args = [config.static.bucket, "static-test"];
  outside.spec.template.spec.dnsConfig!.searches[0] = "static-test.svc.cluster.local";
  deny("deployment-preview-idle-outside", "[idle-minutes]", "idle-minutes on an app's Deployment", outside, { needs: "static-test" });
  // A static preview's fetcher serves only its record's site (the pin, its last argument).
  const unpinned = get<DeploymentObject>("static", `${ns}/deployment-${ns}.yaml`);
  unpinned.spec.template.spec.initContainers![0].args = [config.static.bucket, ns];
  deny("deployment-preview-static-unpinned", "[static]", "a static preview's fetcher without the pin of its record's site", unpinned);
  const badPin = get<DeploymentObject>("static", `${ns}/deployment-${ns}.yaml`);
  badPin.spec.template.spec.initContainers![0].args = [config.static.bucket, ns, "sha256:current"];
  deny("deployment-preview-static-bad-pin", "[static]", "a static preview's fetcher pinned to something that is not a digest", badPin);
  const pinnedApp = structuredClone(outside);
  delete pinnedApp.metadata.annotations![idle];
  pinnedApp.spec.template.spec.initContainers![0].args = [config.static.bucket, "static-test", `sha256:${"f".repeat(64)}`];
  deny("deployment-preview-pin-outside", "[static]", "a pin on an app's fetcher (only a preview serves a fixed site)", pinnedApp, {
    needs: "static-test",
  });
  const noBackup = get<DeploymentObject>("sqlite", `notes/deployment-notes.yaml`);
  const pod = noBackup.spec.template.spec;
  pod.initContainers = pod.initContainers!.filter((c) => c.name !== "litestream");
  deny(
    "deployment-preview-sqlite-app-without-litestream",
    "[sqlite-backup]",
    "an app's sqlite pod without its Litestream sidecar (a real app losing its backup)",
    noBackup,
    {
      needs: "notes",
    },
  );

  // Denied: identities and claims.
  const reader = get("sqlite", `${ns}/serviceaccount-default.yaml`);
  reader.metadata.name = "litestream";
  deny("serviceaccount-preview-litestream", "[baseline]", "the Litestream identity in a preview namespace", reader);
  const labelled = get<Claim>("services", `${ns}/persistentvolumeclaim-data.yaml`);
  labelled.metadata.labels![annotationKey(config, "backup")] = "daily";
  deny("persistentvolumeclaim-preview-backup-label", "[preview-volume]", "a preview's claim labelled for the daily snapshot", labelled);
  const restored = get<Claim>("services", `${ns}/persistentvolumeclaim-data.yaml`);
  restored.spec.dataSource = { apiGroup: "snapshot.storage.k8s.io", kind: "VolumeSnapshot", name: "notes-archive" };
  deny("persistentvolumeclaim-preview-data-source", "[preview-volume]", "a preview's claim restored from a snapshot of the parent", restored);
  return out;
}

const render = ({ header, object }: AdmissionCase) =>
  `# op: ${header.op}\n# needs: ${header.needs}\n# expect: ${header.expect}\n# why: ${header.why}\n${JSON.stringify(object, null, 2)}\n`;

/** The preview case files now in the folder (their names contain "preview"). */
const committed = () =>
  ["allow", "deny"].flatMap((dir) =>
    readdirSync(join(ADMISSION, dir))
      .filter((f) => f.includes("-preview"))
      .map((f) => `${dir}/${f}`),
  );

export function check(): string[] {
  const want = new Map(cases().map((c) => [c.file, render(c)]));
  const problems: string[] = [];
  for (const file of committed()) if (!want.has(file)) problems.push(`extra ${file}`);
  for (const [file, text] of want) {
    let have: string | null = null;
    try {
      have = readFileSync(join(ADMISSION, file), "utf8");
    } catch {}
    if (have !== text) problems.push(`${have === null ? "missing" : "differs"} ${file}`);
  }
  return problems;
}

if (process.argv[1]?.endsWith("/previews-cases.ts")) {
  if (process.argv.includes("--check")) {
    const problems = check();
    for (const p of problems) console.error(p);
    console.log(problems.length ? "preview admission cases are stale: node platform/flux/test/previews-cases.ts" : "preview admission cases are up to date");
    process.exitCode = problems.length ? 1 : 0;
  } else {
    for (const file of committed()) rmSync(join(ADMISSION, file));
    for (const c of cases()) writeFileSync(join(ADMISSION, c.file), render(c));
    console.log(`wrote ${cases().length} preview admission cases`);
  }
}
