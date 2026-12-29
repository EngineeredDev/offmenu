// Everything the generator writes for the made-up company's manifests (testdata/acme/apps), in the
// modes it supports, for the tests of generator/ and for infra/scripts/oss-check.ts. Dev-only.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../../../config/load.ts";
import { settingsFrom } from "../../../manifest/settings.ts";
import { validateAll } from "../../../manifest/validate.ts";
import { formatSummary } from "../../cli.ts";
import { generate } from "../../generate.ts";
import type { PlatformConfig } from "../../records.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const ACME_APPS = here("./apps");
export const ACME_CONFIG = here("../../../examples/config/acme.json");
const ACME = loadConfig({ path: ACME_CONFIG });

const { apps, errors } = validateAll(ACME_APPS, { settings: settingsFrom(ACME) });
export const acmeErrors = errors;
export const manifests = apps.map((app) => app.manifest);
export const releases = (config: PlatformConfig) =>
  Object.fromEntries(manifests.filter((m) => m.type !== "static").map((m) => [m.name, { image: `${config.registry}/${m.name}@sha256:${"a".repeat(64)}` }]));

const wikiText = readFileSync(here("./apps/wiki.yaml"), "utf8");
export const SLEEPING = { board: { v: 1, asleepSince: "2030-03-01T12:00:00.000Z", reason: "idle", idleDays: 80 } };
export const ARCHIVED = {
  wiki: {
    v: 1,
    app: "wiki",
    reason: "idle",
    archivedAt: "2030-06-01T12:00:00.000Z",
    kind: "web",
    type: "static",
    manifest: { sha256: createHash("sha256").update(wikiText).digest("hex"), text: wikiText },
    release: null,
    volume: null,
    restoredAt: null,
    deletedAt: null,
  },
};

/** The configuration with the static image marked as pushed (the placeholder digest makes static apps wait). */
export const published = (config: PlatformConfig): PlatformConfig => ({
  ...config,
  static: { ...config.static, image: `${config.registry}/static-base@sha256:${"5".repeat(64)}`, imageIsPlaceholder: false },
});

/** Every generated file and the summary the CLI prints, as one text. */
export function generated(config: PlatformConfig, sleeping = {}, archived = {}): string {
  // The acme manifests are valid for acme's owner email domain; for another configuration they take its domain.
  const owned: typeof manifests = JSON.parse(
    JSON.stringify(manifests).replaceAll(`@${ACME.manifests.ownerEmailDomain}`, `@${config.manifests.ownerEmailDomain}`),
  );
  const result = generate(owned, config, releases(config), sleeping, archived);
  return [...[...result.files].map(([path, content]) => `--- ${path}\n${content}`), formatSummary(result)].join("\n");
}

/** The generator's modes for `acme`, each as a name and a function that produces the whole output. */
export const modesFor = (acme: PlatformConfig): [string, () => string][] => [
  ["as configured (static image a placeholder)", () => generated(acme)],
  ["static image published", () => generated(published(acme))],
  ["operator mode", () => generated({ ...published(acme), operatorMode: true })],
  ["DNS forwarder off", () => generated({ ...published(acme), dnsForwarder: { ...acme.dnsForwarder, enabled: false } })],
  ["one app asleep, one archived", () => generated(published(acme), SLEEPING, ARCHIVED)],
];

/**
 * The acme manifests that an installation on S3 with no secrets provider takes (examples/config/
 * acme-s3.json): every tier 0 app but the portal, whose platform reader has no S3 role. One text, as oss-check reads it.
 */
export function s3Outputs(config: PlatformConfig): [string, string][] {
  const tier0 = manifests.filter((m) => m.tier !== 1 && !m.platform);
  const result = generate(
    JSON.parse(JSON.stringify(tier0)),
    published(config),
    Object.fromEntries(Object.entries(releases(config)).filter(([name]) => tier0.some((m) => m.name === name))),
  );
  return [["s3", [...[...result.files].map(([path, content]) => `--- ${path}\n${content}`), formatSummary(result)].join("\n")]];
}
