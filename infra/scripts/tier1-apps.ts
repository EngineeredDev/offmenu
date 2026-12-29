// The tier 1 secret sets for Terraform: infra/terraform/main/tier1-apps.auto.tfvars.json,
// derived from the manifests and committed, so declaring a secret is a reviewed Terraform plan
// (infra/terraform/main/tier1.tf). Same pattern as sqlite-apps.ts.
//
//   node infra/scripts/tier1-apps.ts [--apps apps] [--check]
//   node infra/scripts/tier1-apps.ts --forget <app>/<NAME>    after the secret was deleted by hand
//   node infra/scripts/tier1-apps.ts --forget-bucket <app>    after the app's bucket was deleted by hand
//
//   tier1_secrets      { <app>: [<NAME>, ...] } for the tier 1 apps in --apps that declare secrets:
//                      each name gets its secret's one grant.
//   tier1_secret_ids   "<app>/<NAME>" for those, plus every pair the file already lists: a secret
//                      holds a value and outlives its declaration. --forget drops a pair that is no
//                      longer declared; do it only after deleting the secret itself,
//  or the next plan would
//                      delete it, which the plan validator refuses.
//   tier1_buckets      [<app>, ...] the tier 1 apps with `bucket: true`: each gets its
//                      service account offmenu-f-<app> and that account's grant on its bucket.
//   tier1_bucket_ids   those apps, plus every app the file already lists: a bucket holds data and
//                      outlives its declaration, like a secret. --forget-bucket drops one that is no
//                      longer declared, only after the bucket itself was deleted by hand.
//
// --check writes nothing and exits 1 if the file is not what the manifests give (CI, tests).
// The code is tfvars.ts, kind tier1.
import { main } from "./tfvars.ts";

if (process.argv[1]?.endsWith("/infra/scripts/tier1-apps.ts")) await main("tier1");
