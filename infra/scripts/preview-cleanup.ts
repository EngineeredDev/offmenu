// The bucket and registry steps of removing a
// preview, shared by `offmenu preview delete` and reaper/act.ts --previews. Every target is built from a slot folder
// name <app>-pv<1-5> (records.ts slotOf), never from request or record text: static deletion lists the exact prefix
// <folder>/ with the slash; registry deletion names the package <folder> exactly (Artifact Registry), or deletes the
// digests the slot's own records name under <registry>/<folder> only (another OCI registry). A real
// app's name never has the slot form (manifest/schema.json), so none of these can reach a real app.
import { slotOf } from "../../generator/records.ts";
import type { PlatformConfig, PreviewRecord } from "../../generator/records.ts";
import { registryProvider } from "../../providers/registry/index.ts";
import type { RegistryTools } from "../../providers/registry/index.ts";
import { personDockerConfig } from "../../providers/registry/oci.ts";
import { BucketMissing, StoreError } from "../../providers/storage/types.ts";
import { run } from "./lib.ts";
import type { Gcloud } from "./lib.ts";
import { slotFoldersIn } from "./publish-plan.ts";
import { gcloudStore } from "./storage-gcloud.ts";

const lastLine = (text: string) => text.trim().split("\n").pop() ?? "";

function slotOrThrow(folder: string): void {
  if (!slotOf(folder)) throw new Error(`${folder} is not a preview's slot folder <app>-pv<1-5>`);
}

/** Live object names under gs://<bucket>/<prefix>/ (empty when there are none). */
async function listUnder(bucket: string, prefix: string, gcloud: Gcloud): Promise<string[]> {
  try {
    return (await gcloudStore(gcloud).list(bucket, `${prefix}/`, { recursive: true, fields: [] })).map((o) => o.key);
  } catch (error) {
    if (error instanceof BucketMissing) return [];
    if (error instanceof StoreError) throw new Error(`listing gs://${bucket}/${prefix}/ failed: ${lastLine(error.detail)}`, { cause: error });
    throw error;
  }
}

/** The slot folders now in offmenu/ of the manifests bucket (what Flux applies). */
export async function publishedSlots(config: Pick<PlatformConfig, "manifests">, gcloud: Gcloud, prefix = "offmenu"): Promise<Set<string>> {
  const names = await listUnder(config.manifests.bucket, prefix, gcloud);
  return slotFoldersIn(names.filter((n) => n.startsWith(`${prefix}/`)).map((n) => n.slice(prefix.length + 1)));
}

/** The objects of a slot folder in the static bucket. */
export async function slotContent(config: Pick<PlatformConfig, "static">, folder: string, gcloud: Gcloud): Promise<string[]> {
  slotOrThrow(folder);
  return (await listUnder(config.static.bucket, folder, gcloud)).filter((name) => name.startsWith(`${folder}/`));
}

/** CHANGES STATE. Deletes every object under gs://<static bucket>/<folder>/. Returns how many. */
export async function deleteSlotContent(config: Pick<PlatformConfig, "static">, folder: string, gcloud: Gcloud): Promise<number> {
  const names = await slotContent(config, folder, gcloud);
  const store = gcloudStore(gcloud);
  for (const name of names) {
    try {
      await store.delete(config.static.bucket, name);
    } catch (error) {
      if (error instanceof StoreError) throw new Error(`deleting gs://${config.static.bucket}/${name} failed: ${lastLine(error.detail)}`, { cause: error });
      throw error;
    }
  }
  return names.length;
}

/**
 * How the image steps reach the registry (the registry provider's tools): the cloud profile's
 * gcloud for Artifact Registry, the HTTP client for another OCI registry, or the local registry container through docker.
 */
export type ImageRoute = RegistryTools;

const localDocker = async (args: string[]) => run("docker", args, { allowFailure: true, timeout: 60_000 });
const toolsOf = (route: ImageRoute): RegistryTools => ({ docker: localDocker, fetch, dockerConfig: personDockerConfig(), ...route });

/** The digests the preview records of a slot name (live and tombstones), for an OCI registry's slot steps. */
export function slotDigests(
  records: Iterable<Pick<PreviewRecord, "app" | "slot" | "image">>,
  folder: string,
  config: Pick<PlatformConfig, "registry">,
): string[] {
  const slot = slotOf(folder);
  if (!slot) throw new Error(`${folder} is not a preview's slot folder <app>-pv<1-5>`);
  const prefix = `${config.registry}/${folder}@`;
  const digests = new Set<string>();
  for (const r of records) {
    const digest = r.image?.startsWith(prefix) ? r.image.slice(prefix.length) : null;
    if (r.app === slot.app && r.slot === slot.slot && digest && /^sha256:[0-9a-f]{64}$/.test(digest)) digests.add(digest);
  }
  return [...digests];
}

/** Whether the slot's images are there: true, false, or null when the route cannot tell. */
export async function slotImageExists(config: PlatformConfig, folder: string, route: ImageRoute, digests: string[] = []): Promise<boolean | null> {
  slotOrThrow(folder);
  return registryProvider(config).slotImagesPresent(folder, digests, config, toolsOf(route));
}

/**
 * CHANGES STATE. Deletes the slot's images (the registry provider's deleteSlotImages): Artifact Registry's package
 * <registry>/<folder> (every digest), as the archive flow deletes an app's (reaper/lifecycle.ts); the local registry
 * container's repository folder; for another OCI registry one DELETE per digest of the slot's records (`digests`).
 * The callers call it only when no other record can need the slot's image (generator/slots.ts slotContentRule and
 * infra/scripts/slot-claims.ts slotContentClear). Returns "deleted" or "none".
 */
export async function deleteSlotImage(config: PlatformConfig, folder: string, route: ImageRoute, digests: string[] = []): Promise<"deleted" | "none"> {
  slotOrThrow(folder);
  return registryProvider(config).deleteSlotImages(folder, digests, config, toolsOf(route));
}

/** The local profile's registry container, as `offmenu up` names it (cli/lib/local.ts localNames). */
export const localRegistryContainer = (config: Pick<PlatformConfig, "cluster">): string => `${config.cluster.name}-registry`;
