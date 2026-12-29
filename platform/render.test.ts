// Run: mise exec -- npx vitest run platform/render.test.ts
// The checked-in platform files are their templates rendered with today's
// configuration, byte for byte; with a made-up company's configuration (examples/config/acme.json)
// the rendered tree names nothing of the live installation,
// except what every installation shares (ALLOWED_ROWS), the few lines in ALLOWED_IN_FILE, and the
// files not templated yet (NOT_TEMPLATED); the lists are in infra/scripts/oss-allowances.ts, which
// infra/scripts/oss-check.ts uses too.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { inventoryHits } from "../config/assumptions.ts";
import { loadConfig } from "../config/load.ts";
import { ALLOWED_IN_FILE, ALLOWED_ROWS, NOT_TEMPLATED } from "../infra/scripts/oss-allowances.ts";
import { check, layoutParts, main, render, renderText, templates, templateValues, TWINGATE_ONLY, writeTree } from "./render.ts";
import type { PlatformConfig } from "../generator/records.ts";

/** The placeholder twingate group the local profile does without (the cloud templates name the group). */
const PLACEHOLDER_TWINGATE = {
  namespace: "offmenu-no-twingate",
  gatewayRef: { name: "none", namespace: "offmenu-no-twingate" },
  wildcardResourceRef: { name: "none", namespace: "offmenu-no-twingate" },
  downstream: { port: 443, tlsMode: "TLS13" },
  upstream: { port: 80, tlsMode: "NONE" },
  tenantHost: "twingate.invalid",
  network: "none",
  apiUrl: "https://none.twingate.invalid/api/graphql/",
  remoteNetwork: "none",
  gatewayCertificateAuthority: "none",
  platformGroup: "none",
};

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TODAY = loadConfig({ path: here("../generator/platform.json") });
const ACME = loadConfig({ path: here("../examples/config/acme.json") });

function files(root: string, dir: string = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(root, join(dir, e.name)) : [relative(root, join(dir, e.name))]));
}

/** Every inventory row the rendered tree under `root` still matches, outside the allowances, as "<file>: <hit>". */
export function treeHits(root: string): string[] {
  return files(root)
    .filter((path) => !NOT_TEMPLATED.some((pattern) => pattern.test(path)))
    .sort()
    .flatMap((path) => inventoryHits(readFileSync(join(root, path), "utf8"), { ...ALLOWED_ROWS, ...ALLOWED_IN_FILE[path] }).map((hit) => `${path}: ${hit}`));
}

test("every checked-in platform file with a template is that template rendered with today's configuration", () => {
  assert.ok(templates().length > 0);
  assert.deepEqual(check(TODAY), []);
});

test("rendering with the acme configuration names nothing of this installation", () => {
  const out = mkdtempSync(join(tmpdir(), "render-acme-"));
  try {
    writeTree(ACME, out);
    assert.deepEqual(treeHits(out), []);
    // Each allowance is still needed: the line it allows is still there.
    for (const [path, rows] of Object.entries(ALLOWED_IN_FILE)) {
      const hits = inventoryHits(readFileSync(join(out, path), "utf8"), ALLOWED_ROWS).map((hit) => hit.split(" ")[0]);
      for (const row of Object.keys(rows)) assert.ok(hits.includes(row), `${path}: ${row} is allowed but no longer matches; remove the allowance`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a value of today's put back into an acme render is found", () => {
  const out = mkdtempSync(join(tmpdir(), "render-acme-"));
  try {
    writeTree(ACME, out);
    const file = join(out, "flux/sync.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace(`offmenu-manifests-${ACME.gcp!.project}`, "offmenu-manifests-not-a-google-project"));
    assert.match(treeHits(out).join("\n"), /^flux\/sync\.yaml: A1 /m);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the acme render differs from today's in every template that names a value acme sets differently", () => {
  const today = render(TODAY);
  const acme = render(ACME);
  assert.deepEqual([...acme.keys()], [...today.keys()]);
  const same = [...today].filter(([path, text]) => acme.get(path) === text).map(([path]) => path);
  assert.deepEqual(same, []);
});

test("the admission policies for acme: acme's prefix, registry and domain where today's has today's, and nothing else differs", () => {
  // Compared in the same layout, acme's.
  const today = render({ ...TODAY, flux: ACME.flux });
  const acme = render(ACME);
  for (const path of ["flux/admission/policy.yaml", "sleep/admission.yaml"]) {
    // A storage part spans lines, so each is inlined (its raw text, as gcs holds it) before lines are matched.
    // The secrets parts likewise, as secret-manager holds them.
    // The identity parts likewise, as twingate holds them.
    const cloudProvider = { storage: "gcs", secrets: "secret-manager", identity: "twingate" } as const;
    const partFile = (kind: "storage" | "secrets" | "identity", name: string) =>
      [`../providers/${kind}/parts/${cloudProvider[kind]}/cloud/${name}`, `../providers/${kind}/parts/${cloudProvider[kind]}/${name}`]
        .map(here)
        .find((file) => existsSync(file));
    // The Flux layout parts likewise, as the single layout holds them.
    const template = readFileSync(here(`./${path}.tmpl`), "utf8")
      .replace(/\{\{provider:(storage|secrets|identity):([a-z0-9-]+)\??\}\}/g, (_, kind: "storage" | "secrets" | "identity", name: string) =>
        partFile(kind, name) ? readFileSync(partFile(kind, name)!, "utf8") : "",
      )
      .replace(/\{\{layout:([a-z0-9-]+)\}\}/g, (_, name: string) => readFileSync(here(`./flux/layouts/single/${name}`), "utf8"))
      .split("\n");
    const a = today.get(path)!.split("\n");
    const b = acme.get(path)!.split("\n");
    assert.equal(b.length, a.length, path);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) assert.match(template[i], /\{\{[A-Za-z]/, `${path}:${i + 1} differs but its template line names no key`);
      for (const key of ["annotationPrefix", "registry", "domain"] as const) {
        const count = (line: string, value: string) => line.split(value).length - 1;
        assert.equal(count(b[i], ACME[key]), count(a[i], TODAY[key]), `${path}:${i + 1}: ${key}`);
      }
    }
    for (const key of ["annotationPrefix", "registry", "domain"] as const) assert.ok(!acme.get(path)!.includes(TODAY[key]), `${path}: today's ${key}`);
  }
  assert.ok(acme.get("flux/admission/policy.yaml")!.includes(`'${ACME.registry}'`));
  assert.ok(acme.get("sleep/admission.yaml")!.includes(`'${ACME.annotationPrefix}asleep-since'`));
});

test("rendering is deterministic", () => {
  const a = mkdtempSync(join(tmpdir(), "render-a-"));
  const b = mkdtempSync(join(tmpdir(), "render-b-"));
  try {
    writeTree(ACME, a);
    writeTree(ACME, b);
    const list = files(a).sort();
    assert.deepEqual(files(b).sort(), list);
    for (const path of list) assert.equal(readFileSync(join(a, path), "utf8"), readFileSync(join(b, path), "utf8"), path);
    assert.ok(!list.some((path) => path.endsWith(".tmpl")));
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("an unknown key, a malformed placeholder or a template with no key is one line naming the file", () => {
  const values = templateValues(TODAY);
  assert.throws(() => renderText("a: 1\nb: {{gcp.projet}}\n", values, "platform/x.yaml.tmpl"), {
    message: "platform/x.yaml.tmpl:2: {{gcp.projet}}: not a configuration key",
  });
  assert.throws(() => renderText("b: {{gcp.project}\n", values, "platform/x.yaml.tmpl"), {
    message: 'platform/x.yaml.tmpl:1: "{{gcp.project}": not a placeholder ({{<key>}} or {{local:<name>}})',
  });
  assert.throws(() => renderText("b: {{gcp.labels}}\n", values, "platform/x.yaml.tmpl"), {
    message: "platform/x.yaml.tmpl:1: {{gcp.labels}}: not a configuration key",
  });
  assert.throws(() => renderText("b: 1\n", values, "platform/x.yaml.tmpl"), {
    message: "platform/x.yaml.tmpl: names no configuration key, so it need not be a template",
  });
});

test("Go and Helm templates ({{ key }}, with a space) pass through unchanged", () => {
  const values = templateValues(TODAY);
  assert.equal(renderText('h: "{{ jwt }}"\np: {{gcp.project}}\n', values, "t"), `h: "{{ jwt }}"\np: ${TODAY.gcp!.project}\n`);
});

test("forms: the labels, the kubernetes Service and the range that holds the cluster's ranges", () => {
  const today = templateValues(TODAY);
  assert.equal(today.get("render.gcpLabels"), "deployment=offmenu,keep=true,owner=platform-owner");
  assert.equal(today.get("render.kubernetesServiceIP"), "10.22.0.1");
  assert.equal(today.get("render.clusterRanges"), "10.20.0.0/14");
  const acme = templateValues(ACME);
  assert.equal(acme.get("render.gcpLabels"), "team=platform,cost-center=tools");
  assert.equal(acme.get("render.kubernetesServiceIP"), "10.96.0.1");
  assert.equal(acme.get("render.clusterRanges"), "10.64.0.0/10");
});

test("the command line: --get for scripts, --check, and --write refuses another configuration", () => {
  const lines: string[] = [];
  const errors: string[] = [];
  assert.equal(
    main(
      ["--get", "cluster.context"],
      (l) => lines.push(l),
      (l) => errors.push(l),
    ),
    0,
  );
  assert.equal(
    main(
      ["--config", here("../examples/config/acme.json"), "--get", "gcp.project"],
      (l) => lines.push(l),
      (l) => errors.push(l),
    ),
    0,
  );
  assert.deepEqual(lines, ["offmenu", "acme-offmenu"]);
  assert.equal(
    main(
      ["--get", "gcp.nope"],
      () => {},
      (l) => errors.push(l),
    ),
    1,
  );
  assert.equal(
    main(
      ["--check"],
      (l) => lines.push(l),
      (l) => errors.push(l),
    ),
    0,
  );
  assert.equal(
    main(
      ["--config", here("../examples/config/acme.json"), "--write"],
      () => {},
      (l) => errors.push(l),
    ),
    1,
  );
  assert.equal(
    main(
      ["--check", "--write"],
      () => {},
      (l) => errors.push(l),
    ),
    2,
  );
  assert.deepEqual(errors.slice(0, 1), ["gcp.nope: not a configuration key"]);
  assert.match(errors[1], /^--write renders only generator\/platform\.json; use --out <dir> for another configuration$/);
});

test("a stale checked-in file is reported by name", () => {
  const root = mkdtempSync(join(tmpdir(), "render-root-"));
  try {
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, "a/x.yaml.tmpl"), "p: {{gcp.project}}\n");
    writeFileSync(join(root, "a/x.yaml"), "p: other\n");
    writeFileSync(join(root, "a/y.yaml.tmpl"), "r: {{gcp.region}}\n");
    assert.deepEqual(check(TODAY, root), [
      "platform/a/x.yaml: differs from platform/a/x.yaml.tmpl rendered",
      "platform/a/y.yaml: missing (render it with --write)",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The local profile. A cloud render
// never reads platform/local/; a local render lays it over the tree and fills {{local:<name>}}.

const LOCAL = loadConfig({ path: here("../examples/config/local.json") });

/** A small platform tree: a template with a part, and a local folder with an overlay, an added file, a part and a template a cloud render must not read. */
function fakeTree(): string {
  const root = mkdtempSync(join(tmpdir(), "render-profile-"));
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write("a.yaml.tmpl", "domain: {{domain}}{{local:extra}}\n");
  write("a.yaml", "domain: offmenu.int\n");
  write("b.txt", "plain\n");
  write("c.yaml.tmpl", "port: {{cluster.apiServerPort}}\n");
  write("local/c.yaml.tmpl", "port: {{cluster.apiServerPort}} # local\n");
  write("local/identity/new.yaml.tmpl", "port: {{local.port}}\n");
  write("local/identity/plain.txt", "local only\n");
  write("local/parts/extra", "\nissuer: {{jwt.issuer}}");
  return root;
}

test("a cloud render reads nothing from platform/local/: no file, no template, no part", () => {
  const root = fakeTree();
  const out = mkdtempSync(join(tmpdir(), "render-cloud-"));
  try {
    // A template there that would not render (an unknown key) is never read either.
    writeFileSync(join(root, "local/identity/broken.yaml.tmpl"), "x: {{no.such.key}}\n");
    assert.deepEqual(templates(root), ["a.yaml.tmpl", "c.yaml.tmpl"]);
    writeTree(TODAY, out, root);
    assert.deepEqual(files(out).sort(), ["a.yaml", "b.txt", "c.yaml"]);
    assert.equal(readFileSync(join(out, "a.yaml"), "utf8"), "domain: offmenu.int\n");
    assert.equal(readFileSync(join(out, "c.yaml"), "utf8"), "port: 443\n");
    assert.deepEqual(check(TODAY, root), ["platform/c.yaml: missing (render it with --write)"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("a local render lays platform/local/ over the tree and fills each {{local:<name>}} with its part", () => {
  const root = fakeTree();
  const out = mkdtempSync(join(tmpdir(), "render-local-"));
  try {
    assert.deepEqual(templates(root, "local"), ["a.yaml.tmpl", "c.yaml.tmpl", "identity/new.yaml.tmpl"]);
    writeTree(LOCAL, out, root);
    assert.deepEqual(files(out).sort(), ["a.yaml", "b.txt", "c.yaml", "identity/new.yaml", "identity/plain.txt"]);
    assert.equal(readFileSync(join(out, "a.yaml"), "utf8"), "domain: offmenu.localhost\nissuer: offmenu-local\n");
    assert.equal(readFileSync(join(out, "c.yaml"), "utf8"), "port: 6443 # local\n");
    assert.equal(readFileSync(join(out, "identity/new.yaml"), "utf8"), "port: 80\n");
    rmSync(join(root, "local/parts/extra"));
    assert.throws(() => render(LOCAL, root), { message: "platform/a.yaml.tmpl:1: {{local:extra}}: no file platform/local/parts/extra" });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("on the real tree, a cloud render writes exactly the files outside platform/local/, and --check refuses the local profile", () => {
  const out = mkdtempSync(join(tmpdir(), "render-cloud-real-"));
  try {
    writeTree(TODAY, out);
    // The Flux layout parts are never part of the rendered tree.
    const expected = files(here("."))
      .filter((path) => !path.startsWith("local/") && !path.startsWith("flux/layouts/") && !path.endsWith(".tmpl"))
      .sort();
    assert.deepEqual(files(out).sort(), expected);
    assert.ok(!files(out).some((path) => path.startsWith("local/") || path.startsWith("parts/") || path.startsWith("identity/")));
    const errors: string[] = [];
    assert.equal(
      main(
        ["--config", here("../examples/config/local.json"), "--check"],
        () => {},
        (line) => errors.push(line),
      ),
      1,
    );
    assert.match(errors.join("\n"), /^--check compares the checked-in files, which are a cloud configuration's/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

/** The documents of a rendered YAML stream by `<kind>/<metadata.name>`. */
const documents = (text: string): Map<string, string> =>
  new Map(text.split("\n---\n").map((doc) => [`${/^kind: (\S+)$/m.exec(doc)?.[1]}/${/^metadata:\n(?: {2}\S.*\n)*? {2}name: (\S+)$/m.exec(doc)?.[1]}`, doc]));

// Each overlay that replaces a platform file: the documents it changes (`<kind>/<name>` in the cloud
// file and in the local one), and why. Every other document must be the same text in both renders.
const OVERLAYS: Record<string, { replaces: string[]; with: string[]; why: string }> = {
  "envoy/networkpolicies/envoy-gateway-system.yaml": {
    replaces: ["NetworkPolicy/proxy-ingress-from-none", "NetworkPolicy/proxy-egress", "NetworkPolicy/proxy-egress-jwks"],
    with: ["NetworkPolicy/proxy-ingress-from-standin", "NetworkPolicy/proxy-egress", "NetworkPolicy/proxy-egress-jwks"],
    why: "the stand-in sits where the Twingate Gateway sits, and serves the key set inside the cluster (quickstart design); the stand-in's and the S3 server's namespaces are never app namespaces",
  },
  "flux/applier.yaml": {
    replaces: ["ServiceAccount/offmenu-applier", "Role/offmenu-applier-twingate", "RoleBinding/offmenu-applier-twingate"],
    with: ["ServiceAccount/offmenu-applier"],
    why: "no Twingate kind in the local profile, so no rights in a Twingate namespace (which does not exist there); the header comment says so",
  },
  "flux/networkpolicies.yaml": {
    replaces: ["NetworkPolicy/source-controller-egress-gcs"],
    with: ["NetworkPolicy/source-controller-egress-storage"],
    why: "source-controller reads the S3 server's pods on 4443, never the metadata server or a public address",
  },
};

test("a local overlay of a platform file differs from that file's local render only in the documents it names", () => {
  const out = mkdtempSync(join(tmpdir(), "render-overlay-"));
  try {
    writeTree(LOCAL, out);
    // The cloud files name the twingate group, which the local profile has not. The base render takes
    // the placeholder group the local profile held until then; the documents that name it are the ones each overlay replaces.
    const values = templateValues({ ...LOCAL, twingate: PLACEHOLDER_TWINGATE } as PlatformConfig);
    const overlays = files(here("./local"))
      .filter((path) => !path.startsWith("parts/"))
      .map((path) => path.replace(/\.tmpl$/, ""))
      .filter((path) => templates().includes(`${path}.tmpl`));
    assert.deepEqual(overlays.sort(), Object.keys(OVERLAYS).sort());
    for (const [path, { replaces, with: added }] of Object.entries(OVERLAYS)) {
      // Both with the local configuration's Flux layout parts.
      const base = documents(
        renderText(readFileSync(here(`./${path}.tmpl`), "utf8"), values, path, new Map(), new Map(), null, "", null, "", "", layoutParts(LOCAL, values)),
      );
      const over = documents(readFileSync(join(out, path), "utf8"));
      for (const [name, doc] of base) if (!replaces.includes(name)) assert.equal(over.get(name), doc, `${path}: ${name}`);
      for (const name of over.keys()) assert.ok(base.has(name) || added.includes(name), `${path}: ${name} is added but not listed`);
      for (const name of replaces) assert.ok(base.has(name), `${path}: ${name} is not in the platform file`);
      for (const name of added) assert.ok(over.has(name), `${path}: ${name} is not in the overlay`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the local render: every template renders, the admission policy admits allow-storage-egress and sets http, port 6443 for the API server", () => {
  const local = render(LOCAL);
  const today = render(TODAY);
  // The S3 server's manifests exist only locally, and the folders that name the twingate group only in
  // the cloud. flux/applier.yaml is a template in the local overlay too (the Flux layout parts).
  assert.deepEqual(
    [...local.keys()],
    [...[...today.keys()].filter((path) => !TWINGATE_ONLY.some((dir) => path.startsWith(`${dir}/`))), "kind.yaml", "storage/storage.yaml"].sort(),
  );
  const policy = local.get("flux/admission/policy.yaml")!;
  assert.ok(policy.includes("|| (object.metadata.name == 'allow-storage-egress'"));
  assert.ok(policy.includes("f.requestHeaderModifier.set[0].value == 'http')"));
  assert.ok(!today.get("flux/admission/policy.yaml")!.includes("allow-storage-egress"));
  // The fetch sidecar's endpoint and S3 mode, and the Litestream containers' placeholder pair, exactly
  // the configured ones (the s3 local parts); none of it in a cloud render.
  assert.ok(policy.includes(": c.args == [variables.staticBucket, request.namespace, variables.s3Endpoint, 's3']) &&"));
  assert.ok(policy.includes("expression: \"'http://storage.offmenu-storage.svc.cluster.local:4443'\""));
  assert.ok(policy.includes("[{'name': 'AWS_ACCESS_KEY_ID', 'value': 'offmenu-local-unsigned'},"));
  assert.ok(policy.includes("[s3-litestream] "));
  for (const absent of ["STORAGE_EMULATOR_HOST", "litestream-env", "storage.offmenu-storage", "request.namespace,", "offmenu-local-unsigned"]) {
    assert.ok(!today.get("flux/admission/policy.yaml")!.includes(absent), absent);
  }
  assert.ok(today.get("flux/admission/policy.yaml")!.includes(": c.args == [variables.staticBucket, request.namespace]) &&"));
  for (const path of ["flux/networkpolicies.yaml", "envoy/networkpolicies/envoy-gateway-system.yaml", "sleep/networkpolicies.yaml"]) {
    assert.match(local.get(path)!, /cidr: 192\.0\.2\.2\/32\n\s+ports:\n\s+- protocol: TCP\n\s+port: 6443\n/, path);
  }
  const envoy = local.get("envoy/networkpolicies/envoy-gateway-system.yaml")!;
  assert.ok(!envoy.includes("0.0.0.0/0"), "no public egress for Envoy in the local profile");
  assert.ok(envoy.includes("values: [envoy-gateway-system, twingate, twingate-connector, offmenu-identity, offmenu-storage]"));
});

test("The S3 server's manifests are local only, pinned, not an app namespace, ClusterIP, and no Flux patch remains", () => {
  const local = render(LOCAL);
  const server = local.get("storage/storage.yaml")!;
  assert.ok(server.includes("image: docker.io/chrislusf/seaweedfs:4.54@sha256:4b42c212543a0acd4c0e675215ecdcaf62a186ef98def76c7e12701871222d15"));
  const namespace = server.split("\n---\n")[0].replace(/^#.*$/gm, "");
  assert.ok(namespace.includes("kind: Namespace") && !namespace.includes("part-of"), "the namespace is not an app namespace");
  assert.deepEqual(
    [...server.matchAll(/^kind: NetworkPolicy\nmetadata:\n {2}name: (\S+)/gm)].map((m) => m[1]),
    ["default-deny", "allow-ingress-from-flux", "allow-ingress-from-apps"],
    "no opening for the stand-in, which does not read storage",
  );
  assert.ok(!server.includes("standin"));
  assert.match(server, /^kind: Service\n[^]*?\n {2}type: ClusterIP\n/m);
  assert.ok(!/nodePort|LoadBalancer|externalIPs|hostPort|hostNetwork/.test(server), "no address outside the cluster");
  assert.ok(server.includes("automountServiceAccountToken: false") && server.includes("readOnlyRootFilesystem: true"));
  assert.ok(server.includes("- -ip.bind=127.0.0.1") && server.includes("- -s3.config=/etc/seaweedfs/s3.json"));
  assert.ok(server.includes("secretName: storage-config"), "the sign-in comes from a Secret up writes, not from this file");
  assert.ok(!local.has("flux/source-controller-storage.yaml") && !local.has("storage/emulator.yaml"));
  for (const cloud of [render(TODAY), render(loadConfig({ path: here("../examples/config/acme.json") }))]) {
    assert.ok(![...cloud.keys()].some((path) => path.startsWith("storage/") || path === "flux/source-controller-storage.yaml"));
  }
  assert.ok(local.get("flux/sync.yaml")!.includes("provider: generic"), "Flux's Bucket source is S3's generic provider");
  assert.ok(!/^ +secretRef:/m.test(local.get("flux/sync.yaml")!), "unsigned: no key in flux-system");
});

test("Kind's port mapping is on 127.0.0.1 only, and Flux reads only the emulator, locally", () => {
  const local = render(LOCAL);
  const kind = local.get("kind.yaml")!;
  assert.deepEqual(
    [...kind.matchAll(/listenAddress: "([^"]*)"/g)].map((m) => m[1]),
    ["127.0.0.1"],
  );
  assert.deepEqual(
    [...kind.matchAll(/hostPort: (\d+)/g)].map((m) => m[1]),
    [String(LOCAL.local!.port)],
  );
  assert.ok(kind.includes("containerPort: 30080") && kind.includes('config_path = "/etc/containerd/certs.d"'));
  assert.equal([...kind.matchAll(/^ {2}- role: /gm)].length, 1, "one node");
  const flux = local.get("flux/networkpolicies.yaml")!;
  for (const absent of ["0.0.0.0/0", "169.254.169.254", "169.254.169.252", "source-controller-egress-gcs"]) assert.ok(!flux.includes(absent), absent);
  assert.match(
    flux,
    /name: source-controller-egress-storage[^]*kubernetes\.io\/metadata\.name: offmenu-storage[^]*app\.kubernetes\.io\/name: storage[^]*port: 4443\n$/,
  );
  for (const cloud of [render(TODAY), render(ACME)]) {
    assert.ok(!cloud.has("kind.yaml"));
    assert.ok(cloud.get("flux/networkpolicies.yaml")!.includes("source-controller-egress-gcs"));
  }
});
