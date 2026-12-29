// Run: mise exec -- npx vitest run config/admins.test.ts
// The configuration key `admins.groups`, the groups whose members see every app on the
// portal's security pages. A file may leave it out, and then nobody is an admin; today's file leaves it out.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { DEFAULT_CONFIG, loadConfig, parseConfig } from "./load.ts";

const TODAY_RAW = JSON.parse(readFileSync(DEFAULT_CONFIG, "utf8"));
const LOCAL_RAW = JSON.parse(readFileSync(new URL("../examples/config/local.json", import.meta.url), "utf8"));
const LONG = `a${"b".repeat(63)}`;

const load = (raw: object, admins?: unknown) => parseConfig(JSON.stringify(admins === undefined ? raw : { ...raw, admins }), "test.json");
const refusal = (raw: object, admins: unknown): string => {
  try {
    load(raw, admins);
  } catch (error) {
    return error.message;
  }
  return "(accepted)";
};

test("today's file has no admins key and loads with none: nobody is an admin", () => {
  assert.equal("admins" in TODAY_RAW, false);
  assert.equal("admins" in loadConfig(), false);
  assert.deepEqual(loadConfig().admins?.groups ?? [], []);
});

test("a file may list admin groups, in either profile, and they load as written", () => {
  assert.deepEqual(load(TODAY_RAW, { groups: ["offmenu-admins", "Platform Team", LONG] }).admins, { groups: ["offmenu-admins", "Platform Team", LONG] });
  assert.deepEqual(load(TODAY_RAW, { groups: [] }).admins, { groups: [] });
  assert.deepEqual(load(LOCAL_RAW, { groups: ["offmenu-admins"] }).admins, { groups: ["offmenu-admins"] });
});

test("group names are checked as the manifest schema checks them, and an unusable key is one line naming it", () => {
  const line = (key: string, what: string) => `test.json: ${key}: ${what}`;
  assert.match(refusal(TODAY_RAW, { groups: ["ok", "has/slash"] }), /^test\.json: admins\.groups\[1\]: must match /);
  assert.match(refusal(TODAY_RAW, { groups: [`${LONG}c`] }), /^test\.json: admins\.groups\[0\]: must match /);
  assert.match(refusal(TODAY_RAW, { groups: [" lead"] }), /admins\.groups\[0\]: must match/);
  assert.match(refusal(TODAY_RAW, { groups: [""] }), /admins\.groups\[0\]: must match/);
  assert.match(refusal(TODAY_RAW, { groups: [1] }), /admins\.groups\[0\]: must match/);
  assert.match(refusal(TODAY_RAW, { groups: ["same", "same"] }), /admins\.groups: must not repeat a value/);
  assert.match(refusal(TODAY_RAW, { groups: Array.from({ length: 21 }, (_, i) => `g${i}`) }), /admins\.groups: must be a list of 0 to 20 values/);
  assert.match(refusal(TODAY_RAW, { groups: "offmenu-admins" }), /admins\.groups: must be a list of 0 to 20 values/);
  assert.match(refusal(TODAY_RAW, {}), /admins\.groups: is required/);
  assert.match(refusal(TODAY_RAW, { groups: [], extra: [] }), /admins\.extra: is not an allowed field/);
  assert.match(refusal(TODAY_RAW, ["offmenu-admins"]), /admins: must be an object/);
  // The group the manifest schema refuses for an access group is refused here: Everyone would make every visitor an admin.
  assert.equal(refusal(TODAY_RAW, { groups: ["Everyone"] }), line("admins.groups[0]", "must not be Everyone: that would make every visitor an admin"));
  assert.equal(refusal(LOCAL_RAW, { groups: ["x", "Everyone"] }), line("admins.groups[1]", "must not be Everyone: that would make every visitor an admin"));
});
