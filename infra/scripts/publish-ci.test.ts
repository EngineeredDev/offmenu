// Run: mise exec -- npx vitest run infra/scripts/publish-ci.test.ts
// Publish on merge (publish-ci.ts) against a fake Cloud Storage JSON API and a local git
// repository: idempotence, held new apps, kept removals, refusals, generation preconditions, and
// that every request stays inside the two prefixes the publisher is granted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll as after, test } from "vitest";
import { fileURLToPath } from "node:url";

import { fakeBucket as makeFakeBucket } from "./fake-bucket.ts";
import { lastManifest, PublishRefused, publishFromMain, readGranted, removalCommand, stepSummary } from "./publish-ci.ts";
import type { PortalIndex } from "./publish-plan.ts";
import type { PublishFromMainOptions } from "./publish-ci.ts";

type FakeBucket = ReturnType<typeof fakeBucket>;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const BUCKET = "offmenu-manifests-not-a-google-project";
const TOKEN = "test-token";
const NOTES_RELEASE = { image: `us-central1-docker.pkg.dev/not-a-google-project/offmenu/notes@sha256:${"a".repeat(64)}` };
const GRANTED = { sqliteApps: ["notes"], staticApps: ["manuals", "static-test"], platformReaders: ["portal"] };
const work = mkdtempSync(join(tmpdir(), "offmenu-publish-ci-"));
after(() => rmSync(work, { recursive: true, force: true }));

const fakeBucket = (initial: Record<string, string> = {}) => makeFakeBucket(BUCKET, TOKEN, initial);

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

/** A checkout of "main" holding this repository's apps/. */
function checkout() {
  const dir = mkdtempSync(join(work, "repo-"));
  // manuals, notes and static-test only: without the portal (the tests add it themselves) and
  // without any app registered later (a tier 1 app), so the expectations below stay fixed.
  const keep = ["manuals.yaml", "notes.yaml", "static-test.yaml"];
  cpSync(here("../../apps"), join(dir, "apps"), { recursive: true, filter: (src) => !src.endsWith(".yaml") || keep.some((f) => src.endsWith(`/${f}`)) });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return dir;
}

const quiet = () => {
  const lines: string[] = [];
  return { log: (line: string) => lines.push(line), lines };
};

async function publishOnce(repo: string, bucket: FakeBucket, extra: Partial<PublishFromMainOptions> = {}) {
  const out = quiet();
  const report = await publishFromMain({ apps: join(repo, "apps"), repo, granted: GRANTED, client: bucket.client, log: out.log, ...extra });
  return { ...report, text: out.lines.join("\n") };
}

const releases = { "releases/notes.json": JSON.stringify(NOTES_RELEASE) };
const appObjects = (bucket: FakeBucket, app: string) => [...bucket.objects.keys()].filter((n) => n.startsWith(`offmenu/${app}/`)).sort();

test("first publish uploads everything create-only; a second run with no change writes nothing", async () => {
  const repo = checkout();
  const bucket = fakeBucket(releases);
  const first = await publishOnce(repo, bucket);
  assert.equal(first.uploaded, true);
  assert.deepEqual(first.plan.appsAdded, ["manuals", "notes", "static-test"]);
  assert.ok(bucket.objects.has("offmenu/.offmenu-generated"));
  assert.ok(bucket.objects.has("offmenu/notes/deployment-notes.yaml"), "notes gets its Deployment from its release record");
  assert.ok(bucket.writes.every((w) => w.startsWith("+ offmenu/") || w === "+ portal/apps.json"));
  // The portal's index, last, as JSON.
  assert.equal(bucket.writes.at(-1), "+ portal/apps.json");
  assert.equal(first.index, "written");
  assert.equal(bucket.objects.get("portal/apps.json")!.contentType, "application/json");
  const writes = bucket.writes.length;
  const second = await publishOnce(repo, bucket);
  assert.equal(second.index, "unchanged");
  assert.equal(second.uploaded, false);
  assert.equal(second.plan.unchanged, true);
  assert.equal(bucket.writes.length, writes, "idempotent: nothing written");
  assert.match(second.text, /nothing to upload: the bucket already matches main/);
});

test("a manifest change overwrites only that app's files, at the generation it listed", async () => {
  const repo = checkout();
  const bucket = fakeBucket(releases);
  await publishOnce(repo, bucket);
  bucket.writes.length = 0;
  const path = join(repo, "apps/notes.yaml");
  writeFileSync(path, readFileSync(path, "utf8").replace("access:\n  everyone: true", "access:\n  users:\n    - someone@example.org"));
  git(repo, "commit", "-qam", "notes: one user");
  const report = await publishOnce(repo, bucket);
  assert.deepEqual(report.plan.appsChanged, ["notes"]);
  assert.deepEqual(report.plan.appsAdded, []);
  assert.ok(
    bucket.writes.length > 0 && bucket.writes.every((w) => w.includes("offmenu/notes/") || w.includes("offmenu/platform/") || w === "+ portal/apps.json"),
    bucket.writes.join("\n"),
  );
  assert.match(report.text, /apps changed \(1\): notes/);
});

test("a new static app without its folder grant is held; every other change still publishes", async () => {
  const repo = checkout();
  const bucket = fakeBucket(releases);
  await publishOnce(repo, bucket);
  writeFileSync(join(repo, "apps/team-notes.yaml"), readFileSync(here("fixtures/manifest-repo/valid-tier0.yaml"), "utf8"));
  const notes = join(repo, "apps/notes.yaml");
  writeFileSync(notes, readFileSync(notes, "utf8").replace("SQLite and Litestream", "SQLite, Litestream"));
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "team-notes");
  const held = await publishOnce(repo, bucket);
  assert.deepEqual(
    held.held.map((h) => h.name),
    ["team-notes"],
  );
  assert.match(held.held[0].what, /static folder grant/);
  assert.deepEqual(appObjects(bucket, "team-notes"), []);
  assert.match(held.text, /held: team-notes is new and needs its static folder grant/);
  assert.match(stepSummary(held), /\*\*Held[\s\S]*- team-notes: needs its static folder grant/);
  // After the admin's apply reaches granted.json, the next publish adds it.
  const added = await publishOnce(repo, bucket, { granted: { ...GRANTED, staticApps: [...GRANTED.staticApps, "team-notes"] } });
  assert.deepEqual(added.plan.appsAdded, ["team-notes"]);
  assert.deepEqual(added.held, []);
  assert.ok(appObjects(bucket, "team-notes").length > 0);
});

test("a live app that now needs a grant it lacks stops the publish: nothing is written", async () => {
  const repo = checkout();
  const bucket = fakeBucket(releases);
  await publishOnce(repo, bucket);
  bucket.writes.length = 0;
  await assert.rejects(
    publishOnce(repo, bucket, { granted: { ...GRANTED, sqliteApps: [] } }),
    (error) =>
      error instanceof PublishRefused &&
      /live app\(s\) changed to need cloud resources that do not exist yet: notes needs its sqlite backup grant/.test(error.message),
  );
  assert.deepEqual(bucket.writes, []);
});

test("a removed manifest keeps the app live from its last manifest, and prints the removal command", async () => {
  const repo = checkout();
  const bucket = fakeBucket(releases);
  await publishOnce(repo, bucket);
  const before = new Map([...bucket.objects].map(([n, o]): [string, string] => [n, o.generation]));
  unlinkSync(join(repo, "apps/static-test.yaml"));
  git(repo, "commit", "-qam", "remove static-test");
  assert.match(lastManifest({ repo, name: "static-test" })!, /name: static-test/);
  const report = await publishOnce(repo, bucket);
  assert.deepEqual(report.kept, ["static-test"]);
  assert.equal(report.plan.unchanged, true);
  assert.deepEqual(new Map([...bucket.objects].map(([n, o]): [string, string] => [n, o.generation])), before, "not one object touched");
  assert.ok(report.text.includes(removalCommand()));
  assert.match(stepSummary(report), /Kept live although the manifest was removed[\s\S]*- static-test[\s\S]*--allow-prune/);
  assert.match(
    removalCommand(),
    /^mise exec -- node infra\/scripts\/publish\.ts --apps <checkout of offmenu-manifests>\/apps --bucket-releases --allow-prune$/,
  );
});

test("an app live in the bucket that this repository never had: refused, nothing written", async () => {
  const repo = checkout();
  const bucket = fakeBucket({ ...releases, "offmenu/ghost/namespace-ghost.yaml": "{}\n" });
  await assert.rejects(
    publishOnce(repo, bucket),
    /ghost is live but has no manifest on main and none in this repository's history; nothing published[\s\S]*--allow-prune/,
  );
  assert.deepEqual(bucket.writes, []);
});

test("invalid manifests, bad release records or a lost Deployment: refused, nothing written", async () => {
  const repo = checkout();
  writeFileSync(join(repo, "apps/broken.yaml"), "name: broken\ntier: 7\n");
  const bucket = fakeBucket(releases);
  await assert.rejects(publishOnce(repo, bucket), /invalid manifests on main; nothing published[\s\S]*broken\.yaml/);
  unlinkSync(join(repo, "apps/broken.yaml"));
  await assert.rejects(publishOnce(repo, fakeBucket({ ...releases, "releases/Bad Name.json": "{}" })), /release records unreadable/);
  await assert.rejects(
    publishOnce(repo, fakeBucket({ "releases/notes.json": '{"image":"elsewhere"}' })),
    /generation failed; nothing published: release notes/,
  );
  // notes is live with a Deployment; its release record disappears: refused like publish.ts.
  const live = fakeBucket(releases);
  await publishOnce(repo, live);
  live.objects.delete("releases/notes.json");
  live.writes.length = 0;
  await assert.rejects(publishOnce(repo, live), /would lose their running Deployment[\s\S]*notes/);
  assert.deepEqual(live.writes, []);
});

test("a concurrent writer (laptop publish) makes the precondition fail instead of mixing", async () => {
  const repo = checkout();
  const bucket = fakeBucket(releases);
  await publishOnce(repo, bucket);
  const path = join(repo, "apps/manuals.yaml");
  writeFileSync(path, readFileSync(path, "utf8").replace("access:\n  groups:\n    - offmenu-users", "access:\n  users:\n    - someone@example.org"));
  git(repo, "commit", "-qam", "manuals users");
  const client = bucket.client;
  const racing = {
    ...client,
    list: async (prefix: string) => {
      const listed = await client.list(prefix);
      // Someone else overwrites a file right after this run listed it.
      if (prefix === "offmenu/")
        for (const [name, object] of bucket.objects) if (name.startsWith("offmenu/manuals/")) object.generation = String(Number(object.generation) + 1);
      return listed;
    },
  };
  await assert.rejects(publishOnce(repo, bucket, { client: racing }), /write gs:\/\/offmenu-manifests-not-a-google-project\/offmenu\/manuals\/.*: 412/);
});

test("every request is authorized and stays inside offmenu/ and portal/ (read-write), releases/, sleep/ and archive/ (read)", async () => {
  const repo = checkout();
  const bucket = fakeBucket({ ...releases, "sleep/static-test.json": JSON.stringify(SLEEP_RECORD) });
  await publishOnce(repo, bucket);
  assert.ok(bucket.requests.length > 0);
  assert.ok(
    bucket.requests.some(({ url }) => url.searchParams.get("prefix") === "sleep/"),
    "sleep/ is listed",
  );
  for (const { method, url } of bucket.requests) {
    const name = url.searchParams.get("name") ?? decodeURIComponent(url.pathname.split("/o/")[1] ?? "");
    const prefix = url.searchParams.get("prefix");
    const target = prefix ?? name;
    if (method === "GET") assert.ok(/^(offmenu|releases|sleep|archive|portal)\//.test(target), `${method} ${url}`);
    else assert.ok(target.startsWith("offmenu/") || target === "portal/apps.json", `${method} ${url}`);
    assert.ok(!url.pathname.endsWith(`/b/${BUCKET}`), "never a bucket metadata call (storage.buckets.get)");
  }
});

const SLEEP_RECORD = { v: 1, asleepSince: "2027-03-01T12:00:00.000Z", reason: "test", idleDays: null };

test("A sleep record makes that app's Deployment leave replicas to the sleep controller and adds its waking page", async () => {
  const repo = checkout();
  const bucket = fakeBucket({ ...releases, "sleep/static-test.json": JSON.stringify(SLEEP_RECORD) });
  const report = await publishOnce(repo, bucket);
  assert.equal(report.uploaded, true);
  const deployment = JSON.parse(bucket.objects.get("offmenu/static-test/deployment-static-test.yaml")!.bytes.toString("utf8"));
  assert.ok(!("replicas" in deployment.spec));
  assert.equal(deployment.metadata.annotations["offmenu.dev/asleep-since"], SLEEP_RECORD.asleepSince);
  assert.ok(bucket.objects.has("offmenu/static-test/backendtrafficpolicy-static-test.yaml"));
  const other = JSON.parse(bucket.objects.get("offmenu/manuals/deployment-manuals.yaml")!.bytes.toString("utf8"));
  assert.equal(other.spec.replicas, 1);
  assert.ok(!bucket.objects.has("offmenu/manuals/backendtrafficpolicy-manuals.yaml"));
  assert.match(report.text, /static-test[\s\S]*asleep since 2027-03-01T12:00:00.000Z/);
  // Removing the record wakes it on the next publish: replicas back with Flux, page gone.
  bucket.objects.delete("sleep/static-test.json");
  await publishOnce(repo, bucket);
  assert.equal(JSON.parse(bucket.objects.get("offmenu/static-test/deployment-static-test.yaml")!.bytes.toString("utf8")).spec.replicas, 1);
  assert.ok(!bucket.objects.has("offmenu/static-test/backendtrafficpolicy-static-test.yaml"));
});

test("An unreadable or invalid sleep record refuses the publish (publishing without it would wake the app)", async () => {
  const repo = checkout();
  for (const [name, body, pattern] of [
    ["sleep/static-test.json", "{", /sleep records unreadable/],
    ["sleep/static-test.json", JSON.stringify({ ...SLEEP_RECORD, by: "someone" }), /sleep records unreadable[\s\S]*by is not an allowed field/],
    ["sleep/Bad.json", JSON.stringify(SLEEP_RECORD), /sleep records are named sleep\/<app name>\.json/],
  ] as [string, string, RegExp][]) {
    const bucket = fakeBucket({ ...releases, [name]: body });
    await assert.rejects(publishOnce(repo, bucket), pattern);
    assert.deepEqual(bucket.writes, []);
  }
  const denied = fakeBucket(releases);
  const client = {
    ...denied.client,
    list: async (prefix: string) => {
      if (prefix === "sleep/") throw Object.assign(new Error("list gs://x/sleep/: 403 no access"), { status: 403 });
      return denied.client.list(prefix);
    },
  };
  await assert.rejects(
    publishOnce(repo, denied, { client }),
    /sleep records unreadable; nothing published \(publishing without them would wake sleeping apps\): .*403/,
  );
});

// Archive records.
function archiveRecordFor(name: string, edit: Record<string, unknown> = {}) {
  const text = readFileSync(here(`../../apps/${name}.yaml`), "utf8");
  return {
    v: 1,
    app: name,
    reason: "test",
    archivedAt: "2027-09-01T12:00:00.000Z",
    kind: "web",
    type: "static",
    manifest: { sha256: createHash("sha256").update(text, "utf8").digest("hex"), text },
    release: null,
    volume: null,
    restoredAt: null,
    deletedAt: null,
    ...edit,
  };
}

test("An archive record removes the app's Deployment and pod identity and adds the archived page, with no --allow-prune; a restore brings them back", async () => {
  const repo = checkout();
  const bucket = fakeBucket({ ...releases, "sleep/static-test.json": JSON.stringify(SLEEP_RECORD) });
  await publishOnce(repo, bucket);
  assert.ok(bucket.objects.has("offmenu/static-test/deployment-static-test.yaml"));
  bucket.objects.set("archive/static-test.json", { bytes: Buffer.from(JSON.stringify(archiveRecordFor("static-test"))), generation: "900" });
  const report = await publishOnce(repo, bucket);
  assert.equal(report.uploaded, true);
  assert.deepEqual(report.plan.archivedRemovals, ["static-test"]);
  assert.ok(!bucket.objects.has("offmenu/static-test/deployment-static-test.yaml"));
  assert.ok(!bucket.objects.has("offmenu/static-test/serviceaccount-fetcher.yaml"));
  for (const kept of ["namespace-static-test", "httproute-static-test", "securitypolicy-static-test", "service-static-test"]) {
    assert.ok(bucket.objects.has(`offmenu/static-test/${kept}.yaml`), kept);
  }
  const page = JSON.parse(bucket.objects.get("offmenu/static-test/backendtrafficpolicy-static-test.yaml")!.bytes.toString("utf8"));
  assert.match(page.spec.responseOverride[0].response.body.inline, /<h1>Archived<\/h1>/);
  assert.ok(bucket.objects.has("offmenu/manuals/deployment-manuals.yaml"), "other apps untouched");
  assert.match(report.text, /archived \(live objects removed\) \(1\): static-test/);
  bucket.objects.set("archive/static-test.json", {
    bytes: Buffer.from(JSON.stringify(archiveRecordFor("static-test", { restoredAt: "2027-10-01T00:00:00.000Z" }))),
    generation: "901",
  });
  bucket.objects.delete("sleep/static-test.json");
  await publishOnce(repo, bucket);
  assert.ok(bucket.objects.has("offmenu/static-test/deployment-static-test.yaml"));
  assert.ok(!bucket.objects.has("offmenu/static-test/backendtrafficpolicy-static-test.yaml"));
});

test("An unreadable or invalid archive record refuses the publish (it would bring an archived app back without its data)", async () => {
  const repo = checkout();
  for (const [name, body, pattern] of [
    ["archive/static-test.json", "{", /archive records unreadable/],
    [
      "archive/static-test.json",
      JSON.stringify({ ...archiveRecordFor("static-test"), by: "x" }),
      /archive records unreadable[\s\S]*by is not an allowed field/,
    ],
    ["archive/Bad.json", JSON.stringify(archiveRecordFor("static-test")), /archive records are named archive\/<app name>\.json/],
  ] as [string, string, RegExp][]) {
    const bucket = fakeBucket({ ...releases, [name]: body });
    await assert.rejects(publishOnce(repo, bucket), pattern);
    assert.deepEqual(bucket.writes, []);
  }
  const denied = fakeBucket(releases);
  const client = {
    ...denied.client,
    list: async (prefix: string) => {
      if (prefix === "archive/") throw Object.assign(new Error("list gs://x/archive/: 403 no access"), { status: 403 });
      return denied.client.list(prefix);
    },
  };
  await assert.rejects(
    publishOnce(repo, denied, { client }),
    /archive records unreadable; nothing published \(publishing without them would bring archived apps back without their data\): .*403/,
  );
});

test("a dry run reports and writes nothing", async () => {
  const repo = checkout();
  const bucket = fakeBucket(releases);
  const report = await publishOnce(repo, bucket, { dryRun: true });
  assert.deepEqual(report.plan.appsAdded, ["manuals", "notes", "static-test"]);
  assert.deepEqual(bucket.writes, []);
  assert.equal(report.index, "dry run");
});

// The portal's app index and its declared platform access.
const PORTAL = readFileSync(here("../../apps/portal.yaml"), "utf8");
const readIndex = (bucket: FakeBucket): PortalIndex => JSON.parse(bucket.objects.get("portal/apps.json")!.bytes.toString("utf8"));

test("The index lists exactly the published apps from their manifests, with sleep times, and follows changes", async () => {
  const repo = checkout();
  const bucket = fakeBucket({ ...releases, "sleep/static-test.json": JSON.stringify(SLEEP_RECORD) });
  await publishOnce(repo, bucket);
  const index = readIndex(bucket);
  assert.equal(index.v, 1);
  assert.deepEqual(
    index.apps.map((a) => a.name),
    ["manuals", "notes", "static-test"],
  );
  assert.deepEqual(index.apps[0], {
    name: "manuals",
    description: "Team manuals, a static site.",
    owner: "olivia@example.org",
    coOwner: null,
    type: "static",
    kind: "web",
    url: "https://manuals.offmenu.int/",
    access: { everyone: false, groups: ["offmenu-users"], users: [] },
    asleepSince: null,
    tier: 0,
    egressHosts: [],
  });
  assert.deepEqual(index.apps[1].access, { everyone: true, groups: [], users: [] });
  assert.equal(index.apps[2].asleepSince, SLEEP_RECORD.asleepSince);
  // A description change reaches the index (and only the index, for a description).
  const path = join(repo, "apps/notes.yaml");
  writeFileSync(path, readFileSync(path, "utf8").replace("SQLite and Litestream", "SQLite, Litestream"));
  git(repo, "commit", "-qam", "notes: description");
  bucket.writes.length = 0;
  const report = await publishOnce(repo, bucket);
  assert.equal(report.plan.unchanged, true, "a description is in no generated object");
  assert.equal(report.index, "written");
  assert.deepEqual(bucket.writes, ["+ portal/apps.json"]);
  assert.match(readIndex(bucket).apps[1].description, /SQLite, Litestream/);
  assert.match(stepSummary(report), /- portal index: written/);
});

test("The portal is held until its platform read grants exist, then published with its reader identity", async () => {
  const repo = checkout();
  writeFileSync(join(repo, "apps/portal.yaml"), PORTAL);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "portal");
  const bucket = fakeBucket(releases);
  const held = await publishOnce(repo, bucket, { granted: { ...GRANTED, platformReaders: [] } });
  assert.deepEqual(held.held, [{ name: "portal", what: "its platform read grants (platform-readers.ts, platform-readers.tf)" }]);
  assert.deepEqual(appObjects(bucket, "portal"), []);
  assert.ok(!readIndex(bucket).apps.some((a) => a.name === "portal"), "a held app is not in the index");
  const added = await publishOnce(repo, bucket);
  assert.deepEqual(added.plan.appsAdded, ["portal"]);
  assert.ok(appObjects(bucket, "portal").includes("offmenu/portal/serviceaccount-platform-reader.yaml"));
  const index = readIndex(bucket);
  assert.ok(!JSON.stringify(index).includes("platform"), "the index carries no platform block");
  assert.deepEqual(index.apps.find((a) => a.name === "portal")!.access, { everyone: true, groups: [], users: [] });
});

test("Granted.json must list platformReaders", () => {
  const file = join(work, "granted.json");
  writeFileSync(file, JSON.stringify({ sqliteApps: [], staticApps: [] }));
  assert.throws(() => readGranted(file), /platformReaders is not a list of app names/);
  writeFileSync(file, JSON.stringify({ sqliteApps: [], staticApps: [], platformReaders: ["portal"] }));
  assert.deepEqual(readGranted(file).platformReaders, ["portal"]);
});

test("Granted.json's tier1Secrets is optional (a tree built before it grants nothing) and checked", () => {
  const file = join(work, "granted-tier1.json");
  writeFileSync(file, JSON.stringify({ sqliteApps: [], staticApps: [], platformReaders: [] }));
  assert.deepEqual(readGranted(file).tier1Secrets, {});
  writeFileSync(file, JSON.stringify({ sqliteApps: [], staticApps: [], platformReaders: [], tier1Secrets: { "tier1-test": ["TEST_TOKEN"] } }));
  assert.deepEqual(readGranted(file).tier1Secrets, { "tier1-test": ["TEST_TOKEN"] });
  for (const bad of [[], { "tier1-test": "TEST_TOKEN" }, { "Bad App": ["X"] }, { "tier1-test": ["lower"] }]) {
    writeFileSync(file, JSON.stringify({ sqliteApps: [], staticApps: [], platformReaders: [], tier1Secrets: bad }));
    assert.throws(() => readGranted(file), /tier1Secrets is not a map of app names to secret names/);
  }
});

test("A tier 1 app is held until its secrets and grants exist", async () => {
  const repo = checkout();
  writeFileSync(join(repo, "apps/tier1-test.yaml"), readFileSync(new URL("../../platform/tier1/test/apps/tier1-test.yaml", import.meta.url), "utf8"));
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "tier1-test");
  const bucket = fakeBucket(releases);
  const held = await publishOnce(repo, bucket, { granted: { ...GRANTED, tier1Secrets: {} } });
  assert.deepEqual(held.held, [{ name: "tier1-test", what: "its tier 1 secrets and their grants (tier1-apps.ts, tier1.tf)" }]);
  assert.deepEqual(appObjects(bucket, "tier1-test"), []);
  const added = await publishOnce(repo, bucket, { granted: { ...GRANTED, tier1Secrets: { "tier1-test": ["TEST_TOKEN"] } } });
  assert.deepEqual(added.plan.appsAdded, ["tier1-test"]);
  assert.ok(appObjects(bucket, "tier1-test").includes("offmenu/tier1-test/deployment-offmenu-egress-proxy.yaml"));
});
