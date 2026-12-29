// The pure parts of `offmenu deploy --preview` and `offmenu preview` (cli/lib/preview.ts), and how
// the command line is parsed. mise exec -- npx vitest run cli/preview.test.ts
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { checkPreviewRecord, PREVIEW, previewName } from "../generator/records.ts";
import type { PreviewRecord } from "../generator/records.ts";
import { normalize } from "../manifest/validate.ts";
import { parseCommand } from "./offmenu.ts";
import { UsageError } from "./lib/deploy.ts";
import { checkPreviewParent, checkPreviewsPrepared, checkSlotGranted, chooseSlot, liveHolder, previewNumber, previewRecord } from "./lib/preview.ts";
import { slotHolders } from "../generator/slots.ts";
import { fakeEmulator } from "../infra/scripts/fake-emulator.ts";
import { readPreviewRecords, writePreviewRecord } from "../infra/scripts/reaper-records.ts";
import { claimNew } from "../infra/scripts/slot-claims.ts";
import { gcloudStore } from "../infra/scripts/storage-gcloud.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CONFIG = loadConfig({ path: here("../generator/platform.json") });
const T0 = "2026-12-02T10:00:00.000Z";
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof UsageError) return error.code ?? "usage";
    throw error;
  }
  return "none";
};
const manifest = (edit: Record<string, unknown> = {}) =>
  normalize(
    Object.fromEntries(
      Object.entries({
        name: "notes",
        description: "A preview parent.",
        owner: "jane.doe@example.org",
        tier: 0,
        source: { laptop: true },
        type: "container",
        port: 8080,
        access: { groups: ["offmenu-users"] },
        previews: true,
        ...edit,
      }).filter(([, v]) => v !== undefined),
    ),
  );
const record = (app: string, number: number, slot: number, edit: Partial<PreviewRecord> = {}): PreviewRecord => ({
  ...previewRecord({
    app,
    number,
    slot,
    kind: "container",
    image: `${CONFIG.registry}/${previewName(app, slot)}@sha256:${"e".repeat(64)}`,
    site: null,
    now: T0,
    deployer: "jane.doe@example.org",
    revision: null,
    dirty: null,
    current: null,
  }),
  ...edit,
});
const records = (...list: PreviewRecord[]) => Object.fromEntries(list.map((r) => [`${r.app}/${r.number}`, r]));
const tomb = (r: PreviewRecord, prunedAt: string | null = null): PreviewRecord => ({
  ...r,
  deletedAt: "2026-12-02T11:00:00.000Z",
  prunedAt,
  meta: { ...r.meta, reason: "deleted" },
});

test("the parent's refusals, in order: unknown_app, tier_refused first, previews_off (a worker too), then the laptop source", () => {
  assert.equal(
    code(() => checkPreviewParent("notes", undefined, "apps")),
    "unknown_app",
  );
  const t1 = { ...manifest(), tier: 1 } as never;
  assert.equal(
    code(() => checkPreviewParent("notes", t1, "apps")),
    "tier_refused",
  );
  const t1Off = { ...manifest({ previews: undefined }), tier: 1 } as never;
  assert.equal(
    code(() => checkPreviewParent("notes", t1Off, "apps")),
    "tier_refused",
    "tier is checked before previews",
  );
  assert.equal(
    code(() => checkPreviewParent("notes", manifest({ previews: undefined }), "apps")),
    "previews_off",
  );
  assert.equal(
    code(() => checkPreviewParent("jobs", manifest({ name: "jobs", kind: "worker", port: undefined, access: undefined, previews: undefined }), "apps")),
    "previews_off",
  );
  const github = { ...manifest(), source: { githubRepositoryId: "123" } } as never;
  assert.equal(
    code(() => checkPreviewParent("notes", github, "apps")),
    "usage",
  );
  assert.equal(checkPreviewParent("notes", manifest(), "apps").name, "notes");
});

test("the number: 1 to 999999, no leading zero", () => {
  for (const ok of ["1", "12", "999999"]) assert.equal(previewNumber(ok), Number(ok));
  for (const bad of [undefined, "", "0", "01", "1000000", "1.5", "-1", "12a", " 1"])
    assert.equal(
      code(() => previewNumber(bad)),
      "preview_number_invalid",
      String(bad),
    );
});

test("slot choice: an update keeps its slot, a new number takes the lowest slot no record holds (a tombstone holds its slot)", () => {
  assert.deepEqual(chooseSlot("notes", 7, {}), { slot: 1, created: true, current: null });
  const live = record("notes", 7, 3);
  assert.deepEqual(chooseSlot("notes", 7, records(live)), { slot: 3, created: false, current: live });
  assert.equal(chooseSlot("notes", 8, records(live)).slot, 1);
  assert.equal(chooseSlot("notes", 8, records(record("notes", 1, 1), tomb(record("notes", 2, 2)))).slot, 3);
  assert.equal(chooseSlot("notes", 8, records(record("site", 1, 1))).slot, 1, "another parent's slots are its own");
  // A number being removed cannot be deployed again until it is gone.
  assert.equal(
    code(() => chooseSlot("notes", 2, records(tomb(record("notes", 2, 2))))),
    "preview_limit",
  );
});

test("the sixth preview is refused with preview_limit, naming the five and when a deleting slot is free; the eleventh with preview_total_limit", () => {
  const five = records(record("notes", 1, 1), record("notes", 4, 2), record("notes", 7, 3), record("notes", 12, 4), record("notes", 30, 5));
  try {
    chooseSlot("notes", 31, five);
    assert.fail("refused");
  } catch (error) {
    assert.ok(error instanceof UsageError);
    assert.equal(error.code, "preview_limit");
    assert.equal(error.message, "notes has 5 previews (1, 4, 7, 12, 30); delete one first: offmenu preview delete notes <n>");
    assert.deepEqual(error.details, { app: "notes", limit: 5, live: [1, 4, 7, 12, 30], deleting: [] });
  }
  const withDeleting = records(
    record("notes", 1, 1),
    record("notes", 4, 2),
    record("notes", 7, 3),
    record("notes", 12, 4),
    tomb(record("notes", 30, 5), "2026-12-02T11:05:00.000Z"),
  );
  try {
    chooseSlot("notes", 31, withDeleting);
    assert.fail("refused");
  } catch (error) {
    assert.match(error.message, /A slot of a deleted preview is free 60 minutes after the publish that removed it \(30: 2026-12-02T12:05:00.000Z\)/);
    assert.deepEqual(error.details.deleting, [{ number: 30, freeFrom: "2026-12-02T12:05:00.000Z" }]);
  }
  const ten: PreviewRecord[] = [];
  for (const app of ["aa", "bb"]) for (let slot = 1; slot <= 5; slot += 1) ten.push(record(app, slot, slot));
  try {
    chooseSlot("cc", 1, records(...ten));
    assert.fail("refused");
  } catch (error) {
    assert.equal(error.code, "preview_total_limit");
    assert.deepEqual(error.details, { limit: PREVIEW.maxTotal, live: 10 });
  }
});

test("the record: valid for checkPreviewRecord; an update keeps the slot and createdAt", () => {
  const first = record("notes", 12, 2);
  checkPreviewRecord("notes", 12, first, CONFIG);
  const later = previewRecord({
    app: "notes",
    number: 12,
    slot: 2,
    kind: "static",
    image: null,
    site: `sha256:${"f".repeat(64)}`,
    now: "2026-12-03T10:00:00.000Z",
    deployer: "local@offmenu.localhost",
    revision: "a".repeat(40),
    dirty: false,
    current: first,
  });
  assert.equal(later.meta.createdAt, T0);
  assert.equal(later.image, null);
  checkPreviewRecord("notes", 12, later, CONFIG);
});

test("the command line: deploy --preview <n> checks the number; preview list [<app>] and preview delete <app> <n>", () => {
  assert.equal(
    code(() => parseCommand(["deploy", "notes", "--preview", "0", "--context", "."])),
    "preview_number_invalid",
  );
  assert.equal(parseCommand(["deploy", "notes", "--preview", "12", "--context", "."]).values.preview, "12");
  const list = parseCommand(["preview", "list"]);
  assert.deepEqual([list.command, list.action, list.app], ["preview", "list", undefined]);
  assert.equal(parseCommand(["preview", "list", "notes"]).app, "notes");
  const del = parseCommand(["preview", "delete", "notes", "12"]);
  assert.deepEqual([del.action, del.app, del.name], ["delete", "notes", "12"]);
  assert.equal(
    code(() => parseCommand(["preview", "delete", "notes"])),
    "usage",
  );
  assert.equal(
    code(() => parseCommand(["preview", "delete", "notes", "x"])),
    "preview_number_invalid",
  );
  assert.equal(
    code(() => parseCommand(["preview", "remove", "notes", "1"])),
    "usage",
  );
});

test("S1b: in the cloud profile a preview needs the preview grants applied first; a static one its slot's grant; the local profile neither", () => {
  // The sign of the apply is the configuration's previews group, not the existence of
  // Terraform's input file, which is committed before the apply.
  assert.equal(
    code(() => checkPreviewsPrepared({ profile: "cloud" })),
    "previews_not_prepared",
  );
  assert.equal(
    code(() => checkPreviewsPrepared({ profile: "cloud", previews: { stepMinutes: 60, stepCron: "0 */1 * * *" } })),
    "none",
  );
  assert.equal(
    code(() => checkPreviewsPrepared({ profile: "local" })),
    "none",
  );
  assert.equal(
    code(() => checkSlotGranted("cloud", "static", "site-pv1", {})),
    "preview_not_granted",
  );
  assert.equal(
    code(() => checkSlotGranted("cloud", "static", "site-pv1", { preview_static_slots: ["site-pv2"] })),
    "preview_not_granted",
  );
  assert.equal(
    code(() => checkSlotGranted("cloud", "static", "site-pv1", { preview_static_slots: ["site-pv1"] })),
    "none",
  );
  assert.equal(
    code(() => checkSlotGranted("cloud", "container", "notes-pv1", {})),
    "none",
  );
  assert.equal(
    code(() => checkSlotGranted("local", "static", "site-pv1", null)),
    "none",
  );
});

test("two new previews racing for one slot: the writer whose claim was created first keeps it, whichever reads last; the other writes no record", async () => {
  const e = await fakeEmulator([CONFIG.manifests.bucket]);
  try {
    const bucket = CONFIG.manifests.bucket;
    // Previews on (the previews group): the readers read the slot claims too.
    const io = { gcloud: e.gcloud, config: { ...CONFIG, previews: { stepMinutes: 10, stepCron: "*/10 * * * *" } } };
    const store = gcloudStore(e.gcloud);
    const read = () => readPreviewRecords(bucket, io);
    // Both chose slot 1 from the same empty listing.
    assert.equal(chooseSlot("notes", 7, {}).slot, 1);
    assert.equal(chooseSlot("notes", 8, {}).slot, 1);
    const a = record("notes", 7, 1);
    const b = record("notes", 8, 1);
    const claim = (r: PreviewRecord) =>
      claimNew({
        store,
        bucket,
        app: "notes",
        slot: r.slot,
        number: r.number,
        writeRecord: async () => {
          await writePreviewRecord(bucket, r, "0", io);
          return (await read()).generations[`notes/${r.number}`];
        },
      });
    // The claim decides (the smaller generation did, and B wrote a record before backing out).
    assert.equal((await claim(a)).held, true, "A claimed first: it keeps slot 1");
    assert.equal((await claim(b)).held, false, "B's claim is refused: it writes no record");
    assert.deepEqual(Object.keys((await read()).records), ["notes/7"]);
    // A third writer (number 6, smaller) still loses: the claim decides, not the number.
    const c = record("notes", 6, 1);
    assert.equal((await claim(c)).held, false);
    assert.deepEqual(Object.keys((await read()).records), ["notes/7"]);
    // A tombstone keeps its slot over any new record: a new preview never chooses it, and one that chose
    // it earlier finds the tombstone after its claim (step 2b) and backs out, releasing its claim.
    const dead = { ...record("notes", 9, 2), deletedAt: "2026-12-02T11:00:00.000Z", meta: { ...record("notes", 9, 2).meta, reason: "deleted" as const } };
    await writePreviewRecord(bucket, dead, "0", io);
    const now = await read();
    assert.equal(chooseSlot("notes", 10, now.records, now.claims!.claims, now.created).slot, 3);
    assert.deepEqual(await claim(record("notes", 10, 2)), { held: false, code: "taken", why: "slot notes-pv2 is not free: notes/9 is on it" });
    assert.equal(
      (await read()).claims!.claims.some((c) => c.slot === 2),
      false,
      "its claim is released",
    );
  } finally {
    await e.close();
  }
});

test("with no claim, a tie of creation times takes the smaller number; liveHolder names another live preview of the slot", () => {
  const a = record("notes", 7, 1);
  const b = record("notes", 8, 1);
  const records = { "notes/7": a, "notes/8": b };
  // slotHolders by creation time, then number (slotRival by generation, then number).
  assert.equal(slotHolders("notes", records, [], { "notes/7": "2026-12-02T10:00:05Z", "notes/8": "2026-12-02T10:00:05Z" }).get(1), "notes/7");
  assert.equal(slotHolders("notes", records, [], { "notes/7": "2026-12-02T10:00:06Z", "notes/8": "2026-12-02T10:00:05Z" }).get(1), "notes/8");
  assert.equal(
    slotHolders("notes", { "notes/7": a, "site/8": record("site", 8, 1) }, [], { "notes/7": "2026-12-02T10:00:06Z", "site/8": "2026-12-02T10:00:05Z" }).get(1),
    "notes/7",
  );
  assert.equal(liveHolder("notes/7", "notes", 1, records), "notes/8");
  assert.equal(liveHolder("notes/7", "notes", 2, records), null);
  assert.equal(liveHolder("notes/7", "notes", 1, { ...records, "notes/8": { ...b, deletedAt: "2026-12-02T11:00:00.000Z" } }), null);
});
