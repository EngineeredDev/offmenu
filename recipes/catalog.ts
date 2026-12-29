// The recipe catalog: recipes/catalog.json, made from every recipe of recipes/,
// sorted by name, with no time in it. `offmenu install --list` and `--help <recipe>` print its entries; the portal
// reads the file from its image and fills an entry's template with recipes/fill.ts. A test checks
// that the committed file is what this code makes.
//
// Usage: node recipes/catalog.ts --write | --check
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { DEFAULT_CONFIG } from "../config/load.ts";
import { loadSettings } from "../manifest/settings.ts";
import type { ManifestRules } from "../manifest/settings.ts";
import type { ParamDef } from "./fill.ts";
import { emptySection, listRecipes, loadRecipe, RECIPES_DIR } from "./recipes.ts";
import type { LoadedRecipe } from "./recipes.ts";

export const CATALOG_FILE = join(RECIPES_DIR, "catalog.json");
export const CATALOG_FORMAT = 1;

/** One recipe as the catalog shows it, with what recipes/fill.ts needs to render its manifest. */
export interface CatalogEntry {
  name: string;
  title: string;
  summary: string;
  version: number;
  tier: number;
  kind: "web" | "worker";
  license: string;
  homepage: string;
  source: string;
  image: { repository: string; tag: string; digest: string; platforms: string[] };
  signIn: { mode: "header" | "none"; headers: string[]; localLogin: "off" | "none" | null };
  needs: {
    database: string;
    services: Record<string, number>;
    bucket: boolean;
    identity: { id: boolean; groups: boolean };
    /** Tier 1 only: the hosts the egress proxy lets through, tokens as the template writes them. */
    egressHosts: string[];
    secrets: { name: string; from: "generate" | "person"; if: string | null; description: string }[];
  };
  /** Tier 1 recipes cannot run on a laptop (the local profile has no secret store). */
  cloudOnly: boolean;
  access: { requireGroup?: true };
  parameters: Record<string, ParamDef>;
  /** README's "After install" section is not empty: a person has steps to do. */
  afterInstall: boolean;
  /** manifest.yaml, the template recipes/fill.ts fills. */
  template: string;
}

export interface Catalog {
  format: typeof CATALOG_FORMAT;
  recipes: CatalogEntry[];
}

export function catalogEntry(loaded: LoadedRecipe): CatalogEntry {
  const { recipe } = loaded;
  return {
    name: recipe.name,
    title: recipe.title,
    summary: recipe.summary,
    version: recipe.version,
    tier: loaded.tier,
    kind: loaded.kind,
    license: recipe.upstream.license,
    homepage: recipe.upstream.homepage,
    source: recipe.upstream.source,
    image: { repository: recipe.image.repository, tag: recipe.image.tag, digest: recipe.image.digest, platforms: [...recipe.image.platforms] },
    signIn: { mode: recipe.signIn.mode, headers: recipe.signIn.headers ?? [], localLogin: recipe.signIn.localLogin ?? null },
    needs: {
      database: loaded.database,
      services: loaded.services,
      bucket: loaded.bucket,
      identity: loaded.identity,
      egressHosts: loaded.tier === 1 ? loaded.egressHosts : [],
      secrets: Object.entries(recipe.secrets ?? {}).map(([name, s]) => ({ name, from: s.from, if: s.if ?? null, description: s.description })),
    },
    cloudOnly: loaded.tier === 1,
    access: recipe.access ? { requireGroup: true } : {},
    parameters: recipe.parameters ?? {},
    afterInstall: !emptySection(loaded.sections["After install"]),
    template: loaded.template,
  };
}

/** The catalog of every recipe in `dir`. Throws with every loader line when a recipe is not valid. */
export function buildCatalog(dir: string = RECIPES_DIR, settings: ManifestRules = loadSettings({ path: DEFAULT_CONFIG })): Catalog {
  const recipes: CatalogEntry[] = [];
  const problems: string[] = [];
  for (const name of listRecipes(dir)) {
    const { loaded, errors } = loadRecipe(join(dir, name), { settings });
    if (loaded) recipes.push(catalogEntry(loaded));
    problems.push(...errors);
  }
  if (problems.length) throw new Error(`recipes that are not valid:\n  ${problems.join("\n  ")}`);
  return { format: CATALOG_FORMAT, recipes };
}

export const catalogText = (catalog: Catalog): string => `${JSON.stringify(catalog, null, 2)}\n`;

/** The committed catalog.json, as data. */
export const readCatalog = (file: string = CATALOG_FILE): Catalog => JSON.parse(readFileSync(file, "utf8")) as Catalog;

if (process.argv[1]?.endsWith("/recipes/catalog.ts")) {
  const { values } = parseArgs({ options: { write: { type: "boolean" }, check: { type: "boolean" } }, strict: true });
  const text = catalogText(buildCatalog());
  if (values.write) {
    writeFileSync(CATALOG_FILE, text);
    console.log(`wrote ${CATALOG_FILE}`);
  } else if (values.check) {
    const same = readFileSync(CATALOG_FILE, "utf8") === text;
    console.log(same ? "recipes/catalog.json is up to date" : "recipes/catalog.json is stale: run node recipes/catalog.ts --write");
    process.exitCode = same ? 0 : 1;
  } else {
    console.error("usage: node recipes/catalog.ts --write | --check");
    process.exitCode = 2;
  }
}
