// The manifest repository's checks from a terminal or CI. Exported to the manifest
// repository as platform/manifest/run-checks.ts (infra/scripts/manifest-repo-build.ts).
//
//   node platform/manifest/run-checks.ts --base <rev> --head <rev> [--author-id <GitHub user id>] [--author-login <login>]
//                       [--repo <folder>] [--config <platform configuration file>] [--json]
//
// Reads both revisions from git objects in <folder> (default: the current folder): nothing of
// --head is checked out or run. Checks the tree a squash merge of --head into --base would
// produce. Prints the classification (auto, human or fail) and exits 1 on fail, 2 on a usage or
// git error, 0 otherwise. Example: node platform/manifest/run-checks.ts --base origin/main --head HEAD
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import type { Author, Report } from "./checks.ts";
import { classify, renderText, wantText } from "./checks.ts";
import { snapshot } from "./gitdata.ts";
import type { ManifestSettings } from "./settings.ts";
import { loadSettings, loadValidatorSettings } from "./settings.ts";

/** Runs the checks on a git repository. author: { id, login } or null. settings: the platform configuration's values (default: read it). */
export function runChecks({
  repo = ".",
  base,
  head,
  author = null,
  settings = loadSettings(),
}: {
  repo?: string;
  base: string;
  head: string;
  author?: Author | null;
  settings?: ManifestSettings;
}): Report {
  return classify({ ...snapshot(repo, { base, head, wantText }), author, settings });
}

export function parseAuthor(id: string | undefined, login: string | undefined): Author | null {
  if (id === undefined) return null;
  if (!/^[1-9][0-9]{0,15}$/.test(id)) throw new Error("--author-id must be a GitHub numeric user id");
  return { id: Number(id), login: login ?? null };
}

const isMain = () => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        base: { type: "string" },
        head: { type: "string" },
        repo: { type: "string", default: "." },
        "author-id": { type: "string" },
        "author-login": { type: "string" },
        config: { type: "string" },
        json: { type: "boolean", default: false },
      },
      strict: true,
    }));
    if (!values.base || !values.head) throw new Error("--base and --head are required");
    const report = runChecks({
      repo: values.repo,
      base: values.base,
      head: values.head,
      author: parseAuthor(values["author-id"], values["author-login"]),
      settings: loadValidatorSettings({ path: values.config }),
    });
    process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));
    process.exitCode = report.result === "fail" ? 1 : 0;
  } catch (error) {
    console.error(
      `${error.message}\nusage: node platform/manifest/run-checks.ts --base <rev> --head <rev> [--author-id <id>] [--author-login <login>] [--repo <folder>] [--config <file>] [--json]`,
    );
    process.exitCode = 2;
  }
}
