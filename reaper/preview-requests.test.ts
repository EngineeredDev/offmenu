// The rules of preview requests (reaper/previews.ts decideRequests, checkPreviewRequest), and the one
// rule for two records on one slot as the generator, the publishers, the reaper and the CLI apply it. Release task
// That rule is generator/slots.ts slotHolders, from the slot claims (it replaced the order before claims of generations).
//   mise exec -- npx vitest run reaper/preview-requests.test.ts
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { generate } from "../generator/generate.ts";
import { PREVIEW } from "../generator/records.ts";
import { holdersOf, slotHolders } from "../generator/slots.ts";
import type { PreviewRecord } from "../generator/records.ts";
import { normalize } from "../manifest/validate.ts";
import type { NormalizedManifest } from "../manifest/manifest-types.ts";
import { choosePreviews } from "../infra/scripts/publish-plan.ts";
import { checkPreviewRequest, decide, decideRequests, requestObjectName } from "./previews.ts";
import type { RequestListing, RequestsInput } from "./previews.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CONFIG = loadConfig({ path: here("../generator/platform.json") });
const REPO = "123456789";
const T = (minutes: number) => new Date(Date.parse("2026-12-02T10:00:00.000Z") + minutes * 60_000).toISOString();
const NOW = Date.parse(T(60));
const SITE = "a".repeat(64);
const SITE2 = "b".repeat(64);

const parent = (name = "site", edit: Record<string, unknown> = {}): NormalizedManifest =>
  normalize({
    name,
    description: "A preview parent.",
    owner: "jane.doe@example.org",
    tier: 0,
    source: { githubRepositoryId: REPO },
    type: "static",
    access: { everyone: true },
    previews: true,
    ...edit,
  });

let generation = 1000;
const deployBody = (number: number, run: number, edit: Record<string, unknown> = {}) => ({
  v: 1,
  action: "deploy",
  event: "synchronize",
  site: `sha256:${SITE}`,
  repositoryId: REPO,
  headRepositoryId: REPO,
  sha: "c".repeat(40),
  runId: String(run),
  runAttempt: "1",
  authorId: "4567890",
  ...edit,
});
const closeBody = (run: number) => ({ v: 1, action: "close", event: "closed", repositoryId: REPO, runId: String(run), runAttempt: "1" });

/** A request folder: objects, with bodies, in the order given; each created `at` minutes after T(0). */
function folder(items: { number: number; at: number; body?: Record<string, unknown>; site?: string; size?: number; text?: string; app?: string }[]) {
  const listings: Record<string, RequestListing[]> = {};
  const bodies: RequestsInput["bodies"] = {};
  for (const item of items) {
    const app = item.app ?? "site";
    const g = String((generation += 1));
    let name: string;
    if (item.site) {
      name = `preview-requests/${app}/${item.number}/${item.site}.tar.gz`;
    } else {
      const b = item.body!;
      name = `preview-requests/${app}/${item.number}/${b.runId}-${b.runAttempt}-${b.action}.json`;
      bodies[name] = { text: item.text ?? JSON.stringify(b) };
    }
    (listings[app] ??= []).push({ name, generation: g, timeCreated: T(item.at), size: item.size ?? 100 });
  }
  return { listings, bodies };
}
const input = (f: ReturnType<typeof folder>, edit: Partial<RequestsInput> = {}): RequestsInput => ({
  manifests: [parent()],
  records: {},
  generations: {},
  markers: {},
  ...f,
  ...edit,
});

function liveRecord(app: string, number: number, slot: number, edit: Partial<PreviewRecord> = {}): PreviewRecord {
  return {
    v: 1,
    app,
    number,
    slot,
    kind: "static",
    image: null,
    site: `sha256:${SITE}`,
    updatedAt: T(0),
    deletedAt: null,
    prunedAt: null,
    meta: {
      createdAt: T(0),
      tool: "offmenu-previews/1",
      reason: null,
      source: {
        kind: "github",
        repositoryId: REPO,
        pullRequest: number,
        sha: "c".repeat(40),
        runId: "1",
        runAttempt: "1",
        authorId: "4567890",
        request: { name: `preview-requests/${app}/${number}/1-1-deploy.json`, generation: "1", timeCreated: T(0) },
      },
    },
    ...edit,
  };
}

test("requests to records: a deploy with its site makes a preview in the lowest free slot; its time is the server's", () => {
  const f = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 2, body: deployBody(7, 11, { event: "opened" }) },
  ]);
  const d = decideRequests(input(f), NOW);
  const p = d.numbers.find((n) => n.key === "site/7")!;
  assert.equal(p.created, true);
  assert.equal(p.record!.slot, 1);
  assert.equal(p.record!.updatedAt, T(2), "updatedAt is the request's timeCreated");
  assert.equal(p.record!.meta.source.kind, "github");
  assert.deepEqual(p.copy, { name: `preview-requests/site/7/${SITE}.tar.gz`, generation: f.listings.site[0].generation, size: 100, site: `sha256:${SITE}` });
  assert.deepEqual(
    p.decided.map((l) => l.name),
    ["preview-requests/site/7/11-1-deploy.json"],
  );
  assert.deepEqual(d.deletes, [], "the site is named by the record: kept");
});

test("ordering by the server's creation time, then generation, never by what a request says", () => {
  // The close was created first; the deploy, though its run id is smaller, after.
  const f = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 3, body: deployBody(7, 5, { event: "opened" }) },
    { number: 7, at: 2, body: closeBody(9) },
  ]);
  const d = decideRequests(input(f), NOW);
  const p = d.numbers[0];
  // closed at T(2), then a non-reopened deploy at T(3): refused by the closed marker.
  assert.match(p.refused.join("\n"), /closed at .*only a request made after it reopened deploys again/);
  assert.deepEqual(p.marker, { write: T(2), generation: "0" });
  assert.equal(p.record, null);
});

test("a late synchronize after closed is refused; reopened after it is taken and the marker goes", () => {
  const records = { "site/7": liveRecord("site", 7, 1) };
  const close = folder([{ number: 7, at: 5, body: closeBody(20) }]);
  const closed = decideRequests(input(close, { records, generations: { "site/7": "50" } }), NOW);
  assert.equal(closed.numbers[0].record!.deletedAt !== null, true);
  assert.equal(closed.numbers[0].record!.meta.reason, "closed");
  assert.deepEqual(closed.numbers[0].marker, { write: T(5), generation: "0" });
  // After the tombstone is gone: a late synchronize (a run that started before the close), then a reopen.
  const markers = { "site/7": { closedAt: T(5), generation: "77" } };
  const late = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 6, body: deployBody(7, 19) },
  ]);
  const refused = decideRequests(input(late, { markers }), NOW);
  assert.equal(refused.numbers[0].record, null);
  assert.equal(refused.numbers[0].refused.length, 1);
  assert.equal(refused.numbers[0].marker, null, "a refusal keeps the marker");
  const reopen = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 7, body: deployBody(7, 21, { event: "reopened" }) },
  ]);
  const taken = decideRequests(input(reopen, { markers }), NOW);
  assert.equal(taken.numbers[0].record!.deletedAt, null);
  assert.deepEqual(taken.numbers[0].marker, { delete: "77" });
});

test("a re-run request after the close is refused by the marker; a marker older than 31 days is ignored", () => {
  const rerun = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 30, body: deployBody(7, 19, { runAttempt: "2", event: "opened" }) },
  ]);
  const fresh = { "site/7": { closedAt: T(5), generation: "77" } };
  assert.equal(decideRequests(input(rerun, { markers: fresh }), NOW).numbers[0].record, null);
  const old = { "site/7": { closedAt: new Date(NOW - (PREVIEW.closedDays * 24 * 60 + 1) * 60_000).toISOString(), generation: "77" } };
  const d = decideRequests(input(rerun, { markers: old }), NOW);
  assert.equal(d.numbers[0].record!.deletedAt, null);
  assert.equal(d.numbers[0].marker, null, "an old marker is neither honoured nor deleted (the lifecycle rule deletes it)");
});

test("expiry and a later push: an expired preview's tombstone defers the push; once gone, the push makes a new preview", () => {
  const dead = { ...liveRecord("site", 7, 1), deletedAt: T(30), meta: { ...liveRecord("site", 7, 1).meta, reason: "expired" as const } };
  const push = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 40, body: deployBody(7, 30) },
  ]);
  const waiting = decideRequests(input(push, { records: { "site/7": dead }, generations: { "site/7": "9" } }), NOW);
  assert.deepEqual(waiting.numbers[0].decided, []);
  assert.match(waiting.numbers[0].left.join(), /being removed/);
  assert.deepEqual(waiting.deletes, [], "a waiting request's site stays");
  const later = decideRequests(input(push), NOW);
  assert.equal(later.numbers[0].created, true);
});

test("refusals: a fork, another repository, a shared repository, a laptop or container parent, a bad body, a big request or site, a missing site", () => {
  const refusal = (f: ReturnType<typeof folder>, edit: Partial<RequestsInput> = {}) => decideRequests(input(f, edit), NOW).numbers[0].refused.join("\n");
  const withSite = (body: Record<string, unknown>, extra: Partial<Parameters<typeof folder>[0][0]> = {}) =>
    folder([
      { number: 7, at: 1, site: SITE },
      { number: 7, at: 2, body, ...extra },
    ]);
  assert.match(refusal(withSite(deployBody(7, 1, { headRepositoryId: "999" }))), /fork's pull request never deploys/);
  assert.match(refusal(withSite(deployBody(7, 1, { repositoryId: "999", headRepositoryId: "999" }))), /from repository 999, not site's 123456789/);
  assert.match(refusal(withSite(deployBody(7, 1)), { manifests: [parent(), parent("other")] }), /shares repository 123456789 with other/);
  assert.match(refusal(withSite(deployBody(7, 1)), { manifests: [parent("site", { source: { laptop: true } })] }), /built on a laptop/);
  assert.match(refusal(withSite(deployBody(7, 1)), { manifests: [parent("site", { type: "container", port: 8080 })] }), /type container/);
  assert.match(refusal(withSite(deployBody(7, 1, { extra: "x" }))), /extra is not a field/);
  assert.match(refusal(withSite(deployBody(7, 1), { text: "{not json" })), /not JSON/);
  assert.match(refusal(withSite(deployBody(7, 1), { size: PREVIEW.requestBytes + 1 })), /more than 4096 bytes/);
  assert.match(refusal(folder([{ number: 7, at: 2, body: deployBody(7, 1) }])), /site is not in the request folder/);
  assert.match(
    refusal(
      folder([
        { number: 7, at: 1, site: SITE, size: 128 * 1024 * 1024 + 1 },
        { number: 7, at: 2, body: deployBody(7, 1) },
      ]),
    ),
    /more than 134217728/,
  );
  // The run in the body must be the object's.
  assert.match(
    refusal(
      folder([
        { number: 7, at: 1, site: SITE },
        { number: 7, at: 2, body: deployBody(7, 1), text: JSON.stringify(deployBody(7, 2)) },
      ]),
    ),
    /runId and runAttempt/,
  );
});

test("review: a request body's text never reaches the summary: a key with a newline and a workflow command is stripped", () => {
  const f = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 2, body: deployBody(7, 1, { "x\n::warning title=pwned::\n## y": 1 }) },
  ]);
  const d = decideRequests(input(f), NOW);
  const text = d.lines.join("\n");
  assert.match(text, /refused: site 7: not a preview request: xwarningtitlepwnedy is not a field of a deploy request/);
  assert.ok(!text.includes("::") && !text.includes("##") && !/\n(?!refused|deploy|close|left|reopened)/.test(text), text);
});

test("the window left after review S2: a reopened request created after the close is taken (the trusted workflow checked the pull request open at that head just before creating it)", () => {
  // The trusted workflow's upload asks the pulls API again just before a deploy request (cli/preview-workflow.test.ts), so
  // a request created after the close can only come from a run that saw the pull request open at its head: reopened
  // again, or a close that happened in the seconds between that check and the request. The latter is the window left;
  // the pull request's next close (or expiry) removes the preview.
  const markers = { "site/7": { closedAt: T(5), generation: "77" } };
  const f = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 6, body: deployBody(7, 21, { event: "reopened" }) },
  ]);
  assert.equal(decideRequests(input(f, { markers }), NOW).numbers[0].record!.deletedAt, null);
  // A synchronize or opened created after the close is still refused by the marker.
  const late = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 6, body: deployBody(7, 22, { event: "opened" }) },
  ]);
  assert.equal(decideRequests(input(late, { markers }), NOW).numbers[0].record, null);
});

test("limits: five slots per parent and ten live previews in all; a refusal is not queued", () => {
  const items = [1, 2, 3, 4, 5, 6].flatMap((n) => [
    { number: n, at: n, site: SITE },
    { number: n, at: n, body: deployBody(n, 100 + n) },
  ]);
  const d = decideRequests(input(folder(items)), NOW);
  assert.deepEqual(
    d.numbers.map((p) => p.record?.slot ?? null),
    [1, 2, 3, 4, 5, null],
  );
  assert.match(d.numbers[5].refused[0], /5 previews/);
  assert.equal(d.numbers[5].decided.length, 1, "deleted: the next push asks again");
  const records = Object.fromEntries(["aa", "bb"].flatMap((app) => [1, 2, 3, 4, 5].map((k) => [`${app}/${k}`, liveRecord(app, k, k)])));
  const full = decideRequests(
    input(
      folder([
        { number: 9, at: 1, site: SITE },
        { number: 9, at: 2, body: deployBody(9, 1) },
      ]),
      { records },
    ),
    NOW,
  );
  assert.match(full.numbers[0].refused[0], /the installation has 10 live previews/);
});

test("an unreadable request waits, with every later request of its number; other numbers go on", () => {
  const f = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 2, body: deployBody(7, 1) },
    { number: 7, at: 3, body: closeBody(2) },
    { number: 8, at: 1, site: SITE },
    { number: 8, at: 4, body: deployBody(8, 3) },
  ]);
  f.bodies["preview-requests/site/7/1-1-deploy.json"] = { error: "503" };
  const d = decideRequests(input(f), NOW);
  const seven = d.numbers.find((p) => p.number === 7)!;
  assert.deepEqual([seven.decided.length, seven.left.length, seven.record], [0, 2, null]);
  assert.equal(d.numbers.find((p) => p.number === 8)!.created, true);
});

test("a deploy and a close of a new number in one run write no record and free the slot again", () => {
  const f = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 2, body: deployBody(7, 1, { event: "opened" }) },
    { number: 7, at: 3, body: closeBody(2) },
    { number: 8, at: 1, site: SITE2 },
    { number: 8, at: 4, body: deployBody(8, 3, { site: `sha256:${SITE2}` }) },
  ]);
  const d = decideRequests(input(f), NOW);
  const seven = d.numbers.find((p) => p.number === 7)!;
  assert.deepEqual([seven.record, seven.copy, seven.decided.length], [null, null, 2]);
  assert.deepEqual(seven.marker, { write: T(3), generation: "0" });
  assert.equal(d.numbers.find((p) => p.number === 8)!.record!.slot, 1);
});

test("sites: one no request or record names is deleted after 24 hours, a younger one kept; odd names are deleted", () => {
  const f = folder([
    { number: 7, at: 0, site: SITE },
    { number: 8, at: 61, site: SITE2 },
  ]);
  f.listings.site.push({ name: "preview-requests/site/7/notes.txt", generation: "5", timeCreated: T(0), size: 1 });
  const d = decideRequests(input(f), NOW + 24 * 60 * 60_000);
  assert.deepEqual(d.deletes.map((x) => x.name).sort(), [`preview-requests/site/7/${SITE}.tar.gz`, "preview-requests/site/7/notes.txt"]);
  assert.ok(
    d.lines.every((l) => !l.includes("notes.txt")),
    "never a raw object name in the summary",
  );
});

test("a capped listing defers the number it stopped in", () => {
  const f = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 2, body: deployBody(7, 1) },
  ]);
  const d = decideRequests(input(f, { truncated: ["site"] }), NOW);
  assert.deepEqual(d.numbers[0].decided, []);
  assert.match(d.lines.join("\n"), /more requests than one run reads/);
});

test("checkPreviewRequest and requestObjectName: closed shapes, the object's name decides app, number, run and action", () => {
  const name = requestObjectName("preview-requests/site/7/11-1-deploy.json")!;
  assert.deepEqual(name, { kind: "request", app: "site", number: 7, runId: "11", runAttempt: "1", action: "deploy" });
  checkPreviewRequest(deployBody(7, 11), name as never);
  for (const bad of [
    "preview-requests/site/07/1-1-deploy.json",
    "preview-requests/site/7/1-1-merge.json",
    "preview-requests/Site/7/1-1-close.json",
    "previews/site/7.json",
  ])
    assert.equal(requestObjectName(bad), null, bad);
  assert.throws(() => checkPreviewRequest(deployBody(7, 11, { action: "close" }), name as never), /not a field of a close request|action must be deploy/);
  assert.throws(() => checkPreviewRequest({ ...deployBody(7, 11), sha: "C".repeat(40) }, name as never), /sha must be 40 lowercase hex/);
  const close = requestObjectName("preview-requests/site/7/12-1-close.json")!;
  checkPreviewRequest(closeBody(12), close as never);
  assert.throws(() => checkPreviewRequest({ ...closeBody(12), site: `sha256:${SITE}` }, close as never), /site is not a field of a close request/);
});

// ---------------------------------------------------------------------------------------------
// One rule for two records on one slot (review item 6).

test("the crashed loser: a later write with a smaller number, left on the slot, is left out by every reader alike", () => {
  // A (number 7) claimed slot 1 first and holds it; B (number 3) wrote its record later, read A's claim (step 6), and
  // stopped before backing out. The claim decides (the smaller generation did).
  const a = liveRecord("site", 7, 1);
  const b = liveRecord("site", 3, 1, { site: `sha256:${SITE2}` });
  const records = { "site/7": a, "site/3": b };
  const claims = [{ app: "site", slot: 1, record: "site/7" }];
  const created = { "site/7": T(0), "site/3": T(1) };
  assert.equal(holdersOf(records, claims, created).get("site-pv1"), "site/7");
  // The writers: the claim names A; B is not the holder.
  assert.equal(slotHolders("site", records, claims, created).get(1), "site/7");
  // The publishers and the generator: A's preview is generated, B's left out with a line.
  const chosen = choosePreviews(records, [parent()], {}, { profile: "local" }, {}, created, claims);
  assert.deepEqual(Object.keys(chosen.previews), ["site/7"]);
  assert.match(chosen.leftOut.join("\n"), /site\/3 left out: slot site-pv1 is held by site\/7/);
  const generated = generate([parent()], CONFIG, {}, {}, {}, records, created);
  assert.deepEqual(
    generated.summary.apps.filter((x) => x.preview).map((x) => x.preview!.number),
    [7],
  );
  assert.deepEqual(generated.summary.previewsIgnored, ["site/3: slot 1 is held by site/7"]);
  // The reaper and the preview step: B is the one tombstoned.
  const decision = decide({ records, claims, created, manifests: [parent()], published: null, content: null, images: null }, NOW);
  assert.deepEqual(
    decision.actions.map((x) => `${x.action} ${x.key}`),
    ["tombstone site/3"],
  );
});

test("a tombstone on the slot holds it over any live record; without creation times the smaller number holds it", () => {
  const dead = { ...liveRecord("site", 9, 2), deletedAt: T(5), meta: { ...liveRecord("site", 9, 2).meta, reason: "closed" as const } };
  const live = liveRecord("site", 4, 2);
  const records = { "site/9": dead, "site/4": live };
  assert.equal(slotHolders("site", records, []).get(2), "site/9");
  assert.match(choosePreviews(records, [parent()], {}, { profile: "local" }).leftOut.join(), /held by site\/9 \(being removed\)/);
  assert.equal(slotHolders("site", { "site/9": liveRecord("site", 9, 2), "site/4": live }, []).get(2), "site/4");
  // The earlier creation time comes first (a known generation came before an unknown one).
  assert.equal(slotHolders("site", { "site/9": liveRecord("site", 9, 2), "site/4": live }, [], { "site/9": T(1), "site/4": T(2) }).get(2), "site/9");
  // A claim decides over both.
  assert.equal(slotHolders("site", records, [{ app: "site", slot: 2, record: "site/4" }]).get(2), "site/4");
});

test("decide: a GitHub preview whose parent changed repository, or shares it, is removed (parent-changed)", () => {
  const records = { "site/7": liveRecord("site", 7, 1) };
  const moved = decide({ records, manifests: [parent("site", { source: { githubRepositoryId: "555" } })], published: null, content: null, images: null }, NOW);
  assert.deepEqual(
    moved.actions.map((x) => ("reason" in x ? x.reason : x.action)),
    ["parent-changed"],
  );
  const shared = decide({ records, manifests: [parent(), parent("other")], published: null, content: null, images: null }, NOW);
  assert.match(shared.actions.map((x) => ("why" in x ? x.why : "")).join(), /shares repository/);
});

test("Requests created in the same second are taken by name (run ID, then attempt), never by generation", () => {
  // Run 9 then run 10 in one second: the later run is taken last, so its site is the preview's. The generations are
  // listed the other way round; they never decide.
  const f = folder([
    { number: 7, at: 1, site: SITE },
    { number: 7, at: 1, site: SITE2 },
    { number: 7, at: 2, body: deployBody(7, 10, { site: `sha256:${SITE2}` }) },
    { number: 7, at: 2, body: deployBody(7, 9) },
  ]);
  const decision = decideRequests(input(f), NOW);
  assert.equal(decision.numbers[0].record?.site, `sha256:${SITE2}`);
  assert.equal(decision.numbers[0].record?.meta.source.kind === "github" && decision.numbers[0].record.meta.source.runId, "10");
  // A claimed slot with no record yet is not free: the new preview takes the next one.
  const claimed = decideRequests(
    input(
      folder([
        { number: 8, at: 1, site: SITE },
        { number: 8, at: 2, body: deployBody(8, 12) },
      ]),
      { claims: [{ app: "site", slot: 1, record: "site/3" }] },
    ),
    NOW,
  );
  assert.equal(claimed.numbers[0].record?.slot, 2);
});
