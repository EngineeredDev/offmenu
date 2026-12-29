import assert from "node:assert/strict";
import { test } from "vitest";
import { eventsOf, stallsOf } from "./stall-probe.ts";
import type { Sample } from "./stall-probe.ts";

const sample = (target: string, t: number, ms: number, result = "200"): Sample => ({ target, t, ms, result });

test("stall-probe: slow and failed samples of one target join; quick answers, a 401 included, are no stall", () => {
  const stalls = stallsOf(
    [sample("api", 0, 20, "401"), sample("api", 300, 5000, "ABORT_ERR"), sample("api", 5550, 1200), sample("api", 9000, 10), sample("api", 9300, 3, "503")],
    1000,
  );
  assert.deepEqual(stalls, [
    { target: "api", from: 300, to: 6750, results: ["ABORT_ERR", "200"] },
    { target: "api", from: 9300, to: 9303, results: ["503"] },
  ]);
});

test("stall-probe: stalls that overlap are one event, whatever the target", () => {
  const stalls = stallsOf([sample("site", 1000, 4000), sample("registry", 20_000, 2000), sample("api", 2000, 6000), sample("self", 100, 300, "late")], 1000);
  assert.deepEqual(
    eventsOf(stalls).map((event) => event.map((s) => s.target)),
    [["site", "api"], ["registry"]],
  );
});
