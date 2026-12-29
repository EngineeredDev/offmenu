// The pure parts of `offmenu deploy --preview <n>` and
// `offmenu preview list|delete`: the refusals in their order, the number, the slot choice and the record. No docker,
// gcloud or kubectl here.
import { PREVIEW, PREVIEW_NUMBER, previewKey, previewName, RELEASE_TOOL } from "../../generator/records.ts";
import { slotFree } from "../../generator/slots.ts";
import type { ClaimRef } from "../../generator/slots.ts";
import type { PlatformConfig, PreviewRecord, PreviewSource } from "../../generator/records.ts";
import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import { freeFrom } from "../../reaper/previews.ts";
import { UsageError } from "./deploy.ts";

/** The refusal codes a preview command uses. */
export const PREVIEW_CODES = [
  "tier_refused",
  "previews_off",
  "preview_number_invalid",
  "previews_not_prepared",
  "preview_limit",
  "preview_total_limit",
  "preview_not_granted",
  "preview_not_found",
] as const;

/**
 * The cloud profile's preview grants, as preview-apps.ts writes them into Terraform's input
 * (infra/terraform/main/preview-apps.auto.tfvars.json): null when the file does not exist yet.
 */
export interface PreviewTfvars {
  preview_static_slots?: unknown;
}

/**
 * In the cloud profile a preview needs the previews Terraform first: without it the manifest repository's
 * publisher cannot read previews/, and a preview's folder would make every later publish refuse. The
 * sign that it is applied is the configuration's `previews` group, which a person adds after the
 * apply; Terraform's input file alone proves nothing (it is committed before the apply). The local profile has no
 * Terraform. Throws UsageError previews_not_prepared.
 */
export function checkPreviewsPrepared(platform: Pick<PlatformConfig, "profile" | "previews">): void {
  if (platform.profile === "local" || platform.previews !== undefined) return;
  throw new UsageError(
    "this installation has no preview grants yet: run node infra/scripts/preview-apps.ts, commit infra/terraform/main/preview-apps.auto.tfvars.json, " +
      "have the Terraform plan applied, then add the previews group to the configuration; " +
      "until then a preview would stop the manifest repository's publish",
    { code: "previews_not_prepared" },
  );
}

/** A static preview's slot folder needs its fetcher's read grant (cloud profile). Throws UsageError preview_not_granted. */
export function checkSlotGranted(profile: "cloud" | "local", kind: "static" | "container", folder: string, tfvars: PreviewTfvars | null): void {
  if (profile === "local" || kind !== "static") return;
  const slots = Array.isArray(tfvars?.preview_static_slots) ? (tfvars.preview_static_slots as unknown[]) : [];
  if (!slots.includes(folder)) {
    throw new UsageError(
      `${folder}, the slot of this preview, has no read grant for its fetcher yet: a reviewed Terraform plan (preview-apps.auto.tfvars.json) comes first`,
      { code: "preview_not_granted" },
    );
  }
}

/** The number of `--preview <n>` or `preview delete <app> <n>`: 1 to 999999, no leading zero. Throws UsageError preview_number_invalid. */
export function previewNumber(text: string | undefined): number {
  if (text === undefined || !PREVIEW_NUMBER.test(text)) {
    throw new UsageError(
      `--preview ${JSON.stringify(text ?? "")}: a preview's number is a whole number from 1 to ${PREVIEW.maxNumber}, without a leading zero`,
      {
        code: "preview_number_invalid",
      },
    );
  }
  return Number(text);
}

/**
 * The parent's refusals, in this order, before anything is built: unknown_app, tier_refused (checked
 * first), previews_off (a worker included: it cannot have previews), and the laptop source (the same refusal as
 * deploy's).
 */
export function checkPreviewParent(app: string, manifest: NormalizedManifest | undefined, appsDir: string): NormalizedManifest {
  if (!manifest)
    throw new UsageError(`unknown app ${app}: no valid ${app}.yaml in ${appsDir}. Register the app first (a manifest change).`, { code: "unknown_app" });
  if (manifest.tier !== 0)
    throw new UsageError(`${app} is tier ${manifest.tier}: previews are for tier 0 apps only (a tier 1 app's secrets are never shared with a preview)`, {
      code: "tier_refused",
    });
  if (manifest.kind !== "web") throw new UsageError(`${app} is a worker: previews are for web apps only`, { code: "previews_off" });
  if (manifest.previews !== true)
    throw new UsageError(`${app} does not set previews: true; turning previews on is a manifest change a code owner reviews`, { code: "previews_off" });
  if (manifest.source.laptop !== true) {
    throw new UsageError(
      `${app} is built from GitHub repository ${manifest.source.githubRepositoryId}; its previews come from its pull requests, not from a laptop`,
    );
  }
  return manifest;
}

/** A parent's previews being removed, for the sixth-preview refusal and `preview list`. */
export interface DeletingPreview {
  number: number;
  /** When its slot can be taken again, or "after the next publish" while prunedAt is not set. */
  freeFrom: string;
}

/**
 * The slot for preview <n> of `app`, from every record in the bucket: the live record's slot (an update),
 * else the lowest free slot (generator/slots.ts slotFree: no claim and no record on it, live or
 * tombstone). Throws UsageError preview_limit when every slot is held, preview_total_limit when PREVIEW.maxTotal
 * previews are live in the installation.
 */
export function chooseSlot(
  app: string,
  number: number,
  records: Record<string, PreviewRecord>,
  claims: ClaimRef[] = [],
  created: Record<string, string> = {},
): { slot: number; created: boolean; current: PreviewRecord | null } {
  const mine = Object.values(records).filter((r) => r.app === app);
  const current = records[previewKey(app, number)] ?? null;
  if (current && current.deletedAt === null) return { slot: current.slot, created: false, current };
  const held = new Set([1, 2, 3, 4, 5].filter((k) => !slotFree(app, k, records, claims, created)));
  const live = mine
    .filter((r) => r.deletedAt === null)
    .map((r) => r.number)
    .sort((a, b) => a - b);
  const deleting: DeletingPreview[] = mine
    .filter((r) => r.deletedAt !== null)
    .map((r) => ({ number: r.number, freeFrom: freeFrom(r) ?? "after the next publish" }))
    .sort((a, b) => a.number - b.number);
  if (current && current.deletedAt !== null) {
    throw new UsageError(
      `preview ${number} of ${app} is being removed (slot ${previewName(app, current.slot)}, free from ${freeFrom(current) ?? "after the next publish"}); deploy it again once it is gone, or use another number`,
      { code: "preview_limit", details: { app, limit: PREVIEW.maxPerApp, live, deleting } },
    );
  }
  const slot = [1, 2, 3, 4, 5].slice(0, PREVIEW.maxPerApp).find((k) => !held.has(k));
  if (slot === undefined) {
    throw new UsageError(
      `${app} has ${PREVIEW.maxPerApp} previews (${[...live, ...deleting.map((d) => d.number)].sort((a, b) => a - b).join(", ")}); delete one first: offmenu preview delete ${app} <n>` +
        (deleting.length
          ? `. A slot of a deleted preview is free ${PREVIEW.tombstoneMinutes} minutes after the publish that removed it (${deleting.map((d) => `${d.number}: ${d.freeFrom}`).join("; ")})`
          : ""),
      { code: "preview_limit", details: { app, limit: PREVIEW.maxPerApp, live, deleting } },
    );
  }
  const total = Object.values(records).filter((r) => r.deletedAt === null).length;
  if (total >= PREVIEW.maxTotal) {
    throw new UsageError(`the installation has ${total} live previews, the limit is ${PREVIEW.maxTotal}; delete one first: offmenu preview list`, {
      code: "preview_total_limit",
      details: { limit: PREVIEW.maxTotal, live: total },
    });
  }
  return { slot, created: true, current: null };
}

/** The record a laptop preview deploy writes: new, or the live one with its content and time updated (slot and createdAt kept). */
export function previewRecord({
  app,
  number,
  slot,
  kind,
  image,
  site,
  now,
  deployer,
  revision,
  dirty,
  current,
}: {
  app: string;
  number: number;
  slot: number;
  kind: "container" | "static";
  image: string | null;
  site: string | null;
  now: string;
  deployer: string;
  revision: string | null;
  dirty: boolean | null;
  current: PreviewRecord | null;
}): PreviewRecord {
  const source: PreviewSource = { kind: "laptop", deployer, revision, dirty: revision === null ? null : dirty };
  return {
    v: 1,
    app,
    number,
    slot,
    kind,
    image: kind === "container" ? image : null,
    site: kind === "static" ? site : null,
    updatedAt: now,
    deletedAt: null,
    prunedAt: null,
    meta: { createdAt: current?.meta.createdAt ?? now, tool: RELEASE_TOOL, reason: null, source },
  };
}

/** Another live preview of the same parent that holds `slot` now, or null: its content and image are not to be deleted. */
export function liveHolder(key: string, app: string, slot: number, records: Record<string, PreviewRecord>): string | null {
  const other = Object.entries(records).find(([k, r]) => k !== key && r.app === app && r.slot === slot && r.deletedAt === null);
  return other ? other[0] : null;
}
