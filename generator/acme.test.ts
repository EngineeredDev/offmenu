// Run: mise exec -- npx vitest run generator/acme.test.ts
// With a made-up company's configuration (examples/config/acme.json) and its
// own manifests (testdata/acme/apps), nothing the generator writes names the live installation:
// no row matches, except values every installation on the same providers
// shares and one name pattern derived from the configuration (ALLOWED_ROWS).
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { inventoryHits, SHARED_ROWS } from "../config/assumptions.ts";
import { loadConfig } from "../config/load.ts";
import { settingsFrom } from "../manifest/settings.ts";
import { formatError, validateAll } from "../manifest/validate.ts";
import { annotationKey, generate } from "./generate.ts";
import { ACME_APPS, acmeErrors as errors, generated, manifests, modesFor, published, releases } from "./testdata/acme/outputs.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ACME = loadConfig({ path: here("../examples/config/acme.json") });
const TODAY = loadConfig({ path: here("./platform.json") });

/** What the generator writes for any installation on Google Cloud, beside SHARED_ROWS. */
export const ALLOWED_ROWS: Record<string, string> = {
  ...SHARED_ROWS,
  B7: "the tier 1 app bucket offmenu-files-<app>-<gcp.project>: derived, the project is acme's (checked below)",
  B9: "Google's token exchange, sts.googleapis.com (the credential file, the tier 1 proxy)",
  B11: "Google's OAuth scope URL in the tier 1 secrets fetcher",
  B13: "the Cloud Storage URL scheme gs:// (Litestream's replica)",
};

const MODES = modesFor(ACME);

test("the acme manifests cover every kind of app, and differ from today's only by today's email domain rule", () => {
  assert.deepEqual(errors, []);
  assert.deepEqual(manifests.map((m) => m.name).sort(), ["board", "handbook", "ledger", "nightly", "portal", "wiki"]);
  const kinds = new Set(
    manifests.flatMap((m) => [m.type, m.kind, `tier ${m.tier}`, m.database ?? "", m.services ? "services" : "", m.processes ? "processes" : ""]),
  );
  for (const kind of ["static", "container", "web", "worker", "tier 0", "tier 1", "sqlite", "services", "processes"]) assert.ok(kinds.has(kind), kind);
});

test("with the acme configuration the generated output names nothing of this installation", () => {
  for (const [mode, text] of MODES) {
    const output = text();
    assert.deepEqual(inventoryHits(output, ALLOWED_ROWS), [], mode);
    // The values come from acme's configuration.
    assert.ok(output.includes(`"${annotationKey(ACME, "owner")}": "pat.lee@acme.example"`), mode);
    assert.ok(output.includes('"wiki.apps.acme.internal"'), mode);
    assert.ok(output.includes("gs://offmenu-files-ledger-acme-offmenu/"), mode);
  }
  const operator = MODES[2][1]();
  assert.ok(operator.includes(`"name": "${ACME.twingate!.wildcardResourceRef.name}"`) && operator.includes(`"namespace": "${ACME.twingate!.namespace}"`));
  assert.ok(MODES[4][1]().includes(`"${annotationKey(ACME, "asleepSince")}": "2030-03-01T12:00:00.000Z"`));
});

test("the same check finds this installation's values in output for today's configuration", () => {
  const hits = inventoryHits(generated(published(TODAY)), ALLOWED_ROWS).map((hit) => hit.split(" ")[0]);
  for (const id of ["A1", "A4", "A6", "C1", "C5", "C6", "C7", "C9", "C10", "F1"]) assert.ok(hits.includes(id), `${id} in ${hits.join(", ")}`);
});

test("the real validator takes the acme manifests with the acme configuration and refuses them with today's, only for the email domain", () => {
  const today = validateAll(ACME_APPS, { settings: settingsFrom(TODAY) }).errors;
  assert.ok(today.length >= manifests.length, "every app has an owner outside today's domain");
  assert.ok(
    today.every((error) =>
      /^has the wrong format \(got "[a-z0-9._+-]+@acme\.example"\)\. An email address in lowercase, ending in @example\.org\.$/.test(error.message),
    ),
    today.map(formatError).join("\n"),
  );
  assert.throws(() => generate(manifests, TODAY, releases(TODAY)), /@example\.org\./, "generate() validates with the configuration it is given");
});
