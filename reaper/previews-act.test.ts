// reaper/act.ts --previews and the slot claims: a dry
// run writes nothing (not even the gcloud route's clock object) and says what adoption would do; --apply removes a stale
// claim by the server's clock and adopts a record without one. The local profile's route against an in-memory JSON API.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import type { PreviewRecord } from "../generator/records.ts";
import { jsonApiGcloud } from "../infra/scripts/testdata/gcloud-json-api.ts";
import { memoryJsonApi } from "../providers/storage/testdata/memory-json-api.ts";
import { previewsMain } from "./previews-act.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CONFIG = loadConfig({ path: here("../examples/config/local.json") });
const BUCKET = CONFIG.manifests.bucket;
const work = mkdtempSync(join(tmpdir(), "offmenu-previews-act-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const T0 = Date.parse("2026-12-03T10:00:00Z");

const record = (number: number, slot: number): PreviewRecord => ({
  v: 1,
  app: "site",
  number,
  slot,
  kind: "static",
  image: null,
  site: `sha256:${"f".repeat(64)}`,
  updatedAt: "2026-12-03T09:00:00.000Z",
  deletedAt: null,
  prunedAt: null,
  meta: {
    createdAt: "2026-12-03T09:00:00.000Z",
    tool: "offmenu-cli/1",
    reason: null,
    source: { kind: "laptop", deployer: "alice@example.com", revision: null, dirty: null },
  },
});

test("act --previews: a dry run writes nothing and says what adoption would do; --apply removes a stale claim by the server's clock and adopts", async () => {
  const apps = join(work, "apps");
  cpSync(here("../examples/quickstart/apps"), apps, { recursive: true });
  writeFileSync(join(apps, "site.yaml"), `${readFileSync(join(apps, "site.yaml"), "utf8")}previews: true\n`);
  const clock = { now: T0 };
  const api = memoryJsonApi([BUCKET], { now: () => new Date(clock.now) });
  api.put(BUCKET, "previews/site/7.json", JSON.stringify(record(7, 1)));
  api.put(BUCKET, "preview-slots/site/2.json", JSON.stringify({ v: 1, app: "site", slot: 2, record: "site/9", nonce: "0".repeat(32) }));
  clock.now = T0 + 31 * 60_000;
  const gcloud = jsonApiGcloud({ base: "http://emulator.test", fetchImpl: api.fetchImpl });
  const run = async (args: string[]) => {
    const lines: string[] = [];
    const code = await previewsMain(["--apps", apps, "--previews", ...args], {
      config: CONFIG,
      gcloud,
      image: { registryContainer: "unused" },
      now: clock.now,
      print: (l) => lines.push(l),
    });
    return { code, lines };
  };
  const dry = await run([]);
  assert.equal(dry.code, 0, dry.lines.join("\n"));
  assert.ok(dry.lines.includes("would adopt site/7: a claim for slot site-pv1"), dry.lines.join("\n"));
  assert.deepEqual(
    api.requests.filter((r) => r.method !== "GET"),
    [],
    "a dry run writes nothing",
  );
  const real = await run(["--apply"]);
  assert.ok(
    real.lines.some((l) => l.startsWith("removed preview-slots/site/2.json")),
    real.lines.join("\n"),
  );
  assert.ok(real.lines.includes("adopted site/7: slot site-pv1 now has its claim"));
  const names = [...api.store.get(BUCKET)!.keys()].filter((n) => n.startsWith("preview-slots/")).sort();
  assert.deepEqual(names, ["preview-slots/site/1.json"]);
});

test("R3: act --previews --apply keeps a tombstone's slot content while the slot's claim names a writer in progress, and when such a claim appears between its decision and the delete", async () => {
  const apps = join(work, "apps-r3");
  cpSync(here("../examples/quickstart/apps"), apps, { recursive: true });
  writeFileSync(join(apps, "site.yaml"), `${readFileSync(join(apps, "site.yaml"), "utf8")}previews: true\n`);
  const clock = { now: T0 };
  const api = memoryJsonApi([BUCKET, CONFIG.static.bucket], { now: () => new Date(clock.now) });
  const tomb = {
    ...record(7, 1),
    deletedAt: "2026-12-03T09:10:00.000Z",
    prunedAt: "2026-12-03T09:11:00.000Z",
    meta: { ...record(7, 1).meta, reason: "over-limit" },
  };
  api.put(BUCKET, "previews/site/7.json", JSON.stringify(tomb));
  api.put(CONFIG.static.bucket, "site-pv1/current.json", "{}");
  api.put(BUCKET, "preview-slots/site/1.json", JSON.stringify({ v: 1, app: "site", slot: 1, record: "site/8", nonce: "1".repeat(32) }));
  const plain = jsonApiGcloud({ base: "http://emulator.test", fetchImpl: api.fetchImpl });
  const run = async (gcloud = plain) => {
    const lines: string[] = [];
    const code = await previewsMain(["--apps", apps, "--previews", "--apply"], {
      config: CONFIG,
      gcloud,
      image: { registryContainer: "unused" },
      now: clock.now,
      print: (l) => lines.push(l),
    });
    return { code, lines };
  };
  const statics = () => [...api.store.get(CONFIG.static.bucket)!.keys()];
  const waiting = await run();
  assert.equal(waiting.code, 0, waiting.lines.join("\n"));
  assert.ok(!waiting.lines.some((l) => /delete the static objects/.test(l)), waiting.lines.join("\n"));
  assert.deepEqual(statics(), ["site-pv1/current.json"]);
  // The writer backed out and released its claim; a new writer claims while this run lists the slot's content.
  api.store.get(BUCKET)!.delete("preview-slots/site/1.json");
  let claimed = false;
  const racing: typeof plain = async (args, options) => {
    const result = await plain(args, options);
    if (!claimed && args.join(" ").includes(`gs://${CONFIG.static.bucket}/site-pv1/`)) {
      claimed = true;
      api.put(BUCKET, "preview-slots/site/1.json", JSON.stringify({ v: 1, app: "site", slot: 1, record: "site/9", nonce: "2".repeat(32) }));
    }
    return result;
  };
  const raced = await run(racing);
  assert.ok(claimed);
  assert.ok(raced.lines.includes("  site-pv1: kept: the claim of slot site-pv1 names site/9"), raced.lines.join("\n"));
  assert.deepEqual(statics(), ["site-pv1/current.json"]);
});
