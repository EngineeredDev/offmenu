// Run: mise exec -- npx vitest run infra/scripts/preview-apps.test.ts
// Terraform's preview input, infra/terraform/main/preview-apps.auto.tfvars.json (preview-apps.ts,
// tfvars.ts kind previews), and where its granted slots are read: the laptop publisher and `offmenu deploy --preview`
// (preview_static_slots), and the manifest repository's publisher (granted.json previewSlots).
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import type { Manifest } from "../../manifest/manifest-types.ts";
import { normalize } from "../../manifest/validate.ts";
import { checkPreviewsPrepared, checkSlotGranted } from "../../cli/lib/preview.ts";
import { grantedContent } from "./manifest-repo-build.ts";
import { readGranted } from "./publish-ci.ts";
import { planPreviews, PREVIEW_TFVARS, previewTfvars } from "./tfvars.ts";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const app = (name: string, { type = "static", source = { laptop: true } as Manifest["source"], previews = true } = {}) =>
  normalize({
    name,
    description: "An app.",
    owner: "jane.doe@example.org",
    tier: 0,
    source,
    type,
    ...(type === "container" ? { port: 8080 } : {}),
    access: { everyone: true },
    ...(previews ? { previews: true } : {}),
  });
const parse = (text: string) => JSON.parse(text);
const slots = (name: string) => [1, 2, 3, 4, 5].map((k) => `${name}-pv${k}`);

test("static apps with previews: their five slots; GitHub ones with a repository of their own by ID; slots stay once listed", () => {
  const manifests = [
    app("site", { source: { githubRepositoryId: "22" } }),
    app("docs"),
    app("backend", { type: "container" }),
    app("plain", { previews: false }),
  ];
  assert.deepEqual(parse(previewTfvars(manifests)), { preview_repositories: { site: "22" }, preview_static_slots: [...slots("docs"), ...slots("site")] });
  // A repository registered for a second app: no request grant (the gate refuses it; this is the layer behind it).
  const shared = [...manifests, app("other", { type: "container", source: { githubRepositoryId: "22" }, previews: false })];
  assert.deepEqual(parse(previewTfvars(shared)).preview_repositories, {});
  // Previews turned off: the grant goes, the slots stay (their folders outlive the opt-in, like static_folders).
  assert.deepEqual(parse(previewTfvars([app("site", { source: { githubRepositoryId: "22" }, previews: false })], { preview_static_slots: slots("site") })), {
    preview_repositories: {},
    preview_static_slots: slots("site"),
  });
  assert.throws(() => previewTfvars([], { preview_static_slots: ["../x"] }), /not a list of slot folders/);
  assert.throws(() => previewTfvars([], { preview_static_slots: ["site"] }), /not a list of slot folders/);
  assert.throws(() => previewTfvars([{ name: "x", type: "static", previews: true, source: { githubRepositoryId: "0123" } }]), /not a numeric ID/);
  assert.ok(previewTfvars([]).endsWith("}\n"));
});

test("the committed file matches apps/ (run node infra/scripts/preview-apps.ts after turning previews on)", () => {
  const { upToDate, content, current } = planPreviews(here("../../apps"));
  assert.ok(upToDate, `${PREVIEW_TFVARS} is stale:\nhave ${current}\nwant ${content}`);
  // Today no app of apps/ sets previews: true.
  assert.deepEqual(parse(current!), { preview_repositories: {}, preview_static_slots: [] });
});

test("turning previews on for a GitHub static app needs the file: --check fails until it is written", () => {
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-preview-apps-"));
  try {
    const apps = join(tmp, "apps");
    cpSync(here("../../apps"), apps, { recursive: true });
    const text = readFileSync(join(apps, "static-test.yaml"), "utf8");
    writeFileSync(join(apps, "static-test.yaml"), `${text.trimEnd()}\npreviews: true\n`);
    const file = join(tmp, "preview-apps.auto.tfvars.json");
    writeFileSync(file, readFileSync(PREVIEW_TFVARS));
    const plan = planPreviews(apps, file);
    assert.equal(plan.upToDate, false);
    assert.deepEqual(parse(plan.content), { preview_repositories: { "static-test": "900000000003" }, preview_static_slots: slots("static-test") });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the granted slots reach every reader: the CLI's checks, granted.json previewSlots and the CI publisher's readGranted", () => {
  const tfvars = { preview_repositories: {}, preview_static_slots: slots("site") };
  checkPreviewsPrepared({ profile: "cloud", previews: { stepMinutes: 60, stepCron: "0 */1 * * *" } });
  // The committed file alone prepares nothing.
  assert.throws(() => checkPreviewsPrepared({ profile: "cloud" }), /no preview grants yet/);
  checkSlotGranted("cloud", "static", "site-pv3", tfvars);
  assert.throws(() => checkSlotGranted("cloud", "static", "docs-pv1", tfvars), /no read grant/);
  const none = { sqlite: { sqlite_apps: [] }, statics: { static_apps: [] }, platform: { platform_readers: {} }, tier1: { tier1_secrets: {} } };
  const granted = parse(grantedContent({ ...none, previews: tfvars }) as unknown as string);
  assert.deepEqual(granted.previewSlots, slots("site"));
  const tmp = mkdtempSync(join(tmpdir(), "offmenu-granted-"));
  try {
    writeFileSync(join(tmp, "granted.json"), JSON.stringify(granted));
    assert.deepEqual(readGranted(join(tmp, "granted.json")).previewSlots, slots("site"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  // A tree built without the file grants no slot (the key is absent).
  assert.equal(parse(grantedContent({ ...none, previews: null }) as unknown as string).previewSlots, undefined);
  // Today's granted.json carries the committed file's (empty) list.
  assert.deepEqual(parse(grantedContent() as unknown as string).previewSlots, []);
});
