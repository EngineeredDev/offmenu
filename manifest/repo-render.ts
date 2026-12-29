// Fills the installation's values into the manifest repository's own files (manifest/repo/) when
// infra/scripts/manifest-repo-build.ts exports them. A value is written `{{key}}`, where `key` is a
// key of the platform configuration, or one of the three below. `${{ ... }}`,
// which GitHub Actions reads, has a space and a `$`, so it is never taken for a value. A key the
// configuration does not have is an error, never an empty string. Not exported to the manifest
// repository: only the builder runs it.
//
// Whole lines can depend on an optional group of the configuration (today only `previews`):
// the lines between `{{?previews}}` and `{{/previews}}`, each marker on a line of its own, are kept only when the
// configuration has the group; those between `{{!previews}}` and `{{/previews}}` only when it has not. The marker lines
// themselves are never written, so a configuration without the group renders exactly what it rendered before.
import type { PlatformConfig } from "../config/load.ts";

const VALUE = /(?<!\$)\{\{([A-Za-z][A-Za-z0-9.]*)\}\}/g;
const BLOCK = /^\{\{([?!])([A-Za-z][A-Za-z0-9]*)\}\}\n([\s\S]*?)^\{\{\/\2\}\}\n/gm;
const OPTIONAL_GROUPS = new Set(["previews"]);

/** Values that are not one key: the code owners as CODEOWNERS writes them, the lines of github-users.json, a day. */
const COMPUTED: Record<string, (config: PlatformConfig) => string> = {
  "manifests.codeOwners": (config) => config.manifests.codeOwners.map((login) => `@${login}`).join(" "),
  "manifests.githubUsers": (config) =>
    config.manifests.githubUsers
      .map((user) => `{ "id": ${user.id}, "login": ${JSON.stringify(user.login)}, "email": ${JSON.stringify(user.email)} }`)
      .join(",\n    "),
  "reaper.realActionsFromDay": (config) => config.reaper.realActionsFrom.slice(0, 10),
};

function valueOf(config: PlatformConfig, key: string): string | undefined {
  if (Object.hasOwn(COMPUTED, key)) return COMPUTED[key](config);
  const value = key.split(".").reduce<any>((at, name) => (at !== null && typeof at === "object" && Object.hasOwn(at, name) ? at[name] : undefined), config);
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

/**
 * `text` of the file `source`, with every `{{key}}` replaced. Throws one line naming the file and the
 * key, or the file when a `{{` is left that is not `{{key}}` and not GitHub's `${{`.
 */
export function renderRepoFile(source: string, text: string, config: PlatformConfig): string {
  const kept = text.replace(BLOCK, (_match, sign: string, group: string, body: string) => {
    if (!OPTIONAL_GROUPS.has(group)) throw new Error(`${source}: {{${sign}${group}}} names no optional group of the platform configuration`);
    const present = Object.hasOwn(config, group) && (config as unknown as Record<string, unknown>)[group] !== undefined;
    return present === (sign === "?") ? body : "";
  });
  const out = kept.replace(VALUE, (_match, key: string) => {
    const value = valueOf(config, key);
    if (value === undefined) throw new Error(`${source}: {{${key}}} is not a value of the platform configuration`);
    return value;
  });
  if (/(?<!\$)\{\{/.test(out)) throw new Error(`${source}: a "{{" is left that is not {{key}}: write a value as {{key}}, with no spaces`);
  return out;
}
