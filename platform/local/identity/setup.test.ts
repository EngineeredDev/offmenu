// Run: mise exec -- npx vitest run platform/local/identity/
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import {
  KEY_FILE,
  KEY_SECRET,
  NAMESPACE,
  SETTINGS_CONFIGMAP,
  SETTINGS_FILE,
  checkContext,
  ensureSigningKey,
  newSigningKeyPem,
  settingsConfigMap,
  settingsFromConfig,
  setup,
  signingKeySecret,
} from "./setup.ts";
import type { Kubectl } from "./setup.ts";
import { loadConfig } from "../../../config/load.ts";
import type { StandinConfig } from "./setup.ts";
import { DEFAULT_UPSTREAM, loadKey, parseSettings, thumbprint } from "./standin.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFileSync(here(path), "utf8");
/** The checked-in local configuration, through the real loader. */
const LOCAL = loadConfig({ path: here("../../../examples/config/local.json") });
const CLOUD = loadConfig({ path: here("../../../examples/config/acme.json") });

test("the signing key: a new P-256 key each time, PKCS #8 PEM; its public JWK has kty, crv, x, y, kid (thumbprint), alg, use and no private part", () => {
  const pem = newSigningKeyPem();
  assert.match(pem, /^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END PRIVATE KEY-----\n$/);
  const key = createPrivateKey(pem);
  assert.equal(key.asymmetricKeyType, "ec");
  assert.equal(key.asymmetricKeyDetails?.namedCurve, "prime256v1");
  assert.notEqual(newSigningKeyPem(), pem);

  const { jwk, kid } = loadKey(pem);
  assert.deepEqual(Object.keys(jwk).sort(), ["alg", "crv", "kid", "kty", "use", "x", "y"]);
  assert.equal(jwk.kty, "EC");
  assert.equal(jwk.crv, "P-256");
  assert.equal(jwk.alg, "ES256");
  assert.equal(jwk.use, "sig");
  assert.match(jwk.x, /^[A-Za-z0-9_-]{43}$/);
  assert.match(jwk.y, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(jwk.kid, kid);
  assert.equal(kid, thumbprint(jwk));
  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  const signature = sign("sha256", Buffer.from("x"), { key, dsaEncoding: "ieee-p1363" });
  assert.ok(verify("sha256", Buffer.from("x"), { key: publicKey, dsaEncoding: "ieee-p1363" }, signature), "the JWK is the key's public half");
  assert.ok(!JSON.stringify(jwk).includes((key.export({ format: "jwk" }) as { d: string }).d));
});

test("loadKey refuses what is not an EC P-256 private key, without repeating the input", () => {
  assert.throws(() => loadKey("-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n"), { message: "signing key: not a PEM private key" });
  const { generateKeyPairSync } = process.getBuiltinModule("node:crypto");
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  assert.throws(() => loadKey(rsa), { message: "signing key: must be an EC P-256 key" });
  const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  assert.throws(() => loadKey(p384), { message: "signing key: must be an EC P-256 key" });
});

/** A kubectl that records each call and answers from `answers` in order. */
function fakeKubectl(answers: { status: number; stdout?: string; stderr?: string }[]) {
  const calls: { args: string[]; input?: string }[] = [];
  const kubectl: Kubectl = (args, input) => {
    calls.push({ args, input });
    const answer = answers.shift() ?? { status: 0 };
    return { status: answer.status, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
  };
  return { kubectl, calls };
}

test("the key Secret is created only if absent, through standard input: the key is never an argument and never in an error", () => {
  const pem = newSigningKeyPem();
  const created = fakeKubectl([{ status: 0, stdout: "secret/signing-key\n" }]);
  assert.equal(
    ensureSigningKey(created.kubectl, () => pem),
    "created",
  );
  assert.deepEqual(created.calls[0].args, ["create", "-f", "-", "-o", "name"]);
  assert.ok(!created.calls[0].args.join(" ").includes("PRIVATE"));
  const secret = JSON.parse(created.calls[0].input ?? "");
  assert.deepEqual(secret, signingKeySecret(pem));
  assert.equal(secret.metadata.name, KEY_SECRET);
  assert.equal(secret.metadata.namespace, NAMESPACE);
  assert.equal(secret.type, "Opaque");
  assert.deepEqual(Object.keys(secret.stringData), [KEY_FILE]);
  assert.equal(secret.stringData[KEY_FILE], pem);

  const kept = fakeKubectl([{ status: 1, stderr: 'Error from server (AlreadyExists): secrets "signing-key" already exists' }]);
  assert.equal(
    ensureSigningKey(kept.kubectl, () => pem),
    "kept",
  );

  const echoing = fakeKubectl([{ status: 1, stderr: `error: something failed near ${pem}` }]);
  assert.throws(
    () => ensureSigningKey(echoing.kubectl, () => pem),
    (error: Error) => !error.message.includes("PRIVATE KEY") && !error.message.includes(pem.split("\n")[1]) && error.message.includes("<redacted>"),
  );
});

test("settings from examples/config/local.json: profile, domain, issuer, audience and headers from their keys; refused unless the profile is local and the issuer reserved", () => {
  const settings = settingsFromConfig(LOCAL);
  assert.deepEqual(settings, {
    profile: LOCAL.profile,
    domain: LOCAL.domain,
    issuer: LOCAL.jwt.issuer,
    audience: LOCAL.jwt.audience,
    tokenHeader: LOCAL.jwt.tokenHeader,
    userHeader: LOCAL.jwt.userHeader,
    presets: [],
  });
  assert.deepEqual([settings.profile, settings.domain, settings.issuer], ["local", "offmenu.localhost", "offmenu-local"]);
  assert.throws(() => settingsFromConfig(CLOUD), { message: /settings: profile: must be "local"/ });
  const configMap = settingsConfigMap(settings);
  assert.equal(configMap.metadata.name, SETTINGS_CONFIGMAP);
  assert.equal(configMap.metadata.namespace, NAMESPACE);
  assert.deepEqual(parseSettings(JSON.parse(configMap.data[SETTINGS_FILE])), settings);
  assert.throws(() => settingsFromConfig({ ...LOCAL, profile: "cloud" }), { message: /settings: profile: must be "local"/ });
  assert.throws(() => settingsFromConfig({ ...LOCAL, profile: undefined } as unknown as StandinConfig), { message: /settings: profile: must be "local"/ });
  assert.throws(() => settingsFromConfig({ ...LOCAL, jwt: { ...LOCAL.jwt, issuer: "some-tenant-issuer" } }), { message: /settings: issuer:/ });
  assert.throws(() => settingsFromConfig({ ...LOCAL, domain: "apps.example.com" }), { message: /settings: domain:/ });
});

test("setup: the namespace, then the settings, then the key; a cloud configuration is refused before kubectl runs", () => {
  const { kubectl, calls } = fakeKubectl([{ status: 0 }, { status: 0 }, { status: 0 }]);
  const lines: string[] = [];
  setup(kubectl, LOCAL, { context: "kind-offmenu-local", print: (line) => lines.push(line) });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args.slice(0, 3), ["apply", "--server-side", "--field-manager=offmenu"]);
  assert.ok(calls[0].args.at(-1)?.endsWith("/platform/local/identity/namespace.yaml"));
  assert.equal(JSON.parse(calls[1].input ?? "").kind, "ConfigMap");
  assert.deepEqual(calls[2].args.slice(0, 3), ["create", "-f", "-"]);
  assert.deepEqual(lines, [
    "settings: offmenu-identity/standin-settings applied (domain offmenu.localhost, issuer offmenu-local)",
    "signing key: offmenu-identity/signing-key created",
  ]);
  const refused = fakeKubectl([]);
  assert.throws(() => setup(refused.kubectl, CLOUD, { context: CLOUD.cluster.context, print: () => undefined }), { message: /profile/ });
  assert.equal(refused.calls.length, 0);
});

test("setup acts only on the configuration's cluster.context; the test-only flag admits another kind context, never anything else", () => {
  assert.equal(LOCAL.cluster.context, "kind-offmenu-local");
  for (const context of ["offmenu", "kind-other", "gke_project_zone_offmenu", "", "kind-"]) {
    const { kubectl, calls } = fakeKubectl([]);
    assert.throws(() => setup(kubectl, LOCAL, { context, print: () => undefined }), {
      message: new RegExp(`^context: "${context}" is not the configuration's cluster.context "kind-offmenu-local"$`),
    });
    assert.equal(calls.length, 0, `${context}: kubectl ran`);
  }
  checkContext(LOCAL, "kind-offmenu-local");
  checkContext(LOCAL, "kind-offmenu-r24-e2e", true);
  for (const context of ["offmenu", "gke_project_zone_offmenu", "kind-", "kind-Bad_Name", "minikube"])
    assert.throws(() => checkContext(LOCAL, context, true), { message: /nor a kind context/ }, context);
  const { kubectl, calls } = fakeKubectl([{ status: 0 }, { status: 0 }, { status: 0 }]);
  setup(kubectl, LOCAL, { context: "kind-offmenu-r24-e2e", testOnlyKindContext: true, print: () => undefined });
  assert.equal(calls.length, 3);
});

test("the manifests agree with the program and with setup: names, ports, the only NodePort, no token, pinned image", () => {
  const deployment = read("./deployment.yaml");
  const services = read("./services.yaml");
  const policies = read("./networkpolicies.yaml");
  const kustomization = read("./kustomization.yaml");
  const backupImage = /image: (docker\.io\/library\/node:\S+@sha256:[0-9a-f]{64})/.exec(read("../../services/backup/cronjob.yaml"))?.[1];
  assert.ok(backupImage);
  assert.ok(deployment.includes(`image: ${backupImage}`), "the same pinned Node image as the backup job");
  assert.equal(deployment.match(/automountServiceAccountToken: false/g)?.length, 2);
  assert.ok(deployment.includes(`name: ${SETTINGS_CONFIGMAP}`) && deployment.includes(`secretName: ${KEY_SECRET}`));
  assert.ok(deployment.includes(`value: /etc/standin/settings/${SETTINGS_FILE}`) && deployment.includes(`value: /var/run/standin/key/${KEY_FILE}`));
  assert.ok(deployment.includes(`value: ${DEFAULT_UPSTREAM}`));
  assert.ok(deployment.includes("readOnlyRootFilesystem: true") && deployment.includes("runAsUser: 10001"));
  for (const [port, name] of [
    ["8080", "browser"],
    ["8081", "keys"],
  ]) {
    assert.ok(deployment.includes(`containerPort: ${port}`) && deployment.includes(`name: ${name}`));
    assert.ok(policies.includes(`port: ${port}`), `a policy opens ${port}`);
  }
  assert.equal(services.match(/type: NodePort/g)?.length, 1);
  assert.ok(services.includes("nodePort: 30080") && services.includes("externalTrafficPolicy: Local"));
  assert.ok(policies.includes(`- ${LOCAL.cluster.podRange}\n`), "allow-browser-ingress excepts the local profile's cluster.podRange");
  assert.ok(kustomization.includes("- standin.ts") && kustomization.includes("name: standin-program"));
  assert.doesNotMatch(read("./namespace.yaml"), /^ +app\.kubernetes\.io\/part-of: offmenu$/m, "the Gateway must not accept routes from this namespace");
});
