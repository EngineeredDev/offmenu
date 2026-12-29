// Run: mise exec -- npx vitest run generator/storage-s3.test.ts
// Generated pods on the `s3` storage provider (providers/storage/pod/s3.ts), through generate()
// with configurations the loader takes, and checkInvariants' refusal of each bad variant:
// the aws volume in an app's own container, another audience, a token over an hour, a static key or a Secret
// reference, a role of another app or account, an endpoint other than the configured one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { settingsFrom } from "../manifest/settings.ts";
import { validateAll } from "../manifest/validate.ts";
import { S3_APP_ENV_REFUSED } from "../providers/storage/pod/s3.ts";
import { s3Cloud, s3Local } from "../providers/storage/testdata/s3-configs.ts";
import { checkInvariants, generate, usesStorage } from "./generate.ts";
import type { GenerateResult } from "./generate.ts";
import type { InvariantEntry } from "./objects.ts";
import type { PlatformConfig } from "./records.ts";

// any: edited copies of generated objects, reached into by key path.
type Json = any;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = here("..");

function manifestsFor(config: PlatformConfig, dir: string) {
  const { apps, errors } = validateAll(here(dir), { settings: settingsFrom(config) });
  assert.deepEqual(errors, []);
  // The platform reader (the portal) and tier 1 secrets read Google services only (providers/storage/pod/s3.ts S3_ACCOUNTS).
  return apps.map((a) => a.manifest).filter((m) => !m.platform && m.tier !== 1);
}
const releasesFor = (config: PlatformConfig, manifests: { name: string; type: string }[]) =>
  Object.fromEntries(manifests.filter((m) => m.type !== "static").map((m) => [m.name, { image: `${config.registry}/${m.name}@sha256:${"a".repeat(64)}` }]));

function run(config: PlatformConfig, dir: string) {
  const manifests = manifestsFor(config, dir);
  const result = generate(manifests, config, releasesFor(config, manifests));
  return { manifests, result };
}

const LOCAL = s3Local();
const CLOUD = s3Cloud();
const local = run(LOCAL, "./testdata/local/apps");
const cloud = run(CLOUD, "./testdata/acme/apps");

const entriesOf = (result: GenerateResult): InvariantEntry[] =>
  [...result.files].map(([path, text]) => ({ dir: path.split("/")[0], object: JSON.parse(text) }));

/** checkInvariants on the output with one object changed by `edit`. */
function tampered(which: typeof local, config: PlatformConfig, path: string, edit: (o: Json) => void): () => void {
  const entries = entriesOf(which.result);
  const index = [...which.result.files.keys()].indexOf(path);
  assert.notEqual(index, -1, path);
  edit(entries[index].object);
  const names = new Set(which.manifests.map((m) => m.name));
  const storage = new Set(which.manifests.filter(usesStorage).map((m) => m.name));
  return () => checkInvariants(entries, config, names, storage);
}
const pod = (o: Json) => o.spec.template.spec;
const deployment = (which: typeof local, path: string): Json => JSON.parse(which.result.files.get(path)!);

test("local profile on s3: Litestream with the replica URL and the placeholder pair, the fetcher unsigned with its fourth argument, no credential volume, the storage egress", () => {
  const notes = pod(deployment(local, "notes/deployment-notes.yaml"));
  assert.equal(notes.serviceAccountName, "litestream");
  assert.equal(notes.volumes.filter((v: Json) => v.projected).length, 0);
  for (const c of notes.initContainers) {
    assert.match(
      c.args.at(-1),
      /^s3:\/\/offmenu-sqlite-backups-offmenu-local\/notes\/app\.db\?endpoint=http:\/\/storage\.offmenu-storage\.svc\.cluster\.local:4443&region=us-east-1&forcePathStyle=true$/,
    );
    assert.deepEqual(c.env, [
      { name: "AWS_ACCESS_KEY_ID", value: "offmenu-local-unsigned" },
      { name: "AWS_SECRET_ACCESS_KEY", value: "offmenu-local-unsigned" },
    ]);
  }
  const site = pod(deployment(local, "site/deployment-site.yaml"));
  assert.deepEqual(site.initContainers[0].args, ["offmenu-static-offmenu-local", "site", "http://storage.offmenu-storage.svc.cluster.local:4443", "s3"]);
  assert.equal(site.initContainers[0].env, undefined);
  assert.ok(local.result.files.has("site/networkpolicy-allow-storage-egress.yaml"));
  assert.ok(local.result.files.has("notes/networkpolicy-allow-storage-egress.yaml"));
});

test("cloud profile on s3: the aws volume and the role environment only in Litestream and the fetcher, no pod annotation, no storage egress policy", () => {
  const board = deployment(cloud, "board/deployment-board.yaml");
  assert.equal(board.spec.template.metadata.annotations, undefined);
  const spec = pod(board);
  assert.deepEqual(
    spec.volumes.filter((v: Json) => v.projected).map((v: Json) => v.name),
    ["aws"],
  );
  for (const c of spec.initContainers) {
    assert.ok(
      c.volumeMounts.some((m: Json) => m.name === "aws" && m.readOnly === true),
      c.name,
    );
    assert.equal(c.env.find((e: Json) => e.name === "AWS_ROLE_ARN").value, "arn:aws:iam::111122223333:role/offmenu-board-litestream");
  }
  for (const c of spec.containers) {
    assert.ok(!c.volumeMounts.some((m: Json) => m.name === "aws"), c.name);
    assert.ok(!(c.env ?? []).some((e: Json) => e.name.startsWith("AWS_")), c.name);
  }
  const wiki = pod(deployment(cloud, "wiki/deployment-wiki.yaml"));
  assert.equal(wiki.initContainers[0].env.find((e: Json) => e.name === "AWS_ROLE_ARN").value, "arn:aws:iam::111122223333:role/offmenu-wiki-fetcher");
  assert.deepEqual(wiki.initContainers[0].args.slice(2), ["https://s3.us-east-1.amazonaws.com", "s3-vhost"]);
  assert.ok(![...cloud.result.files.keys()].some((path) => path.endsWith("allow-storage-egress.yaml")));
});

test("s3: the platform reader and a tier 1 app's secrets have no S3 credential, so generate refuses them", () => {
  const { apps } = validateAll(here("./testdata/acme/apps"), { settings: settingsFrom(CLOUD) });
  const portal = apps.map((a) => a.manifest).filter((m) => m.platform);
  assert.equal(portal.length, 1);
  assert.throws(() => generate(portal, CLOUD, releasesFor(CLOUD, portal)), /the platform-reader ServiceAccount has no S3 role/);
});

test("generate takes an s3 configuration the loader takes, and refuses one whose s3 keys or other keys break a rule", () => {
  const manifests = manifestsFor(LOCAL, "./testdata/local/apps");
  assert.throws(() => generate(manifests, { ...LOCAL, s3: { ...LOCAL.s3!, region: "Nowhere" } }), /s3\.region/);
  assert.throws(() => generate(manifests, { ...LOCAL, domain: "example.com" }), /domain/);
  assert.throws(() => generate(manifests, { ...CLOUD, s3: undefined }), /s3: is required/);
});

// ---- checkInvariants: each bad s3 variant, one test each ----------------------------------

test("checkInvariants passes the generated s3 output, local and cloud", () => {
  tampered(local, LOCAL, "notes/deployment-notes.yaml", () => {})();
  tampered(cloud, CLOUD, "board/deployment-board.yaml", () => {})();
});

test("refused: the aws volume mounted in the app's own container", () => {
  const edit = (o: Json) => pod(o).containers[0].volumeMounts.push({ name: "aws", mountPath: "/var/run/offmenu/aws", readOnly: true });
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /the gcp volume is mounted only in the Litestream and fetch containers/);
});

test("refused: a token for another audience", () => {
  const edit = (o: Json) => (pod(o).volumes.find((v: Json) => v.name === "aws").projected.sources[0].serviceAccountToken.audience = "offmenu-other");
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /the only projected volume is aws/);
});

test("refused: a token valid longer than an hour", () => {
  const edit = (o: Json) => (pod(o).volumes.find((v: Json) => v.name === "aws").projected.sources[0].serviceAccountToken.expirationSeconds = 7200);
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /the only projected volume is aws/);
});

test("refused: a static key in an app's container", () => {
  const edit = (o: Json) => (pod(o).containers[0].env = [...(pod(o).containers[0].env ?? []), { name: "AWS_ACCESS_KEY_ID", value: "AKIAIOSFODNN7EXAMPLE" }]);
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /AWS_ACCESS_KEY_ID only in the Litestream and fetch containers/);
});

test("refused: a static key in Litestream's environment in the cloud", () => {
  const edit = (o: Json) => pod(o).initContainers[2].env.push({ name: "AWS_SECRET_ACCESS_KEY", value: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" });
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /a Litestream container's environment is exactly/);
});

test("refused: a Secret reference in the fetcher's environment", () => {
  const edit = (o: Json) => (pod(o).initContainers[0].env[1] = { name: "AWS_ROLE_ARN", valueFrom: { secretKeyRef: { name: "aws", key: "role" } } });
  assert.throws(tampered(cloud, CLOUD, "wiki/deployment-wiki.yaml", edit), /the fetch sidecar's arguments are exactly .* with exactly the environment/);
});

test("refused: a Secret volume beside the token", () => {
  const edit = (o: Json) =>
    pod(o)
      .volumes.find((v: Json) => v.name === "aws")
      .projected.sources.push({ secret: { name: "aws-keys" } });
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /the only projected volume is aws/);
});

test("refused: the placeholder pair in an app's container in the local profile", () => {
  const edit = (o: Json) => (pod(o).containers[0].env = [...pod(o).containers[0].env, { name: "AWS_ACCESS_KEY_ID", value: "offmenu-local-unsigned" }]);
  assert.throws(tampered(local, LOCAL, "notes/deployment-notes.yaml", edit), /AWS_ACCESS_KEY_ID only in the Litestream and fetch containers/);
});

test("refused: a role of another app", () => {
  const edit = (o: Json) =>
    (pod(o).initContainers[0].env.find((e: Json) => e.name === "AWS_ROLE_ARN").value = "arn:aws:iam::111122223333:role/offmenu-ledger-litestream");
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /a Litestream container's environment is exactly/);
});

test("refused: a role of another account (the fetcher's role in Litestream)", () => {
  const edit = (o: Json) =>
    (pod(o).initContainers[1].env.find((e: Json) => e.name === "AWS_ROLE_ARN").value = "arn:aws:iam::111122223333:role/offmenu-board-fetcher");
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /a Litestream container's environment is exactly/);
});

test("refused: another endpoint in Litestream's replica URL", () => {
  const edit = (o: Json) => (pod(o).initContainers[2].args[2] = pod(o).initContainers[2].args[2].replace("s3.us-east-1.amazonaws.com", "s3.example.com"));
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /a Litestream container's arguments are exactly/);
});

test("refused: another endpoint in the fetcher's arguments", () => {
  const edit = (o: Json) => (pod(o).initContainers[0].args[2] = "https://s3.example.com");
  assert.throws(tampered(cloud, CLOUD, "wiki/deployment-wiki.yaml", edit), /the fetch sidecar's arguments are exactly/);
});

test("refused: another STS endpoint", () => {
  const edit = (o: Json) => (pod(o).initContainers[0].env.find((e: Json) => e.name === "AWS_ENDPOINT_URL_STS").value = "https://sts.example.com");
  assert.throws(tampered(cloud, CLOUD, "wiki/deployment-wiki.yaml", edit), /the fetch sidecar's arguments are exactly .* with exactly the environment/);
});

test("refused: a pod annotation in an s3 pod", () => {
  const edit = (o: Json) => (o.spec.template.metadata.annotations = { "offmenu.example.com/gcp-credentials": "{}" });
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /an s3 pod has no pod annotation/);
});

test("refused: Litestream mounting the token at another path", () => {
  const edit = (o: Json) => (pod(o).initContainers[1].volumeMounts.find((m: Json) => m.name === "aws").mountPath = "/data/aws");
  assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), /a Litestream container's mounts are exactly the platform's/);
});

test("refused: the fetcher mounting the token writable", () => {
  const edit = (o: Json) => delete pod(o).initContainers[0].volumeMounts.find((m: Json) => m.name === "aws").readOnly;
  assert.throws(tampered(cloud, CLOUD, "wiki/deployment-wiki.yaml", edit), /the fetch sidecar's mounts are exactly the platform's/);
});

test("refused: the aws volume in the platform reader's pod (it has no S3 role)", () => {
  const entries = entriesOf(cloud.result);
  const at = entries.find((e) => e.dir === "board" && e.object.kind === "Deployment")!;
  const o = at.object as Json;
  at.dir = "portal";
  o.metadata.namespace = "portal";
  const spec = pod(o);
  delete spec.initContainers;
  spec.serviceAccountName = "platform-reader";
  spec.volumes = spec.volumes.filter((v: Json) => v.name !== "data" && v.name !== "litestream-tmp");
  spec.containers[0].volumeMounts = spec.containers[0].volumeMounts.filter((m: Json) => m.name !== "data");
  spec.containers[0].image = `${CLOUD.registry}/portal@sha256:${"a".repeat(64)}`;
  delete spec.containers[0].env;
  delete spec.securityContext.fsGroup;
  delete spec.securityContext.fsGroupChangePolicy;
  if (spec.dnsConfig) spec.dnsConfig.searches[0] = "portal.svc.cluster.local";
  o.metadata.name = "portal";
  const names = new Set([...cloud.manifests.map((m) => m.name), "portal"]);
  assert.throws(() => checkInvariants([at], CLOUD, names), /the aws volume needs the litestream or fetcher ServiceAccount/);
});

// ---- every AWS credential source in an app's container --------------------

const REFUSED_NAMES = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SECURITY_TOKEN",
  "AWS_ACCESS_KEY",
  "AWS_SECRET_KEY",
  "AWS_ROLE_ARN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ENDPOINT_URL",
  "AWS_ENDPOINT_URL_S3",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "AWS_PROFILE",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
];
for (const name of REFUSED_NAMES) {
  test(`refused: ${name} in an app's container`, () => {
    const edit = (o: Json) => (pod(o).containers[0].env = [...(pod(o).containers[0].env ?? []), { name, value: "x" }]);
    assert.throws(tampered(cloud, CLOUD, "board/deployment-board.yaml", edit), new RegExp(`${name} only in the Litestream and fetch containers`));
  });
}

test("allowed: AWS_REGION and AWS_DEFAULT_REGION in an app's container (they carry no credential)", () => {
  const edit = (o: Json) =>
    (pod(o).containers[0].env = [
      ...(pod(o).containers[0].env ?? []),
      { name: "AWS_REGION", value: "us-east-1" },
      { name: "AWS_DEFAULT_REGION", value: "us-east-1" },
    ]);
  tampered(cloud, CLOUD, "board/deployment-board.yaml", edit)();
});

test("the admission part and checkInvariants refuse the same names: the part holds S3_APP_ENV_REFUSED exactly", () => {
  const part = readFileSync(join(ROOT, "providers/storage/parts/s3/admission-pod-credential"), "utf8");
  assert.ok(part.includes(`!e.name.matches('${S3_APP_ENV_REFUSED}')`));
  for (const name of REFUSED_NAMES) assert.match(name, new RegExp(S3_APP_ENV_REFUSED), name);
  for (const name of ["AWS_REGION", "AWS_DEFAULT_REGION", "AWS_MAX_ATTEMPTS"]) assert.doesNotMatch(name, new RegExp(S3_APP_ENV_REFUSED), name);
});

// The summary names the store's own addresses and no Google grant on S3.
test("the summary on S3: s3:// addresses and the installation's roles, no gs:// and no Terraform grant; locally neither", async () => {
  const { formatSummary } = await import("./cli.ts");
  const text = formatSummary(cloud.result);
  assert.ok(/static: serves the newest upload in s3:\/\/offmenu-static-acme\/wiki\//.test(text), text);
  assert.ok(text.includes("(needs the role arn:aws:iam::111122223333:role/offmenu-wiki-fetcher)"), text);
  assert.ok(!text.includes("gs://") && !text.includes("tfvars") && !/terraform/i.test(text), text);
  const localText = formatSummary(local.result);
  assert.ok(localText.includes("s3://offmenu-static-offmenu-local/site/") && !localText.includes("gs://") && !localText.includes("needs the role"), localText);
});
