// The sqlite app sets for Terraform: infra/terraform/main/sqlite-apps.auto.tfvars.json,
// derived from the manifests and committed, so adding a `database: sqlite` app is a reviewed
// Terraform plan (its backup folder and its one grant, infra/terraform/main/sqlite.tf).
//
//   node infra/scripts/sqlite-apps.ts [--apps apps] [--check]
//
//   sqlite_apps            the apps in --apps with database: sqlite: each gets its grant.
//   sqlite_backup_folders  those, plus every folder the file already lists: a folder holds
//                          backups and outlives its app (removing it is the archive flow, by hand).
//
// --check writes nothing and exits 1 if the file is not what the manifests give (CI, tests).
// The code is tfvars.ts, kind sqlite.
import { main } from "./tfvars.ts";

if (process.argv[1]?.endsWith("/infra/scripts/sqlite-apps.ts")) await main("sqlite");
