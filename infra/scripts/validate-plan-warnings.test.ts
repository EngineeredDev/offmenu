// Run: mise exec -- npx vitest run infra/scripts/validate-plan-warnings.test.ts
// The portal's read on the reaper's warnings/. The plan
// validator accepts exactly that one grant, and only while var.portal_reads_warnings is true.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { validatePlan } from "./validate-plan.ts";

type Json = any;
const MANIFESTS = "offmenu-manifests-not-a-google-project";
const PORTAL_READER =
  "principal://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/not-a-google-project.svc.id.goog/subject/ns/portal/sa/platform-reader";
const ADDRESS = "google_storage_managed_folder_iam_member.platform_reader_warnings[0]";

function plan(edit: (after: Json, plan: Json) => void = () => {}, switchOn = true): Json {
  const p = JSON.parse(readFileSync(new URL("./fixtures/valid-main.json", import.meta.url)) as unknown as string);
  p.variables.portal_reads_warnings = { value: switchOn };
  const after = { bucket: MANIFESTS, managed_folder: "warnings/", role: "roles/storage.objectViewer", member: PORTAL_READER, condition: [] };
  edit(after, p);
  p.resource_changes.push({
    address: ADDRESS,
    mode: "managed",
    type: "google_storage_managed_folder_iam_member",
    change: { actions: ["create"], after, after_unknown: {} },
  });
  return p;
}
const rejects = (p: Json, pattern: RegExp) =>
  assert.throws(
    () => validatePlan(p, "main"),
    (error: Error) => (assert.match(error.message, pattern), true),
  );

test("main accepts the portal's read-only grant on warnings/ of the manifests bucket while the switch is on", () => {
  assert.ok(
    validatePlan(plan(), "main")
      .changes.map((c) => c.address)
      .includes(ADDRESS),
  );
  // Read back from the API the bucket is b/<name>.
  validatePlan(
    plan((a) => (a.bucket = `b/${MANIFESTS}`)),
    "main",
  );
});

test("and refuses it with the switch off, or for any other folder, role, condition or app", () => {
  rejects(
    plan(() => {}, false),
    /platform read grant "warnings" for portal is not switched on by var\.portal_reads_warnings/,
  );
  rejects(
    plan((a, p) => delete p.variables.portal_reads_warnings),
    /not switched on/,
  );
  rejects(
    plan((a) => (a.managed_folder = "releases/")),
    /platform read grant \(roles\/storage\.objectViewer on offmenu-manifests-not-a-google-project\/releases\/\) is not one of/,
  );
  rejects(
    plan((a) => (a.managed_folder = "archive/")),
    /is not one of/,
  );
  rejects(
    plan((a) => (a.role = "roles/storage.objectUser")),
    /is not one of/,
  );
  rejects(
    plan((a) => (a.role = "roles/storage.objectAdmin")),
    /is not one of/,
  );
  rejects(
    plan((a) => (a.condition = [{ expression: "true", title: "x" }])),
    /platform read grant has a condition/,
  );
  rejects(
    plan((a) => (a.member = a.member.replace("/ns/portal/", "/ns/manuals/"))),
    /platform read grant for namespace manuals: only portal may read platform data/,
  );
  rejects(
    plan((a) => (a.member = "allUsers")),
    /./,
  );
});
