// The portal's catalog pages: /catalog lists the recipes of
// recipes/catalog.json, and /catalog/<recipe> shows what an install would write, the command, and a link to GitHub's
// new-file page of the manifest repository. Pure: no I/O, no credential, no call to GitHub. The link is opened by the
// visitor's own browser. server.ts reads catalog.json once at start and calls these.
//
// Trust: the catalog is the repository's own file, but every value is still checked for shape and escaped on output.
// The query string is data: only the keys the recipe defines are read, each value goes through the filler's own checks
// (recipes/fill.ts), and a value that fails them is shown as a cut JSON string and reaches no command, link or text.
import { FillError, installCommandLine, paramValueProblem, renderManifest, shown } from "../recipes/fill.ts";
import type { FillContext, InstallerInput, ParamDef, Rendered } from "../recipes/fill.ts";
import type { Catalog, CatalogEntry } from "../recipes/catalog.ts";
import type { PlatformConfig } from "../config/load.ts";
import { html, page } from "./portal.ts";
import type { Visitor } from "./portal.ts";

const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const RESERVED_PREFIX = /^(kube-|gke-|gmp-|offmenu|twingate|envoy|flux)/;
const GROUP = /^[A-Za-z0-9]([A-Za-z0-9 ._-]*[A-Za-z0-9])?$/;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const WEB_ADDRESS = /^https?:\/\/[^\s"'<>\\]{1,300}$/;
const CONTROL = /[\x00-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩﻿]/;

/** The longest address the page offers as a link (GitHub publishes no limit; this stays under common server limits). */
export const MAX_LINK = 8000;
/** Where a recipe's manifest goes in the manifest repository. */
export const MANIFEST_FOLDER = "apps";

// ---------------------------------------------------------------------------------------------
// The catalog, checked.

/** Checks recipes/catalog.json after it is parsed. Returns it or throws one line. */
export function checkCatalog(value: unknown): Catalog;
// any: each field is read right after the check that guards it, as in checkIndex.
export function checkCatalog(value: any): Catalog {
  const fail = (message: string): never => {
    throw new Error(`the recipe catalog is not valid: ${message}`);
  };
  const text = (v: unknown, max: number, at: string) => {
    if (typeof v !== "string" || v.length > max) fail(at);
  };
  const list = (v: unknown, max: number, at: string) => {
    if (!Array.isArray(v) || v.length > max) fail(at);
    for (const item of v as unknown[]) text(item, 300, at);
  };
  if (!value || typeof value !== "object" || value.format !== 1 || !Array.isArray(value.recipes)) fail("expected {format: 1, recipes: [...]}");
  if (value.recipes.length > 200) fail("too many recipes");
  const names = new Set();
  for (const [i, r] of value.recipes.entries()) {
    const at = `recipes[${i}]`;
    if (!r || typeof r !== "object") fail(`${at} is not an object`);
    if (typeof r.name !== "string" || r.name.length > 30 || !APP.test(r.name)) fail(`${at}.name`);
    if (names.has(r.name)) fail(`${r.name} twice`);
    names.add(r.name);
    for (const field of ["title", "summary", "license", "homepage", "source"]) text(r[field], 300, `${r.name}.${field}`);
    if (!Number.isInteger(r.version) || r.version < 1) fail(`${r.name}.version`);
    if (![0, 1, 2].includes(r.tier)) fail(`${r.name}.tier`);
    if (!["web", "worker"].includes(r.kind)) fail(`${r.name}.kind`);
    if (typeof r.cloudOnly !== "boolean" || typeof r.afterInstall !== "boolean") fail(`${r.name}.cloudOnly`);
    text(r.template, 20_000, `${r.name}.template`);
    const image = r.image;
    if (!image || typeof image !== "object") fail(`${r.name}.image`);
    for (const field of ["repository", "tag", "digest"]) text(image[field], 300, `${r.name}.image.${field}`);
    list(image.platforms, 10, `${r.name}.image.platforms`);
    const signIn = r.signIn;
    if (!signIn || !["header", "none"].includes(signIn.mode)) fail(`${r.name}.signIn`);
    list(signIn.headers, 10, `${r.name}.signIn.headers`);
    const needs = r.needs;
    if (!needs || typeof needs !== "object") fail(`${r.name}.needs`);
    text(needs.database, 40, `${r.name}.needs.database`);
    if (!needs.services || typeof needs.services !== "object" || Array.isArray(needs.services)) fail(`${r.name}.needs.services`);
    for (const [service, major] of Object.entries(needs.services)) if (!Number.isInteger(major) || service.length > 40) fail(`${r.name}.needs.services`);
    if (typeof needs.bucket !== "boolean" || !needs.identity || typeof needs.identity.id !== "boolean" || typeof needs.identity.groups !== "boolean")
      fail(`${r.name}.needs`);
    list(needs.egressHosts, 100, `${r.name}.needs.egressHosts`);
    if (!Array.isArray(needs.secrets) || needs.secrets.length > 50) fail(`${r.name}.needs.secrets`);
    for (const s of needs.secrets) {
      if (!s || !["generate", "person"].includes(s.from) || (s.if !== null && typeof s.if !== "string")) fail(`${r.name}.needs.secrets`);
      text(s.name, 100, `${r.name}.needs.secrets`);
      text(s.description, 500, `${r.name}.needs.secrets`);
    }
    if (!r.access || typeof r.access !== "object" || (r.access.requireGroup !== undefined && r.access.requireGroup !== true)) fail(`${r.name}.access`);
    if (!r.parameters || typeof r.parameters !== "object" || Array.isArray(r.parameters)) fail(`${r.name}.parameters`);
    const keys = Object.keys(r.parameters);
    if (keys.length > 30) fail(`${r.name}.parameters`);
    for (const key of keys) {
      const def = r.parameters[key];
      if (!/^[a-z][a-zA-Z0-9]{0,31}$/.test(key) || !def || !["enum", "integer", "email", "host", "url", "string"].includes(def.type))
        fail(`${r.name}.parameters.${key}`);
      text(def.description, 500, `${r.name}.parameters.${key}`);
      for (const field of ["pattern", "default"]) if (def[field] !== undefined) text(def[field], 500, `${r.name}.parameters.${key}.${field}`);
      if (def.values !== undefined) list(def.values, 50, `${r.name}.parameters.${key}.values`);
    }
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// What an install would do.

/** The manifest repository's new-file page, or null when the configuration has no manifest repository (the local profile). */
export function newFileBase(config: Pick<PlatformConfig, "profile" | "manifests">): string | null {
  if (config.profile === "local") return null;
  const { repository, branch } = config.manifests;
  if (typeof repository !== "string" || typeof branch !== "string" || !REPOSITORY.test(repository) || !BRANCH.test(branch) || branch.split("/").includes(".."))
    return null;
  return `https://github.com/${repository}/new/${branch}/${MANIFEST_FOLDER}`;
}

/** The link that opens GitHub's new-file page with the file name and the manifest filled in. */
export function newFileLink(base: string, name: string, text: string): { url: string; withText: boolean } {
  const file = `${base}?filename=${encodeURIComponent(`${name}.yaml`)}`;
  const full = `${file}&value=${encodeURIComponent(text)}`;
  return full.length <= MAX_LINK ? { url: full, withText: true } : { url: file, withText: false };
}

/** Why `name` may not be an app's name here, or null. Install and the merge gate check the rest (the reserved list). */
export function appNameProblem(name: string): string | null {
  if (name.length === 0 || name.length > 20 || !APP.test(name)) return "must be 1 to 20 lower-case letters, digits and single hyphens, starting with a letter";
  if (RESERVED_PREFIX.test(name)) return "starts with a word that is reserved for the platform";
  return null;
}

/** The installation's values the filler needs. */
export function fillContext(config: PlatformConfig): FillContext {
  return {
    domain: config.domain,
    profile: config.profile,
    localPort: config.local?.port,
    podRange: config.cluster.podRange,
    filesProject: config.tier1.secretsProject,
  };
}

/** What the visitor typed in the form, as far as it passed the checks. */
export interface Choices {
  name: string;
  group: string | null;
  params: Record<string, string>;
  problems: string[];
}

/**
 * Reads the form from the query string. Only `name`, `group` and `param.<key>` for the recipe's own keys are read; a
 * key given twice, an empty value and anything else is ignored or refused. A value that fails its check is kept out and
 * reported, cut by `shown`.
 */
export function readChoices(entry: CatalogEntry, query: URLSearchParams): Choices {
  const choices: Choices = { name: entry.name, group: null, params: {}, problems: [] };
  const one = (key: string, label: string): string | null => {
    const all = query.getAll(key);
    if (all.length > 1) {
      choices.problems.push(`${label}: given more than once`);
      return null;
    }
    return all.length === 1 && all[0] !== "" ? all[0] : null;
  };
  const name = one("name", "name");
  if (name !== null) {
    const problem = appNameProblem(name);
    if (problem) choices.problems.push(`name ${shown(name)}: ${problem}`);
    else choices.name = name;
  }
  const group = one("group", "group");
  if (group !== null) {
    if (group.length > 64 || !GROUP.test(group)) choices.problems.push(`group ${shown(group)}: not a group name`);
    else choices.group = group;
  }
  for (const [key, def] of Object.entries(entry.parameters)) {
    const value = one(`param.${key}`, `parameter ${key}`);
    if (value === null) continue;
    const problem = paramValueProblem(def, value);
    if (problem) choices.problems.push(`parameter ${key} ${shown(value)}: ${problem}`);
    else choices.params[key] = value;
  }
  return choices;
}

/** Everything the page shows about one install: the command, the manifest, the link, or why there is none. */
export interface Plan {
  input: InstallerInput;
  /** Set when the manifest could not be made (a value or a required field is missing). */
  note: string | null;
  rendered: Rendered | null;
  command: string | null;
  link: { url: string; withText: boolean } | null;
}

/** The installer's input for a visitor and their choices: the owner is the visitor, who alone may open the app. */
export const inputFor = (who: Pick<Visitor, "username">, choices: Choices): InstallerInput => ({
  name: choices.name,
  owner: who.username,
  groups: choices.group ? [choices.group] : [],
  users: [],
  everyone: false,
  serviceAccounts: [],
  params: choices.params,
});

/**
 * The plan for `choices`. Nothing is made when a choice failed its check, or on a laptop for a recipe that needs secrets
 * (tier 1 is cloud only). The manifest is the filler's own text, equal to what `offmenu install` writes.
 */
export function planInstall(entry: CatalogEntry, who: Pick<Visitor, "username">, choices: Choices, config: PlatformConfig): Plan {
  const input = inputFor(who, choices);
  const none = (note: string | null): Plan => ({ input, note, rendered: null, command: null, link: null });
  if (choices.problems.length) return none("Fix the values above first.");
  if (entry.cloudOnly && config.profile === "local")
    return none("This recipe needs secrets, which a laptop installation has no store for. It installs only in a cloud installation.");
  let rendered: Rendered;
  try {
    rendered = renderManifest(entry, entry.template, input, fillContext(config));
  } catch (error) {
    if (error instanceof FillError) return none(error.message);
    throw error;
  }
  const local = config.profile === "local";
  const command =
    `mise exec -- node cli/offmenu.ts ${installCommandLine(entry.name, input).replace(/^offmenu /, "")}` +
    (local ? "" : ` --apps '<checkout of the manifest repository>/${MANIFEST_FOLDER}'`);
  const base = newFileBase(config);
  const link = base ? newFileLink(base, choices.name, rendered.text) : null;
  return { input, note: null, rendered, command, link };
}

// ---------------------------------------------------------------------------------------------
// HTML. Every dynamic value goes through html().

const tierText = (entry: CatalogEntry) =>
  entry.tier === 0
    ? "Tier 0: no secret. The merge gate lets the install through by itself when you are the owner and every group is already in use."
    : `Tier ${entry.tier}: it holds secrets or reaches named hosts. A code owner reviews the install's pull request.`;

const signInText = (entry: CatalogEntry) =>
  entry.signIn.mode === "none"
    ? "no accounts"
    : `the tool trusts the identity headers: ${entry.signIn.headers.map((h) => `<code>${html(h)}</code>`).join(", ")}`;

/** The list of what a recipe needs, as `<li>` items of HTML. */
function needsItems(entry: CatalogEntry): string[] {
  const out: string[] = [];
  const { needs } = entry;
  if (needs.database !== "none") out.push(`a ${html(needs.database)} database`);
  for (const [service, major] of Object.entries(needs.services)) out.push(`<code>${html(service)}</code> ${html(major)} beside it`);
  if (needs.bucket) out.push("a bucket for files");
  if (needs.identity.id || needs.identity.groups)
    out.push(`the identity ${[needs.identity.id ? "user ID" : "", needs.identity.groups ? "groups" : ""].filter(Boolean).join(" and ")} headers`);
  if (needs.egressHosts.length) out.push(`outbound hosts: ${needs.egressHosts.map((h) => `<code>${html(h)}</code>`).join(", ")}`);
  for (const s of needs.secrets)
    out.push(
      `secret <code>${html(s.name)}</code>: ${s.from === "person" ? "you provide it" : "generated for you"}${s.if ? ` (only with <code>${html(s.if)}</code>)` : ""}. ${html(s.description)}`,
    );
  if (entry.access.requireGroup) out.push("a group that may open it (the first group fills the recipe's group setting)");
  const required = Object.entries(entry.parameters).filter(([, def]) => def.required);
  for (const [key] of required) out.push(`parameter <code>${html(key)}</code> (required)`);
  if (entry.afterInstall) out.push("steps for you after the install (see the recipe's README)");
  return out;
}

const address = (value: string) =>
  WEB_ADDRESS.test(value) && !CONTROL.test(value) ? `<a href="${html(value)}" rel="noreferrer">${html(value)}</a>` : html(value);

function facts(entry: CatalogEntry, local: boolean): string {
  const items = needsItems(entry);
  return (
    `<dl><dt>Tier</dt><dd>${html(tierText(entry))}${local && entry.cloudOnly ? ` <strong class="note">Cloud only: it does not run on a laptop.</strong>` : ""}</dd>` +
    `<dt>Sign-in</dt><dd>${signInText(entry)}</dd>` +
    `<dt>Needs</dt><dd>${items.length ? `<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>` : "nothing more: no data, no secret"}</dd>` +
    `<dt>Licence</dt><dd>${html(entry.license)}</dd>` +
    `<dt>Recipe</dt><dd>version ${html(entry.version)}; image <code>${html(entry.image.repository)}:${html(entry.image.tag)}</code> (<code>${html(entry.image.digest.slice(0, 19))}…</code>); ${html(entry.image.platforms.join(", "))}</dd>` +
    `<dt>Source</dt><dd>${address(entry.homepage)}</dd></dl>`
  );
}

const pre = (text: string) => `<pre>${html(text)}</pre>`;

/** The install block: command, link and manifest text, or the reason there is none. */
function installBlock(entry: CatalogEntry, plan: Plan, config: PlatformConfig, detail: boolean): string {
  if (!plan.rendered || !plan.command) {
    const more = detail ? "" : ` <a href="/catalog/${html(encodeURIComponent(entry.name))}">Fill in the recipe's page</a> to get the command.`;
    return plan.note ? `<p class="note">${html(plan.note)}${more}</p>` : "";
  }
  const local = config.profile === "local";
  let out = `<p>Run this in a checkout of this repository:</p>${pre(plan.command)}`;
  out += local
    ? `<p class="muted">On a laptop the command writes the manifest and deploys at once. There is no manifest repository, so there is no link.</p>`
    : `<p class="muted">The command writes the manifest into your checkout and deploys it. In a real installation the manifest goes in by a pull request.</p>`;
  if (!local) {
    if (!plan.link) out += `<p class="note">The link to the manifest repository is not available: this installation names none.</p>`;
    else
      out +=
        `<p><a href="${html(plan.link.url)}" rel="noreferrer">Open GitHub's new-file page with the manifest filled in</a>` +
        `${plan.link.withText ? "" : " (the file name only: the manifest is too long for a link, so paste the text below)"}.</p>` +
        `<p class="muted">GitHub then offers to commit it on a new branch and open a pull request, under your own GitHub sign-in. The portal never sees it. ` +
        `This link form is not a documented GitHub interface, so the text is shown below as well. The link cannot copy the image or set secrets: use the command for those.</p>`;
  }
  if (detail) out += `<h3>The manifest <code>${html(plan.input.name)}.yaml</code></h3>${pre(plan.rendered.text)}`;
  return out;
}

const row = (entry: CatalogEntry, who: Visitor, config: PlatformConfig) => {
  const choices = readChoices(entry, new URLSearchParams());
  const plan = planInstall(entry, who, choices, config);
  const href = `/catalog/${html(encodeURIComponent(entry.name))}`;
  return (
    `<li><h2><a href="${href}">${html(entry.title)}</a> <span class="muted"><code>${html(entry.name)}</code></span></h2>` +
    `<p>${html(entry.summary)}</p>${facts(entry, config.profile === "local")}${installBlock(entry, plan, config, false)}</li>`
  );
};

/** "/catalog": every recipe, with its default install. */
export function catalogPage({ who, catalog, config, local }: { who: Visitor; catalog: Catalog; config: PlatformConfig; local?: string }): string {
  const body =
    `<p>${catalog.recipes.length === 1 ? "1 recipe" : `${catalog.recipes.length} recipes`}: well-known tools that run as apps. ` +
    `The commands and links below use the app name equal to the recipe's name and you as the owner; a recipe's page lets you change them. ` +
    `The portal changes nothing: it shows the command and a link, and you run or open them.</p>` +
    (catalog.recipes.length
      ? `<ul class="apps">${catalog.recipes.map((e) => row(e, who, config)).join("")}</ul>`
      : "<p>There are no recipes in this installation.</p>");
  return page({ title: "Recipe catalog", path: "/catalog", who, body, domain: config.domain, local });
}

const field = (id: string, label: string, def: ParamDef | null, value: string, hint: string) => {
  const input =
    def?.type === "enum"
      ? `<select id="${id}" name="${id}"><option value=""${value === "" ? " selected" : ""}>${html(hint || "(default)")}</option>${(def.values ?? [])
          .map((v) => `<option value="${html(v)}"${v === value ? " selected" : ""}>${html(v)}</option>`)
          .join("")}</select>`
      : `<input id="${id}" name="${id}" value="${html(value)}" placeholder="${html(hint)}" maxlength="1024" autocomplete="off">`;
  return `<p><label for="${id}">${html(label)}</label><br>${input}${def ? `<br><span class="muted">${html(def.description)}</span>` : ""}</p>`;
};

/** "/catalog/<recipe>": one recipe, the form, and the plan for what the query string chose. `taken` is the app index's names, or null when it could not be read. */
export function recipePage({
  who,
  entry,
  query,
  config,
  taken,
  local,
}: {
  who: Visitor;
  entry: CatalogEntry;
  query: URLSearchParams;
  config: PlatformConfig;
  taken: Set<string> | null;
  local?: string;
}): string {
  const choices = readChoices(entry, query);
  const plan = planInstall(entry, who, choices, config);
  const fields = [
    field("name", "App name", null, choices.name === entry.name ? "" : choices.name, entry.name),
    ...(entry.access.requireGroup ? [field("group", "Group that may open it", null, choices.group ?? "", "required")] : []),
    ...Object.entries(entry.parameters).map(([key, def]) =>
      field(`param.${key}`, key, def, choices.params[key] ?? "", def.default !== undefined ? `default ${def.default}` : def.required ? "required" : "optional"),
    ),
  ].join("");
  const problems = choices.problems.length ? `<ul class="note">${choices.problems.map((p) => `<li>${html(p)}</li>`).join("")}</ul>` : "";
  const takenNote =
    taken === null
      ? `<p class="note">The portal could not read the app list, so it cannot say whether the name <code>${html(choices.name)}</code> is taken.</p>`
      : taken.has(choices.name)
        ? `<p class="note">The name <code>${html(choices.name)}</code> is taken: an app has it already. Choose another name.</p>`
        : "";
  const body =
    `<p><a href="/catalog">All recipes</a></p><p>${html(entry.summary)} <span class="muted">(<code>${html(entry.name)}</code>)</span></p>${facts(entry, config.profile === "local")}` +
    `<h2>Your install</h2><form method="get" action="/catalog/${html(encodeURIComponent(entry.name))}">${fields}<p><button type="submit">Show the command</button></p></form>` +
    `${problems}${takenNote}${installBlock(entry, plan, config, true)}`;
  return page({
    title: entry.title,
    path: "/catalog",
    who,
    body,
    domain: config.domain,
    local,
  });
}
