// The id of the GitHub identity provider in the workload identity pool (infra/terraform/main/github.tf).
// Its own file: validate-plan.ts, which holds the other GitHub names, loads a platform configuration when it is
// imported, and `offmenu` needs only this one name (a command must not fail on a configuration it does not use).
export const GITHUB_PROVIDER_ID = "github";
