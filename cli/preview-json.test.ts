// `deploy --preview`, `preview list` and `preview delete` with --json in the cloud profile, against the
// fake gcloud, docker and kubectl on PATH (cli/testdata/fake-cloud.ts): every refusal comes before anything is built or
// written, and the documents have the shapes (cli/testdata/json-shapes.ts).
// The repository's real state (today's configuration, with no previews group, and the committed
// preview-apps.auto.tfvars.json) refuses every cloud preview with previews_not_prepared; a configuration with the
// previews group (the state after the apply) reaches the slot and limit refusals. Nothing is mocked.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { previewName } from "../generator/records.ts";
import type { PreviewRecord } from "../generator/records.ts";
import { main } from "./offmenu.ts";
import { installFakeCloud } from "./testdata/fake-cloud.ts";
import * as shapes from "./testdata/json-shapes.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const PLATFORM = loadConfig({ path: here("../generator/platform.json") });
const BUCKET = PLATFORM.manifests.bucket;
const work = mkdtempSync(join(tmpdir(), "offmenu-preview-json-"));
const saved = { PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: process.env.KUBECONFIG, FAKE_WORLD: process.env.FAKE_WORLD };
beforeAll(() => {
  mkdirSync(join(work, "home"));
  process.env.HOME = join(work, "home");
  delete process.env.KUBECONFIG;
});
afterAll(() => {
  Object.assign(process.env, saved);
  for (const key of ["KUBECONFIG", "FAKE_WORLD"] as const) if (saved[key] === undefined) delete process.env[key];
  rmSync(work, { recursive: true, force: true });
});
let counter = 0;
function cloud() {
  const fake = installFakeCloud(join(work, `cloud-${++counter}`), { manifestsBucket: BUCKET, staticBucket: PLATFORM.static.bucket });
  process.env.PATH = `${fake.bin}:${saved.PATH}`;
  process.env.FAKE_WORLD = fake.env.FAKE_WORLD;
  return fake;
}
const manifest = (name: string, extra: string) =>
  `name: ${name}\ndescription: A preview test app.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\n${extra}`;
function apps(files: Record<string, string>) {
  const dir = join(work, `apps-${++counter}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, `${name}.yaml`), text);
  return dir;
}
const SITE = manifest("site", "type: static\naccess:\n  everyone: true\npreviews: true\n");
const NOTES = manifest("notes", "type: container\nport: 8080\naccess:\n  everyone: true\npreviews: true\n");
const PLAIN = manifest("plain", "type: container\nport: 8080\naccess:\n  everyone: true\n");
const T0 = "2026-12-02T10:00:00.000Z";
const record = (app: string, number: number, slot: number, edit: Partial<PreviewRecord> = {}): PreviewRecord => ({
  v: 1,
  app,
  number,
  slot,
  kind: "container",
  image: `${PLATFORM.registry}/${previewName(app, slot)}@sha256:${"e".repeat(64)}`,
  site: null,
  updatedAt: T0,
  deletedAt: null,
  prunedAt: null,
  meta: { createdAt: T0, tool: "offmenu-cli/1", reason: null, source: { kind: "laptop", deployer: "pat.deployer@example.org", revision: null, dirty: null } },
  ...edit,
});

async function json(argv: string[]) {
  const out: string[] = [];
  const progress: string[] = [];
  const code = await main(
    [...argv, "--json"],
    (line) => progress.push(line),
    undefined,
    (text) => out.push(text),
  );
  assert.equal(out.length, 1);
  return { code, doc: JSON.parse(out[0]), progress };
}

test("deploy --preview refusals in the cloud profile: each exit 2 with its code, before any build, push or write", async () => {
  const fake = cloud();
  const dir = apps({ site: SITE, notes: NOTES, plain: PLAIN });
  const site = join(work, "site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "index.html"), "<h1>x</h1>\n");
  const cases: [string[], string][] = [
    [["deploy", "ghost", "--preview", "1", "--dist", site], "unknown_app"],
    [["deploy", "plain", "--preview", "1", "--context", site], "previews_off"],
    // The repository's real state, before the apply (no previews group in the
    // configuration, although preview-apps.auto.tfvars.json is committed): every preview is refused, static or container.
    [["deploy", "site", "--preview", "1", "--dist", site], "previews_not_prepared"],
    [["deploy", "notes", "--preview", "1", "--context", site], "previews_not_prepared"],
    [["deploy", "site", "--preview", "01", "--dist", site], "preview_number_invalid"],
  ];
  for (const [argv, code] of cases) {
    const ran = await json([...argv, "--apps", dir]);
    assert.deepEqual([ran.code, ran.doc.error?.code], [2, code], argv.join(" "));
    assert.deepEqual(shapes.check(ran.doc, shapes.failedDocument("deploy", null)), []);
  }
  for (let slot = 1; slot <= 5; slot += 1) fake.put(`gs://${BUCKET}/previews/notes/${slot * 10}.json`, JSON.stringify(record("notes", slot * 10, slot)));
  // Five live previews in the bucket do not change that: the grants are checked first.
  const sixth = await json(["deploy", "notes", "--preview", "60", "--context", site, "--apps", dir]);
  assert.deepEqual([sixth.code, sixth.doc.error.code], [2, "previews_not_prepared"]);
  // After the apply (a copy of today's configuration with the previews group, and the committed
  // preview-apps.auto.tfvars.json, which grants no slot), the slot and limit refusals.
  const applied = join(work, "applied.json");
  writeFileSync(applied, JSON.stringify({ ...JSON.parse(readFileSync(here("../generator/platform.json"), "utf8")), previews: { stepMinutes: 60 } }));
  for (const [argv, code] of [
    [["deploy", "site", "--preview", "1", "--dist", site], "preview_not_granted"],
    [["deploy", "notes", "--preview", "60", "--context", site], "preview_limit"],
    [["deploy", "notes", "--preview", "01", "--context", site], "preview_number_invalid"],
  ] as [string[], string][]) {
    const ran = await json([...argv, "--apps", dir, "--config", applied]);
    assert.deepEqual([ran.code, ran.doc.error?.code], [2, code], argv.join(" "));
    assert.deepEqual(shapes.check(ran.doc, shapes.failedDocument("deploy", null)), []);
  }
  const limit = await json(["deploy", "notes", "--preview", "60", "--context", site, "--apps", dir, "--config", applied]);
  assert.deepEqual(limit.doc.error.details, { app: "notes", limit: 5, live: [10, 20, 30, 40, 50], deleting: [] });
  const tier1 = apps({ vault: manifest("vault", "type: container\nport: 8080\naccess:\n  groups:\n    - offmenu-users\n").replace("tier: 0", "tier: 1") });
  const refused = await json(["deploy", "vault", "--preview", "1", "--context", site, "--apps", tier1]);
  assert.deepEqual([refused.code, refused.doc.error.code], [2, "tier_refused"]);
  const calls = fake.calls().join("\n");
  assert.ok(!/docker (build|push)|storage cp|storage rm/.test(calls), "nothing built, pushed or written");
});

// With providers.secrets none, deploy --preview of a tier 1 app keeps the preview
// code's own refusal (tier_refused), as on main, not the validator's tier rule (manifests_invalid). The cloud profile
// is used here: the local profile stops at no_installation offline, and both read the manifests through loadApps.
test("deploy --preview of a tier 1 app with secrets none: still tier_refused, before any build, push or write", async () => {
  const fake = cloud();
  const none = join(work, "secrets-none.json");
  writeFileSync(none, JSON.stringify({ ...JSON.parse(readFileSync(here("../generator/platform.json"), "utf8")), providers: { secrets: "none" } }));
  const site = join(work, "site-none");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "index.html"), "<h1>x</h1>\n");
  const tier1 = apps({ vault: manifest("vault", "type: container\nport: 8080\naccess:\n  groups:\n    - offmenu-users\n").replace("tier: 0", "tier: 1") });
  const refused = await json(["deploy", "vault", "--preview", "1", "--context", site, "--apps", tier1, "--config", none]);
  assert.deepEqual([refused.code, refused.doc.error.code], [2, "tier_refused"], JSON.stringify(refused.doc.error));
  assert.ok(!/docker (build|push)|storage cp|storage rm/.test(fake.calls().join("\n")), "nothing built, pushed or written");
});

test("preview list and preview delete: the documented shapes; an unknown number is preview_not_found", async () => {
  const fake = cloud();
  const dir = apps({ notes: NOTES });
  fake.put(`gs://${BUCKET}/previews/notes/12.json`, JSON.stringify(record("notes", 12, 2)));
  fake.put(
    `gs://${BUCKET}/previews/notes/13.json`,
    JSON.stringify({
      ...record("notes", 13, 3),
      deletedAt: "2026-12-02T11:00:00.000Z",
      prunedAt: "2026-12-02T11:05:00.000Z",
      meta: { ...record("notes", 13, 3).meta, reason: "deleted" },
    }),
  );
  fake.put(`gs://${BUCKET}/previews/notes/14.json`, "{not json");
  const list = await json(["preview", "list", "--apps", dir]);
  assert.equal(list.code, 0);
  assert.deepEqual(shapes.check(list.doc, shapes.okDocument("preview", shapes.PREVIEW_LIST)), []);
  assert.deepEqual(
    list.doc.result.previews.map((p: Record<string, unknown>) => [p.number, p.state, p.namespace, p.freeFrom, p.url]),
    [
      [12, "live", "notes-pv2", null, "https://notes-pr-12.offmenu.int"],
      [13, "deleting", "notes-pv3", "2026-12-02T12:05:00.000Z", "https://notes-pr-13.offmenu.int"],
    ],
  );
  assert.deepEqual(list.doc.result.previews[0].source, { kind: "laptop", you: true });
  assert.equal(list.doc.result.unreadable.length, 1);
  assert.ok(!JSON.stringify(list.doc).includes("pat.deployer@"), "no deployer address");
  const missing = await json(["preview", "delete", "notes", "99", "--apps", dir]);
  assert.deepEqual([missing.code, missing.doc.error.code], [2, "preview_not_found"]);
});
