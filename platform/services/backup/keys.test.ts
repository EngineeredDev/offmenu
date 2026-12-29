// The backup job takes the claim label and its snapshots' class from cronjob.yaml, which renders
// them from snapshots.backupLabel and snapshots.backupClass; without them it does not run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { keysFrom, plan, TODAY_KEYS } from "./backup.ts";
import { loadConfig } from "../../../config/load.ts";

const NOW = Date.parse("2027-03-10T03:17:30Z");
const DAY = 86_400_000;

test("the job's keys come from its environment, each checked; a missing or malformed one stops it naming the variable", () => {
  const env = { OFFMENU_BACKUP_LABEL: "offmenu.acme.example/backup", OFFMENU_BACKUP_VALUE: "daily", OFFMENU_BACKUP_CLASS: "acme-daily" };
  assert.deepEqual(keysFrom(env), { label: "offmenu.acme.example/backup", value: "daily", backupClass: "acme-daily" });
  for (const [name, bad] of [
    ["OFFMENU_BACKUP_LABEL", undefined],
    ["OFFMENU_BACKUP_LABEL", "backup"],
    ["OFFMENU_BACKUP_LABEL", "x/y=z"],
    ["OFFMENU_BACKUP_VALUE", ""],
    ["OFFMENU_BACKUP_VALUE", "a,b"],
    ["OFFMENU_BACKUP_CLASS", "Acme_Daily"],
  ] as const)
    assert.throws(() => keysFrom({ ...env, [name]: bad }), new RegExp(`^Error: ${name} is (not set|malformed)`), `${name}=${bad}`);
});

test("cronjob.yaml passes today's configuration's label and class, which are the job's TODAY_KEYS", () => {
  const job = readFileSync(fileURLToPath(new URL("./cronjob.yaml", import.meta.url)), "utf8");
  const value = (name: string) => new RegExp(`- name: ${name}\\n {18}value: "([^"]+)"`).exec(job)?.[1];
  const env = {
    OFFMENU_BACKUP_LABEL: value("OFFMENU_BACKUP_LABEL"),
    OFFMENU_BACKUP_VALUE: value("OFFMENU_BACKUP_VALUE"),
    OFFMENU_BACKUP_CLASS: value("OFFMENU_BACKUP_CLASS"),
  };
  assert.deepEqual(keysFrom(env), { ...TODAY_KEYS });
  const today = loadConfig();
  assert.deepEqual(TODAY_KEYS, { label: today.snapshots.backupLabel.key, value: today.snapshots.backupLabel.value, backupClass: today.snapshots.backupClass });
});

test("with other keys the job selects claims and judges snapshots by those keys only", () => {
  const keys = { label: "offmenu.acme.example/backup", value: "nightly", backupClass: "acme-daily" };
  const claim = (namespace: string, labels: Record<string, string>) => ({ metadata: { name: "data", namespace, labels }, status: { phase: "Bound" } });
  const snap = (name: string, labels: Record<string, string>, cls: string, ageDays: number) => ({
    metadata: { name, namespace: "a", labels, creationTimestamp: new Date(NOW - ageDays * DAY).toISOString() },
    spec: { volumeSnapshotClassName: cls },
    status: { readyToUse: true },
  });
  const { create, remove } = plan({
    claims: [claim("a", { [keys.label]: "nightly" }), claim("b", { [TODAY_KEYS.label]: "daily" }), claim("c", { [keys.label]: "daily" })],
    snapshots: [
      snap("manual-old", { [keys.label]: "manual" }, "acme-daily", 40),
      snap("manual-other-class", { [keys.label]: "manual" }, "offmenu-backup", 40),
      snap("manual-old-key", { [TODAY_KEYS.label]: "manual" }, "acme-daily", 40),
    ],
    now: NOW,
    keys,
  });
  assert.deepEqual(create, [{ namespace: "a", name: "backup-20270310t0317z" }]);
  assert.deepEqual(
    remove.map((r) => r.name),
    ["manual-old"],
  );
});
