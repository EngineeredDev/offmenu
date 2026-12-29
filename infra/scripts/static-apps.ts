// The static app sets for Terraform: infra/terraform/main/static-apps.auto.tfvars.json,
// derived from the manifests and committed, so registering a static app (or its GitHub
// repository) is a reviewed Terraform plan (infra/terraform/main/static.tf). Same pattern as
// sqlite-apps.ts.
//
//   node infra/scripts/static-apps.ts [--apps apps] [--check]
//
//   static_apps          the apps in --apps with type: static: each pod gets read on its folder.
//   static_folders       those, plus every folder the file already lists: a folder holds the
//                        releases and the release log and outlives its app (removing it is the
//                        archive flow, by hand).
//   static_github_apps   { <app>: "<githubRepositoryId>" } for the static apps built on GitHub:
//                        the pool admits exactly these repositories, each writes its own folder.
//
// --check writes nothing and exits 1 if the file is not what the manifests give (CI, tests).
// The code is tfvars.ts, kind static.
import { main } from "./tfvars.ts";

if (process.argv[1]?.endsWith("/infra/scripts/static-apps.ts")) await main("static");
