// Run: npx vitest run infra/scripts/publish.test.ts
// The decision logic of publish.ts, without gcloud.
import assert from "node:assert/strict";
import { test } from "vitest";

import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../../config/load.ts";
import { md5, planPublish, platformWithoutGrant, publish, PublishError, sqliteWithoutGrant, staticWithoutGrant, tier1WithoutGrant } from "./publish.ts";
import { liveObjects } from "./releases.ts";
import type { Manifest } from "../../manifest/manifest-types.ts";
import type { GcloudObject } from "./releases.ts";
import type { PortalIndex } from "./publish-plan.ts";

const MARKER = ".offmenu-generated";
const local = (entries: [string, string][]) => new Map([[MARKER, "marker\n"], ...entries]);
const remoteOf = (map: Map<string, string>, prefix = "offmenu") => [...map].map(([path, content]) => ({ name: `${prefix}/${path}`, md5_hash: md5(content) }));
const app = (name: string, extra = ""): [string, string][] => [
  [`${name}/namespace-${name}.yaml`, `{"ns":"${name}"}\n`],
  [`${name}/deployment-${name}.yaml`, `{"d":"${name}${extra}"}\n`],
];

test("first publish: everything is added, nothing refused", () => {
  const plan = planPublish({ local: local(app("hello")), remote: [], prefix: "offmenu" });
  assert.deepEqual(plan.appsAdded, ["hello"]);
  assert.deepEqual(plan.added, [MARKER, "hello/deployment-hello.yaml", "hello/namespace-hello.yaml"]);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.unchanged, false);
});

test("same content: unchanged, by MD5", () => {
  const files = local(app("hello"));
  const plan = planPublish({ local: files, remote: remoteOf(files), prefix: "offmenu" });
  assert.equal(plan.unchanged, true);
  assert.deepEqual(plan.refusals, []);
});

test("a changed file marks its app changed", () => {
  const before = local([...app("hello"), ...app("other")]);
  const after = local([...app("hello", "-medium"), ...app("other")]);
  const plan = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu" });
  assert.deepEqual(plan.changed, ["hello/deployment-hello.yaml"]);
  assert.deepEqual(plan.appsChanged, ["hello"]);
  assert.deepEqual(plan.appsRemoved, []);
  assert.deepEqual(plan.refusals, []);
});

test("removing an app is refused without --allow-prune", () => {
  const before = local([...app("hello"), ...app("other")]);
  const after = local(app("other"));
  const plan = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu" });
  assert.deepEqual(plan.appsRemoved, ["hello"]);
  assert.match(plan.refusals.join("\n"), /1 app\(s\) would be removed .*hello.*--allow-prune/);
  const allowed = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu", allowPrune: true });
  assert.deepEqual(allowed.refusals, []);
  assert.deepEqual(allowed.removed, ["hello/deployment-hello.yaml", "hello/namespace-hello.yaml"]);
});

test("removing more apps than --max-prune is refused even with --allow-prune", () => {
  const before = local([...app("a"), ...app("b"), ...app("c")]);
  const after = local(app("c"));
  const plan = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu", allowPrune: true });
  assert.match(plan.refusals.join("\n"), /2 app\(s\) would be removed, more than --max-prune 1: a, b/);
  const raised = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu", allowPrune: true, maxPrune: 2 });
  assert.deepEqual(raised.refusals, []);
});

test("an empty set needs --allow-empty, and removing the last app also needs --allow-prune", () => {
  const before = local(app("hello"));
  const empty = local([]);
  const plan = planPublish({ local: empty, remote: remoteOf(before), prefix: "offmenu" });
  assert.equal(plan.refusals.length, 2);
  assert.match(plan.refusals[0], /holds no app.*--allow-empty/);
  assert.match(plan.refusals[1], /--allow-prune/);
  const ok = planPublish({ local: empty, remote: remoteOf(before), prefix: "offmenu", allowEmpty: true, allowPrune: true });
  assert.deepEqual(ok.refusals, []);
  // The marker stays, so Flux sees an empty folder, not a missing one.
  assert.ok(!ok.removed.includes(MARKER));
});

test("the platform folder is not an app", () => {
  const before = local([...app("hello"), ["platform/twingateresourceaccess-wildcard-group-x.yaml", "{}\n"]]);
  const after = local(app("hello"));
  const plan = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu" });
  assert.deepEqual(plan.appsRemoved, []);
  assert.deepEqual(plan.removed, ["platform/twingateresourceaccess-wildcard-group-x.yaml"]);
  assert.deepEqual(plan.refusals, []);
});

test("output without the marker file, or a listing outside the prefix, is refused", () => {
  const noMarker = new Map(app("hello"));
  assert.match(planPublish({ local: noMarker, remote: [], prefix: "offmenu" }).refusals.join(), /no \.offmenu-generated/);
  const plan = planPublish({ local: local(app("hello")), remote: [{ name: "other/x.yaml", md5_hash: "x" }], prefix: "offmenu" });
  assert.match(plan.refusals.join(), /outside offmenu\//);
});

test("an app that stays but loses its Deployment is refused without --allow-prune", () => {
  const before = local(app("hello"));
  const after = local([app("hello")[0]]);
  const plan = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu" });
  assert.deepEqual(plan.deploymentsRemoved, ["hello"]);
  assert.deepEqual(plan.appsRemoved, []);
  assert.match(plan.refusals.join("\n"), /1 app\(s\) would lose their running Deployment .*hello.*--allow-prune/);
  assert.deepEqual(planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu", allowPrune: true }).refusals, []);
});

// publish() with a stand-in for gcloud: records every call, lists `remote`, never uploads for real.
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const TEST_APPS = here("../../platform/flux/test/apps");
const HELLO = JSON.parse(readFileSync(here("../../platform/flux/test/releases/hello.json"), "utf8"));
function fakeGcloud(remote: GcloudObject[] = [], index: string | null = null) {
  const calls: string[][] = [];
  const written: { to: string; content: string; flags: string[] }[] = [];
  const fn = async (args: string[]) => {
    calls.push(args);
    // The portal index, listed by its own name (absent: gcloud's "matched no objects").
    if (args[1] === "objects" && args[2] === "list" && args[3].endsWith("/portal/apps.json")) {
      return index === null
        ? { code: 1, stdout: "", stderr: "ERROR: (gcloud.storage.objects.list) The following URLs matched no objects or files" }
        : { code: 0, stdout: JSON.stringify([{ name: "portal/apps.json", md5_hash: md5(index) }]), stderr: "" };
    }
    if (args[1] === "objects" && args[2] === "list") return { code: 0, stdout: JSON.stringify(remote), stderr: "" };
    if (args[1] === "rsync") return { code: 0, stdout: "", stderr: "" };
    if (args[1] === "cp") {
      written.push({ to: args[3], content: readFileSync(args[2], "utf8"), flags: args.slice(4) });
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { fn, calls, written };
}
const quiet = () => {};

test("publish(): dry run generates and compares, never uploads", async () => {
  const gcloud = fakeGcloud();
  const result = await publish({ apps: TEST_APPS, releases: { hello: HELLO }, dryRun: true, gcloud: gcloud.fn, log: quiet });
  assert.equal(result.uploaded, false);
  assert.deepEqual(result.plan.appsAdded, ["hello"]);
  assert.ok(result.files.has("hello/deployment-hello.yaml"));
  assert.ok(!gcloud.calls.some((args) => args[1] === "rsync"));
});

// The single layout uploads with rsync alone; the per-app routes are in publish-previews.test.ts.
const SINGLE = { ...loadConfig({ path: here("../../generator/platform.json") }), flux: { layout: "single" as const } };
test("publish(): uploads once with rsync when not a dry run", async () => {
  const gcloud = fakeGcloud();
  const result = await publish({ apps: TEST_APPS, releases: { hello: HELLO }, config: SINGLE, gcloud: gcloud.fn, log: quiet });
  assert.equal(result.uploaded, true);
  const rsync = gcloud.calls.filter((args) => args[1] === "rsync");
  assert.equal(rsync.length, 1);
  assert.equal(rsync[0][3], "gs://offmenu-manifests-not-a-google-project/offmenu");
  // Then the portal's index, once, as JSON.
  assert.equal(result.index, "written");
  assert.deepEqual(
    gcloud.written.map((w) => [w.to, w.flags]),
    [["gs://offmenu-manifests-not-a-google-project/portal/apps.json", ["--content-type=application/json", "--cache-control=no-store"]]],
  );
  assert.deepEqual(
    (JSON.parse(gcloud.written[0].content) as PortalIndex).apps.map((a) => a.name),
    ["hello"],
  );
  assert.ok(gcloud.calls.findIndex((a) => a[1] === "rsync") < gcloud.calls.findIndex((a) => a[1] === "cp"), "objects first, index last");
  // The same index already in the bucket: not written again, even when nothing else changed.
  const same = fakeGcloud([], gcloud.written[0].content);
  assert.equal((await publish({ apps: TEST_APPS, releases: { hello: HELLO }, config: SINGLE, gcloud: same.fn, log: quiet })).index, "unchanged");
  assert.deepEqual(same.written, []);
  // A dry run never writes it.
  const dry = fakeGcloud();
  await publish({ apps: TEST_APPS, releases: { hello: HELLO }, config: SINGLE, dryRun: true, gcloud: dry.fn, log: quiet });
  assert.ok(!dry.calls.some((a) => a[1] === "cp" || (a[2] === "list" && a[3].endsWith("portal/apps.json"))));
});

test("publish(): declared platform access without its grants is refused before any upload", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-publish-portal-"));
  try {
    const apps = join(tmp, "apps");
    cpSync(TEST_APPS, apps, { recursive: true });
    cpSync(new URL("../../apps/portal.yaml", import.meta.url), join(apps, "portal.yaml"));
    const refused = fakeGcloud([]);
    await assert.rejects(
      publish({ apps, releases: { hello: HELLO }, dryRun: true, gcloud: refused.fn, log: quiet, platformGrants: [] }),
      (error) => error instanceof PublishError && error.stage === "refused" && /platform read access without its grants: portal/.test(error.message),
    );
    assert.equal(refused.calls.length, 0, "nothing listed or uploaded");
    const granted = fakeGcloud([]);
    const result = await publish({ apps, releases: { hello: HELLO }, dryRun: true, gcloud: granted.fn, log: quiet, platformGrants: ["portal"] });
    assert.ok(result.files.has("portal/serviceaccount-platform-reader.yaml"));
    assert.deepEqual(
      platformWithoutGrant([{ name: "portal", platform: { read: ["apps"] } }, { name: "b", platform: { visitorGroups: true } }, { name: "c" }], []),
      ["portal"],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("publish(): a bad release or a refusal throws before any upload", async () => {
  const gcloud = fakeGcloud();
  await assert.rejects(
    publish({ apps: TEST_APPS, releases: { hello: { image: "docker.io/x:latest" } }, gcloud: gcloud.fn, log: quiet }),
    (error) => error instanceof PublishError && error.stage === "generate" && error.uploaded === false,
  );
  // The bucket holds hello with a Deployment; publishing without its release would remove it.
  const remote = [
    { name: "offmenu/.offmenu-generated", md5_hash: "x" },
    { name: "offmenu/hello/deployment-hello.yaml", md5_hash: "x" },
    { name: "offmenu/hello/namespace-hello.yaml", md5_hash: "x" },
  ];
  const refused = fakeGcloud(remote);
  await assert.rejects(
    publish({ apps: TEST_APPS, releases: {}, gcloud: refused.fn, log: quiet }),
    (error) => error instanceof PublishError && error.stage === "refused" && /lose their running Deployment/.test(error.message),
  );
  assert.ok(![...gcloud.calls, ...refused.calls].some((args) => args[1] === "rsync"));
});

test("noncurrent versions in a listing are not live objects", () => {
  // Shape of (gcloud storage objects list, SDK 587).
  const listed = [
    { name: "offmenu/.offmenu-generated", md5_hash: "bjKTR7ufz8qdxDj9aSLrvg==" },
    { name: "offmenu/hello/deployment-hello.yaml", md5_hash: "x", noncurrent_time: "2026-11-11T23:08:11+0000" },
  ];
  assert.deepEqual(
    liveObjects(listed).map((o) => o.name),
    ["offmenu/.offmenu-generated"],
  );
});

test("publish(): a noncurrent version in the listing does not count as an app", async () => {
  const gcloud = fakeGcloud([
    { name: "offmenu/.offmenu-generated", md5_hash: "x" },
    { name: "offmenu/gone/deployment-gone.yaml", md5_hash: "x", noncurrent_time: "2026-11-11T23:08:11+0000" },
  ]);
  const result = await publish({ apps: TEST_APPS, releases: { hello: HELLO }, dryRun: true, gcloud: gcloud.fn, log: quiet });
  assert.deepEqual(result.plan.appsRemoved, []);
  assert.deepEqual(result.plan.refusals, []);
});

test("publish(): a sqlite app without its backup grant is refused before any upload", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-publish-sqlite-"));
  try {
    const apps = join(tmp, "apps");
    cpSync(TEST_APPS, apps, { recursive: true });
    cpSync(new URL("../../platform/sqlite/test/apps/notes.yaml", import.meta.url), join(apps, "notes.yaml"));
    const refused = fakeGcloud([]);
    await assert.rejects(
      publish({ apps, releases: { hello: HELLO }, dryRun: true, gcloud: refused.fn, log: quiet, sqliteGrants: [] }),
      (error) => error instanceof PublishError && error.stage === "refused" && /without a backup grant: notes/.test(error.message),
    );
    assert.equal(refused.calls.length, 0, "nothing listed or uploaded");
    const granted = fakeGcloud([]);
    await publish({ apps, releases: { hello: HELLO }, dryRun: true, gcloud: granted.fn, log: quiet, sqliteGrants: ["notes"] });
    assert.deepEqual(
      sqliteWithoutGrant(
        [
          { name: "a", database: "sqlite" },
          { name: "b", database: "none" },
        ],
        ["c"],
      ),
      ["a"],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("publish(): a static app without its folder grant is refused before any upload", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-publish-static-"));
  try {
    const apps = join(tmp, "apps");
    cpSync(TEST_APPS, apps, { recursive: true });
    cpSync(new URL("../../apps/static-test.yaml", import.meta.url), join(apps, "static-test.yaml"));
    const refused = fakeGcloud([]);
    await assert.rejects(
      publish({ apps, releases: { hello: HELLO }, dryRun: true, gcloud: refused.fn, log: quiet, staticGrants: [] }),
      (error) => error instanceof PublishError && error.stage === "refused" && /type: static without a folder grant: static-test/.test(error.message),
    );
    assert.equal(refused.calls.length, 0, "nothing listed or uploaded");
    const granted = fakeGcloud([]);
    await publish({ apps, releases: { hello: HELLO }, dryRun: true, gcloud: granted.fn, log: quiet, staticGrants: ["static-test"] });
    assert.deepEqual(
      staticWithoutGrant(
        [
          { name: "a", type: "static" },
          { name: "b", type: "container" },
        ],
        ["c"],
      ),
      ["a"],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// archive.
test("an archived app may lose its Deployment without --allow-prune; any other app may not; a removed archived app still needs it", () => {
  const before = local([...app("hello"), ...app("other")]);
  const after = local([app("hello")[0], ...app("other")]);
  const refused = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu" });
  assert.deepEqual(refused.deploymentsRemoved, ["hello"]);
  assert.match(refused.refusals.join("\n"), /would lose their running Deployment/);
  const archived = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu", archived: ["hello"] });
  assert.deepEqual(archived.refusals, []);
  assert.deepEqual(archived.deploymentsRemoved, []);
  assert.deepEqual(archived.archivedRemovals, ["hello"]);
  assert.deepEqual(archived.removed, ["hello/deployment-hello.yaml"]);
  const wrongApp = planPublish({ local: after, remote: remoteOf(before), prefix: "offmenu", archived: ["other"] });
  assert.match(wrongApp.refusals.join("\n"), /hello/);
  const gone = planPublish({ local: local(app("other")), remote: remoteOf(before), prefix: "offmenu", archived: ["hello"] });
  assert.match(gone.refusals.join("\n"), /1 app\(s\) would be removed .*hello.*--allow-prune/);
});

test("publish(): a tier 1 app whose secrets have no secret and grant yet is refused before any upload", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-publish-tier1-"));
  try {
    const apps = join(tmp, "apps");
    cpSync(TEST_APPS, apps, { recursive: true });
    cpSync(new URL("../../platform/tier1/test/apps/tier1-test.yaml", import.meta.url), join(apps, "tier1-test.yaml"));
    const refused = fakeGcloud([]);
    await assert.rejects(
      publish({ apps, releases: { hello: HELLO }, dryRun: true, gcloud: refused.fn, log: quiet, tier1Grants: {} }),
      (error) => error instanceof PublishError && error.stage === "refused" && /tier 1 secrets without their secret and grant: tier1-test/.test(error.message),
    );
    assert.equal(refused.calls.length, 0, "nothing listed or uploaded");
    const granted = fakeGcloud([]);
    const result = await publish({
      apps,
      releases: { hello: HELLO },
      dryRun: true,
      gcloud: granted.fn,
      log: quiet,
      tier1Grants: { "tier1-test": ["TEST_TOKEN"] },
    });
    assert.ok(result.files.has("tier1-test/deployment-offmenu-egress-proxy.yaml"));
    assert.ok(result.files.has("tier1-test/serviceaccount-secrets.yaml"));
    const t1 = (name: string, secrets?: string[]): Pick<Manifest, "name" | "tier" | "secrets"> => ({ name, tier: 1, ...(secrets ? { secrets } : {}) });
    assert.deepEqual(tier1WithoutGrant([t1("a", ["X", "Y"]), t1("b", ["X"]), t1("c"), { name: "d", tier: 0 }], { a: ["X"], b: ["X"] }), ["a"]);
    assert.deepEqual(tier1WithoutGrant([t1("a", ["X"])], undefined), ["a"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
