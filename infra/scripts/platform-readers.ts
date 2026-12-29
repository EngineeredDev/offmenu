// The platform readers for Terraform: infra/terraform/main/platform-readers.auto.tfvars.json,
// derived from the manifests' declared platform access (manifest `platform.read`, allowed for the
// app named portal only) and committed, so granting it is a reviewed Terraform plan
// (infra/terraform/main/platform-readers.tf). Same pattern as static-apps.ts.
//
//   node infra/scripts/platform-readers.ts [--apps <folder>]... [--check]
//
//   platform_readers   { <app>: ["apps" | "deploys" | "visits", ...] }: each app's Kubernetes
//                      ServiceAccount <app>/platform-reader gets read on exactly those.
//
// Several --apps folders are read together (names must not repeat). The default is apps/, a copy
// of the manifest repository's apps/.
// Unlike folders, grants are not kept for removed apps: removing the declaration
// removes the grant.
//
// --check writes nothing and exits 1 if the file is not what the manifests give (CI, tests).
// The code is tfvars.ts, kind platform-readers.
import { main } from "./tfvars.ts";

if (process.argv[1]?.endsWith("/infra/scripts/platform-readers.ts")) await main("platform-readers");
