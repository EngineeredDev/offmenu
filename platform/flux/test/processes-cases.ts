// Writes the admission cases of an app's own process containers and release step
// (admission/{allow,deny}/*processes*.yaml) from the generator's own output, like services-cases.ts,
// so they follow the generator and the policy (generator test "the admission policy admits the
// process and release shapes" fails when the committed cases are stale).
//
//   node platform/flux/test/processes-cases.ts           write them
//   node platform/flux/test/processes-cases.ts --check   exit 1 if any committed case differs
//
// Each case is submitted by test/admission.sh as the Flux applier with a server-side dry run, as a
// new Deployment `<namespace>-dryrun` in namespace static-test (tier 0, live) or tier1-test (while
// registered; local-kind.sh creates it).
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG, loadConfig } from "../../../config/load.ts";
import type { KubeObject, PodSpec } from "../../../generator/generate.ts";
import { generate } from "../../../generator/generate.ts";
import { normalize } from "../../../manifest/validate.ts";
import type { AdmissionCase, CaseHeader, DeploymentObject } from "./tier1-cases.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ADMISSION = here("./admission");
const FLUX = { "kustomize.toolkit.fluxcd.io/name": "offmenu-apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system" };
// The cases are fixtures of the default configuration.
const TODAY = loadConfig({ path: DEFAULT_CONFIG });

const SHAPE = {
  command: ["./bin/start.sh", "web"],
  processes: { jobs: { command: ["./bin/start.sh", "jobs"], resources: "medium" } },
  release: { command: ["./bin/migrate.sh"] },
  resources: "medium",
};

/** The generated Deployment of an app named after a live namespace, as `<app>-dryrun`. */
function deployment(app: string, extra: Record<string, unknown>): DeploymentObject {
  const config = TODAY;
  const manifest = normalize({
    name: app,
    description: "Admission case.",
    owner: `jane.doe@${config.manifests.ownerEmailDomain}`,
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { groups: [config.twingate!.platformGroup] },
    ...SHAPE,
    env: { NODE_ENV: "production", SERVER_URL: `https://static-test.${config.domain}` },
    ...extra,
  });
  const { files } = generate([manifest], config, { [app]: { image: `${config.registry}/${app}@sha256:${"a".repeat(64)}` } });
  // A container app always gets its Deployment.
  const object = JSON.parse(files.get(`${app}/deployment-${app}.yaml`)!) as DeploymentObject;
  object.metadata.labels = { ...object.metadata.labels, ...FLUX };
  object.metadata.name = `${app}-dryrun`;
  return object;
}

/** [{ file, header: { op, needs, expect, why }, object }] */
export function cases(): AdmissionCase[] {
  const out: AdmissionCase[] = [];
  const add = (dir: string, name: string, header: CaseHeader, object: KubeObject) => out.push({ file: `${dir}/${name}.yaml`, header, object });
  const tier0 = () => deployment("static-test", { services: { postgres: 18, redis: 8, rabbitmq: 4 } });
  const plain = () => deployment("static-test", {});
  const tierOne = () =>
    deployment("tier1-test", {
      tier: 1,
      secrets: ["TEST_TOKEN"],
      secretsEnv: true,
      egress: { hosts: ["example.com"] },
      services: { postgres: 18, rabbitmq: 4 },
    });

  add(
    "allow",
    "deployment-processes-beside-sidecars",
    {
      op: "create",
      needs: "static-test",
      expect: "allow",
      why: "Web, a second process and the release step after the service sidecars, with the manifest's env",
    },
    tier0(),
  );
  add(
    "allow",
    "deployment-processes-alone",
    { op: "create", needs: "static-test", expect: "allow", why: "A second process and the release step in a pod without services" },
    plain(),
  );
  add(
    "allow",
    "deployment-processes-in-tier-one",
    {
      op: "create",
      needs: "tier1-test",
      expect: "allow",
      why: "Tier 1: the secrets fetcher, the sidecars, the release step; secretsEnv wraps every app command",
    },
    tierOne(),
  );

  const deny = (
    name: string,
    expect: string,
    why: string,
    edit: (pod: PodSpec) => void,
    { make = tier0, needs = "static-test" }: { make?: () => DeploymentObject; needs?: string } = {},
  ) => {
    const object = make();
    edit(object.spec.template.spec);
    add("deny", name, { op: "create", needs, expect, why }, object);
  };
  // Every container, volume and mount the cases name is generated for the shape above.
  const c = (pod: PodSpec, name: string) => [...(pod.initContainers ?? []), ...pod.containers].find((x) => x.name === name)!;
  deny("deployment-processes-platform-name", "[litestream]", "A process container named like a platform container (envoy)", (pod) => {
    c(pod, "jobs").name = "envoy";
    pod.volumes.find((v) => v.name === "tmp-jobs")!.name = "tmp-envoy";
    c(pod, "envoy").volumeMounts[0].name = "tmp-envoy";
  });
  deny("deployment-processes-app-not-first", "[litestream]", "The app container (web) is not the first container", (pod) => {
    pod.containers.reverse();
  });
  deny("deployment-processes-other-image", "[image]", "A process from an image that is not the app's", (pod) => {
    c(pod, "jobs").image = `${TODAY.registry}/notes@sha256:${"b".repeat(64)}`;
  });
  deny("deployment-processes-google-env", "[litestream]", "A process given a GOOGLE_* variable", (pod) => {
    c(pod, "jobs").env!.push({ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/x" });
  });
  deny("deployment-processes-mounts-data-volume", "[services]", "A process mounting the services' volume", (pod) => {
    c(pod, "jobs").volumeMounts.push({ name: "data", mountPath: "/data" });
  });
  deny("deployment-processes-release-not-last", "[release]", "The release step before the service sidecars", (pod) => {
    pod.initContainers!.unshift(pod.initContainers!.pop()!);
  });
  deny("deployment-processes-release-sidecar", "[litestream]", "The release step as a sidecar (restartPolicy Always)", (pod) => {
    c(pod, "release").restartPolicy = "Always";
  });
  deny("deployment-processes-release-mounts-data", "[release]", "The release step mounting the services' volume", (pod) => {
    c(pod, "release").volumeMounts.push({ name: "data", mountPath: "/data" });
  });
  deny("deployment-processes-release-other-image", "[image]", "The release step from an image that is not the app's", (pod) => {
    c(pod, "release").image = `docker.io/library/node:26@sha256:${"c".repeat(64)}`;
  });
  deny(
    "deployment-processes-release-secrets-writable",
    "[release]",
    "The release step mounting the secrets writable",
    (pod) => {
      c(pod, "release").volumeMounts.find((m) => m.name === "secrets")!.readOnly = false;
    },
    { make: tierOne, needs: "tier1-test" },
  );
  deny(
    "deployment-processes-release-gcp",
    "[litestream]",
    "The release step mounting the Google credentials",
    (pod) => {
      c(pod, "release").volumeMounts.push({ name: "gcp", mountPath: "/var/run/offmenu/gcp", readOnly: true });
    },
    { make: tierOne, needs: "tier1-test" },
  );
  deny(
    "deployment-processes-process-secrets-writable",
    "[tier1-secrets]",
    "A process mounting the secrets writable",
    (pod) => {
      c(pod, "jobs").volumeMounts.find((m) => m.name === "secrets")!.readOnly = false;
    },
    { make: tierOne, needs: "tier1-test" },
  );
  return out;
}

const render = ({ header, object }: AdmissionCase) =>
  `# op: ${header.op}\n# needs: ${header.needs}\n# expect: ${header.expect}\n# why: ${header.why}\n${JSON.stringify(object, null, 2)}\n`;

/** The process case files now in the folder (their names contain "processes"). */
const committed = () =>
  ["allow", "deny"].flatMap((dir) =>
    readdirSync(join(ADMISSION, dir))
      .filter((f) => f.includes("processes"))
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

if (process.argv[1]?.endsWith("/processes-cases.ts")) {
  if (process.argv.includes("--check")) {
    const problems = check();
    for (const p of problems) console.error(p);
    console.log(problems.length ? "process admission cases are stale: node platform/flux/test/processes-cases.ts" : "process admission cases are up to date");
    process.exitCode = problems.length ? 1 : 0;
  } else {
    for (const file of committed()) rmSync(join(ADMISSION, file));
    for (const c of cases()) writeFileSync(join(ADMISSION, c.file), render(c));
    console.log(`wrote ${cases().length} process admission cases`);
  }
}
