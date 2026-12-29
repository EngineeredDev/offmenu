// Keeps this repository's apps/ equal to the manifest repository's apps/, the source of truth since
// publish on merge.
//
//   node infra/scripts/apps-sync.ts --from <checkout of offmenu-manifests>/apps --check   read only; exit 1 on any difference
//   node infra/scripts/apps-sync.ts --from <checkout of offmenu-manifests>/apps           copy: add, overwrite, delete
//
// Only manifests (`*.yaml` files) are compared and copied; a README and anything else in
// either folder is left alone, as the manifest loader skips it. --to <folder> (default apps/) is
// for tests.
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { entry, REPO } from "./lib.ts";

export const DEFAULT_TO = join(REPO, "apps");

/** File names to add to, overwrite in, or delete from a folder. */
export interface AppsDiff {
  added: string[];
  changed: string[];
  removed: string[];
}

function manifests(folder: string): string[] {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`not a folder: ${folder}`);
  return readdirSync(folder)
    .filter((f) => f.endsWith(".yaml") && statSync(join(folder, f)).isFile())
    .sort();
}

/** { added, changed, removed }: file names to add to, overwrite in, or delete from `to` so it equals `from`. */
export function compareApps(from: string, to: string = DEFAULT_TO): AppsDiff {
  const source = manifests(from);
  const target = manifests(to);
  return {
    added: source.filter((f) => !target.includes(f)),
    changed: source.filter((f) => target.includes(f) && !readFileSync(join(from, f)).equals(readFileSync(join(to, f)))),
    removed: target.filter((f) => !source.includes(f)),
  };
}

/** Makes `to`'s manifests equal to `from`'s. Returns the differences it fixed. */
export function syncApps(from: string, to: string = DEFAULT_TO): AppsDiff {
  const diff = compareApps(from, to);
  for (const f of [...diff.added, ...diff.changed]) copyFileSync(join(from, f), join(to, f));
  for (const f of diff.removed) rmSync(join(to, f));
  return diff;
}

const lines = ({ added, changed, removed }: AppsDiff) => [
  ...added.map((f) => `  only in --from: ${f}`),
  ...changed.map((f) => `  differs:        ${f}`),
  ...removed.map((f) => `  only in --to:   ${f}`),
];

if (process.argv[1]?.endsWith("/infra/scripts/apps-sync.ts")) {
  await entry(() => {
    const { values } = parseArgs({
      options: { from: { type: "string" }, to: { type: "string" }, check: { type: "boolean", default: false } },
      strict: true,
    });
    if (!values.from) throw new Error("usage: node infra/scripts/apps-sync.ts --from <checkout of offmenu-manifests>/apps [--check]");
    const from = resolve(values.from);
    const to = values.to ? resolve(values.to) : DEFAULT_TO;
    if (from === to) throw new Error("--from and --to are the same folder");
    if (values.check) {
      const out = lines(compareApps(from, to));
      console.log(out.length ? `${to} differs from ${from}:\n${out.join("\n")}\nrun without --check to copy` : `${to}: same manifests as ${from}`);
      process.exitCode = out.length ? 1 : 0;
    } else {
      const out = lines(syncApps(from, to));
      console.log(out.length ? `synced ${to} from ${from}:\n${out.join("\n")}\nnext: review and commit apps/` : `${to}: already the same as ${from}`);
    }
  });
}
