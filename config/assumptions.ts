// For tests: the values of the default configuration (example-values.json) as regular expressions, so a
// test can check that what a tool writes for another installation names nothing of this one. Each
// row is applied with its own pattern and git grep flags. Dev-only: no exported tree imports it.
import { readFileSync } from "node:fs";

export interface InventoryRow {
  id: string;
  flags: string;
  pattern: string;
  regex: RegExp;
}

/** Rows whose values every installation on these providers shares, so they may appear anywhere. */
export const SHARED_ROWS: Record<string, string> = {
  A5: "Artifact Registry's host, docker.pkg.dev",
  A7: "GKE's workload pool suffix, svc.id.goog",
  A16: "GKE's snapshot driver, pd.csi.storage.gke.io",
  B10: "Google API hosts (container.googleapis.com is in the derived workload identity provider)",
  C4: "Twingate's key set path, /api/v1/jwk/ec",
  C8: "Twingate's API path, /api/graphql",
};

/** Every row of the inventory, in its order. */
export function inventoryRows(): InventoryRow[] {
  const rows = JSON.parse(readFileSync(new URL("./example-values.json", import.meta.url), "utf8")) as { id: string; flags: string; pattern: string }[];
  return rows.map(({ id, flags, pattern }) => {
    const source = flags.includes("-F") ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
    const word = flags.includes("-w") ? `(?<![A-Za-z0-9_])(?:${source})(?![A-Za-z0-9_])` : source;
    return { id, flags: ` ${flags}`, pattern, regex: new RegExp(word, flags.includes("-i") ? "im" : "m") };
  });
}

/**
 * The rows `text` matches, other than the ids in `skip`, each with the first matching line, as
 * "<id>: <line>". Empty when the text names nothing of this installation.
 */
export function inventoryHits(text: string, skip: Record<string, string> = SHARED_ROWS, rows: InventoryRow[] = inventoryRows()): string[] {
  return rows
    .filter((row) => !(row.id in skip) && row.regex.test(text))
    .map(
      (row) =>
        `${row.id} (git grep -l${row.flags} -e '${row.pattern}'): ${text
          .split("\n")
          .find((line) => row.regex.test(line))
          ?.trim()
          .slice(0, 200)}`,
    );
}

/**
 * What the tools write for an installation may also match these rows, besides SHARED_ROWS: the
 * `gs://` scheme, Google's storage and token exchange hosts and the branch name `main` (acme.json
 * shares it with today's configuration on purpose, config/load.test.ts SAME_ON_PURPOSE), and
 * GitHub's fixed paths and hosts. Every other
 * row must stay out of a tool's output.
 */
export const OUTPUT_ROWS: Record<string, string> = {
  ...SHARED_ROWS,
  B8: "Google's Cloud Storage host",
  B9: "Google's token exchange host",
  B13: "the gs:// scheme",
  D4: "the branch main, shared with acme.json on purpose",
  D5: "GitHub's workflow folder, .github/workflows",
  D6: "GitHub's CODEOWNERS path",
  D7: "GitHub's workflow bot",
  D8: "the GitHub API host",
  D9: "GitHub's token issuer",
};
