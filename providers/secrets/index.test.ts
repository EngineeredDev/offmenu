// The secrets provider table and the rules around it:
// who may be chosen where, the tier 1 refusals of `none`, Secret Manager's moved gcloud calls, and the
// storage rule (Kubernetes Secrets need no storage credential; Secret Manager keeps needing gcs).
import assert from "node:assert/strict";
import { test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import { generate } from "../../generator/generate.ts";
import { PROVIDER_CHOICES, SECRETS_TIER1 } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { asUpWrites } from "../../generator/testdata/local/outputs.ts";
import { settingsFrom, validatorSettings } from "../../manifest/settings.ts";
import { formatError, normalize, parseYaml, validateManifest } from "../../manifest/validate.ts";
import { s3Cloud, s3Local } from "../storage/testdata/s3-configs.ts";
import { SECRETS_PROVIDERS, secretsProvider } from "./index.ts";
import { secretManager } from "./secret-manager.ts";
import type { Tool, ToolOptions } from "./types.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCommand } from "../../cli/lib/manifests.ts";
import { newReport } from "../../cli/lib/json.ts";
import { VAULT_YAML } from "./testdata/kubernetes.ts";

const CLOUD = loadConfig();
const withSecrets = (config: PlatformConfig, secrets: string): PlatformConfig => ({
  ...config,
  providers: { ...config.providers, secrets } as PlatformConfig["providers"],
});
// The local default is kubernetes; these tests name the local profile with none as LOCAL.
const LOCAL_DEFAULT = asUpWrites();
const LOCAL = withSecrets(LOCAL_DEFAULT, "none");

test("the table: every name a profile allows is a provider, each provider's tier1 is the loader's, and the defaults are today's", () => {
  for (const names of Object.values(PROVIDER_CHOICES.secrets)) for (const name of names) assert.ok(Object.hasOwn(SECRETS_PROVIDERS, name), name);
  for (const [name, provider] of Object.entries(SECRETS_PROVIDERS)) {
    assert.equal(provider.name, name);
    assert.equal(SECRETS_TIER1[name as keyof typeof SECRETS_TIER1], provider.tier1, name);
  }
  assert.equal(secretsProvider(CLOUD).name, "secret-manager");
  assert.equal(secretsProvider(LOCAL_DEFAULT).name, "kubernetes");
  assert.equal(secretsProvider({ ...LOCAL, providers: undefined } as never).name, "kubernetes", "absent: the profile's default");
  assert.throws(() => secretsProvider(withSecrets(LOCAL, "vault")), /providers\.secrets: "vault" is not a secrets provider/);
  assert.throws(() => secretsProvider(withSecrets(LOCAL, "toString")), /is not a secrets provider/);
});

test("kubernetes in the cloud profile is refused by the provider too, whatever got past the loader", () => {
  assert.throws(
    () => secretsProvider(withSecrets(CLOUD, "kubernetes")),
    /"kubernetes" is refused in the cloud profile until Flux's cluster-wide Secret read is narrowed/,
  );
  assert.throws(() => generate([], withSecrets(CLOUD, "kubernetes")), /providers\.secrets: "kubernetes" is refused in the cloud profile/);
  assert.equal(secretsProvider(withSecrets(LOCAL, "kubernetes")).name, "kubernetes");
});

/** The tier 1 test app, owned by someone of the configuration's own email domain. */
const vaultFor = (config: PlatformConfig) => parseYaml(VAULT_YAML.replace("alice@example.com", `alice@${config.manifests.ownerEmailDomain}`));
const tier1 = (config: PlatformConfig) => normalize(vaultFor(config), { settings: settingsFrom(config) });

test("none: the validator, the gate's validation and generate() each refuse tier 1 with one line", () => {
  const line = (config: PlatformConfig) =>
    validateManifest(vaultFor(config), { settings: validatorSettings(config) })
      .map(formatError)
      .join("\n");
  assert.equal(line(LOCAL), "<manifest>: tier: 1 needs a secrets provider, and this installation's providers.secrets is none: tier 0 only");
  assert.equal(
    line(withSecrets(CLOUD, "none")),
    "<manifest>: tier: 1 needs a secrets provider, and this installation's providers.secrets is none: tier 0 only",
  );
  assert.equal(line(withSecrets(LOCAL, "kubernetes")), "");
  assert.equal(line(CLOUD), "");
  assert.throws(() => generate([tier1(LOCAL)], LOCAL, {}), { message: "vault: tier 1 needs Secret Manager; the local profile has none" });
  assert.throws(() => generate([tier1(CLOUD)], withSecrets(CLOUD, "none"), {}), {
    message: "vault: tier 1 needs a secrets provider; providers.secrets is none",
  });
});

test("only the validator and the gate apply the tier rule; every other caller keeps its own, earlier answer", () => {
  // settingsFrom is what deploy, preview, status, publish, log, doctor, new, install and the generator validate with.
  assert.equal(settingsFrom(LOCAL).tier1, undefined);
  assert.deepEqual(validateManifest(vaultFor(LOCAL), { settings: settingsFrom(LOCAL) }), []);
  assert.equal(validatorSettings(LOCAL).tier1, false);
  assert.equal(validatorSettings(withSecrets(LOCAL, "kubernetes")).tier1, true);
  assert.equal(validatorSettings(CLOUD).tier1, true);
});

test("offmenu validate (the validator) refuses tier 1 with secrets none, and passes it with kubernetes", () => {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-validate-tier1-"));
  try {
    writeFileSync(join(dir, "vault.yaml"), VAULT_YAML);
    const run = (config: PlatformConfig) => {
      const lines: string[] = [];
      return { code: validateCommand(join(dir, "vault.yaml"), config, (l) => lines.push(l), newReport()), lines };
    };
    const none = run(LOCAL);
    assert.equal(none.code, 1);
    assert.ok(
      none.lines.some((l) => l.endsWith("vault.yaml: tier: 1 needs a secrets provider, and this installation's providers.secrets is none: tier 0 only")),
      none.lines.join("\n"),
    );
    assert.equal(run(withSecrets(LOCAL, "kubernetes")).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("storage s3: kubernetes secrets need no storage credential; secret-manager with s3 is refused", () => {
  const local = withSecrets(s3Local(), "kubernetes");
  const image = `${local.registry}/vault@sha256:${"a".repeat(64)}`;
  const { files } = generate([tier1(local)], local, { vault: { image } });
  const pod = JSON.parse(files.get("vault/deployment-vault.yaml")!).spec.template.spec;
  assert.equal(pod.serviceAccountName, undefined);
  assert.ok(!pod.volumes.some((v: { projected?: unknown }) => v.projected), "no storage credential");
  assert.ok(pod.volumes.some((v: { secret?: unknown }) => v.secret));
  // acme-s3.json chooses secrets none; secret-manager with s3 is refused by the loader and by generate().
  const cloud = s3Cloud();
  assert.equal(secretsProvider(cloud).name, "none");
  assert.throws(
    () =>
      generate(
        [tier1(cloud)],
        { ...cloud, providers: { ...cloud.providers, secrets: "secret-manager" } },
        { vault: { image: `${cloud.registry}/vault@sha256:${"a".repeat(64)}` } },
      ),
    /providers\.secrets: secret-manager needs providers\.storage "gcs"/,
  );
  // The loader refuses the pair before any of this (generator/records.ts providerProblems).
  assert.throws(
    () => secretManager.podParts("vault", ["A"], { ...CLOUD, providers: { ...CLOUD.providers, storage: "s3" } } as PlatformConfig),
    /needs providers\.storage "gcs"/,
  );
});

test("secret-manager: set, list and delete run exactly the gcloud calls of before, the value on standard input only", async () => {
  const calls: { args: string[]; options: ToolOptions }[] = [];
  const gcloud: Tool = async (args, options = {}) => {
    calls.push({ args, options });
    if (args[2] === "list")
      return args[3].endsWith("-A")
        ? {
            stdout: JSON.stringify([{ name: "projects/1/secrets/offmenu-vault-A/versions/2", state: "ENABLED", createTime: "2026-12-01T10:00:00Z" }]),
            stderr: "",
            code: 0,
          }
        : { stdout: "", stderr: "NOT_FOUND", code: 1 };
    return { stdout: "", stderr: "", code: 0 };
  };
  await secretManager.set("vault", "A", Buffer.from("marker-sm-9d"), CLOUD, { gcloud });
  assert.deepEqual(calls[0].args, ["secrets", "versions", "add", "offmenu-vault-A", `--project=${CLOUD.gcp!.project}`, "--data-file=-", "--quiet"]);
  assert.deepEqual(calls[0].options, { input: Buffer.from("marker-sm-9d"), sensitive: true });
  const listing = await secretManager.list("vault", ["A", "B"], CLOUD, { gcloud });
  assert.deepEqual(calls[1].args, [
    "secrets",
    "versions",
    "list",
    "offmenu-vault-A",
    `--project=${CLOUD.gcp!.project}`,
    "--format=json(name,state,createTime)",
  ]);
  assert.deepEqual(listing, {
    secrets: [
      { name: "A", secretId: "offmenu-vault-A", state: "set", version: "2", addedAt: "2026-12-01T10:00:00Z" },
      { name: "B", secretId: "offmenu-vault-B", state: "no_secret", version: null, addedAt: null },
    ],
    undeclared: [],
  });
  await assert.rejects(secretManager.remove("vault", "A", CLOUD, { gcloud }), /a value in Secret Manager goes with its secret/);
  assert.equal(calls.length, 3, "delete runs nothing");
});
