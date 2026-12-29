// Run: mise exec -- npx vitest run platform/render-secrets.test.ts
// The secrets parts of the render ({{provider:secrets:<name>}}, providers/secrets/parts/).
// secret-manager renders today's text (render.test.ts and --check hold that); kubernetes renders its admission rules;
// none renders no tier 1 at all. Whatever the provider, the applier's
// role has no Secret rights.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import type { PlatformConfig } from "../generator/records.ts";
import { asUpWrites } from "../generator/testdata/local/outputs.ts";
import { kubernetesConfig } from "../providers/secrets/testdata/kubernetes.ts";
import { render, renderText, templateValues, writeTree } from "./render.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../generator/platform.json") });
const ACME = loadConfig({ path: here("../examples/config/acme.json") });
const policyOf = (config: PlatformConfig) => render(config).get("flux/admission/policy.yaml")!;
const CORE_RESOURCES = /resources: \[namespaces, serviceaccounts, resourcequotas, limitranges, services, persistentvolumeclaims(, secrets)?\]/;

test("secret-manager (the cloud default): the fetcher's rule, its script and the proxy's two ports; no Secret volume, Secrets not even matched", () => {
  const policy = policyOf(TODAY);
  assert.ok(policy.includes("[tier1-secrets] the secrets fetcher"));
  assert.ok(policy.includes("    - name: secretsScript\n"));
  assert.ok(policy.includes("r.ports.exists(p, p.port == 3128) && r.ports.exists(p, p.port == 3129)"));
  assert.equal(CORE_RESOURCES.exec(policy)?.[1], undefined);
  assert.ok(policy.includes("k in ['name', 'emptyDir', 'persistentVolumeClaim', 'projected']"));
  for (const rule of ["[secret-volume]", "[secret-mount]", "[secret-objects]", "[secrets-fetcher]", "[tier1-none]"]) assert.ok(!policy.includes(rule), rule);
  assert.ok(policy.includes("[secret-refs]"), "for every provider");
});

test("kubernetes (the local profile): Secret operations matched and refused, the exact Secret volume, its mounts, no fetcher, one proxy port", () => {
  const policy = policyOf(kubernetesConfig());
  assert.equal(CORE_RESOURCES.exec(policy)?.[1], ", secrets");
  assert.ok(policy.includes("    - expression: variables.kind != 'Secret'\n      message: \"[secret-objects]"));
  assert.ok(policy.includes("k in ['name', 'emptyDir', 'persistentVolumeClaim', 'projected', 'secret']"));
  assert.ok(policy.includes("v.secret.secretName == 'offmenu-secrets'"));
  assert.ok(policy.includes("v.secret.defaultMode == 256"));
  assert.ok(policy.includes("(!has(v.secret.optional) || v.secret.optional == false)"));
  assert.ok(policy.includes("variables.tier1Ns && object.metadata.name == request.namespace && !variables.isProxyDeployment"));
  assert.ok(policy.includes("c.name == 'release' || !has(c.volumeMounts)"));
  assert.ok(policy.includes("m.mountPath == '/var/run/offmenu/secrets' &&\n            has(m.readOnly) && m.readOnly == true"));
  assert.ok(policy.includes("p.port == 3128 && !has(p.endPort)))\n        : false"));
  for (const gone of ["[tier1-secrets] the secrets fetcher", "secretsScript", "p.port == 3129", "[tier1-none]"]) assert.ok(!policy.includes(gone), gone);
  for (const rule of ["[secret-refs]", "[secrets-fetcher]", "[secret-volume]", "[secret-mount]"]) assert.ok(policy.includes(rule), rule);
});

test("none (the local default ): no namespace may carry the tier label, no fetcher, no proxy policy", () => {
  const policy = policyOf({ ...asUpWrites(), providers: { ...asUpWrites().providers, secrets: "none" } });
  assert.ok(policy.includes("[tier1-none] providers.secrets is none"));
  assert.ok(policy.includes('    - name: proxyPortsOk\n      expression: "false"'));
  assert.equal(CORE_RESOURCES.exec(policy)?.[1], undefined);
  for (const gone of ["[tier1-secrets] the secrets fetcher", "secretsScript", "[secret-volume]", "'secret'"]) assert.ok(!policy.includes(gone), gone);
});

test("the applier's role keeps no Secret rights, in every render: no secrets resource, no wildcard, no Role or binding beside its own", () => {
  for (const config of [TODAY, ACME, asUpWrites(), kubernetesConfig()]) {
    // The local profile's applier is platform/local/flux/applier.yaml, laid over the tree: read the tree as written.
    const out = mkdtempSync(join(tmpdir(), "offmenu-applier-"));
    let applier: string;
    try {
      writeTree(config, out);
      applier = readFileSync(join(out, "flux/applier.yaml"), "utf8");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
    const docs = applier.split(/^---$/m);
    for (const doc of docs.filter((d) => /^kind: (Cluster)?Role$/m.test(d))) {
      assert.ok(!/\bsecrets\b/.test(doc.replace(/^#.*$/gm, "")), `${config.profile}: a role names secrets:\n${doc}`);
      assert.ok(!doc.includes("*"), `${config.profile}: a wildcard:\n${doc}`);
    }
    const bound = docs.filter((d) => /^kind: (Cluster)?RoleBinding$/m.test(d) && /name: offmenu-applier\n\s+namespace: flux-system/.test(d));
    assert.deepEqual(
      bound.map((d) => /roleRef:[\s\S]*?name: (\S+)/.exec(d)?.[1]),
      config.profile === "cloud" ? ["offmenu-applier", "offmenu-applier-twingate"] : ["offmenu-applier"],
      config.profile,
    );
  }
});

test("a secrets part the chosen provider lacks is an error, unless the template marks it optional", () => {
  const values = templateValues(TODAY);
  assert.throws(
    () =>
      renderText(
        "x: 1\n{{provider:secrets:admission-rules}}\n",
        values,
        "platform/x.yaml.tmpl",
        null,
        new Map(),
        new Map(),
        "",
        new Map(),
        "providers/secrets/parts/kubernetes/[local/]",
      ),
    /platform\/x\.yaml\.tmpl:2: \{\{provider:secrets:admission-rules\}\}: no part providers\/secrets\/parts\/kubernetes\/\[local\/\]admission-rules/,
  );
  assert.equal(
    renderText("x: 1\n{{provider:secrets:admission-rules?}}\n", values, "platform/x.yaml.tmpl", null, new Map(), new Map(), "", new Map(), ""),
    "x: 1\n\n",
  );
  assert.equal(
    renderText("x: [a{{provider:secrets:r?}}]\n", values, "platform/x.yaml.tmpl", null, new Map(), new Map(), "", new Map([["r", ", b"]]), ""),
    "x: [a, b]\n",
  );
});
