// Writes the service sidecar admission cases (admission/{allow,deny}/*services*.yaml) from
// the generator's own output, so they follow the generator and the policy (generator test "the
// admission policy pins the service sidecars" fails when the committed cases are stale).
//
//   node platform/flux/test/services-cases.ts           write them
//   node platform/flux/test/services-cases.ts --check   exit 1 if any committed case differs
//
// Each case is submitted by test/admission.sh as the Flux applier with a server-side dry run, as a
// new Deployment `<namespace>-dryrun` (so nothing live is touched even if it were applied) in
// namespace static-test (tier 0, live since) or tier1-test.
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

/** The generated Deployment (as `<app>-dryrun`) and claim of an app named after a live namespace. */
function objects(app: string, services: Record<string, number>, extra: Record<string, unknown> = {}): { deployment: DeploymentObject; claim: KubeObject } {
  const config = loadConfig({ path: DEFAULT_CONFIG });
  const manifest = normalize({
    name: app,
    description: "Admission case.",
    owner: `jane.doe@${config.manifests.ownerEmailDomain}`,
    tier: 0,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { groups: [config.twingate!.platformGroup] },
    services,
    ...extra,
  });
  const { files } = generate([manifest], config, { [app]: { image: `${config.registry}/${app}@sha256:${"a".repeat(64)}` } });
  const get = <T extends KubeObject>(file: string) => {
    // Both files are generated for an app with services.
    const object = JSON.parse(files.get(`${app}/${file}`)!) as T;
    object.metadata.labels = { ...object.metadata.labels, ...FLUX };
    return object;
  };
  const deployment = get<DeploymentObject>(`deployment-${app}.yaml`);
  deployment.metadata.name = `${app}-dryrun`;
  return { deployment, claim: get("persistentvolumeclaim-data.yaml") };
}

/** [{ file, header: { op, needs, expect, why }, object }] */
export function cases(): AdmissionCase[] {
  const out: AdmissionCase[] = [];
  const add = (dir: string, name: string, header: CaseHeader, object: KubeObject) => out.push({ file: `${dir}/${name}.yaml`, header, object });
  const ALL = { postgres: 18, redis: 8, rabbitmq: 4 };
  const tier0 = (services: Record<string, number> = ALL) => objects("static-test", services);
  const tierOne = () => objects("tier1-test", { postgres: 18, rabbitmq: 4 }, { tier: 1, secrets: ["TEST_TOKEN"], egress: { hosts: ["example.com"] } });

  add(
    "allow",
    "deployment-services-all",
    { op: "create", needs: "static-test", expect: "allow", why: "The generated Deployment with postgres, redis and rabbitmq sidecars" },
    tier0().deployment,
  );
  add(
    "allow",
    "deployment-services-postgres-17",
    { op: "create", needs: "static-test", expect: "allow", why: "Postgres 17, the other catalog major" },
    tier0({ postgres: 17 }).deployment,
  );
  add(
    "allow",
    "deployment-services-in-tier-one",
    { op: "create", needs: "tier1-test", expect: "allow", why: "A tier 1 pod: the secrets fetcher first, then the service sidecars" },
    tierOne().deployment,
  );
  add(
    "allow",
    "persistentvolumeclaim-services",
    { op: "create", needs: "static-test", expect: "allow", why: "The claim of an app with services: 2Gi, labelled for the daily snapshot" },
    tier0().claim,
  );

  const deny = (
    name: string,
    expect: string,
    why: string,
    edit: (pod: PodSpec) => void,
    { make = tier0, needs = "static-test" }: { make?: () => { deployment: DeploymentObject }; needs?: string } = {},
  ) => {
    const { deployment } = make();
    edit(deployment.spec.template.spec);
    add("deny", name, { op: "create", needs, expect, why }, deployment);
  };
  // The generated sidecars: init containers, each with a command and an environment.
  const c = (pod: PodSpec, name: string) => pod.initContainers!.find((x) => x.name === name)!;
  deny("deployment-services-other-image", "[image]", "Postgres from an image the catalog does not pin", (pod) => {
    c(pod, "postgres").image = `docker.io/library/postgres:18.0-alpine@sha256:${"e".repeat(64)}`;
  });
  deny("deployment-services-tag-only", "[image]", "Redis by tag, no digest", (pod) => {
    c(pod, "redis").image = "docker.io/library/redis:8-alpine";
  });
  deny("deployment-services-listen-everywhere", "[services]", "Postgres started listening on every address", (pod) => {
    c(pod, "postgres").command![2] = c(pod, "postgres").command![2].replace("listen_addresses=127.0.0.1", "listen_addresses=*");
  });
  deny("deployment-services-password", "[services]", "Postgres given another environment (a password variable)", (pod) => {
    c(pod, "postgres").env!.push({ name: "POSTGRES_PASSWORD", value: "x" });
  });
  deny("deployment-services-other-major-dir", "[services]", "Postgres 18 started on 17's data directory", (pod) => {
    c(pod, "postgres").args = ["17"];
    c(pod, "postgres").env![0].value = "/var/lib/offmenu/postgres/17";
  });
  deny("deployment-services-rabbitmq-open", "[services]", "Rabbitmq listening on every address", (pod) => {
    const env = c(pod, "rabbitmq").env!.find((e) => e.name === "RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS")!;
    env.value = env.value.replace('{"127.0.0.1",5672}', "5672");
  });
  deny("deployment-services-redis-port", "[services]", "Redis with a container port", (pod) => {
    c(pod, "redis").ports = [{ containerPort: 6379 }];
  });
  deny("deployment-services-not-sidecar", "[services]", "Postgres as a plain init container (it would block the app forever)", (pod) => {
    // Without the probe too: the API server itself refuses a startup probe on a plain init container.
    delete c(pod, "postgres").restartPolicy;
    delete c(pod, "postgres").startupProbe;
  });
  // (Two sidecars of one service cannot be submitted at all: the API server refuses duplicate names.)
  deny("deployment-services-unknown-service", "[image]", "A sidecar the catalog does not have, on a catalog image", (pod) => {
    pod.initContainers!.push({ ...structuredClone(c(pod, "redis")), name: "memcached" });
  });
  deny("deployment-services-app-mounts-data", "[services]", "The app container mounting the services' volume", (pod) => {
    pod.containers[0].volumeMounts.push({ name: "data", mountPath: "/data" });
  });
  deny("deployment-services-extra-mount", "[services]", "A sidecar mounting another volume", (pod) => {
    c(pod, "redis").volumeMounts.push({ name: "tmp", mountPath: "/tmp" });
  });
  deny("deployment-services-http-probe", "[services]", "A sidecar probed over the network instead of in the container", (pod) => {
    c(pod, "postgres").startupProbe = { tcpSocket: { port: 5432 }, periodSeconds: 2 };
  });
  deny("deployment-services-other-command", "[services]", "Rabbitmq with its own command", (pod) => {
    c(pod, "rabbitmq").command = ["rabbitmq-server"];
  });
  deny(
    "deployment-services-in-tier-one-before-secrets",
    "[tier1-secrets]",
    "A service sidecar before the secrets fetcher of a tier 1 pod",
    (pod) => {
      pod.initContainers!.push(pod.initContainers!.shift()!);
    },
    { make: tierOne, needs: "tier1-test" },
  );
  return out;
}

const render = ({ header, object }: AdmissionCase) =>
  `# op: ${header.op}\n# needs: ${header.needs}\n# expect: ${header.expect}\n# why: ${header.why}\n${JSON.stringify(object, null, 2)}\n`;

/** The service case files now in the folder (their names contain "services"). */
const committed = () =>
  ["allow", "deny"].flatMap((dir) =>
    readdirSync(join(ADMISSION, dir))
      .filter((f) => f.includes("services"))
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

if (process.argv[1]?.endsWith("/services-cases.ts")) {
  if (process.argv.includes("--check")) {
    const problems = check();
    for (const p of problems) console.error(p);
    console.log(problems.length ? "service admission cases are stale: node platform/flux/test/services-cases.ts" : "service admission cases are up to date");
    process.exitCode = problems.length ? 1 : 0;
  } else {
    for (const file of committed()) rmSync(join(ADMISSION, file));
    for (const c of cases()) writeFileSync(join(ADMISSION, c.file), render(c));
    console.log(`wrote ${cases().length} service admission cases`);
  }
}
