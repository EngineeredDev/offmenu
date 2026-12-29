# Exit codes and error codes

For scripts and agents. The tests check that every code the tools give is listed here.

Every command except `mcp` takes `--json` and then prints one JSON document: `version`, `ok`, `command`, `durationSeconds`, `warnings`, `result` and `error`. When `ok` is false, `error` holds a `code` from the tables below, a `message`, and `details` where the table names them.

## Exit codes

| Code | Meaning | Examples |
| --- | --- | --- |
| 0 | The command did what was asked. | A deploy that rolled out; `validate` on valid manifests; `doctor` with no problem (warnings do not change it). |
| 1 | The command ran and failed. | A rollout that did not finish; a publish that was refused; `validate` found errors; `doctor` found a problem; `up` failed at a step; a deploy record with a problem. |
| 2 | Bad usage, or the command refused before it changed anything. | An unknown option; an app with no manifest; manifests that are not all valid; a configuration that cannot be read; no local installation. `result` is `null`. |
| 130 | Interrupted (Ctrl-C) during `deploy`. | No document is printed. |

## Before anything changed (exit code 2)

| `code` | Meaning | `details` |
| --- | --- | --- |
| `usage` | The command line is wrong: an unknown command or option, a missing or extra argument, options that do not go together, a refusal of what the command was told to act on (for example a secret-looking build argument). Read `message`. | none |
| `unknown_app` | The app has no valid manifest in `--apps`. | none |
| `manifests_invalid` | A command that publishes or deploys found manifests that are not all valid. | `errors`: list of `{file, path, message, line}` |
| `uncommitted_manifests` | A real run refuses manifests with uncommitted changes (pass `--allow-uncommitted`). | none |
| `config_invalid` | The platform configuration cannot be read or is not valid. | none |
| `profile_refused` | The command does not work on this configuration's profile (the local profile for `init`, and for `secret` unless `providers.secrets` is `kubernetes`; the cloud profile for `up` and `down`), or no configuration file was chosen and the command reaches a cloud, which refuses the example. | none |
| `no_installation` | A command on the local profile found no working installation. Run `up`. | none |
| `no_account` | No active gcloud account. | none |
| `not_found` | `validate` was given a file or folder that does not exist. | none |
| `unknown_template` | `new` was given a template that does not exist. | none |
| `apps_required` | `new` on the cloud profile needs `--apps <manifest repository checkout>/apps`. | none |
| `apps_not_found` | `new`'s manifest folder does not exist. | none |
| `owner_required` | `new` found no owner: pass `--owner`. | none |
| `invalid_manifest` | `new`'s manifest, filled in, did not pass the validator. Nothing was written. | `errors`: list of `{file, path, message, line}` |
| `name_taken` | Another manifest in the folder already uses the app's name. | `errors`: list of `{file, path, message, line}` |
| `manifest_exists` | `<name>.yaml` already exists in the manifest folder. | none |
| `dir_not_empty` | `new`'s `--dir` is not empty. | none |
| `dir_not_folder` | `new`'s `--dir` exists and is not a folder. | none |
| `unknown_recipe` | `install` was given something that is not a recipe of this repository's `recipes/`: a path, a URL, a name with `/`, `testdata`, a link, or a name that is not there. | none |
| `recipe_invalid` | The recipe fails the loader's checks. | `errors`: each loader line |
| `recipe_unsupported` | This installation cannot run the recipe: tier 1 in the local profile, a platform the recipe does not list, a retired service major. | none |
| `param_invalid` | `install`: an unknown parameter, or a value that does not fit its type or pattern, or that would stand in a command with a space or shell syntax. | none |
| `param_required` | `install`: a required parameter (or `--group` for a recipe that needs one) is missing. | none |
| `manifest_differs` | `install`: the manifest folder's file differs from the recipe's rendering in a field the recipe owns; `--upgrade` writes the recipe's version. | none |
| `secrets_missing` | `install`, tier 1: a value you provide is not set; the message has one `secret set` line per name. Nothing was changed. | `missing`: the names |
| `secrets_not_provisioned` | `install`, tier 1: a secret has no Secret Manager entry yet; an administrator's Terraform step comes first. Nothing was changed. | `missing`: the names |
| `manifest_not_file` | `install`: the manifest folder's `<app>.yaml` is a symbolic link or not a regular file; install writes only a regular file of the folder. | none |
| `tier_refused` | `deploy --preview`: the app is not tier 0. Checked before `previews_off`. | none |
| `previews_off` | `deploy --preview`: the app does not set `previews: true`, or is a worker. | none |
| `preview_number_invalid` | `deploy --preview`, `preview delete`: the number is not a whole number from 1 to 999999 without a leading zero. | none |
| `preview_limit` | `deploy --preview`: the app's 5 slots are taken (live previews, or previews being removed), or this number is being removed. | `app`, `limit`, `live` (numbers), `deleting` (list of `{number, freeFrom}`) |
| `preview_total_limit` | `deploy --preview`: 10 previews are live in the installation. | `limit`, `live` |
| `previews_not_prepared` | `deploy --preview` (cloud profile) and `init` of an app with `previews: true`: the installation's preview grants are not applied yet, which its configuration says by having no `previews` group. Refused before anything is built or written, for container and static apps. | none |
| `preview_not_granted` | `deploy --preview`, cloud profile, a static app: the slot's folder grant does not exist yet. | none |
| `preview_not_found` | `preview delete`: the app has no preview of that number. | none |

## After the command started (exit code 1)

| `code` | Command | Meaning | `details` |
| --- | --- | --- | --- |
| `rollout_failed` | `deploy`, `publish --wait` | The Deployment did not run the new image in time, or (`publish --wait`) Flux did not apply the publish. | none |
| `not_served` | `deploy` (static) | The pod did not serve the new site in time. | none |
| `records_problem` | `log` | A deploy record shown has a problem (`problems` of the entry). | none |
| `publish_generate_failed` | `publish`, `deploy` | The generator refused. Nothing was uploaded. | `stage`, `uploaded` |
| `publish_refused` | `publish`, `deploy` | The publish checks refused it. Nothing was uploaded. | `stage`, `uploaded`, `refusals`, `plan` |
| `publish_upload_failed` | `publish`, `deploy` | The upload failed. `uploaded` says whether any of it went. Run `publish` again. | `stage`, `uploaded`, `refusals`, `plan` |
| `release_conflict` | `deploy` | Another deploy changed the release record first. | none |
| `preview_slot_taken` | `deploy --preview` | Another preview of the same app holds the slot: it claimed the slot first (two deploys at once), or, for an update, the slot's claim names another record. Nothing of this preview is published. When this preview had already written its record, the message says it is now a tombstone (reason `over-limit`): `preview list` shows it as `deleting`, its number is refused until the usual clean-up removes it, and a deploy with another number works at once. Otherwise deploy again. | none |
| `preview_deadline_passed` | `deploy --preview` | The new preview's slot claim grew older than the writer deadline (20 minutes, by the storage server's clock) before its record was written: the image push took too long, or the store's time or the claim's creation time could not be read. Its claim is released and no record is written. Rarely, the steps after the last check took longer than the 10-minute margin and the claim was removed: the record it wrote is then a tombstone, as for `preview_slot_taken`. Nothing of this preview is published. Run the deploy again. | none |
| `validation_failed` | `validate` | The manifests have errors. | `errors`: list of `{file, path, message, line}` |
| `doctor_problems` | `doctor` | At least one finding is a problem. | `problems`: the ids of the findings |
| `probe_failed` | `doctor --probe-storage` | At least one bucket failed the capability probe; writers refuse it until it passes. | `buckets`: the buckets that failed |
| `up_failed` | `up` | A step failed. | `step` (`{n, key, title}`), `lookAt` |
| `up_refused` | `up` | What exists is not this installation's; nothing was changed. | `lines` |
| `down_refused` | `down` | What exists is not this installation's; nothing was deleted. | `byHand`: the commands to run |
| `down_incomplete` | `down` | Some of it could not be removed. | `problems` |
| `error` | any | Anything else (a tool failed, a bucket cannot be read). `message` says what. | none |

## MCP server

`offmenu mcp` speaks protocol versions `2026-07-28` and `2025-11-25`. Its tools are `list_templates`, `new_app`, `validate_manifest`, `deploy`, `status` and `deploy_log`. A tool's result is the JSON document of the command of the same name. It can also refuse with these codes:

| `code` | Tool | Meaning |
| --- | --- | --- |
| `invalid_arguments` | any | An argument is unknown, of the wrong type, out of range, or `deploy` got both or neither of `dist` and `context`. `details.problems` lists them. |
| `path_refused` | `new_app`, `deploy`, `validate_manifest` | A path is outside the workspace, has `..`, goes through a link out of the workspace, or a link leads nowhere; a path is in a `.git` folder; `new_app`'s `dir` is inside the manifest folder or the templates folder; a build folder holds secret-looking files (the names the image screen refuses, a `kubeconfig`, `.git`), is or holds a credential folder of the home folder (`.ssh`, `.kube`, `.docker`, `.aws`, `.gnupg`, `.config`, `.local/state`) or the installation's state folder; the manifest folder holds a link or a special file. |
| `tier_refused` | `new_app`, `deploy` | Tier 1. `new_app`: the template makes a manifest that is not tier 0. `deploy`: the app's manifest is not tier 0, or any manifest's tier changed since the server started. |
| `access_change_refused` | `new_app`, `deploy` | Who may open an app would change. `new_app`: the template opens the app to more than its owner. `deploy`: a manifest's `access`, `identity` or `platform` differs from when the server started. |
| `review_required` | `new_app`, `deploy` | Anything else the manifest repository's merge gate holds for a person, including a change to a manifest the server's owner does not own; a change to an app's `owner` or `coOwner`; a manifest added or removed outside the server; a deploy of the portal (it reads platform data about every app). |
| `cloud_deploy_refused` | `deploy` | The configuration is the cloud profile. |
| `error` | any | Something the server did not expect. `message` says what. |
