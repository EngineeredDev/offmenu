// The `oci` registry provider against a fake registry in this process
// (providers/registry/testdata/fake-registry.ts). digestOf, the deletes, the sign-in and the HTTP client's limits:
// the configured host only, no redirect, a token service on the registry's own origin only, capped error text.
// The person's Docker credential helper is never called: a fake helper script in a temporary folder stands in.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { registryProvider } from "./index.ts";
import { dockerCredential, endpointOf, ERROR_TEXT, findHelper, MANIFEST_TYPES, oci, parseReference } from "./oci.ts";
import { FAKE_HEADER_SECRET, fakeRegistry, routedFetch } from "./testdata/fake-registry.ts";
import type { RegistryTools, Tool } from "./types.ts";

const CLOUD = loadConfig();
const LOCAL_TEMPLATE = loadConfig({ path: new URL("../../examples/config/local.json", import.meta.url).pathname });
const D = (c: string) => `sha256:${c.repeat(64)}`;
const ORIGIN = "https://registry.example.com";
const SECRET = "s3cret-from-the-fake-helper";

/** A cloud configuration on an OCI registry, registryAuth docker (the loader's default for oci in the cloud profile). */
const ociCloud = (registry = "registry.example.com/team"): PlatformConfig =>
  ({ ...CLOUD, providers: { ...CLOUD.providers, registry: "oci" }, registry, registryAuth: "docker" }) as PlatformConfig;
/** The local profile's configuration, its registry container on `port`. */
const ociLocal = (port: number): PlatformConfig => ({ ...LOCAL_TEMPLATE, local: { ...LOCAL_TEMPLATE.local!, registryPort: port } });

/** A temporary Docker config folder and a fake `docker-credential-fake` that answers for registry.example.com only. */
function dockerHome(config: unknown, { helperFor = "registry.example.com", user = "robot", secret = SECRET } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-registry-test-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const asked = join(dir, "asked.log");
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  writeFileSync(
    join(bin, "docker-credential-fake"),
    [
      "#!/bin/sh",
      `[ "$1" = get ] || exit 2`,
      "host=$(cat)",
      `printf '%s\\n' "$host" >> '${asked}'`,
      `if [ "$host" = '${helperFor}' ]; then printf '{"ServerURL":"%s","Username":"${user}","Secret":"${secret}"}' "$host"; else echo "credentials not found in native keychain" >&2; exit 1; fi`,
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "docker-credential-fake"), 0o755);
  return {
    dir,
    bin,
    asked: () => (existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : []),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("references: only the configured registry, a path, and a tag or a sha256 digest", () => {
  const config = ociCloud();
  assert.deepEqual(parseReference(`registry.example.com/team/notes:v1`, config), { repository: "team/notes", ref: "v1" });
  assert.deepEqual(parseReference(`registry.example.com/team/notes@${D("a")}`, config), { repository: "team/notes", ref: D("a") });
  for (const bad of [
    "registry.example.org/team/notes:v1",
    "registry.example.com/other/notes:v1",
    "registry.example.com/team/notes",
    "registry.example.com/team/notes@sha256:abc",
    "registry.example.com/team/../x:v1",
    "registry.example.com/team/Notes:v1",
  ])
    assert.throws(() => parseReference(bad, config), bad);
});

test("the client's address: https on the configured host (and port) in the cloud profile, 127.0.0.1 over http only in the local profile", () => {
  assert.deepEqual(endpointOf(ociCloud()), { origin: ORIGIN, path: "team" });
  assert.deepEqual(endpointOf(ociCloud("registry.example.com:8443/team/sub")), { origin: "https://registry.example.com:8443", path: "team/sub" });
  assert.deepEqual(endpointOf(ociLocal(5001)), { origin: "http://127.0.0.1:5001", path: "offmenu" });
  assert.throws(() => endpointOf(ociCloud("registry.offmenu.localhost/team")), /a host under \.localhost is the local profile's/);
  assert.throws(() => endpointOf({ ...ociLocal(5001), registry: "registry.example.com/team" }), /the local profile's registry is a host under \.localhost/);
});

test("digestOf: present by tag and by digest, absent, and a manifest type that was not asked for (local profile, real fetch over loopback)", async (t) => {
  const registry = await fakeRegistry();
  t.onTestFinished(() => registry.close());
  registry.add("offmenu/notes", D("a"), { tag: "v1" });
  registry.add("offmenu/notes", D("b"), { tag: "index", mediaType: "application/vnd.docker.distribution.manifest.list.v2+json" });
  registry.add("offmenu/notes", D("c"), { tag: "old", mediaType: "application/vnd.docker.distribution.manifest.v1+prettyjws" });
  const config = ociLocal(registry.port);
  const tools: RegistryTools = {};
  assert.equal(await oci.digestOf("registry.offmenu.localhost/offmenu/notes:v1", config, tools), D("a"));
  assert.equal(await oci.digestOf(`registry.offmenu.localhost/offmenu/notes@${D("a")}`, config, tools), D("a"));
  assert.equal(await oci.digestOf("registry.offmenu.localhost/offmenu/notes:index", config, tools), D("b"));
  assert.equal(await oci.digestOf("registry.offmenu.localhost/offmenu/notes:absent", config, tools), null);
  assert.equal(await oci.digestOf(`registry.offmenu.localhost/offmenu/other@${D("a")}`, config, tools), null);
  await assert.rejects(oci.digestOf("registry.offmenu.localhost/offmenu/notes:old", config, tools), /a manifest type that was not asked for/);
  const head = registry.received.find((r) => r.method === "HEAD")!;
  assert.equal(head.path, "/v2/offmenu/notes/manifests/v1");
  assert.equal(head.accept, MANIFEST_TYPES.join(", "));
  assert.ok(
    registry.received.every((r) => r.authorization === null),
    "registryAuth none sends no credential",
  );
});

test("registryAuth none: login writes nothing and returns false; docker: the one configured host only, and with a helper no secret on disk", async (t) => {
  const session = mkdtempSync(join(tmpdir(), "offmenu-session-"));
  t.onTestFinished(() => rmSync(session, { recursive: true, force: true }));
  const calls: string[][] = [];
  const docker: Tool = async (args) => (calls.push(args), { code: 0, stdout: "", stderr: "" });
  assert.equal(await oci.login({ docker, config: session }, "registry.offmenu.localhost", ociLocal(5001), {}), false);
  assert.ok(!existsSync(join(session, "config.json")));

  // A helper is named for the host: the session's config names the helper for that one host, holds no secret, and the
  // helper is not run here (Docker asks it itself at the push). Another host's inline entry is never copied.
  const home = dockerHome({
    credHelpers: { "registry.example.com": "fake" },
    auths: { "other.example.com": { auth: Buffer.from("someone:other-secret").toString("base64") } },
  });
  t.onTestFinished(home.close);
  const tools = { dockerConfig: home.dir, helperPath: home.bin };
  await assert.rejects(oci.login({ docker, config: session }, "other.example.com", ociCloud(), tools), /not the configured registry's host/);
  assert.equal(await oci.login({ docker, config: session }, "registry.example.com", ociCloud(), tools), true);
  const file = join(session, "config.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { credHelpers: { "registry.example.com": "fake" } });
  assert.ok(!readFileSync(file, "utf8").includes(SECRET) && !readFileSync(file, "utf8").includes(Buffer.from(`robot:${SECRET}`).toString("base64")));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(home.asked(), [], "the helper did not run at login");
  assert.deepEqual(calls, [], "no docker command, so nothing is in an argument");
  // The default helper (credsStore) is named for the configured host only, too.
  const store = dockerHome({ credsStore: "fake" });
  t.onTestFinished(store.close);
  const second = mkdtempSync(join(tmpdir(), "offmenu-session-"));
  t.onTestFinished(() => rmSync(second, { recursive: true, force: true }));
  await oci.login({ docker, config: second }, "registry.example.com", ociCloud(), { dockerConfig: store.dir, helperPath: store.bin });
  assert.deepEqual(JSON.parse(readFileSync(join(second, "config.json"), "utf8")), { credHelpers: { "registry.example.com": "fake" } });
  // The HTTP client still reads the credential from the helper, for the one host, in memory.
  assert.deepEqual(await dockerCredential("registry.example.com", tools), { username: "robot", secret: SECRET, identityToken: false });
  assert.deepEqual(home.asked(), ["registry.example.com"]);

  // No helper: the inline entry of the configured host (already on disk in the person's own config) is copied; another
  // host's entry never is.
  const inline = dockerHome({
    auths: { "registry.example.com": { auth: Buffer.from(`robot:${SECRET}`).toString("base64") }, "other.example.com": { auth: "eDp5" } },
  });
  t.onTestFinished(inline.close);
  const third = mkdtempSync(join(tmpdir(), "offmenu-session-"));
  t.onTestFinished(() => rmSync(third, { recursive: true, force: true }));
  await oci.login({ docker, config: third }, "registry.example.com", ociCloud(), { dockerConfig: inline.dir });
  const copied = JSON.parse(readFileSync(join(third, "config.json"), "utf8"));
  assert.deepEqual(Object.keys(copied), ["auths"]);
  assert.deepEqual(Object.keys(copied.auths), ["registry.example.com"]);
  assert.equal(statSync(join(third, "config.json")).mode & 0o777, 0o600);
  assert.deepEqual(await dockerCredential("registry.example.com", { dockerConfig: inline.dir }), { username: "robot", secret: SECRET, identityToken: false });
  await assert.rejects(
    dockerCredential("third.example.com", { dockerConfig: inline.dir }),
    /no Docker credential for third\.example\.com: run docker login third\.example\.com/,
  );
});

test("a helper that exits without reading its input is the fixed 'no credential' line, never an uncaught EPIPE", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-registry-test-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "docker-credential-quick"), "#!/bin/sh\nexec 0<&-\nexit 1\n");
  chmodSync(join(dir, "bin", "docker-credential-quick"), 0o755);
  // A host far larger than a pipe's buffer, so the write is surely still going when the helper has closed its input.
  const host = `${"a".repeat(300_000)}.example.com`;
  writeFileSync(join(dir, "config.json"), JSON.stringify({ credHelpers: { [host]: "quick" } }));
  const uncaught: unknown[] = [];
  const onError = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", onError);
  t.onTestFinished(() => void process.off("uncaughtException", onError));
  for (let i = 0; i < 3; i++) {
    const error = await dockerCredential(host, { dockerConfig: dir, helperPath: join(dir, "bin") }).catch((e) => e);
    assert.equal(error.message, `no Docker credential for ${host}: run docker login ${host}`);
  }
  assert.deepEqual(uncaught, []);
});

test("a credential helper's name comes from the person's file: only a plain name is run, never a path or anything a shell reads", async (t) => {
  const home = dockerHome({});
  t.onTestFinished(home.close);
  assert.equal(findHelper("fake", home.bin), join(home.bin, "docker-credential-fake"));
  assert.equal(findHelper("missing", home.bin), null);
  for (const bad of ["../bin/fake", "/tmp/fake", "fake;id", "fake bin", "Fake", "fa.ke", "", "$(id)", "fake\n", "-fake", "a".repeat(33)])
    assert.throws(() => findHelper(bad, home.bin), /not a plain name/, JSON.stringify(bad));
  for (const credsStore of ["../bin/fake", "fake;id", "$(touch pwned)"]) {
    writeFileSync(join(home.dir, "config.json"), JSON.stringify({ credsStore }));
    await assert.rejects(dockerCredential("registry.example.com", { dockerConfig: home.dir, helperPath: home.bin }), /not a plain name/);
  }
  assert.deepEqual(home.asked(), [], "no helper ran");
  // A relative folder on the search path is skipped.
  assert.equal(findHelper("fake", "bin"), null);
});

test("a helper's answer and its failures never reach a message: a missing credential says only how to get one", async (t) => {
  const home = dockerHome({ credsStore: "fake" }, { helperFor: "someone-else.example.com" });
  t.onTestFinished(home.close);
  const error = await dockerCredential("registry.example.com", { dockerConfig: home.dir, helperPath: home.bin }).catch((e) => e);
  assert.equal(error.message, "no Docker credential for registry.example.com: run docker login registry.example.com");
  const bad = dockerHome({ credsStore: "fake" }, { user: "has:colon" });
  t.onTestFinished(bad.close);
  const unusable = await dockerCredential("registry.example.com", { dockerConfig: bad.dir, helperPath: bad.bin }).catch((e) => e);
  assert.equal(unusable.message, "the Docker credential for registry.example.com is not usable");
  assert.ok(!unusable.message.includes(SECRET));
});

test("docker sign-in over the HTTP client: Basic on the registry's own challenge, a Bearer token from its own origin", async (t) => {
  const home = dockerHome({ credHelpers: { "registry.example.com": "fake" } }, { secret: "pw-for-tests-only" });
  t.onTestFinished(home.close);
  for (const auth of ["basic", "bearer"] as const) {
    const registry = await fakeRegistry({ auth, publicOrigin: ORIGIN });
    t.onTestFinished(() => registry.close());
    registry.add("team/notes", D("a"), { tag: "v1" });
    const tools = { fetch: routedFetch(ORIGIN, registry.origin), dockerConfig: home.dir, helperPath: home.bin };
    assert.equal(await oci.digestOf("registry.example.com/team/notes:v1", ociCloud(), tools), D("a"), auth);
    const [first, ...rest] = registry.received;
    assert.equal(first.authorization, null, `${auth}: the first request carries no credential`);
    if (auth === "bearer") {
      assert.equal(rest[0].path, "/token?service=fake&scope=repository%3Ateam%2Fnotes%3Apull%2Cdelete");
      assert.match(rest[0].authorization!, /^Basic /);
      assert.equal(rest[1].authorization, "Bearer fake-registry-token.abc");
    } else assert.match(rest[0].authorization!, /^Basic /);
  }
});

test("a registry configured with :443 is the same origin as its token service without it", async (t) => {
  const registry = await fakeRegistry({ auth: "bearer", publicOrigin: ORIGIN });
  t.onTestFinished(() => registry.close());
  registry.add("team/notes", D("a"), { tag: "v1" });
  const home = dockerHome({ credHelpers: { "registry.example.com:443": "fake" } }, { helperFor: "registry.example.com:443", secret: "pw-for-tests-only" });
  t.onTestFinished(home.close);
  const tools = { fetch: routedFetch(ORIGIN, registry.origin), dockerConfig: home.dir, helperPath: home.bin };
  assert.equal(await oci.digestOf("registry.example.com:443/team/notes:v1", ociCloud("registry.example.com:443/team"), tools), D("a"));
});

test("a token service on another host is refused before anything is sent there", async (t) => {
  const elsewhere = await fakeRegistry();
  const registry = await fakeRegistry({ auth: "bearer-elsewhere", elsewhere: elsewhere.origin });
  t.onTestFinished(async () => void (await Promise.all([registry.close(), elsewhere.close()])));
  registry.add("offmenu/notes", D("a"), { tag: "v1" });
  const home = dockerHome({ credHelpers: { "registry.example.com": "fake" } });
  t.onTestFinished(home.close);
  await assert.rejects(
    oci.digestOf("registry.example.com/team/notes:v1", ociCloud(), {
      fetch: routedFetch(ORIGIN, registry.origin),
      dockerConfig: home.dir,
      helperPath: home.bin,
    }),
    /token service is not on https:\/\/registry\.example\.com: refused/,
  );
  // The same in the local profile with real fetch: the realm is another port of 127.0.0.1.
  await assert.rejects(oci.digestOf("registry.offmenu.localhost/offmenu/notes:v1", ociLocal(registry.port), {}), /token service is not on/);
  assert.deepEqual(elsewhere.received, [], "the other host received nothing");
});

test("a redirect is never followed: the registry's 3xx is the error, and the other host receives nothing (real fetch)", async (t) => {
  const other = await fakeRegistry();
  const registry = await fakeRegistry({ redirectTo: other.origin });
  t.onTestFinished(async () => void (await Promise.all([registry.close(), other.close()])));
  other.add("offmenu/notes", D("a"), { tag: "v1" });
  await assert.rejects(oci.digestOf("registry.offmenu.localhost/offmenu/notes:v1", ociLocal(registry.port), {}), /answered a redirect \(307\); not followed/);
  const log = async () => [D("a")];
  const deleted = oci.deleteImages("notes", [D("a")], ociLocal(registry.port), { releaseLog: log });
  await assert.rejects(deleted, /answered a redirect \(307\); not followed/);
  // With a credential: the routed cloud client sends nothing to the other host either.
  const home = dockerHome({ credHelpers: { "registry.example.com": "fake" } });
  t.onTestFinished(home.close);
  await assert.rejects(
    oci.digestOf("registry.example.com/team/notes:v1", ociCloud(), {
      fetch: routedFetch(ORIGIN, registry.origin),
      dockerConfig: home.dir,
      helperPath: home.bin,
    }),
    /not followed/,
  );
  assert.deepEqual(other.received, []);
});

test("deleteImages: exactly the digests given, each in the app's release log, under <registry>/<app> only", async (t) => {
  const registry = await fakeRegistry();
  t.onTestFinished(() => registry.close());
  for (const c of ["a", "b", "c"]) registry.add("offmenu/notes", D(c));
  registry.add("offmenu/notes-admin", D("a"));
  registry.add("offmenu/notes-pv1", D("b"));
  const config = ociLocal(registry.port);
  const asked: string[] = [];
  const releaseLog = async (app: string) => (asked.push(app), [D("a"), D("b"), D("c"), D("e")]);
  const result = await oci.deleteImages("notes", [D("a"), D("b"), D("a"), D("e")], config, { releaseLog });
  assert.deepEqual(result, { deleted: [D("a"), D("b")], problems: [] }, "a digest the registry no longer holds (e) is neither deleted nor a problem");
  assert.deepEqual(asked, ["notes"]);
  assert.deepEqual(
    registry.received.map((r) => `${r.method} ${r.path}`),
    [`DELETE /v2/offmenu/notes/manifests/${D("a")}`, `DELETE /v2/offmenu/notes/manifests/${D("b")}`, `DELETE /v2/offmenu/notes/manifests/${D("e")}`],
  );
  assert.deepEqual([...registry.manifests.get("offmenu/notes")!.keys()], [D("c")]);
  assert.ok(
    registry.manifests.get("offmenu/notes-admin")!.has(D("a")) && registry.manifests.get("offmenu/notes-pv1")!.has(D("b")),
    "other repositories untouched",
  );
});

test("deleteImages refuses the whole call, before any request, for a digest outside the release log, a tag, or a name that is not an app's", async (t) => {
  const registry = await fakeRegistry();
  t.onTestFinished(() => registry.close());
  registry.add("offmenu/notes", D("a"));
  registry.add("offmenu/notes", D("d"));
  const config = ociLocal(registry.port);
  const releaseLog = async () => [D("a")];
  const outside = await oci.deleteImages("notes", [D("a"), D("d")], config, { releaseLog });
  assert.deepEqual(outside, { deleted: [], problems: [`${D("d")}: not in notes's release log; refused, nothing deleted`] });
  const tag = await oci.deleteImages("notes", ["latest"], config, { releaseLog });
  assert.deepEqual(tag.problems, ['"latest": not a sha256 digest; nothing deleted']);
  for (const app of ["notes-pv1", "../notes", "Notes", "notes/x"])
    await assert.rejects(oci.deleteImages(app, [D("a")], config, { releaseLog }), /is not an app name/);
  await assert.rejects(oci.deleteImages("notes", [D("a")], config, {}), /needs its release log/);
  assert.deepEqual(registry.received, []);
  assert.equal(registry.manifests.get("offmenu/notes")!.size, 2);
});

test("a registry's error is data: its status and at most a few hundred printable characters, never a header; 405 says deletes are off", async (t) => {
  const big = await fakeRegistry({ failDelete: { status: 500, errorBytes: 1_048_576 } });
  const off = await fakeRegistry({ deletesDisabled: true });
  t.onTestFinished(async () => void (await Promise.all([big.close(), off.close()])));
  const releaseLog = async () => [D("a")];
  const failed = await oci.deleteImages("notes", [D("a")], ociLocal(big.port), { releaseLog });
  assert.equal(failed.problems.length, 1);
  assert.match(failed.problems[0], /^DELETE \/v2\/offmenu\/notes\/manifests\/sha256:a{64}: the registry answered 500: E+$/);
  assert.ok(failed.problems[0].length <= 150 + ERROR_TEXT, `${failed.problems[0].length} characters`);
  assert.ok(!failed.problems[0].includes(FAKE_HEADER_SECRET));
  off.add("offmenu/notes", D("a"));
  assert.deepEqual((await oci.deleteImages("notes", [D("a")], ociLocal(off.port), { releaseLog })).problems, [
    `DELETE ${D("a")}: the registry does not allow deletes (405)`,
  ]);
  off.add("team/notes-pv1", D("a"));
  await assert.rejects(
    oci.deleteSlotImages("notes-pv1", [D("a")], ociCloud(), { fetch: routedFetch(ORIGIN, off.origin) }),
    /the registry does not allow deletes/,
  );
});

test("a preview slot on an OCI registry: one DELETE per digest of its records, only under <registry>/<app>-pv<k>; the local registry container as before", async (t) => {
  const registry = await fakeRegistry();
  t.onTestFinished(() => registry.close());
  registry.add("team/notes-pv1", D("a"));
  registry.add("team/notes-pv1", D("b"));
  registry.add("team/notes", D("a"));
  const home = dockerHome({ credHelpers: { "registry.example.com": "fake" } });
  t.onTestFinished(home.close);
  const tools = { fetch: routedFetch(ORIGIN, registry.origin), dockerConfig: home.dir, helperPath: home.bin };
  const config = ociCloud();
  assert.equal(await oci.slotImagesPresent("notes-pv1", [D("a")], config, tools), true);
  assert.equal(await oci.slotImagesPresent("notes-pv1", [D("c")], config, tools), false);
  assert.equal(await oci.slotImagesPresent("notes-pv1", [], config, tools), false);
  assert.equal(await oci.deleteSlotImages("notes-pv1", [D("a"), D("b")], config, tools), "deleted");
  assert.equal(await oci.deleteSlotImages("notes-pv1", [D("a")], config, tools), "none");
  assert.ok(registry.manifests.get("team/notes")!.has(D("a")), "the app's own image stays");
  await assert.rejects(oci.deleteSlotImages("notes", [D("a")], config, tools), /is not a preview's slot folder/);
  await assert.rejects(oci.deleteSlotImages("notes-pv1", ["latest"], config, tools), /is not a sha256 digest/);
  assert.ok(registry.received.filter((r) => r.method === "DELETE").every((r) => r.path.startsWith("/v2/team/notes-pv1/manifests/sha256:")));

  const calls: string[][] = [];
  const docker: Tool = async (args) => (calls.push(args), { code: args[2] === "test" && calls.length > 2 ? 1 : 0, stdout: "", stderr: "" });
  const local = ociLocal(5001);
  assert.equal(await oci.deleteSlotImages("notes-pv1", [], local, { docker, registryContainer: "offmenu-local-registry" }), "deleted");
  assert.deepEqual(calls, [
    ["exec", "offmenu-local-registry", "test", "-d", "/var/lib/registry/docker/registry/v2/repositories/offmenu/notes-pv1"],
    ["exec", "offmenu-local-registry", "rm", "-rf", "/var/lib/registry/docker/registry/v2/repositories/offmenu/notes-pv1"],
  ]);
  assert.equal(await oci.deleteSlotImages("notes-pv1", [], local, { docker, registryContainer: "offmenu-local-registry" }), "none");
  await assert.rejects(oci.deleteSlotImages("notes-pv1", [], local, { docker }), /the local registry container is not known/);
});

test("TLS is verified: a certificate the system does not trust is an error before any request is answered", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-tls-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const made = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      join(dir, "k"),
      "-out",
      join(dir, "c"),
    ],
    { stdio: "ignore" },
  );
  if (made.status !== 0) return t.skip("no openssl to make a test certificate");
  let answered = 0;
  const server = createServer({ key: readFileSync(join(dir, "k")), cert: readFileSync(join(dir, "c")) }, (_, res) => {
    answered += 1;
    res.writeHead(200, { "docker-content-digest": D("a") }).end();
  });
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  t.onTestFinished(() => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())));
  const port = (server.address() as AddressInfo).port;
  const config = { ...ociCloud(), registryAuth: "docker" } as PlatformConfig;
  await assert.rejects(
    oci.digestOf("registry.example.com/team/notes:v1", config, { fetch: routedFetch(ORIGIN, `https://127.0.0.1:${port}`), dockerConfig: dir }),
    /the registry did not answer/,
  );
  assert.equal(answered, 0);
});

test("the CI inbox: <registry>/offmenu-ci/<app>, a path no app can own (app names never start with offmenu)", () => {
  assert.equal(oci.ciInbox("board", ociCloud()), "registry.example.com/team/offmenu-ci/board");
  assert.throws(() => oci.ciInbox("../x", ociCloud()), /not an app name/);
  assert.equal(registryProvider(ociCloud()).name, "oci");
});
