// Run: mise exec -- npx vitest run platform/egress/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import type { PlatformConfig } from "../../generator/records.ts";
import { BLOCKLIST_PATH, COREFILE_PATH, LOG_FORMAT, parseBlocklist, renderCorefile } from "./render.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFileSync(here(path), "utf8");
const zones = parseBlocklist(readFileSync(BLOCKLIST_PATH, "utf8"));

test("Corefile is rendered from blocklist.txt (rerun render.ts after editing the list)", () => {
  assert.equal(readFileSync(COREFILE_PATH, "utf8"), renderCorefile(zones));
});

test("the blocklist covers the known tunnel services", () => {
  for (const zone of [
    "ngrok-agent.com",
    "ngrok-free.app",
    "ngrok.io",
    "trycloudflare.com",
    "argotunnel.com",
    "loca.lt",
    "localtunnel.me",
    "serveo.net",
    "localhost.run",
    "lhr.life",
    "ts.net",
    "tailscale.com",
    "pinggy.io",
    "bore.pub",
    "zrok.io",
  ]) {
    assert.ok(zones.includes(zone), zone);
  }
  // Never a zone so wide that ordinary traffic breaks.
  for (const zone of zones) {
    assert.ok(!["com", "net", "io", "app", "dev", "cloudflare.com", "visualstudio.com", "github.com", "googleapis.com"].includes(zone), zone);
  }
});

test("parseBlocklist: comments and blanks ignored; bad, duplicate and nested zones refused", () => {
  assert.deepEqual(parseBlocklist("# c\n\n  ngrok.io  \nbore.pub\n"), ["ngrok.io", "bore.pub"]);
  assert.throws(() => parseBlocklist("Ngrok.io\n"), /not a lowercase DNS zone/);
  assert.throws(() => parseBlocklist("*.ngrok.io\n"), /not a lowercase DNS zone/);
  assert.throws(() => parseBlocklist("ngrok.io.\n"), /not a lowercase DNS zone/);
  assert.throws(() => parseBlocklist("ngrok io\n"), /not a lowercase DNS zone/);
  assert.throws(() => parseBlocklist("ngrok.io\nngrok.io\n"), /duplicate ngrok.io/);
  assert.throws(() => parseBlocklist("ngrok.io\nx.ngrok.io\n"), /x.ngrok.io is already blocked by ngrok.io/);
  assert.throws(() => parseBlocklist("# nothing\n"), /empty/);
});

test("renderCorefile: block before forward, log with client namespace and pod, kubernetes plugin for metadata only", () => {
  const corefile = renderCorefile(["a.example", "b.example"]);
  const order = [
    "metadata",
    "log . ",
    "template ANY ANY a.example b.example {",
    "rcode NXDOMAIN",
    "kubernetes offmenu-dns.invalid {",
    "pods verified",
    "forward . /etc/resolv.conf",
  ];
  let at = -1;
  for (const needle of order) {
    const next = corefile.indexOf(needle, at + 1);
    assert.ok(next > at, needle);
    at = next;
  }
  assert.match(LOG_FORMAT, /ns=\{\/kubernetes\/client-namespace\} pod=\{\/kubernetes\/client-pod-name\}/);
  assert.doesNotMatch(renderCorefile(["a.example"], { kubernetes: false }), /^ *kubernetes /m);
});

test("manifests agree with each other and with generator/platform.json", () => {
  const platform = JSON.parse(read("../../generator/platform.json")) as PlatformConfig;
  const service = read("./service.yaml");
  assert.match(service, new RegExp(`^  clusterIP: ${platform.dnsForwarder.clusterIP.replaceAll(".", "\\.")}$`, "m"));
  for (const file of ["namespace.yaml", "rbac.yaml", "service.yaml", "deployment.yaml", "networkpolicies.yaml"]) {
    for (const ns of read(`./${file}`).matchAll(/^ +namespace: (\S+)$/gm)) assert.equal(ns[1], platform.dnsForwarder.namespace, file);
  }
  const deployment = read("./deployment.yaml");
  assert.match(deployment, /image: registry\.k8s\.io\/coredns\/coredns:v[0-9.]+@sha256:[0-9a-f]{64}$/m);
  assert.match(deployment, /readOnlyRootFilesystem: true/);
  assert.match(deployment, /allowPrivilegeEscalation: false/);
  assert.match(deployment, /drop: \[ALL\]\n\s+add: \[NET_BIND_SERVICE\]/);
  assert.match(read("./kustomization.yaml"), /files:\n\s+- Corefile/);
  // The port-53 ClusterNetworkPolicy (Preview API) is applied on its own, never with the rest.
  assert.doesNotMatch(read("./kustomization.yaml"), /deny-outside-dns/);
});
