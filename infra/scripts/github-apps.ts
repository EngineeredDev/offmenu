// The GitHub-sourced app sets for Terraform: infra/terraform/main/github-apps.auto.tfvars.json,
// derived from the manifests and committed, so registering a GitHub-built app is a reviewed
// Terraform plan (infra/terraform/main/github.tf). The same pattern as sqlite-apps.ts.
//
//   node infra/scripts/github-apps.ts [--apps apps] [--check]
//
//   github_apps     { <app>: "<githubRepositoryId>" } for every `type: container` app in --apps
//                   whose source is githubRepositoryId: each gets write on its own inbox
//                   repository and its own request folder. PARKED (2026-11-12 deploy path
//                   decision): container apps deploy from a laptop until an admin grants registry
//                   rights, so no manifest should have one yet. Static apps are not here: they
//                   upload to the static bucket (static-apps.ts, static.tf).
//   github_inboxes  those apps, plus every app the file already lists: an inbox (registry
//                   repository and request folder) holds images and records and outlives its app.
//                   Removing one is the archive flow, by hand.
//
// Laptop-source apps get nothing here. --check writes nothing and exits 1 if the file is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import type { NormalizedManifest } from "../../manifest/manifest-types.ts";
import { loadConfig, requireCloudProfile } from "../../config/load.ts";
import { settingsFrom } from "../../manifest/settings.ts";
import { formatError, validateAll } from "../../manifest/validate.ts";
import { REPO } from "./lib.ts";
import type { PreviousTfvars, TfvarsPlan } from "./tfvars.ts";

export const TFVARS = join(REPO, "infra/terraform/main/github-apps.auto.tfvars.json");
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const REPOSITORY_ID = /^[1-9][0-9]{0,19}$/;

/** Pure: the file content for these manifests, keeping every inbox `previous` already had. */
export function githubTfvars(manifests: Pick<NormalizedManifest, "name" | "type" | "source">[], previous: PreviousTfvars = null): string {
  const apps: Record<string, string> = {};
  for (const m of [...manifests].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (m.type !== "container") continue;
    const id = m.source?.githubRepositoryId;
    if (id === undefined) continue;
    if (typeof id !== "string" || !REPOSITORY_ID.test(id)) throw new Error(`${m.name}: githubRepositoryId ${JSON.stringify(id)} is not a numeric ID`);
    apps[m.name] = id;
  }
  const kept = previous?.github_inboxes ?? [];
  if (!Array.isArray(kept) || !kept.every((name) => typeof name === "string" && APP.test(name))) {
    throw new Error("github_inboxes in the existing file is not a list of app names");
  }
  const inboxes = [...new Set([...kept, ...Object.keys(apps)])].sort();
  return `${JSON.stringify({ github_apps: apps, github_inboxes: inboxes }, null, 2)}\n`;
}

export function readTfvars(path: string = TFVARS): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Returns { content, current, upToDate } for the manifests in `appsDir`. Throws if any is invalid. */
export function planTfvars(appsDir: string, path: string = TFVARS): TfvarsPlan {
  const config = loadConfig();
  requireCloudProfile(config, "github-apps");
  const { apps, errors } = validateAll(appsDir, { settings: settingsFrom(config) });
  if (errors.length) throw new Error(`invalid manifests; nothing written:\n  ${errors.map(formatError).join("\n  ")}`);
  let current = null;
  try {
    current = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const content = githubTfvars(
    apps.map((a) => a.manifest),
    current === null ? null : JSON.parse(current),
  );
  return { content, current, upToDate: content === current };
}

if (process.argv[1]?.endsWith("/infra/scripts/github-apps.ts")) {
  try {
    const { values } = parseArgs({
      options: { apps: { type: "string", default: join(REPO, "apps") }, check: { type: "boolean", default: false } },
      strict: true,
    });
    const { content, upToDate } = planTfvars(resolve(values.apps));
    if (values.check) {
      console.log(upToDate ? `${TFVARS}: up to date` : `${TFVARS}: NOT up to date; run node infra/scripts/github-apps.ts`);
      process.exitCode = upToDate ? 0 : 1;
    } else if (upToDate) {
      console.log(`${TFVARS}: already up to date`);
    } else {
      writeFileSync(TFVARS, content);
      console.log(
        `wrote ${TFVARS}:\n${content.trimEnd()}\nnext: commit it, then node infra/scripts/terraform.ts main plan, then have an administrator make the registry grants (terraform output)`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
