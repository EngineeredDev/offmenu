# deploy-action: deploy an Offmenu app from GitHub Actions

**Status: not published and never run in GitHub.** The code is here and tested, but no release of the action exists. Until then, deploy a container app with `offmenu deploy`, and a static app with the workflow that `offmenu init` writes.

The action builds an app's image in the app's own repository, checks it, and asks the platform to release it. The repository signs in to Google Cloud with its GitHub identity, so it stores no key. Trust is tied to the repository's numeric ID, which survives a rename or a transfer.

`action.yml` lists the inputs. `deploy-action/examples/` holds two sample workflows. Replace `<OWNER>` in them with the owner of your copy of the action. The build of the published tree is `infra/scripts/deploy-action-build.ts`.
