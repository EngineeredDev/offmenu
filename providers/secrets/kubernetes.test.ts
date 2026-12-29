// The `kubernetes` secrets provider: what
// the generator writes for it, every refusal in checkInvariants (the same cases the kind script submits
// to the admission policy), and `offmenu secret set|list|delete` against a recording kubectl.
import assert from "node:assert/strict";
import { test } from "vitest";

import { checkInvariants, egressProxyConfig, generate, usesStorage } from "../../generator/generate.ts";
import type { InvariantEntry } from "../../generator/generate.ts";
import { fieldManager, KUBERNETES_SECRET, kubernetes, secretKeys } from "./kubernetes.ts";
import type { Tool, ToolOptions } from "./types.ts";
import { kubernetesCases, kubernetesConfig, kubernetesEntries, kubernetesManifests, withCase } from "./testdata/kubernetes.ts";

type Json = any; // generated objects, read freely

const config = kubernetesConfig();
const entries = kubernetesEntries(config);
const manifests = kubernetesManifests(config);
const object = (dir: string, kind: string, name: string): Json =>
  entries.find((e) => e.dir === dir && e.object.kind === kind && e.object.metadata.name === name)?.object;
const check = (list: InvariantEntry[]) =>
  checkInvariants(list, config, new Set(manifests.map((m) => m.name)), new Set(manifests.filter(usesStorage).map((m) => m.name)));

test("the pod: one Secret volume of the declared keys, read-only in the app, its processes and its release step; no fetcher, no ServiceAccount", () => {
  const pod = object("vault", "Deployment", "vault").spec.template.spec;
  assert.deepEqual(
    pod.volumes.filter((v: Json) => v.secret),
    [
      {
        name: "secrets",
        secret: {
          secretName: "offmenu-secrets",
          items: [
            { key: "API_TOKEN", path: "API_TOKEN" },
            { key: "DB_PASSWORD", path: "DB_PASSWORD" },
          ],
          defaultMode: 256,
          optional: false,
        },
      },
    ],
  );
  const mount = { name: "secrets", mountPath: "/var/run/offmenu/secrets", readOnly: true };
  const mounting = [...pod.initContainers, ...pod.containers].filter((c: Json) => c.volumeMounts.some((m: Json) => m.name === "secrets"));
  assert.deepEqual(
    mounting.map((c: Json) => c.name),
    ["release", "worker", "helper"],
  );
  for (const c of mounting)
    assert.deepEqual(
      c.volumeMounts.filter((m: Json) => m.name === "secrets"),
      [mount],
    );
  assert.deepEqual(
    pod.initContainers.map((c: Json) => c.name),
    ["redis", "release"],
  );
  assert.equal(pod.serviceAccountName, undefined);
  // The kubelet writes the files as root, mode 0400; fsGroup makes them the app's group's (0440), which the app's user is in.
  assert.equal(pod.securityContext.fsGroup, pod.securityContext.runAsUser);
  assert.ok(!entries.some((e) => e.object.kind === "ServiceAccount" && e.object.metadata.name === "secrets"));
  assert.ok(!entries.some((e) => e.object.kind === "Secret"), "the Secret is never generated");
});

test("the egress proxy has no google listener: one port in the Deployment, the Service and both policies", () => {
  const proxy = object("vault", "Deployment", "offmenu-egress-proxy").spec.template.spec.containers[0];
  assert.deepEqual(proxy.ports, [{ name: "connect", containerPort: 3128 }]);
  assert.deepEqual(object("vault", "Service", "offmenu-egress-proxy").spec.ports, [{ name: "connect", port: 3128, targetPort: "connect" }]);
  for (const name of ["allow-egress-proxy", "egress-proxy-ingress"]) {
    const spec = object("vault", "NetworkPolicy", name).spec;
    assert.deepEqual([...(spec.egress ?? []), ...(spec.ingress ?? [])][0].ports, [{ protocol: "TCP", port: 3128 }], name);
  }
  const envoy = egressProxyConfig("vault", ["api.github.com"], ["API_TOKEN"], config);
  assert.deepEqual(
    envoy.static_resources.listeners.map((l: Json) => l.name),
    ["connect", "tls-0"],
  );
  assert.ok(!envoy.static_resources.clusters.some((c: Json) => ["sts", "secretmanager"].includes(c.name)));
});

test("the summary says where the values live and that the pod waits for each", () => {
  const releases = Object.fromEntries(
    manifests.filter((m) => m.type !== "static").map((m) => [m.name, { image: `${config.registry}/${m.name}@sha256:${"a".repeat(64)}` }]),
  );
  const notes = generate(manifests, config, releases)
    .summary.apps.find((a) => a.name === "vault")!
    .notes.join("\n");
  assert.match(notes, /secrets API_TOKEN, DB_PASSWORD from the Kubernetes Secret offmenu-secrets at \/var\/run\/offmenu\/secrets, read-only/);
  assert.match(notes, /offmenu secret set vault <NAME>/);
  assert.ok(!/Secret Manager/.test(notes));
});

test("checkInvariants admits the generated objects and refuses every bad case with its own line", () => {
  check(entries);
  const cases = kubernetesCases(entries);
  assert.equal(cases.length, 23);
  for (const c of cases) {
    if (!c.invariant) continue;
    assert.throws(() => check(withCase(entries, c)), c.invariant, c.name);
  }
});

test("the Secret volume is accepted in the app's own containers only: the first container, a process, the release step", () => {
  const pod = (list: InvariantEntry[]): Json =>
    (list.find((e) => e.dir === "vault" && e.object.metadata.name === "vault" && e.object.kind === "Deployment")!.object as Json).spec.template.spec;
  const without = structuredClone(entries);
  for (const c of [...pod(without).containers, ...pod(without).initContainers]) c.volumeMounts = c.volumeMounts.filter((m: Json) => m.name !== "secrets");
  check(without);
  pod(without).containers[1].volumeMounts.push({ name: "secrets", mountPath: "/var/run/offmenu/secrets", readOnly: true });
  check(without);
});

// ---- offmenu secret set|list|delete against a recording kubectl.

interface Call {
  args: string[];
  options: ToolOptions;
}

/** A kubectl that keeps one Secret as server-side apply would: each key owned by the manager that last applied it. */
function fakeKubectl(start: Record<string, string> = {}, { foreign = [] as string[], namespace = true } = {}) {
  const calls: Call[] = [];
  const data = new Map(Object.entries(start).map(([key, value]) => [key, { value, manager: foreign.includes(key) ? "kubectl-edit" : fieldManager(key) }]));
  let exists = Object.keys(start).length > 0;
  const tool: Tool = async (args, options = {}) => {
    calls.push({ args, options });
    if (args[0] === "describe") {
      if (!exists) return { stdout: "", stderr: 'Error from server (NotFound): secrets "offmenu-secrets" not found\n', code: 1 };
      const keys = [...data.keys()].map((k) => `${k}:  ${data.get(k)!.value.length} bytes`).join("\n");
      return { stdout: `Name:         offmenu-secrets\nNamespace:    vault\n\nType:  Opaque\n\nData\n====\n${keys}${keys ? "\n" : ""}`, stderr: "", code: 0 };
    }
    if (args[0] === "apply") {
      if (!namespace) return { stdout: "", stderr: 'Error from server (NotFound): namespaces "vault" not found\n', code: 1 };
      const manager = args.find((a) => a.startsWith("--field-manager="))!.split("=")[1];
      const sent = JSON.parse(String(options.input));
      const keys = Object.keys(sent.data ?? {});
      for (const key of keys) {
        if (data.get(key) && data.get(key)!.manager !== manager)
          return { stdout: "", stderr: `Apply failed with 1 conflict: conflict with "kubectl-edit": .data.${key}\n`, code: 1 };
      }
      for (const [key, entry] of data) if (entry.manager === manager && !keys.includes(key)) data.delete(key);
      for (const key of keys) data.set(key, { value: Buffer.from(sent.data[key], "base64").toString(), manager });
      exists = true;
      return { stdout: "secret/offmenu-secrets serverside-applied\n", stderr: "", code: 0 };
    }
    throw new Error(`fake kubectl: unexpected ${args.join(" ")}`);
  };
  return { tool, calls, data };
}

const MARKER_A = "marker-a-0f3e";
const MARKER_B = "marker-b-71c2";

test("set: the one key as its own field manager, the value only on standard input; setting B keeps A, setting A again changes only A", async () => {
  const kubectl = fakeKubectl();
  await kubernetes.set("vault", "API_TOKEN", Buffer.from(MARKER_A), config, { kubectl: kubectl.tool });
  assert.deepEqual(kubectl.calls[0].args, ["apply", "--server-side", "--field-manager=offmenu-secret-API_TOKEN", "-f", "-"]);
  assert.equal(kubectl.calls[0].options.sensitive, true);
  assert.deepEqual(JSON.parse(String(kubectl.calls[0].options.input)), {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "offmenu-secrets", namespace: "vault" },
    type: "Opaque",
    data: { API_TOKEN: Buffer.from(MARKER_A).toString("base64") },
  });
  await kubernetes.set("vault", "DB_PASSWORD", Buffer.from(MARKER_B), config, { kubectl: kubectl.tool });
  assert.deepEqual([...kubectl.data.keys()].sort(), ["API_TOKEN", "DB_PASSWORD"]);
  await kubernetes.set("vault", "API_TOKEN", Buffer.from(`${MARKER_A}-2`), config, { kubectl: kubectl.tool });
  assert.equal(kubectl.data.get("API_TOKEN")!.value, `${MARKER_A}-2`);
  assert.equal(kubectl.data.get("DB_PASSWORD")!.value, MARKER_B);
  for (const { args } of kubectl.calls) assert.ok(!args.join(" ").includes("marker-"), "no value in an argument");
});

test("list: key names from kubectl describe, never a value; no Secret is no value for each; keys the manifest does not declare are named", async () => {
  const none = fakeKubectl();
  assert.deepEqual(await kubernetes.list("vault", ["API_TOKEN", "DB_PASSWORD"], config, { kubectl: none.tool }), {
    secrets: [
      { name: "API_TOKEN", secretId: "offmenu-secrets/API_TOKEN", state: "no_value", version: null, addedAt: null },
      { name: "DB_PASSWORD", secretId: "offmenu-secrets/DB_PASSWORD", state: "no_value", version: null, addedAt: null },
    ],
    undeclared: [],
  });
  assert.deepEqual(none.calls[0].args, ["describe", "secret", "offmenu-secrets", "--namespace", "vault"]);
  const some = fakeKubectl({ API_TOKEN: MARKER_A, OLD_KEY: MARKER_B });
  const listing = await kubernetes.list("vault", ["API_TOKEN", "DB_PASSWORD"], config, { kubectl: some.tool });
  assert.deepEqual(
    listing.secrets.map((s) => s.state),
    ["set", "no_value"],
  );
  assert.deepEqual(listing.undeclared, ["OLD_KEY"]);
  assert.ok(!JSON.stringify(listing).includes("marker-"));
  assert.ok(
    some.calls.every((c) => c.args[0] === "describe"),
    "list only describes",
  );
  // An answer kubectl describe would never give is an error, not an empty list.
  await assert.rejects(
    secretKeys(async () => ({ stdout: "Name: offmenu-secrets\n\nType:  Opaque\n", stderr: "", code: 0 }), "vault"),
    /no Data section/,
  );
  await assert.rejects(
    secretKeys(async () => ({ stdout: "", stderr: "error: You must be logged in\n", code: 1 }), "vault"),
    /failed: error: You must be logged in/,
  );
});

test("delete: removes that key only, by applying the key's manager with no data; a key with no value is left alone and nothing is applied", async () => {
  const kubectl = fakeKubectl({ API_TOKEN: MARKER_A, DB_PASSWORD: MARKER_B });
  assert.equal(await kubernetes.remove("vault", "API_TOKEN", config, { kubectl: kubectl.tool }), true);
  assert.deepEqual([...kubectl.data.keys()], ["DB_PASSWORD"]);
  const apply = kubectl.calls.find((c) => c.args[0] === "apply")!;
  assert.deepEqual(apply.args, ["apply", "--server-side", "--field-manager=offmenu-secret-API_TOKEN", "-f", "-"]);
  assert.deepEqual(JSON.parse(String(apply.options.input)), {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "offmenu-secrets", namespace: "vault" },
    type: "Opaque",
  });
  const before = kubectl.calls.length;
  assert.equal(await kubernetes.remove("vault", "API_TOKEN", config, { kubectl: kubectl.tool }), false);
  assert.ok(
    kubectl.calls.slice(before).every((c) => c.args[0] === "describe"),
    "no apply for a key with no value",
  );
  const empty = fakeKubectl();
  assert.equal(await kubernetes.remove("vault", "API_TOKEN", config, { kubectl: empty.tool }), false);
  assert.ok(
    empty.calls.every((c) => c.args[0] === "describe"),
    "no empty Secret is created",
  );
});

test("a key another manager holds, or a namespace that is not there: one line that names neither the value nor kubectl's output", async () => {
  const foreign = fakeKubectl({ API_TOKEN: MARKER_A }, { foreign: ["API_TOKEN"] });
  await assert.rejects(kubernetes.set("vault", "API_TOKEN", Buffer.from(MARKER_B), config, { kubectl: foreign.tool }), /held by another field manager/);
  await assert.rejects(kubernetes.remove("vault", "API_TOKEN", config, { kubectl: foreign.tool }), /still set: another field manager holds it/);
  const gone = fakeKubectl({}, { namespace: false });
  await assert.rejects(kubernetes.set("vault", "API_TOKEN", Buffer.from(MARKER_A), config, { kubectl: gone.tool }), /namespace does not exist yet/);
  const other: Tool = async () => ({ stdout: "", stderr: `the server echoed ${MARKER_A}\n`, code: 1 });
  const error = await kubernetes.set("vault", "API_TOKEN", Buffer.from(MARKER_A), config, { kubectl: other }).catch((e: Error) => e);
  assert.match(String(error), /output is withheld/);
  assert.ok(!String(error).includes(MARKER_A));
});

test("a Secret of another type is refused with a fixed line, and nothing of describe's output", async () => {
  const token = "marker-token-5be1";
  const describe =
    (type: string): Tool =>
    async () => ({
      stdout: `Name:         offmenu-secrets\nNamespace:    vault\n\nType:  ${type}\n\nData\n====\nca.crt:     1107 bytes\nnamespace:  5 bytes\ntoken:      ${token}\n`,
      stderr: "",
      code: 0,
    });
  for (const type of ["kubernetes.io/service-account-token", "kubernetes.io/dockerconfigjson", "Opaque2"]) {
    const error = await secretKeys(describe(type), "vault").catch((e: Error) => e);
    assert.equal(String(error), "Error: Secret offmenu-secrets in vault is not of type Opaque; offmenu reads and writes only an Opaque Secret there", type);
  }
  const untyped: Tool = async () => ({ stdout: `Name: offmenu-secrets\n\nData\n====\ntoken: ${token}\n`, stderr: "", code: 0 });
  const error = await secretKeys(untyped, "vault").catch((e: Error) => e);
  assert.match(String(error), /is not of type Opaque/);
  assert.ok(!String(error).includes(token));
  await assert.rejects(kubernetes.list("vault", ["API_TOKEN"], config, { kubectl: describe("kubernetes.io/service-account-token") }), /not of type Opaque/);
});

test("delete removes a key the manifest no longer declares, and only that key", async () => {
  const kubectl = fakeKubectl({ API_TOKEN: MARKER_A, OLD_KEY: MARKER_B });
  assert.equal(await kubernetes.remove("vault", "OLD_KEY", config, { kubectl: kubectl.tool }), true);
  assert.deepEqual([...kubectl.data.keys()], ["API_TOKEN"]);
});

test("no kubectl, no call: the provider never falls back to a default kubeconfig", async () => {
  await assert.rejects(
    kubernetes.set("vault", "API_TOKEN", Buffer.from(MARKER_A), config, {}),
    /no kubectl bound to the installation's kubeconfig and context/,
  );
  await assert.rejects(kubernetes.list("vault", ["API_TOKEN"], config, {}), /no kubectl bound/);
  assert.equal(KUBERNETES_SECRET.secretName, "offmenu-secrets");
});
