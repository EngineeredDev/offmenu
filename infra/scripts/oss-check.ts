// The second-configuration check: one command that runs a second, made-up configuration
// (examples/config/acme.json) through the manifest validator, the generator, the platform render, the
// manifest repository export and the report builders, and fails on any value of this installation that
// config/example-values.json lists. It is offline: no network, no gcloud, kubectl, gh or Docker; the
// reports run against the fakes the acme tests use. A last stage checks that the live installation
// is as before: the platform files are their templates rendered, and Terraform's values agree.
//
//   mise exec -- node infra/scripts/oss-check.ts                 exit 0 and a summary, or exit 1 and one line per finding
//   mise exec -- node infra/scripts/oss-check.ts --allowances    what may match, and why (infra/scripts/oss-allowances.ts)
//   mise exec -- node infra/scripts/oss-check.ts --put-back <acme value>=<value of today's>
//                                                                 a test hook: puts one value back in every output first
//
// A finding is `<stage>: <output>: <inventory row>: <the matching line>`. The configuration is loaded
// from the file, never from $OFFMENU_CONFIG (which this script clears before it loads anything else).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { inventoryRows } from "../../config/assumptions.ts";
import type { InventoryRow } from "../../config/assumptions.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { ALLOWANCES, allowanceLines, allowedRows, allowedValues, NOT_TEMPLATED, STAGES } from "./oss-allowances.ts";
import type { Allowance, Stage } from "./oss-allowances.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const ACME_FILE = join(ROOT, "examples/config/acme.json");
const LOCAL_FILE = join(ROOT, "examples/config/local.json");

/** One thing a tool wrote or generated: the stage, a name for it, and its text. */
export interface Output {
  stage: Stage;
  name: string;
  text: string;
}

/** A row of the inventory as the check applies it: its id, and the first line of a text that it matches. */
export interface CheckRow {
  id: string;
  firstLine(text: string): string | undefined;
}

const clip = (line: string) => line.trim().slice(0, 200);
const lineOf = (text: string, test: (line: string) => boolean) => {
  const line = text.split("\n").find(test);
  return line === undefined ? undefined : clip(line);
};

/**
 * Every row of the inventory, each by its own pattern, except B7 (`offmenu-files-`, the tier 1 app
 * bucket). `offmenu-files-<app>-<project>` is derived from the configuration in every installation, so
 * only a concrete name that does not end in this configuration's project is a hit (a name with a
 * placeholder after the prefix, `offmenu-files-${app}-...` or `offmenu-files-<name>`, is the rule itself).
 */
export function checkRows(config: Pick<PlatformConfig, "tier1">, rows: InventoryRow[] = inventoryRows()): CheckRow[] {
  const own = `-${config.tier1.secretsProject}`;
  return rows.map((row): CheckRow => {
    if (row.id === "B7") {
      const token = /offmenu-files-[a-z0-9]+(?:-[a-z0-9]+)*/g;
      return { id: row.id, firstLine: (text) => lineOf(text, (line) => [...line.matchAll(token)].some(([name]) => !name.endsWith(own))) };
    }
    return { id: row.id, firstLine: (text) => (row.regex.test(text) ? lineOf(text, (line) => row.regex.test(line)) : undefined) };
  });
}

/** One line per finding: `<stage>: <output>: <row>: <line>`. */
export function findings(outputs: Output[], config: Pick<PlatformConfig, "tier1">, rows: CheckRow[] = checkRows(config)): string[] {
  return outputs.flatMap(({ stage, name, text }) => {
    const allowed = allowedRows(stage, name);
    const values = allowedValues(stage, name);
    return rows.flatMap((row) => {
      if (allowed.has(row.id)) return [];
      const line = row.firstLine((values.get(row.id) ?? []).reduce((t, value) => t.replaceAll(value, ""), text));
      return line === undefined ? [] : [`${stage}: ${name}: ${row.id}: ${line}`];
    });
  });
}

/** The allowances nothing needs, as `<row> <stage> <output or "anywhere">`: the row matches no output of that stage. */
export function unusedAllowances(outputs: Output[], config: Pick<PlatformConfig, "tier1">, allowances: Allowance[] = ALLOWANCES): string[] {
  const rows = new Map(checkRows(config).map((row) => [row.id, row]));
  return allowances.flatMap((a) =>
    a.stages
      .filter(
        (stage) =>
          !outputs.some((o) => o.stage === stage && (a.output === undefined || a.output === o.name) && rows.get(a.row)?.firstLine(o.text) !== undefined),
      )
      .map((stage) => `${a.row} ${stage} ${a.output ?? "anywhere"}`),
  );
}

// ---------------------------------------------------------------------------------------------
// The stages. Modules are imported when a stage runs, after main() has cleared $OFFMENU_CONFIG, because
// some of them read the configuration when they load.

/** A stage: the configuration to run (loaded from `file`), a folder to write in, and the file itself. */
type Collect = (acme: PlatformConfig, work: string, file: string) => Promise<Output[]> | Output[];

const out = (stage: Stage, name: string, text: string): Output => ({ stage, name, text });

const files = (dir: string, base: string = dir): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name), base) : [relative(base, join(dir, e.name))]));

const configuration: Collect = (acme) => [
  out("configuration", "examples/config/acme.json", readFileSync(ACME_FILE, "utf8")),
  out("configuration", "the loaded configuration", JSON.stringify(acme, null, 2)),
];

const validate: Collect = async (acme) => {
  const { validateAll, validateManifest, formatError } = await import("../../manifest/validate.ts");
  const { settingsFrom } = await import("../../manifest/settings.ts");
  const settings = settingsFrom(acme);
  const folders = ["generator/testdata/acme/apps", "manifest/examples/acme/valid", "manifest/examples/acme/invalid"].map((dir) => {
    const { apps, errors } = validateAll(join(ROOT, dir), { settings });
    return out("validate", dir, [`${apps.length} valid app(s): ${apps.map((a) => a.manifest.name).join(", ")}`, ...errors.map(formatError)].join("\n"));
  });
  // A manifest that fails on the rules that follow the installation: an owner outside the domain, egress to the app domain.
  const broken = {
    name: "broken",
    description: "A manifest that fails.",
    owner: "pat@other.example",
    tier: 1,
    source: { laptop: true },
    type: "container",
    port: 8080,
    access: { users: ["pat@other.example"] },
    egress: { hosts: [`wiki.${acme.domain}`] },
  };
  return [...folders, out("validate", "a manifest that fails", validateManifest(broken, { file: "apps/broken.yaml", settings }).map(formatError).join("\n"))];
};

const generate: Collect = async (acme) => {
  const { modesFor } = await import("../../generator/testdata/acme/outputs.ts");
  return modesFor(acme).map(([mode, text]) => out("generate", mode, text()));
};

const render: Collect = async (acme, work) => {
  const { writeTree } = await import("../../platform/render.ts");
  mkdirSync(work, { recursive: true });
  const dir = join(work, "render");
  mkdirSync(dir);
  writeTree(acme, dir);
  return files(dir)
    .filter((path) => !NOT_TEMPLATED.some((pattern) => pattern.test(path)))
    .sort()
    .map((path) => out("render", `platform/${path}`, readFileSync(join(dir, path), "utf8")));
};

const exported: Collect = async (_acme, _work, file) => {
  const { buildContent, grantedContent } = await import("./manifest-repo-build.ts");
  const granted = grantedContent({
    sqlite: { sqlite_apps: ["board"] },
    statics: { static_apps: ["handbook", "wiki"] },
    platform: { platform_readers: { portal: {} } } as never,
    tier1: { tier1_secrets: {} },
  });
  const content = buildContent(undefined, join(ROOT, "generator/testdata/acme/apps"), granted, file);
  return [...content].map(([path, bytes]) => out("export", path, bytes.toString("utf8")));
};

const reports: Collect = async (acme, work, file) => {
  const outputs: Output[] = [];
  const add = (name: string, text: string) => outputs.push(out("reports", name, text));

  const { reaperOutputs } = await import("../../reaper/testdata/acme-outputs.ts");
  for (const [name, text] of Object.entries(await reaperOutputs(acme))) add(`reaper: ${name}`, text);

  const { accessLogReport, ciRecords, publishFromLaptop, publishOnMerge } = await import("./acme-outputs.ts");
  const merge = await publishOnMerge(acme);
  add("publish on merge: the report and the step summary", merge.text);
  add("publish on merge: the removal command", merge.removal);
  add("publish on merge: the portal index", JSON.stringify(merge.index, null, 2));
  add("publish on merge: the requests", merge.bucket.requests.map((r) => `${r.method} ${r.url.pathname}`).join("\n"));
  const laptop = await publishFromLaptop(acme);
  add("publish from a laptop: the report", laptop.lines.join("\n"));
  add("publish from a laptop: the gcloud calls", laptop.calls.map((c) => c.join(" ")).join("\n"));
  add("publish from a laptop: the portal index", laptop.written.map((w) => `${w.to}\n${w.content}`).join("\n"));
  add("CI requests: the request, the release and the decision", ciRecords(acme).text);
  add("the access log report", (await accessLogReport(acme)).text);

  const { portalPages } = await import("../../portal/testdata/acme.ts");
  for (const [name, page] of Object.entries(await portalPages(acme))) add(`portal: the ${name} page`, page.body);

  const { reported } = await import("../../deploy-action/testdata/reported.ts");
  add("deploy action: the request, the outputs and the summary", reported(acme));

  const { acmeCliRuns, installFakeTools } = await import("../../cli/testdata/acme-runs.ts");
  const cliWork = join(work, "cli");
  mkdirSync(cliWork);
  const tools = installFakeTools(cliWork);
  try {
    const { runs, workflow, gcloudAndKubectl } = await acmeCliRuns(file, cliWork, tools);
    for (const [name, run] of Object.entries(runs)) add(`CLI: ${name}`, run.text);
    add("CLI: the workflow init wrote", workflow);
    add("CLI: the gcloud and kubectl calls", gcloudAndKubectl);
  } finally {
    tools.restore();
  }
  return outputs;
};

// The local template through the same checks. It names nothing of the live
// installation either; what every local installation shares is allowed in the local-* stages.
const localConfiguration: Collect = async () => {
  const { loadConfig } = await import("../../config/load.ts");
  return [
    out("local-configuration", "examples/config/local.json", readFileSync(LOCAL_FILE, "utf8")),
    out("local-configuration", "the loaded configuration", JSON.stringify(loadConfig({ path: LOCAL_FILE }), null, 2)),
  ];
};

const localValidate: Collect = async () => {
  const { validateAll, formatError } = await import("../../manifest/validate.ts");
  const { settingsFrom } = await import("../../manifest/settings.ts");
  const { LOCAL_APPS, LOCAL_TEMPLATE } = await import("../../generator/testdata/local/outputs.ts");
  const { apps, errors } = validateAll(LOCAL_APPS, { settings: settingsFrom(LOCAL_TEMPLATE) });
  return [
    out(
      "local-validate",
      "generator/testdata/local/apps",
      [`${apps.length} valid app(s): ${apps.map((a) => a.manifest.name).join(", ")}`, ...errors.map(formatError)].join("\n"),
    ),
  ];
};

const localGenerate: Collect = async () => {
  const { localModes } = await import("../../generator/testdata/local/outputs.ts");
  return localModes().map(([mode, text]) => out("local-generate", mode, text()));
};

const localRender: Collect = async (_acme, work) => {
  const { LOCAL_TEMPLATE } = await import("../../generator/testdata/local/outputs.ts");
  return (await render(LOCAL_TEMPLATE, join(work, "local"), LOCAL_FILE)).map((o) => ({ ...o, stage: "local-render" as const }));
};

// The S3 example through the configuration, the generator
// and the render. It has no Google provider, so only the rows its own stage allows may match (S3_WHERE).
const ACME_S3_FILE = join(ROOT, "examples/config/acme-s3.json");

const s3Configuration: Collect = async () => {
  const { loadConfig } = await import("../../config/load.ts");
  return [
    out("s3-configuration", "examples/config/acme-s3.json", readFileSync(ACME_S3_FILE, "utf8")),
    out("s3-configuration", "the loaded configuration", JSON.stringify(loadConfig({ path: ACME_S3_FILE }), null, 2)),
  ];
};

const s3Generate: Collect = async () => {
  const { loadConfig } = await import("../../config/load.ts");
  const { s3Outputs } = await import("../../generator/testdata/acme/outputs.ts");
  return s3Outputs(loadConfig({ path: ACME_S3_FILE })).map(([mode, text]) => out("s3-generate", mode, text));
};

const s3Render: Collect = async (_acme, work) => {
  const { loadConfig } = await import("../../config/load.ts");
  return (await render(loadConfig({ path: ACME_S3_FILE }), join(work, "s3"), ACME_S3_FILE)).map((o) => ({ ...o, stage: "s3-render" as const }));
};

const STAGE_RUNS: [Exclude<Stage, "live">, Collect][] = [
  ["configuration", configuration],
  ["validate", validate],
  ["generate", generate],
  ["render", render],
  ["export", exported],
  ["reports", reports],
  ["local-configuration", localConfiguration],
  ["local-validate", localValidate],
  ["local-generate", localGenerate],
  ["local-render", localRender],
  ["s3-configuration", s3Configuration],
  ["s3-generate", s3Generate],
  ["s3-render", s3Render],
];

/** The last stage: what an installation that has not changed must still satisfy, offline. Problems, one line each. */
export async function liveChecks(print: (line: string) => void): Promise<string[]> {
  const { DEFAULT_CONFIG, loadConfig } = await import("../../config/load.ts");
  const { main: renderMain } = await import("../../platform/render.ts");
  const { checkAgreement } = await import("./terraform-agreement.ts");
  const problems: string[] = [];
  const config = loadConfig({ path: DEFAULT_CONFIG });
  const lines: string[] = [];
  const code = renderMain(
    ["--config", DEFAULT_CONFIG, "--check"],
    (l) => lines.push(l),
    (l) => problems.push(`live: node platform/render.ts --check: ${l}`),
  );
  if (code !== 0 && !problems.length) problems.push(`live: node platform/render.ts --check: exit ${code}`);
  print(`live: ${lines.join("; ")}`);
  try {
    checkAgreement(config);
    print("live: Terraform's installation values agree with generator/platform.json");
  } catch (error) {
    for (const line of String(error.message).split("\n")) problems.push(`live: checkAgreement: ${line}`);
  }
  return problems;
}

/**
 * acme.json with other branch names, written into `folder`, and loaded. acme.json shares the branch `main`
 * with the live installation on purpose, which would hide a branch written as a literal; so the stages run
 * with `trunk` and `release`.
 */
export async function configurationUnderCheck(folder: string): Promise<{ acme: PlatformConfig; file: string }> {
  const { loadConfig } = await import("../../config/load.ts");
  const raw = JSON.parse(readFileSync(ACME_FILE, "utf8"));
  raw.manifests.branch = "trunk";
  raw.github.deployBranch = "release";
  const file = join(folder, "acme.json");
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  return { acme: loadConfig({ path: file }), file };
}

/** Runs every stage but the last and returns what the tools wrote, with this machine's folders removed. Problems: stages that stopped. */
export async function collect(acme: PlatformConfig, file: string = ACME_FILE): Promise<{ outputs: Output[]; stopped: string[] }> {
  const work = mkdtempSync(join(tmpdir(), "oss-check-"));
  const real = realpathSync(work);
  const outputs: Output[] = [];
  const stopped: string[] = [];
  try {
    for (const [stage, run] of STAGE_RUNS) {
      try {
        outputs.push(...(await run(acme, work, file)));
      } catch (error) {
        stopped.push(`${stage}: ${stage}: stopped: ${String(error.message).split("\n")[0]}`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  // This machine's folders are not part of what the tools wrote for an installation.
  const local = (text: string) => text.replaceAll(`${ROOT}/`, "").replaceAll(real, "<tmp>").replaceAll(work, "<tmp>");
  return { outputs: outputs.map((o) => ({ ...o, text: local(o.text) })), stopped };
}

/** Runs the stages; `putBack` replaces a value in every output first (the test hook). Returns the exit code. */
export async function main(argv: string[], print: (line: string) => void = console.log, printError: (line: string) => void = console.error): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { allowances: { type: "boolean" }, "put-back": { type: "string", multiple: true } },
    strict: true,
    allowPositionals: false,
  });
  if (values.allowances) {
    for (const stage of Object.keys(STAGES)) print(`${stage}: ${STAGES[stage as Stage]}`);
    print("");
    for (const line of allowanceLines()) print(line);
    return 0;
  }
  const started = Date.now();
  delete process.env.OFFMENU_CONFIG;
  // Its subject is the example files, and every cloud call goes to a fake runner.
  process.env.OFFMENU_EXAMPLE_CONFIG_OK = "1";
  const putBack = (values["put-back"] ?? []).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const);
  const folder = mkdtempSync(join(tmpdir(), "oss-check-config-"));
  let acme: PlatformConfig;
  let outputs: Output[];
  let stopped: string[];
  try {
    const checked = await configurationUnderCheck(folder);
    acme = checked.acme;
    ({ outputs, stopped } = await collect(acme, checked.file));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  const problems: string[] = [...stopped];
  const checked = outputs.map((o) => ({ ...o, text: putBack.reduce((text, [from, to]) => text.replaceAll(from, to), o.text) }));
  problems.push(...findings(checked, acme));
  const summary: string[] = [];
  problems.push(...(await liveChecks((line) => summary.push(line))));
  if (problems.length) {
    for (const line of problems) printError(line);
    printError(`oss-check: ${problems.length} finding(s)`);
    return 1;
  }
  print("oss-check: ok");
  for (const stage of Object.keys(STAGES).filter((s) => s !== "live") as Stage[]) {
    const mine = checked.filter((o) => o.stage === stage);
    print(
      `  ${stage.padEnd(19)} ${String(mine.length).padStart(3)} outputs, ${Math.round(mine.reduce((n, o) => n + o.text.length, 0) / 1024)} KiB: ${STAGES[stage]}`,
    );
  }
  for (const line of summary) print(`  ${line}`);
  print(`  no inventory row matches outside the allowances (--allowances lists them); ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return 0;
}

if (process.argv[1]?.endsWith("/oss-check.ts")) process.exitCode = await main(process.argv.slice(2));
