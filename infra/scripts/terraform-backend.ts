// The state backend of infra/scripts/terraform.ts, as `terraform init` arguments: the bootstrap root
// keeps its state in a local file, the main root in the state bucket (gcp.stateBucket of the platform
// configuration) under the prefix terraform/main. Apart from terraform.ts so a test can read it.

/** The -backend-config arguments of `terraform init` for `scope` ("bootstrap" or "main"). */
export function backendArgs(scope: string, stateBucket: string, bootstrapState: string): string[] {
  return scope === "bootstrap"
    ? [`-backend-config=path=${bootstrapState}`]
    : [`-backend-config=bucket=${stateBucket}`, "-backend-config=prefix=terraform/main"];
}
