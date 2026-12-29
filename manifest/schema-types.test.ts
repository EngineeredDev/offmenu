import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { render, TYPES_PATH } from "./schema-types.ts";

test("manifest-types.ts is generated from schema.json (run node manifest/schema-types.ts after a schema change)", () => {
  assert.equal(readFileSync(TYPES_PATH, "utf8"), render());
});
