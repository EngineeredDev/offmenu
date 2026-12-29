// Configurations that name providers.storage `s3`, each loaded by the loader (no
// configuration is forced past it). Cloud: examples/config/acme-s3.json, a made-up company on AWS S3 (AWS's
// documentation account ID 111122223333), with a published static image. Local: examples/config/local.json as
// `offmenu up` writes it, with the images it builds, on the in-cluster S3 server.
import { fileURLToPath } from "node:url";

import { loadConfig, resolveConfig } from "../../../config/load.ts";
import type { PlatformConfig } from "../../../generator/records.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export const LOCAL_FILE = here("../../../examples/config/local.json");
export const ACME_FILE = here("../../../examples/config/acme.json");
export const ACME_S3_FILE = here("../../../examples/config/acme-s3.json");

/** A loaded configuration with real image digests in place of the template's placeholders, loaded again. */
function withImages(base: PlatformConfig, source: string, local: boolean): PlatformConfig {
  const image = (name: string, digit: string) => `${base.registry}/${name}@sha256:${digit.repeat(64)}`;
  const raw = structuredClone(base) as PlatformConfig;
  raw.staticBaseImage = image("static-base", "5");
  raw.staticBaseImageIsPlaceholder = false;
  raw.static = { ...raw.static, image: image("static-base", "5"), imageIsPlaceholder: false };
  if (local) raw.sqlite = { ...raw.sqlite, litestreamImage: image("litestream", "6") };
  return resolveConfig(raw, source);
}

/** The local profile on S3: no credential, path-style addresses, the images as offmenu up writes them. */
export function s3Local(base: PlatformConfig = loadConfig({ path: LOCAL_FILE })): PlatformConfig {
  const raw = structuredClone(base) as PlatformConfig;
  if (raw.providers.storage !== "s3") {
    raw.providers = { ...raw.providers, storage: "s3" };
    raw.s3 = { region: "us-east-1", bucketSuffix: "offmenu-local", pathStyle: true };
  }
  return withImages(raw, LOCAL_FILE, true);
}

/** A cloud installation on AWS S3 (examples/config/acme-s3.json): web identity through AWS's regional STS, virtual-hosted addresses, a published static image. */
export function s3Cloud(base: PlatformConfig = loadConfig({ path: ACME_S3_FILE })): PlatformConfig {
  return withImages(base, ACME_S3_FILE, false);
}
