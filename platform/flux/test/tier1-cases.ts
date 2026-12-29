// Writes the tier 1 admission cases (admission/{allow,deny}/*tier1*.yaml) from the
// generator's own output for the test app platform/tier1/test/apps/tier1-test.yaml, so they follow
// the generator and the policy (generator test "the admission policy pins the tier 1 objects"
// fails when the committed cases are stale).
//
//   node platform/flux/test/tier1-cases.ts           write them
//   node platform/flux/test/tier1-cases.ts --check   exit 1 if any committed case differs
//
// Each case is submitted by test/admission.sh as the Flux applier with a server-side dry run.
// "needs: tier1-test": the namespace tier1-test created by Flux (the app registered); "needs:
// static-test" for the cases that put tier 1 objects into a tier 0 namespace.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG, loadConfig } from "../../../config/load.ts";
import type { DeploymentSpec, KubeObject, PodSpec } from "../../../generator/generate.ts";
import { annotationKey, generate } from "../../../generator/generate.ts";
import type { PlatformConfig } from "../../../generator/records.ts";
import { normalize, parseYaml } from "../../../manifest/validate.ts";

/** The header of an admission case file: how test/admission.sh submits it and what it expects. */
export interface CaseHeader {
  op: string;
  needs: string;
  expect: string;
  why: string;
}
/** One admission case: its file under admission/, its header and the object submitted. */
export interface AdmissionCase {
  file: string;
  header: CaseHeader;
  object: KubeObject;
}
/** A generated Deployment, as the cases edit it. */
export type DeploymentObject = KubeObject & { spec: DeploymentSpec };
/** A generated egress NetworkPolicy: the fields the cases edit. */
type NetworkPolicy = KubeObject & {
  spec: {
    podSelector?: { matchLabels?: Record<string, string> };
    policyTypes?: string[];
    egress: { to: { ipBlock: { cidr: string; except?: string[] } }[]; ports?: unknown[] }[];
  };
};
/** One generated object of the test app by file name; T is the kind that file holds. */
export type GetObject = <T extends KubeObject = KubeObject>(file: string) => T;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ADMISSION = here("./admission");
const APP = "tier1-test";
const FLUX = { "kustomize.toolkit.fluxcd.io/name": "offmenu-apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system" };

export function tier1Objects(): { get: GetObject; config: PlatformConfig } {
  const config = loadConfig({ path: DEFAULT_CONFIG });
  const manifest = normalize(parseYaml(readFileSync(here("../../tier1/test/apps/tier1-test.yaml"), "utf8")));
  const image = `${config.registry}/${APP}@sha256:${"a".repeat(64)}`;
  const { files } = generate([manifest], config, { [APP]: { image } });
  const get: GetObject = <T extends KubeObject>(file: string) => {
    // Every file the cases name is generated for the test app.
    const object = JSON.parse(files.get(`${APP}/${file}`)!) as T;
    object.metadata.labels = { ...object.metadata.labels, ...FLUX };
    return object;
  };
  return { get, config };
}

/** [{ file, header: { op, needs, expect, why }, object }] */
export function cases(): AdmissionCase[] {
  const { get, config } = tier1Objects();
  const out: AdmissionCase[] = [];
  const add = (dir: string, name: string, header: CaseHeader, object: KubeObject) => out.push({ file: `${dir}/${name}.yaml`, header, object });
  const allow = (name: string, op: string, why: string, object: KubeObject) => add("allow", name, { op, needs: "tier1-test", expect: "allow", why }, object);
  const deny = (name: string, expect: string, why: string, object: KubeObject, { op = "apply", needs = "tier1-test" }: { op?: string; needs?: string } = {}) =>
    add("deny", name, { op, needs, expect, why }, object);
  const into = <T extends KubeObject>(object: T, namespace: string) => {
    object.metadata.namespace = namespace;
    return object;
  };

  // Allowed: every generated tier 1 object, re-applied as generated.
  const app = get<DeploymentObject>(`deployment-${APP}.yaml`);
  app.metadata.name = `${APP}-dryrun`;
  allow("deployment-tier1-app", "create", "The generated tier 1 app Deployment: secrets fetcher, ServiceAccount secrets, proxy variables", app);
  allow("deployment-tier1-proxy", "apply", "The generated egress proxy Deployment, re-applied", get("deployment-offmenu-egress-proxy.yaml"));
  allow("service-tier1-proxy", "apply", "The egress proxy's Service, re-applied", get("service-offmenu-egress-proxy.yaml"));
  allow("serviceaccount-tier1-secrets", "apply", "The secrets fetcher's ServiceAccount, re-applied", get("serviceaccount-secrets.yaml"));
  for (const policy of ["allow-egress-proxy", "egress-proxy-ingress", "egress-proxy-public"]) {
    allow(`networkpolicy-tier1-${policy}`, "apply", `${policy} as generated, re-applied`, get(`networkpolicy-${policy}.yaml`));
  }
  const ns = get(`namespace-${APP}.yaml`);
  ns.metadata.name = "tier1-dryrun";
  allow("namespace-tier1-new-app", "create", "A new tier 1 app's namespace, with the tier label", ns);
  out.at(-1)!.header.needs = "none";

  // Denied: a tier 1 namespace never gets public egress; its policies keep their shape.
  const publicEgress = get<NetworkPolicy>("networkpolicy-allow-dns-egress.yaml");
  publicEgress.metadata.name = "allow-public-egress";
  publicEgress.spec = {
    podSelector: {},
    policyTypes: ["Egress"],
    egress: [
      { to: [{ ipBlock: { cidr: "0.0.0.0/0", except: get<NetworkPolicy>("networkpolicy-egress-proxy-public.yaml").spec.egress[0].to[0].ipBlock.except } }] },
    ],
  };
  deny("networkpolicy-tier1-public-egress", "[baseline]", "The baseline allow-public-egress in a tier 1 namespace", publicEgress);
  const anyPort = get<NetworkPolicy>("networkpolicy-egress-proxy-public.yaml");
  delete anyPort.spec.egress[0].ports;
  deny("networkpolicy-tier1-proxy-any-port", "[baseline]", "The proxy's public egress on every port", anyPort);
  const privateRange = get<NetworkPolicy>("networkpolicy-egress-proxy-public.yaml");
  privateRange.spec.egress[0].to[0].ipBlock.except = privateRange.spec.egress[0].to[0].ipBlock.except!.filter((c) => c !== "169.254.0.0/16");
  deny("networkpolicy-tier1-proxy-metadata", "[baseline]", "The proxy's public egress without the metadata server's range excepted", privateRange);
  const appOut = get<NetworkPolicy>("networkpolicy-allow-egress-proxy.yaml");
  appOut.spec.egress[0].to = [{ ipBlock: { cidr: "0.0.0.0/0" } }];
  deny("networkpolicy-tier1-app-direct", "[baseline]", "The app pod sent anywhere instead of to its proxy", appOut);
  const appAll = get<NetworkPolicy>("networkpolicy-allow-egress-proxy.yaml");
  appAll.spec.podSelector = {};
  deny("networkpolicy-tier1-all-pods-to-proxy", "[baseline]", "The proxy policy widened to every pod", appAll);
  deny(
    "networkpolicy-tier1-in-tier0",
    "[baseline]",
    "The proxy's public egress in a tier 0 namespace",
    into(get("networkpolicy-egress-proxy-public.yaml"), "static-test"),
    { needs: "static-test" },
  );
  deny(
    "serviceaccount-tier1-secrets-in-tier0",
    "[baseline]",
    "The secrets ServiceAccount in a tier 0 namespace",
    into(get("serviceaccount-secrets.yaml"), "static-test"),
    { needs: "static-test" },
  );
  const tier2 = get(`namespace-${APP}.yaml`);
  tier2.metadata.name = "tier2-dryrun";
  tier2.metadata.labels![annotationKey(config, "tier")] = "2";
  deny("namespace-tier-2", "[namespace-labels]", "A tier label other than 1", tier2, { op: "create", needs: "none" });

  // Denied: the proxy is the platform's, only in a tier 1 namespace, and nothing else wears its label.
  deny(
    "deployment-tier1-proxy-in-tier0",
    "[tier1-proxy]",
    "The egress proxy in a tier 0 namespace",
    into(get("deployment-offmenu-egress-proxy.yaml"), "static-test"),
    { needs: "static-test" },
  );
  const otherImage = get<DeploymentObject>("deployment-offmenu-egress-proxy.yaml");
  otherImage.spec.template.spec.containers[0].image = `docker.io/envoyproxy/envoy@sha256:${"e".repeat(64)}`;
  deny("deployment-tier1-proxy-other-image", "[image]", "The egress proxy on another image", otherImage);
  const admin = get<DeploymentObject>("deployment-offmenu-egress-proxy.yaml");
  admin.spec.template.spec.containers[0].args = ["--config-yaml", "admin: {address: {socket_address: {address: 0.0.0.0, port_value: 9901}}}"];
  deny("deployment-tier1-proxy-other-args", "[tier1-proxy]", "The egress proxy with its own arguments (an admin listener)", admin);
  const proxyToken = get<DeploymentObject>("deployment-offmenu-egress-proxy.yaml");
  proxyToken.spec.template.spec.serviceAccountName = "secrets";
  deny("deployment-tier1-proxy-identity", "[pod]", "The egress proxy running as the secrets identity", proxyToken);
  const proxyEnvVar = get<DeploymentObject>("deployment-offmenu-egress-proxy.yaml");
  proxyEnvVar.spec.template.spec.containers[0].env = [{ name: "ENVOY_X", value: "1" }];
  deny("deployment-tier1-proxy-env", "[tier1-proxy]", "The egress proxy with environment variables", proxyEnvVar);
  const disguised = get<DeploymentObject>(`deployment-${APP}.yaml`);
  disguised.metadata.name = `${APP}-dryrun`;
  disguised.spec.selector.matchLabels["app.kubernetes.io/name"] = "offmenu-egress-proxy";
  disguised.spec.template.metadata.labels["app.kubernetes.io/name"] = "offmenu-egress-proxy";
  deny("deployment-tier1-app-wears-proxy-label", "[tier1-proxy]", "The app's pod labelled as the proxy, to get its public egress", disguised, {
    op: "create",
  });

  // Denied: the secrets fetcher is the platform's, for this namespace's secrets only.
  // The test app's Deployment, as generated: a fetcher init container first, the secrets volume
  // and mounts, and the forwarder's DNS settings.
  const fetcherCase = (
    name: string,
    why: string,
    edit: (pod: PodSpec, object: DeploymentObject) => void,
    options: { expect?: string; op?: string; needs?: string } = {},
  ) => {
    const object = get<DeploymentObject>(`deployment-${APP}.yaml`);
    object.metadata.name = `${APP}-dryrun`;
    edit(object.spec.template.spec, object);
    deny(name, options.expect ?? "[tier1-secrets]", why, object, { op: "create", ...options });
  };
  fetcherCase("deployment-tier1-secrets-other-script", "The fetcher running another script (one that prints the token)", (pod) => {
    pod.initContainers![0].command![2] = "cat /var/run/offmenu/gcp/token";
  });
  fetcherCase("deployment-tier1-secrets-other-app", "The fetcher asked for another app's secrets", (pod) => {
    pod.initContainers![0].args![1] = "notes";
  });
  fetcherCase("deployment-tier1-secrets-other-project", "The fetcher pointed at another project", (pod) => {
    pod.initContainers![0].args![0] = "other-project";
  });
  fetcherCase(
    "deployment-tier1-secrets-sidecar",
    "The fetcher as a sidecar that keeps the token",
    (pod) => {
      pod.initContainers![0].restartPolicy = "Always";
    },
    { expect: "[litestream]" },
  );
  fetcherCase("deployment-tier1-secrets-env", "The fetcher with an environment variable", (pod) => {
    pod.initContainers![0].env = [{ name: "OFFMENU_X", value: "1" }];
  });
  fetcherCase("deployment-tier1-secrets-writable-in-app", "The secrets volume writable in the app", (pod) => {
    pod.containers[0].volumeMounts.find((m) => m.name === "secrets")!.readOnly = false;
  });
  fetcherCase("deployment-tier1-secrets-on-disk", "The secrets volume on the node's disk instead of in memory", (pod) => {
    delete pod.volumes.find((v) => v.name === "secrets")!.emptyDir!.medium;
  });
  fetcherCase(
    "deployment-tier1-secrets-identity-without-fetcher",
    "The app running as the secrets identity without the fetcher",
    (pod) => {
      delete pod.initContainers;
    },
    { expect: "[pod]" },
  );
  fetcherCase(
    "deployment-tier1-app-mounts-token",
    "The gcp token mounted in the app container",
    (pod) => {
      pod.containers[0].volumeMounts.push({ name: "gcp", mountPath: "/var/run/offmenu/gcp", readOnly: true });
    },
    { expect: "[litestream]" },
  );
  fetcherCase(
    "deployment-tier1-secrets-in-tier0",
    "The secrets fetcher in a tier 0 namespace",
    (pod, object) => {
      object.metadata.namespace = "static-test";
      object.metadata.name = "static-test-dryrun";
      object.spec.selector.matchLabels["app.kubernetes.io/name"] = "static-test";
      object.spec.template.metadata.labels["app.kubernetes.io/name"] = "static-test";
      pod.initContainers![0].args![1] = "static-test";
      pod.containers[0].image = pod.containers[0].image.replace(`/${APP}@`, "/static-test@");
      pod.dnsConfig!.searches[0] = "static-test.svc.cluster.local";
    },
    { needs: "static-test" },
  );
  return out;
}

const render = ({ header, object }: AdmissionCase) =>
  `# op: ${header.op}\n# needs: ${header.needs}\n# expect: ${header.expect}\n# why: ${header.why}\n${JSON.stringify(object, null, 2)}\n`;

/** The tier 1 case files now in the folder (their names contain "tier1" or are the tier label case). */
const committed = () =>
  ["allow", "deny"].flatMap((dir) =>
    readdirSync(join(ADMISSION, dir))
      .filter((f) => f.includes("tier1") || f === "namespace-tier-2.yaml")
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

if (process.argv[1]?.endsWith("/tier1-cases.ts")) {
  if (process.argv.includes("--check")) {
    const problems = check();
    for (const p of problems) console.error(p);
    console.log(problems.length ? "tier 1 admission cases are stale: node platform/flux/test/tier1-cases.ts" : "tier 1 admission cases are up to date");
    process.exitCode = problems.length ? 1 : 0;
  } else {
    for (const file of committed()) rmSync(join(ADMISSION, file));
    for (const c of cases()) writeFileSync(join(ADMISSION, c.file), render(c));
    console.log(`wrote ${cases().length} tier 1 admission cases`);
  }
}
