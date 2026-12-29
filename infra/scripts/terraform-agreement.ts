// Terraform plans from its own copy of the installation's values (infra/terraform/*/installation.auto.tfvars.json),
// and the plan validator judges the plan against the platform configuration. A configuration that
// differs from the tfvars would make the validator demand something other than what Terraform plans,
// so the wrapper (terraform.ts) and the validator's command line compare the two first and stop on
// any difference. node: imports only.
import { readFileSync } from "node:fs";

import type { PlatformConfig } from "../../config/load.ts";
import { gcpGroup } from "../../generator/records.ts";

type Tfvars = Record<string, unknown>;

/** Both roots' installation.auto.tfvars.json, parsed. */
export interface TerraformInstallation {
  main: Tfvars;
  bootstrap: Tfvars;
}

const FILES = { main: "../terraform/main/installation.auto.tfvars.json", bootstrap: "../terraform/bootstrap/installation.auto.tfvars.json" };

/** Reads both files from the repository this file is in. Throws one line naming the file when one cannot be read. */
export function readTerraformInstallation(): TerraformInstallation {
  const read = (root: keyof typeof FILES): Tfvars => {
    const file = new URL(FILES[root], import.meta.url);
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`${file.pathname}: cannot read the Terraform installation values (${error.code ?? error.message})`, { cause: error });
    }
  };
  return { main: read("main"), bootstrap: read("bootstrap") };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const sorted = (value: unknown): unknown =>
  value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;

/**
 * One line per value on which Terraform's files and the configuration differ: project, number, region,
 * zone, labels, the name prefix, the VPC names, the three ranges, the node service account, the manifest repository and
 * its ID, the domain and the state bucket. Empty when they agree.
 */
export function agreementProblems(config: PlatformConfig, terraform: TerraformInstallation): string[] {
  const [owner, name] = config.manifests.repository.split("/");
  const shared: [string, unknown][] = [
    ["project", gcpGroup(config, "Terraform").project],
    ["region", gcpGroup(config, "Terraform").region],
    ["zone", gcpGroup(config, "Terraform").zone],
    ["labels", gcpGroup(config, "Terraform").labels],
  ];
  const expected: Record<keyof TerraformInstallation, [string, unknown, string][]> = {
    main: [
      ...shared.map(([key, value]): [string, unknown, string] => [key, value, `gcp.${key}`]),
      ["project_number", gcpGroup(config, "Terraform").projectNumber, "gcp.projectNumber"],
      // The configuration derives bucket names as offmenu-<purpose>-<project>, so the prefix is fixed.
      ["name_prefix", "offmenu", "the product prefix offmenu (bucket names are offmenu-<purpose>-<gcp.project>)"],
      ["vpc_name", gcpGroup(config, "Terraform").vpc.network, "gcp.vpc.network"],
      ["subnet_name", gcpGroup(config, "Terraform").vpc.subnet, "gcp.vpc.subnet"],
      ["router_name", gcpGroup(config, "Terraform").vpc.router, "gcp.vpc.router"],
      ["nat_name", gcpGroup(config, "Terraform").vpc.nat, "gcp.vpc.nat"],
      ["subnet_cidr", config.cluster.nodeRange, "cluster.nodeRange"],
      ["pods_cidr", config.cluster.podRange, "cluster.podRange"],
      ["services_cidr", config.cluster.serviceRange, "cluster.serviceRange"],
      ["node_service_account_id", gcpGroup(config, "Terraform").nodeServiceAccount, "gcp.nodeServiceAccount"],
      ["github_owner", owner, "the owner in manifests.repository"],
      ["manifests_repository", name, "the name in manifests.repository"],
      ["manifests_repository_id", config.manifests.repositoryId, "manifests.repositoryId"],
      ["domain", config.domain, "domain"],
    ],
    bootstrap: [
      ...shared.map(([key, value]): [string, unknown, string] => [key, value, `gcp.${key}`]),
      ["state_bucket_name", gcpGroup(config, "Terraform").stateBucket, "gcp.stateBucket"],
    ],
  };
  const lines: string[] = [];
  for (const root of ["main", "bootstrap"] as const) {
    for (const [variable, value, key] of expected[root]) {
      const have = terraform[root][variable];
      if (!same(have, value))
        lines.push(
          `infra/terraform/${root}/installation.auto.tfvars.json: ${variable} is ${JSON.stringify(have)}, but ${key} of the configuration is ${JSON.stringify(value)}`,
        );
    }
  }
  return lines;
}

/** Throws, one line per difference, unless Terraform's files and `config` agree. */
export function checkAgreement(config: PlatformConfig, terraform: TerraformInstallation = readTerraformInstallation()): void {
  const problems = agreementProblems(config, terraform);
  if (problems.length) throw new Error(`${problems.join("\n")}\nthe plan validator would judge against values Terraform does not plan with; nothing was run`);
}
