// Run: mise exec -- npx vitest run platform/services/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { LABEL, plan, run, snapshotName } from "./backup.ts";
import type { BackupKube, Claim, SnapshotStatus } from "./backup.ts";

const NOW = Date.parse("2027-03-10T03:17:30Z");
const DAY = 86_400_000;
const claim = (namespace: string, edit: Partial<Claim> = {}) => ({
  metadata: { name: "data", namespace, labels: { [LABEL]: "daily" } },
  status: { phase: "Bound" },
  ...edit,
});
const snap = (namespace: string, name: string, kind: string, ageDays: number, ready = true, cls = "offmenu-backup") => ({
  metadata: { name, namespace, labels: { [LABEL]: kind }, creationTimestamp: new Date(NOW - ageDays * DAY).toISOString() },
  spec: { volumeSnapshotClassName: cls, source: { persistentVolumeClaimName: "data" } },
  status: ready ? { readyToUse: true, restoreSize: "2Gi" } : {},
});

test("the daily snapshot: one per bound, labelled claim data; its name is the minute, which the admission policy expects", () => {
  assert.equal(snapshotName(NOW), "backup-20270310t0317z");
  const policy = readFileSync(fileURLToPath(new URL("./admission.yaml", import.meta.url)), "utf8");
  assert.ok(new RegExp(policy.match(/matches\('(.+?)'\)/)![1]).test(snapshotName(NOW)), "matches [backup-create]");
  const { create } = plan({
    claims: [
      claim("a"),
      claim("b", { status: { phase: "Pending" } }),
      claim("c", { metadata: { name: "other", namespace: "c", labels: { [LABEL]: "daily" } } }),
      claim("d", { metadata: { name: "data", namespace: "d", labels: {} } }),
      claim("e", { metadata: { name: "data", namespace: "e", labels: { [LABEL]: "daily" }, deletionTimestamp: "x" } }),
      claim("Bad_NS"),
    ],
    snapshots: [],
    now: NOW,
  });
  assert.deepEqual(create, [{ namespace: "a", name: "backup-20270310t0317z" }]);
});

test("retention: the 7 newest ready daily snapshots stay; a failing snapshot never pushes out a good one; manual ones go after 30 days; nothing else is touched", () => {
  const snapshots = [
    ...Array.from({ length: 9 }, (_, i) => snap("a", `backup-a${i}`, "scheduled", i + 1)),
    snap("a", "backup-new", "scheduled", 0.01, false),
    snap("a", "backup-stuck", "scheduled", 2, false),
    snap("a", "manual-old", "manual", 31),
    snap("a", "manual-new", "manual", 29),
    snap("a", "pre-upgrade-17-to-18", "pre-upgrade", 400),
    snap("a", "archive-x", "scheduled", 400, true, "offmenu-archive"),
    // b: only failures lately; its last good snapshots all stay.
    ...Array.from({ length: 3 }, (_, i) => snap("b", `backup-b${i}`, "scheduled", 10 + i)),
    ...Array.from({ length: 8 }, (_, i) => snap("b", `backup-bad${i}`, "scheduled", i + 0.5, false)),
  ];
  const { remove } = plan({ claims: [], snapshots, now: NOW });
  const names = remove.map((r) => r.name).sort();
  assert.deepEqual(
    names,
    [
      "backup-a7",
      "backup-a8",
      "backup-bad1",
      "backup-bad2",
      "backup-bad3",
      "backup-bad4",
      "backup-bad5",
      "backup-bad6",
      "backup-bad7",
      "backup-stuck",
      "manual-old",
    ].sort(),
  );
  assert.ok(!names.includes("backup-new"), "a snapshot still being made stays a day");
  assert.ok(!names.some((n) => n.startsWith("backup-b") && !n.includes("bad")), "the last good ones of b stay");
});

test("a run creates, deletes, waits for ready and fails the Job when a snapshot does not finish", async () => {
  const calls: string[][] = [];
  const states: Record<string, SnapshotStatus> = { "a/backup-20270310t0317z": { readyToUse: true, restoreSize: "2Gi" }, "b/backup-20270310t0317z": {} };
  const kube: BackupKube = {
    claims: async () => [claim("a"), claim("b")],
    snapshots: async () => [...Array.from({ length: 8 }, (_, i) => snap("a", `backup-a${i}`, "scheduled", i + 1))],
    create: async (ns, name) => calls.push(["create", ns, name]),
    remove: async (ns, name) => calls.push(["remove", ns, name]),
    read: async (ns, name) => ({ status: states[`${ns}/${name}`] }),
  };
  const lines: Record<string, unknown>[] = [];
  const code = await run({ kube, now: NOW, waitMs: 20, pollMs: 10, log: (o) => lines.push(o), sleep: async () => {} });
  assert.equal(code, 1);
  assert.deepEqual(calls, [
    ["create", "a", "backup-20270310t0317z"],
    ["create", "b", "backup-20270310t0317z"],
    ["remove", "a", "backup-a7"],
  ]);
  assert.deepEqual(
    lines.map((l) => l.event),
    ["snapshot", "snapshot", "deleted", "ready", "not-ready", "done"],
  );
  assert.ok(
    lines.every((l) => !JSON.stringify(l).includes("@")),
    "no person's address in the log",
  );
  states["b/backup-20270310t0317z"] = { readyToUse: true };
  assert.equal(await run({ kube, now: NOW, waitMs: 20, pollMs: 10, log: () => {}, sleep: async () => {} }), 0);
});
