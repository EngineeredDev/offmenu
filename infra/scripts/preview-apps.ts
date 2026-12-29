// The preview sets for Terraform:
// infra/terraform/main/preview-apps.auto.tfvars.json, derived from the manifests and committed, so turning previews
// on for a static app is a reviewed Terraform plan (infra/terraform/main/previews.tf). Same pattern as static-apps.ts.
//
//   node infra/scripts/preview-apps.ts [--apps apps] [--check]
//
//   preview_static_slots   <app>-pv1 to <app>-pv5 of every static app with previews: true, plus every slot the file
//                          already lists: each slot folder in the static bucket, its fetcher's read and the preview
//                          step's write. Read by the laptop publisher and `offmenu deploy --preview` (the granted
//                          slots), and by manifest-repo-build.ts for the manifest repository's publisher (previewSlots).
//   preview_repositories   { <app>: "<githubRepositoryId>" } for those apps built on GitHub with a repository of their
//                          own: the repositories the provider `previews` admits, each creating requests in its own
//                          app's folder only.
//
// --check writes nothing and exits 1 if the file is not what the manifests give (CI, tests).
// The code is tfvars.ts, kind previews.
import { main } from "./tfvars.ts";

if (process.argv[1]?.endsWith("/infra/scripts/preview-apps.ts")) await main("previews");
