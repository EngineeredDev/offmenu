// The registry provider table, the moved
// Artifact Registry calls with their argument lists, and the imports every registry module may have (invariant 3).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import { PROVIDER_CHOICES } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { artifactRegistry, registryOf } from "./artifact-registry.ts";
import { REGISTRY_PROVIDERS, registryProvider, withRegistryDefaults } from "./index.ts";
import type { Tool, ToolOptions } from "./types.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CLOUD = loadConfig();
const LOCAL = loadConfig({ path: here("../../examples/config/local.json") });
const D = `sha256:${"d".repeat(64)}`;
const withRegistry = (config: PlatformConfig, registry: string, extra: Partial<PlatformConfig> = {}) =>
  ({ ...config, providers: { ...config.providers, registry }, ...extra }) as PlatformConfig;

/** A gcloud that records each call (and whether it was sensitive) and answers from `answer`. */
function recordingGcloud(answer: (args: string[]) => { code: number; stdout?: string; stderr?: string } = () => ({ code: 0 })) {
  const calls: { args: string[]; options: ToolOptions }[] = [];
  const gcloud: Tool = async (args, options = {}) => {
    calls.push({ args, options });
    const a = answer(args);
    return { code: a.code, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
  };
  return { gcloud, calls };
}

test("the table: each profile's names are PROVIDER_CHOICES, Artifact Registry never in the local profile, nothing falls back", () => {
  assert.deepEqual(Object.keys(REGISTRY_PROVIDERS).sort(), [...new Set(Object.values(PROVIDER_CHOICES.registry).flat())].sort());
  assert.deepEqual(PROVIDER_CHOICES.registry, { cloud: ["artifact-registry", "oci"], local: ["oci"] });
  for (const [name, provider] of Object.entries(REGISTRY_PROVIDERS)) assert.equal(provider.name, name);
  assert.equal(registryProvider(CLOUD).name, "artifact-registry");
  assert.equal(registryProvider(LOCAL).name, "oci");
  assert.equal(registryProvider({ ...CLOUD, providers: undefined, registryAuth: undefined }).name, "artifact-registry", "absent: the profile's default");
  assert.throws(
    () => registryProvider(withRegistry(LOCAL, "artifact-registry")),
    /providers\.registry: "artifact-registry" is not a registry provider of the local profile/,
  );
  for (const name of ["harbor", "toString", "__proto__"]) assert.throws(() => registryProvider(withRegistry(CLOUD, name)), /is not a registry provider/);
});

test("each provider's own configuration rules run before it is returned", () => {
  assert.throws(
    () => registryProvider(withRegistry(CLOUD, "artifact-registry", { registry: "registry.example.com/team" })),
    /is not an Artifact Registry repository/,
  );
  assert.throws(() => registryProvider(withRegistry(CLOUD, "artifact-registry", { registryAuth: "docker" })), /registryAuth: must be "gcloud"/);
  assert.throws(
    () => registryProvider(withRegistry(CLOUD, "oci", { registry: "registry.example.com/team", registryAuth: "none" })),
    /registryAuth: must be "docker"/,
  );
  assert.throws(() => registryProvider({ ...LOCAL, registryAuth: "docker" }), /registryAuth: must be "none"/);
  assert.throws(
    () => registryProvider(withRegistry(CLOUD, "oci", { registry: "registry.offmenu.localhost/team", registryAuth: "docker" })),
    /under \.localhost is the local profile's/,
  );
  assert.equal(withRegistryDefaults({ ...CLOUD, providers: { ...CLOUD.providers, registry: "oci" }, registryAuth: undefined }).registryAuth, "docker");
  assert.equal(withRegistryDefaults({ ...LOCAL, registryAuth: undefined }).registryAuth, "none");
});

test("artifact-registry: login, digest and deletes run the same gcloud and docker argument lists as before this step", async () => {
  const { gcloud, calls } = recordingGcloud((args) =>
    args[0] === "auth"
      ? { code: 0, stdout: "tok\n" }
      : args[3] === "describe" && args[4]?.includes("absent")
        ? { code: 1, stderr: "ERROR: NOT_FOUND: Requested entity was not found." }
        : { code: 0, stdout: `${D}\n` },
  );
  const docker: { args: string[]; options: ToolOptions }[] = [];
  const session = { docker: (async (args, options = {}) => (docker.push({ args, options }), { code: 0, stdout: "", stderr: "" })) as Tool, config: "/unused" };
  assert.equal(await artifactRegistry.login(session, "us-central1-docker.pkg.dev", CLOUD, { gcloud }), true);
  assert.deepEqual(calls[0], { args: ["auth", "print-access-token"], options: { sensitive: true } });
  assert.deepEqual(docker[0], {
    args: ["login", "--username", "oauth2accesstoken", "--password-stdin", "https://us-central1-docker.pkg.dev"],
    options: { input: "tok\n", sensitive: true },
  });
  // The deploy action's token, on stdin, with no gcloud call.
  await artifactRegistry.login(session, "us-central1-docker.pkg.dev", CLOUD, { token: async () => "federated" });
  assert.deepEqual(docker[1].options, { input: "federated\n", sensitive: true });
  assert.equal(calls.length, 1);
  await assert.rejects(artifactRegistry.login(session, "other.example.com", CLOUD, { gcloud }), /not the configured registry's host/);

  const image = "us-central1-docker.pkg.dev/not-a-google-project/offmenu/notes:t1";
  assert.equal(await artifactRegistry.digestOf(image, CLOUD, { gcloud }), D);
  assert.deepEqual(calls.at(-1)!.args, ["artifacts", "docker", "images", "describe", image, "--format=value(image_summary.digest)"]);
  await artifactRegistry.digestOf(image, CLOUD, { gcloud, accessTokenFile: "/runner/token" });
  assert.deepEqual(calls.at(-1)!.args.at(-1), "--access-token-file=/runner/token");
  assert.equal(await artifactRegistry.digestOf(`${image}absent`, CLOUD, { gcloud }), null);
  await assert.rejects(artifactRegistry.digestOf("registry.example.com/x:t", CLOUD, { gcloud }), /not on the configured registry's host/);

  assert.deepEqual(await artifactRegistry.deleteImages("notes", [D], CLOUD, { gcloud }), { deleted: [D], problems: [] });
  assert.deepEqual(calls.at(-1), {
    args: ["artifacts", "packages", "delete", "notes", "--repository=offmenu", "--location=us-central1"],
    options: { allowFailure: true, timeout: 600_000 },
  });
  await assert.rejects(artifactRegistry.deleteImages("notes-pv1", [], CLOUD, { gcloud }), /not an app name/);
  assert.equal(artifactRegistry.imagesLabel("notes", CLOUD), "the image package us-central1-docker.pkg.dev/…/offmenu/notes (every digest)");
  assert.equal(artifactRegistry.ciInbox("board", CLOUD), "us-central1-docker.pkg.dev/not-a-google-project/offmenu-ci-board/board");
  assert.deepEqual(registryOf(CLOUD.registry), { location: "us-central1", repository: "offmenu" });
});

test("every registry module imports only node: modules, generator/records.ts and its own folder (invariant 3; the deploy action carries them)", () => {
  const dir = here(".");
  const modules = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("testdata"),
  );
  assert.deepEqual(modules.sort(), ["artifact-registry.ts", "index.ts", "oci.ts", "types.ts"]);
  for (const file of modules) {
    for (const [, specifier] of readFileSync(join(dir, file), "utf8").matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      assert.ok(
        specifier.startsWith("node:") || /^\.\/[a-z-]+\.ts$/.test(specifier) || specifier === "../../generator/records.ts",
        `${file} imports ${specifier}`,
      );
    }
  }
});

test("no registry module logs, and the one file a module writes is the session's Docker config", () => {
  for (const file of ["artifact-registry.ts", "oci.ts", "index.ts", "types.ts"]) {
    const text = readFileSync(here(file), "utf8");
    assert.ok(!/console\./.test(text), `${file} logs`);
    const writes = [...text.matchAll(/writeFileSync\(([^,]+),/g)].map((m) => m[1].trim());
    assert.deepEqual(writes, file === "oci.ts" ? ["file"] : [], `${file} writes ${writes.join(", ")}`);
  }
  assert.match(readFileSync(here("oci.ts"), "utf8"), /const file = join\(session\.config, "config\.json"\);/);
});
