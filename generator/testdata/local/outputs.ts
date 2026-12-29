// The local profile's test manifests (testdata/local/apps) and what the generator
// writes for them, for the tests of generator/, infra/scripts/oss-check.ts and the kind admission
// test (platform/flux/test/local-profile-kind.sh). Dev-only.
//
//   node generator/testdata/local/outputs.ts --out <dir>   write the generated objects, with a release per container app
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadConfig } from "../../../config/load.ts";
import { settingsFrom } from "../../../manifest/settings.ts";
import { validateAll } from "../../../manifest/validate.ts";
import { formatSummary } from "../../cli.ts";
import { generate } from "../../generate.ts";
import type { PlatformConfig } from "../../records.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const LOCAL_APPS = here("./apps");
export const LOCAL_CONFIG = here("../../../examples/config/local.json");
/** examples/config/local.json, the template: its node range, API server address and image digests are placeholders. */
export const LOCAL_TEMPLATE = loadConfig({ path: LOCAL_CONFIG });

/**
 * The template with the values `offmenu up` fills in, as made-up stand-ins: kind's docker
 * network and node address, and the digests of the images it builds and copies.
 */
export const asUpWrites = (config: PlatformConfig = LOCAL_TEMPLATE): PlatformConfig => ({
  ...config,
  staticBaseImage: `${config.registry}/static-base@sha256:${"5".repeat(64)}`,
  staticBaseImageIsPlaceholder: false,
  static: { ...config.static, image: `${config.registry}/static-base@sha256:${"5".repeat(64)}`, imageIsPlaceholder: false },
  sqlite: { ...config.sqlite, litestreamImage: `${config.registry}/litestream@sha256:${"6".repeat(64)}` },
  cluster: { ...config.cluster, nodeRange: "172.18.0.0/16", apiServer: "172.18.0.2" },
});

const { apps, errors } = validateAll(LOCAL_APPS, { settings: settingsFrom(LOCAL_TEMPLATE) });
export const localErrors = errors;
export const manifests = apps.map((app) => app.manifest);
export const releases = (config: PlatformConfig) =>
  Object.fromEntries(manifests.filter((m) => m.type !== "static").map((m) => [m.name, { image: `${config.registry}/${m.name}@sha256:${"a".repeat(64)}` }]));

/** generate() for the local test manifests, with a release per container app. */
export const generateLocal = (config: PlatformConfig = asUpWrites()) => generate(manifests, config, releases(config));

/** Every generated file and the summary the CLI prints, as one text. */
export function generated(config: PlatformConfig): string {
  const result = generateLocal(config);
  return [...[...result.files].map(([path, content]) => `--- ${path}\n${content}`), formatSummary(result)].join("\n");
}

/** The generator's modes for the local profile, each as a name and a function that produces the whole output. */
export const localModes = (template: PlatformConfig = LOCAL_TEMPLATE): [string, () => string][] => [
  ["local: as the template says (static image a placeholder)", () => generated(template)],
  ["local: as offmenu up writes it", () => generated(asUpWrites(template))],
];

if (process.argv[1]?.endsWith("/generator/testdata/local/outputs.ts")) {
  const { values } = parseArgs({ options: { out: { type: "string" } }, strict: true });
  if (!values.out || errors.length) {
    console.error(errors.length ? errors.map((e) => JSON.stringify(e)).join("\n") : "usage: node generator/testdata/local/outputs.ts --out <dir>");
    process.exit(2);
  }
  const { files } = generateLocal();
  for (const [path, text] of files) {
    mkdirSync(dirname(join(values.out, path)), { recursive: true });
    writeFileSync(join(values.out, path), text);
  }
  console.log(`wrote ${files.size} files to ${values.out}`);
}
