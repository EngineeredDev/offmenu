import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { DEFAULT_CONFIG, loadConfig } from "../../config/load.ts";
import { lastVisitReport, main, recordFilesSince, visitsOf } from "./access-log.ts";
import type { AccessRecord, AccessSummary } from "./access-log.ts";
import { renderedFrom } from "./tf-render.ts";
import { ACCESS_LOG_BUCKET, ACCESS_LOG_COLLECTOR, ACCESS_LOG_FOLDERS } from "./validate-plan.ts";

// Today's installation.
const BUCKET = loadConfig({ path: DEFAULT_CONFIG }).accessLog.bucket;

const NOW = Date.parse("2026-11-12T12:00:00Z");
const summary = (fields: Partial<AccessSummary> = {}) => ({
  v: 1,
  readThrough: "2026-11-12T11:55:00.000Z",
  historySince: "2026-11-01T00:00:00.000000000Z",
  gaps: [],
  lastVisit: { manuals: "2026-11-12T11:00:00.000Z", notes: "2026-09-01T00:00:00.000Z" },
  ...fields,
});

test("last: fresh summary is OK and lists apps newest first", () => {
  const r = lastVisitReport(summary(), NOW);
  assert.equal(r.ok, true);
  assert.match(r.lines[0], /^log OK: read through 2026-11-12T11:55:00\.000Z \(5 min ago\)/);
  const apps = r.lines.filter((l) => /^(manuals|notes) /.test(l));
  assert.deepEqual(
    apps.map((l) => l.split(" ")[0]),
    ["manuals", "notes"],
  );
  assert.match(apps[1], /72 d ago$/);
});

test("last: a stale or missing summary is 'unavailable', not 'no visits'", () => {
  assert.equal(lastVisitReport(null, NOW).ok, false);
  const stale = lastVisitReport(summary({ readThrough: "2026-11-12T11:00:00.000Z" }), NOW);
  assert.equal(stale.ok, false);
  assert.match(stale.lines[0], /^UNAVAILABLE: .*\(1\.0 h ago\), more than 30 min/);
  assert.equal(lastVisitReport(summary({ readThrough: null }), NOW).ok, false);
});

test("last: gaps inside the window are shown", () => {
  const r = lastVisitReport(
    summary({
      gaps: [
        { from: "2026-11-10T00:00:00Z", to: "2026-11-10T00:01:00Z", reason: "envoy pod x gone" },
        { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", reason: "old" },
      ],
    }),
    NOW,
  );
  assert.deepEqual(
    r.lines.filter((l) => l.startsWith("gap ")),
    ["gap 2026-11-10T00:00:00Z .. 2026-11-10T00:01:00Z (1 min): envoy pod x gone"],
  );
});

const rec = (t: string, fields: Partial<AccessRecord> = {}) => ({
  app: "manuals",
  start_time: t,
  user: "<user-a>",
  status: 200,
  content_type: "text/html",
  request_id: t,
  ...fields,
});

test("visits: page loads by a verified user, one per 30 minutes per user, duplicates once", () => {
  const records = [
    rec("2026-11-12T09:00:00.000Z"),
    rec("2026-11-12T09:00:00.000Z"), // the same record twice (at-least-once writes)
    rec("2026-11-12T09:10:00.000Z"),
    rec("2026-11-12T09:41:00.000Z"),
    rec("2026-11-12T09:05:00.000Z", { user: "<user-b>", content_type: "text/html; charset=utf-8" }),
    rec("2026-11-12T09:06:00.000Z", { user: "<user-c>", content_type: "text/css" }),
    rec("2026-11-12T09:07:00.000Z", { user: "<user-c>", status: 403 }),
    rec("2026-11-12T09:08:00.000Z", { user: null, status: 401 }),
    rec("2026-11-12T09:09:00.000Z", { app: "echo" }),
  ];
  assert.deepEqual(visitsOf(records, "manuals"), [
    { time: "2026-11-12T09:00:00.000Z", user: "<user-a>" },
    { time: "2026-11-12T09:05:00.000Z", user: "<user-b>" },
    { time: "2026-11-12T09:41:00.000Z", user: "<user-a>" },
  ]);
  assert.equal(visitsOf(records, "manuals", Date.parse("2026-11-12T09:30:00Z")).length, 1);
});

test("record files: only the app's own, on or after the first day", () => {
  const urls = [
    `gs://${BUCKET}/records/manuals/2026-10-01/20261001T000000Z-ab12.ndjson`,
    `gs://${BUCKET}/records/manuals/2026-11-01/20261101T000000Z-ab12.ndjson`,
    `gs://${BUCKET}/records/manuals-2/2026-11-01/20261101T000000Z-ab12.ndjson`,
    `gs://${BUCKET}/records/manuals/2026-11-01/`,
  ];
  assert.deepEqual(recordFilesSince(urls, "manuals", "2026-10-15"), [urls[1]]);
});

test("main: visits reads only the window and hides users unless --who", async () => {
  const calls: string[][] = [];
  const gcloud = async (args: string[]) => {
    calls.push(args);
    if (args[1] === "ls")
      return { stdout: [`gs://${BUCKET}/records/manuals/2026-11-12/a.ndjson`, `gs://${BUCKET}/records/manuals/2026-01-01/b.ndjson`].join("\n") };
    return { stdout: JSON.stringify(rec("2026-11-12T09:00:00.000Z")) + "\n" };
  };
  const out: string[] = [];
  assert.equal(await main(["visits", "manuals", "--days", "7"], { gcloud, now: NOW, print: (l) => out.push(l) }), 0);
  assert.deepEqual(calls[1], ["storage", "cat", `gs://${BUCKET}/records/manuals/2026-11-12/a.ndjson`]);
  assert.deepEqual(out, ["2026-11-12T09:00:00.000Z  user-1", "1 visits to manuals in 7 days (1 records in 1 files)"]);
  out.length = 0;
  await main(["visits", "manuals", "--who"], { gcloud, now: NOW, print: (l) => out.push(l) });
  assert.equal(out[0], "2026-11-12T09:00:00.000Z  <user-a>");
});

test("main: last exits 1 when there is no summary", async () => {
  const gcloud = async () => {
    throw new Error("gcloud failed (1): ERROR: (gcloud.storage.cat) The following URLs matched no objects or files: gs://x/state/summary.json not found");
  };
  const out: string[] = [];
  assert.equal(await main(["last"], { gcloud, now: NOW, print: (l) => out.push(l) }), 1);
  assert.match(out[0], /^UNAVAILABLE/);
});

// One name for each thing across Terraform, the validator, the manifests and this script.
test("the bucket, folders, namespace and ServiceAccount agree everywhere", () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
  const tf = read("infra/terraform/main/access-log.tf");
  const deployment = read("platform/accesslog/deployment.yaml");
  const namespace = read("platform/accesslog/namespace.yaml");
  const rbac = read("platform/accesslog/rbac.yaml");
  assert.equal(BUCKET, ACCESS_LOG_BUCKET);
  assert.equal(renderedFrom("access-log.tf", /name\s+= "(\$\{var\.name_prefix\}-access-log-\$\{var\.project\})"/), BUCKET);
  assert.match(tf, /subject\/ns\/offmenu-access-log\/sa\/collector"/);
  assert.ok(ACCESS_LOG_COLLECTOR.endsWith("/subject/ns/offmenu-access-log/sa/collector"));
  for (const [folder, role] of Object.entries(ACCESS_LOG_FOLDERS)) {
    assert.match(tf, new RegExp(`access_log\\["${folder}"\\]\\.name\\s+role\\s+= "${role.replace(".", "\\.")}"`));
  }
  assert.match(namespace, /kind: Namespace\nmetadata:\n  name: offmenu-access-log\n/);
  assert.doesNotMatch(namespace, /^    app\.kubernetes\.io\/part-of: offmenu$/m, "the Gateway would accept routes from it");
  assert.match(namespace, /kind: ServiceAccount\nmetadata:\n  name: collector\n  namespace: offmenu-access-log\n/);
  assert.match(rbac, /name: collector\n    namespace: offmenu-access-log/);
  assert.match(deployment, /serviceAccountName: collector\n/);
  assert.match(deployment, new RegExp(`value: ${ACCESS_LOG_BUCKET}\n`));
  assert.match(deployment, /audience: not-a-google-project\.svc\.id\.goog\n/);
  assert.match(deployment, /readOnlyRootFilesystem: true/);
  assert.match(deployment, /runAsNonRoot: true/);
  assert.match(deployment, /drop: \[ALL\]/);
  assert.match(deployment, /type: RuntimeDefault/);
  assert.match(deployment, /automountServiceAccountToken: false/);
});
