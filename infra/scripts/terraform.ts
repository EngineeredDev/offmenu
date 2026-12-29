// Terraform wrapper.
//
//   node infra/scripts/terraform.ts bootstrap|main init
//   node infra/scripts/terraform.ts bootstrap|main plan
//   node infra/scripts/terraform.ts bootstrap|main show
//   node infra/scripts/terraform.ts bootstrap|main apply [--confirm <plan sha256>]
//
// State (bootstrap), TF_DATA_DIR and saved plans live under the configuration's cluster.stateDir. Every plan
// is saved, rendered to JSON and validated. apply only takes the saved plan, only if it passed
// validation, still has the hash recorded at validation time, and that hash is confirmed. There
// is no destroy command, and no Terraform arguments are passed through.
import { chmod, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

import { expandHome, loadConfig, requireCloudProfile, requireCloudStorage } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { entry, gcloudFor, privateDir, privateWrite, REPO, run, sha256File, TERRAFORM_ROOT } from "./lib.ts";
import { checkAgreement } from "./terraform-agreement.ts";
import { backendArgs } from "./terraform-backend.ts";
import { installationRules, validatePlan } from "./validate-plan.ts";
import type { Plan, PlanResult } from "./validate-plan.ts";
import type { RunOptions } from "./lib.ts";
import { gcpGroup } from "../../generator/records.ts";
/** The record `plan` writes next to the saved plan, and `show` and `apply` read back. */
type ValidationRecord = PlanResult & { scope: string; sha256: string; validatedAt: string };

const USAGE = "Usage: terraform.ts bootstrap|main init|plan|show|apply [--confirm <plan sha256>]";

function paths(scope: string, state: string) {
  const plan = join(state, "plans", `${scope}.tfplan`);
  return {
    dataDir: join(state, "terraform-data", scope),
    bootstrapState: join(state, "bootstrap.tfstate"),
    plan,
    json: `${plan}.json`,
    text: `${plan}.txt`,
    record: `${plan}.validated.json`,
  };
}

function parseArgs(argv: string[]): { scope: string; command: string; confirm: string | undefined } {
  const [scope, command, ...rest] = argv;
  if (!["bootstrap", "main"].includes(scope)) throw new Error(USAGE);
  if (!["init", "plan", "show", "apply"].includes(command)) throw new Error(USAGE);
  let confirm: string | undefined;
  if (rest.length) {
    if (command !== "apply" || rest.length !== 2 || rest[0] !== "--confirm") {
      throw new Error(`${USAGE}\nNo Terraform arguments are passed through.`);
    }
    confirm = rest[1];
  }
  return { scope, command, confirm };
}

// Read-only checks that the right project and credentials are in use.
async function preflight(config: PlatformConfig): Promise<void> {
  const gcloud = gcloudFor(config);
  const project: { projectNumber?: unknown; lifecycleState?: unknown } = JSON.parse(
    (await gcloud(["projects", "describe", gcpGroup(config, "Terraform").project, "--format=json"])).stdout,
  );
  if (project.projectNumber !== gcpGroup(config, "Terraform").projectNumber || project.lifecycleState !== "ACTIVE") {
    throw new Error("Wrong project identity or inactive project");
  }
  await run("gcloud", ["auth", "application-default", "print-access-token"], {
    sensitive: true,
  });
}

async function readRecord(path: string): Promise<ValidationRecord | null> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function printChanges(x: PlanResult): void {
  for (const { address, actions } of x.changes) {
    console.log(`${actions.join("+")} ${address}`);
  }
  for (const allowance of x.allowances) {
    console.log(`allowance: ${allowance}`);
  }
}

async function confirmApply(scope: string, record: ValidationRecord, confirm: string | undefined): Promise<void> {
  printChanges(record);
  if (confirm !== undefined) {
    if (confirm !== record.sha256) {
      throw new Error("--confirm does not match the validated plan's sha256; not applied");
    }
    return;
  }
  if (!process.stdin.isTTY) {
    throw new Error("Applying needs --confirm <plan sha256> or typed confirmation");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`Type the plan sha256 to apply these ${record.changes.length} ${scope} changes: `);
    if (answer.trim() !== record.sha256) {
      throw new Error("Apply not confirmed; the saved plan was not applied");
    }
  } finally {
    prompt.close();
  }
}

await entry(async () => {
  const { scope, command, confirm } = parseArgs(process.argv.slice(2));
  // One configuration for the whole run: its project, its state folder, its state bucket and the rules
  // the plan is judged by. Terraform plans from its own copy of these values, so before init, plan or
  // apply the two are compared, and any difference stops the run.
  const config = loadConfig();
  requireCloudProfile(config, "terraform");
  // The Terraform here builds a Google installation with Cloud Storage buckets.
  requireCloudStorage(config, "terraform");
  if (command !== "show") checkAgreement(config);
  const STATE = expandHome(config.cluster.stateDir);
  const STATE_BUCKET = gcpGroup(config, "Terraform").stateBucket; // matches google_storage_bucket.state in infra/terraform/bootstrap
  const RULES = installationRules(config);
  const p = paths(scope, STATE);
  await privateDir(STATE);
  await privateDir(p.dataDir);
  await privateDir(join(STATE, "plans"));

  const terraform = (args: string[], options: RunOptions = {}) =>
    run("mise", ["exec", "--", "terraform", `-chdir=${join(TERRAFORM_ROOT, scope)}`, ...args], {
      cwd: REPO,
      env: { TF_DATA_DIR: p.dataDir, TF_INPUT: "0" },
      timeout: 1_800_000,
      ...options,
    });
  const showJson = async (): Promise<Plan> => JSON.parse((await terraform(["show", "-json", p.plan], { sensitive: true })).stdout);

  if (command === "init") {
    await preflight(config);
    const backend = backendArgs(scope, STATE_BUCKET, p.bootstrapState);
    await terraform(["init", "-input=false", ...backend], { inherit: true });
    await terraform(["validate"], { inherit: true });
    return;
  }

  if (command === "plan") {
    await preflight(config);
    // A new plan always invalidates the previous one.
    await rm(p.record, { force: true });
    await terraform(["plan", "-input=false", "-lock-timeout=120s", `-out=${p.plan}`], {
      inherit: true,
    });
    await chmod(p.plan, 0o600);
    const plan = await showJson();
    await privateWrite(p.json, JSON.stringify(plan, null, 2) + "\n");
    await privateWrite(p.text, (await terraform(["show", "-no-color", p.plan], { sensitive: true })).stdout);
    const result = validatePlan(plan, scope, RULES);
    const sha256 = await sha256File(p.plan);
    await privateWrite(p.record, JSON.stringify({ scope, sha256, validatedAt: new Date().toISOString(), ...result }, null, 2) + "\n");
    printChanges(result);
    console.log(`Validated ${result.changes.length} changes.`);
    console.log(`Plan:   ${p.plan}`);
    console.log(`JSON:   ${p.json}`);
    console.log(`Text:   ${p.text}`);
    console.log(`sha256: ${sha256}`);
    return;
  }

  const record = await readRecord(p.record);
  const sha256 = await sha256File(p.plan).catch(() => null);
  const intact = record && sha256 && record.sha256 === sha256 && record.scope === scope;

  if (command === "show") {
    process.stdout.write(await readFile(p.text, "utf8"));
    console.log(intact ? `Validated ${record.validatedAt}; sha256 ${sha256}` : "NOT VALIDATED: no record, or the plan changed after validation");
    return;
  }

  // apply
  if (!intact) {
    throw new Error(`No validated ${scope} plan with a matching hash; run plan first`);
  }
  await preflight(config);
  // Re-validate what Terraform reads from the plan file itself, not the saved JSON.
  validatePlan(await showJson(), scope, RULES);
  await confirmApply(scope, record, confirm);
  await terraform(["apply", "-input=false", "-lock-timeout=120s", p.plan], { inherit: true });
  if (scope === "bootstrap") {
    await chmod(p.bootstrapState, 0o600);
  }
  // A saved plan applies once. Keep the applied files for the record.
  const applied = await privateDir(join(STATE, "plans", "applied"));
  const stamp = new Date().toISOString().replaceAll(":", "-");
  for (const file of [p.plan, p.json, p.text, p.record]) {
    await rename(file, join(applied, `${stamp}-${file.split("/").at(-1)}`));
  }
  console.log(`Applied ${scope} plan ${sha256}`);
});
