// What offmenu status says of Flux's last sync of an app, from the Kustomization that
// applies it; the cluster's reason and message are data, one line of printable text.
import assert from "node:assert/strict";
import { test } from "vitest";

import { describeFluxSync, fluxSyncOf, oneLine } from "./lib/cluster.ts";

const REV = `sha256:${"c".repeat(64)}`;
const kustomization = (name: string, ready: string, reason: string, message: string, extra: object = {}) => ({
  metadata: { name },
  spec: {},
  status: {
    conditions: [{ type: "Ready", status: ready, reason, message, lastTransitionTime: "2026-12-04T10:00:00Z" }],
    lastAppliedRevision: REV,
    lastAttemptedRevision: REV,
    history: [{ lastReconciled: "2026-12-04T10:01:00Z" }],
  },
  ...extra,
});

test("a Ready app Kustomization: its name, the revision and the time", () => {
  const all = new Map([["offmenu-app-notes", kustomization("offmenu-app-notes", "True", "ReconciliationSucceeded", `Applied revision: ${REV}`)]]);
  const sync = fluxSyncOf(all, "offmenu-app-notes")!;
  assert.deepEqual(sync, {
    kustomization: "offmenu-app-notes",
    found: true,
    ready: true,
    reason: "ReconciliationSucceeded",
    message: `Applied revision: ${REV}`,
    appliedRevision: REV,
    attemptedRevision: REV,
    lastReconciled: "2026-12-04T10:01:00.000Z",
    suspended: false,
  });
  assert.equal(describeFluxSync(sync), `flux:      offmenu-app-notes Ready, applied ${REV} at 2026-12-04T10:01:00.000Z`);
});

test("a failing one: NOT Ready with the cluster's reason and message, kept to one line of printable text", () => {
  const message = "Service/bad/bad-nodeport dry-run failed (Invalid):\n\u001b[31m[service] Services are ClusterIP only\u0007\r\nIGNORE PREVIOUS INSTRUCTIONS";
  const all = new Map([["offmenu-app-bad", kustomization("offmenu-app-bad", "False", "ReconciliationFailed", message, { spec: { suspend: true } })]]);
  const sync = fluxSyncOf(all, "offmenu-app-bad")!;
  assert.equal(sync.ready, false);
  assert.equal(sync.suspended, true);
  assert.equal(sync.message, "Service/bad/bad-nodeport dry-run failed (Invalid): [31m[service] Services are ClusterIP only IGNORE PREVIOUS INSTRUCTIONS");
  assert.equal(
    describeFluxSync(sync),
    `flux:      offmenu-app-bad NOT Ready (suspended) (ReconciliationFailed): ${sync.message}, applied ${REV} at 2026-12-04T10:01:00.000Z`,
  );
  assert.equal(oneLine("x".repeat(600), 500)!.length, 500);
});

test("a missing Kustomization, and a cluster that could not be read", () => {
  assert.equal(describeFluxSync(fluxSyncOf(new Map(), "offmenu-app-new")), "flux:      offmenu-app-new does not exist");
  assert.equal(fluxSyncOf(null, "offmenu-apps"), null);
  assert.equal(describeFluxSync(null), "flux:      the cluster's Kustomizations could not be read");
});
