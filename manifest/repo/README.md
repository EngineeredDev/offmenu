# offmenu manifests

This repository lists every app on the offmenu platform: one file, `apps/<name>.yaml`, per app.
A pull request (PR) registers an app or changes its settings. Deploying a new version of an app
needs no PR.

## Register an app

1. Ask a code owner (see `.github/CODEOWNERS`) for write access to this repository, and to add
   your GitHub account to `github-users.json` (your numeric GitHub user id, from
   `gh api user --jq .id`, and your `@{{manifests.ownerEmailDomain}}` address). The checks use this list to see that
   you own the apps you change.
2. Make a branch in this repository. Pull requests from forks are refused.
3. Add `apps/<name>.yaml`. The file name must equal `name`. Start from this example:

   ```yaml
   name: my-tool
   description: One line that says what the app does.
   owner: you@{{manifests.ownerEmailDomain}}
   tier: 0
   source:
     githubRepositoryId: "123456789"   # gh api repos/OWNER/REPO --jq .id, in quotes
   type: static                         # or container, with port: <1024-65535>
   access:
     groups:
       - {{twingate.platformGroup}}
   ```

   Every field and what it allows is in `platform/manifest/schema.json` (each field has a `description`).
4. Check it on your machine (Node.js 22 or later, no install step):

   ```sh
   node platform/manifest/run-checks.ts --base origin/{{manifests.branch}} --head HEAD --author-id "$(gh api user --jq .id)"
   ```

5. Push and open a PR into `{{manifests.branch}}`. The workflow `manifest checks` comments on the PR with the
   result and keeps that one comment up to date.

A merge publishes: the workflow `manifest publish` generates every app's cluster objects from
`{{manifests.branch}}` and uploads them to the bucket the cluster reads, which applies them within a few
minutes. No person is involved. What a merge cannot do by itself:

- A new `static` app, or a new app with `database: sqlite`, needs its storage folder and grant,
  which a platform admin creates (Terraform). Until then the publish leaves that app out and says
  so in its summary ("held"); every other app is published. After the admin's change reaches
  `platform/granted.json` here, the next publish adds the app.
- Removing an app never happens by itself. The publish keeps the removed app running as it was
  ("kept") and prints the command a platform admin runs to remove it.
- An app that is live and changes to need storage it does not have yet (for example it gains
  `database: sqlite`) stops the whole publish until the admin creates it or the change is reverted.

A new version of an app is a deploy, not a merge (see the platform's `offmenu deploy`).

## Apps that hold a credential (tier 1)

If your app needs a token or password for another system, it is tier 1. Declare the secret's
**name** and the hosts it may call; never put a value in this repository:

```yaml
tier: 1
type: container          # tier 1 apps are container apps without sqlite (services are fine)
secrets:
  - GITHUB_TOKEN         # upper case, digits and _; up to 30 names
egress:
  hosts:
    - api.github.com     # exact names, port 443 only; up to 20
access:
  groups:
    - my-team            # tier 1 cannot use everyone: true
```

What happens:

- A tier 1 PR always waits for a code owner, and so does every later change to it.
- After the merge, a platform admin creates each secret (Terraform) and the app is held until
  then. You (or a platform admin for you) then set each value from a pipe, so it is never typed
  into a terminal or saved in a file here:
  `pbpaste | offmenu secret set my-tool GITHUB_TOKEN`. Only your app's identity can read it.
- Your app reads the value from the file `/var/run/offmenu/secrets/GITHUB_TOKEN` (also named by
  `OFFMENU_SECRETS_DIR`). It is read when the app starts; after a new value, the app must restart.
- Your app can reach only the listed hosts, on 443, through a proxy named in `HTTPS_PROXY` (most
  HTTP clients use it by themselves; Node needs `NODE_USE_ENV_PROXY=1`, which is set). Anything
  else is refused: another host, an IP address, another port, plain HTTP. Every connection, allowed
  or refused, is logged with your app's name. To add a host, change `egress.hosts` in a PR.

## Postgres, Redis, RabbitMQ (services)

Your app can have its own Postgres, Redis or RabbitMQ, running beside it in its own pod. Name each
one with its **major version only**:

```yaml
type: container
services:
  postgres: 18           # 17 or 18
  redis: 8               # 7 or 8
  rabbitmq: 4            # 4
```

What you get, with nothing else to set up (no grant, no admin step: the merge is enough):

- The connection settings in your app's environment: `DATABASE_URL=postgresql://app@127.0.0.1:5432/app`,
  `REDIS_URL=redis://127.0.0.1:6379/0`, `AMQP_URL=amqp://guest:guest@127.0.0.1:5672`. Read them
  from the environment; do not write them into your code. There is no password: each service
  listens only inside your app's pod, so only your app can reach it.
- Your app starts only after its services answer, and at every stop (a deploy, a sleep) your app
  stops first and the services after it, cleanly.
- The data lives on your app's own 2 GiB volume, and a snapshot of it is taken every day at about
  03:17 UTC (the last 7 are kept). A platform admin can put your data back from any of them.
- One copy of your app runs at a time (no rolling update: during a deploy the app is down for the
  time it takes to stop and start, usually under a minute).
- The minor version is the platform's: when it moves to a newer `18.x`, your app restarts once at
  the next publish. A major version the platform retires keeps running, but no app can newly choose
  it, and the daily report lists the apps still on it.
- Not possible: other services or images, extensions that are not in the image, more than one
  copy, `database: sqlite` beside services, a static app with services.

**Moving Postgres up one major** (for example 17 to 18): change `postgres: 17` to `postgres: 18`
in a PR. It always waits for a code owner, because a platform admin must run the upgrade right
after the merge: until then your app does not start (it never starts on an empty database). The
admin stops the app, snapshots its volume, copies the data into the new major with Postgres's own
dump and load, and starts it again; the old major's data stays on the volume. Check your app,
then tell the admin to keep it (the old data is deleted) or to go back: revert the PR, and the
admin puts the volume back from the snapshot taken before the upgrade (anything written on the new
major is lost). One major at a time; never down by more than one. Redis and RabbitMQ only move up
(a newer server reads the older data; an older one cannot).

## Command, more processes, a release step, plain environment

For container apps:

```yaml
command:                 # the app container's command (default: the image's own)
  - ./bin/start.sh
  - web
processes:               # up to 3 more containers of the same image in the same pod
  worker:
    command:
      - ./bin/start.sh
      - worker
    resources: medium    # small (default) or medium
release:                 # run at every start of the pod, after its services answer, before the app
  command:
    - ./bin/migrate.sh
env:                     # plain values only; quote numbers and booleans, '' is empty
  NODE_ENV: production
  PORT: '4001'
```

- Processes share the pod's services, environment and secrets; they have no port or route. An app
  with processes gets a larger namespace quota and replaces its pod at a deploy instead of
  surging. A process cannot be named `web` (or `worker` for a worker app), `release`, or like a
  platform container.
- The release step must be safe to run again: it runs at every start, a wake from sleep included.
  If it fails, the app does not start until it succeeds.
- `env` refuses anything that looks like a secret (a name with `SECRET`, `PASSWORD`, `TOKEN`,
  `PRIVATE`, `CREDENTIAL`, `API_KEY`, `ACCESS_KEY` or ending in `_KEY`; a PEM block; a URL with a
  password; a long token) and the names the platform sets. Secrets are tier 1 `secrets`; with
  `secretsEnv: true` (tier 1) each is also a variable of the same name (your image needs `/bin/sh`).
- `bucket: true` (tier 1): a private bucket of your own with an HMAC key's service account, for
  S3-compatible clients; a platform admin creates the key and stores it as two of your secrets.

## Idle apps

The workflow `reaper report` runs every day (and by hand from the Actions tab). It reads, never
writes: for each app in `apps/` it shows the last visit and deploy, how long the app has been idle
and what the idle rule would do (warn at 60 days, sleep at 75). Its result is in the run's
summary. It is red only when a safeguard stops it for a reason other than the expected short
history of the visit log (until {{reaper.realActionsFromDay}}). An app that sleeps keeps its data, URL and access:
the first visit by someone allowed to open it shows a "waking up" page, and the app is back
within a minute. A platform admin puts apps to sleep; this repository never does.

Before a sleep, the owner gets a warning record (day 60) that the portal can show. Six months
after it fell asleep an app is archived: it stops holding a disk, its URL shows an "Archived" page
to the people allowed to open it, and its name stays yours. A platform admin can restore it with
its data. A year after the archive, and at least 30 days after a final notice, its data is deleted.

**Workers** are never visited, so they are renewed instead: set `renewedOn` in the worker's
manifest to today's date (`renewedOn: 2027-02-01`) in a pull request, at least every 90 days. A
deploy also counts. A worker whose renewal runs out is flagged, and archived six months later.

{{?previews}}
## Previews of pull requests

A static app with `previews: true` and a GitHub repository of its own gets a preview for each pull request from a
branch of that repository: a copy at `https://<name>-pr-<n>.{{domain}}` with the app's access. The app repository's
trusted preview workflow (written by `offmenu init`) leaves a request in the platform's bucket. The workflow
`manifest publish` turns the requests into previews every {{previews.stepMinutes}} minutes (and when you run it by
hand from the Actions tab): its job `previews` makes, updates and removes previews, then its job `publish` publishes.
A failed `previews` job never stops the publish. A preview goes when its pull request closes, at the next run, or 14
days after its last push.

**`{{manifests.branch}}` must be this repository's default branch.** GitHub runs scheduled workflows only on the
default branch, and the platform admits a token only from `{{manifests.branch}}`. If they differ, no scheduled run
gets a token, and the job `previews` stops with one line.

{{/previews}}
## What merges by itself, and what waits

| Result | When | What happens |
| --- | --- | --- |
| `auto` | Tier 0, only `apps/<name>.yaml` files change, every check passes, no group that no other app uses yet, not the portal, no app removed, and you are the owner or co-owner of every app you change. | The workflow merges the PR (squash) at the commit it checked. |
| `human` | Everything is valid, but a person must look (the comment lists why). | The workflow waits. It merges after a code owner approves the PR's latest commit. A new commit needs a new approval. |
| `fail` | Something is wrong (the comment says what to fix). | The workflow fails. Push a fix; the checks run again. |

Changes that always need a code owner: anything outside `apps/` (the platform code in `platform/`: the checks, the publisher and the report; the workflows,
`CODEOWNERS`, `known-groups.json`, `github-users.json`), the portal's manifest
`apps/portal.yaml`, removing an app, a group that no app on `{{manifests.branch}}` uses yet, an app you do not own,
and any tier other than 0.

If you are the only code owner of a file, GitHub does not let you approve your own PR, so you
merge it by hand after you review it. A PR that changes `.github/workflows/` is always merged by
hand: GitHub does not let the workflow's token change workflow files.

## Checks

| Check | It proves | It cannot prove |
| --- | --- | --- |
| `merge` | The PR merges cleanly into the current `{{manifests.branch}}`. All other checks run on that merged result. | |
| `paths` | Only regular `apps/<name>.yaml` files change. Any other path makes the PR need a code owner. | |
| `schema` | Every manifest on the merged result is valid: closed schema, strict YAML (one document, no anchors, no ambiguous values), one app per file, file name equals `name`. | That the description is honest. |
| `unique` | No two apps share a name or a host name (`<name>.{{domain}}`), and every `uses` target exists and is a web app. | |
| `services` | A service's major is in the platform's catalog (the `schema` check refuses any other); a retired major is never newly chosen; a Postgres major moves one step at a time and needs a code owner; Redis and RabbitMQ never go to an older major; removing a service needs a code owner (its data stays on the volume). | That your app works with the new major. |
| `tier` | Tier 0 only merges by itself; any change to a tier 1 app, or leaving tier 1, needs a code owner. `access.everyone: true` only at tier 0. `secrets` and `egress` only at tier 1; `llm` and `mcp` are refused (reserved). | What data the app really holds, or that the listed hosts are the right ones. |
| `owner` | The PR's author (the GitHub account that opened it) is, through `github-users.json`, the owner or co-owner of each app the PR changes, before and after the change. `owner` and `coOwner` are `@{{manifests.ownerEmailDomain}}` addresses. | That the person still works here, that `github-users.json` is right, that every commit in the PR was written by its author, or that a co-owner agreed. |
| `groups` | Warns when a group is not in `known-groups.json`. A group no app on `{{manifests.branch}}` uses yet needs a code owner, who also grants it on `*.{{domain}}`. | That the group exists in Twingate. |
| `repository` | A GitHub repository registered for a second app needs a code owner. | That you own the repository: its id cannot be looked up from here. |
| `portal` | `apps/portal.yaml` is never merged without a code owner, and neither is any change to a `platform:` block (declared read access to platform data; the schema allows it only for the portal). | |
| `identity` | Newly passing the visitor's Twingate group names to an app (`identity: { groups: true }`, header `X-User-Groups`) needs a code owner; the visitor's Twingate user ID alone (`identity: { id: true }`, `X-User-Id`) merges by itself. | That the app needs the groups, or what it does with them. |
| `serviceAccounts` | Admitting a Twingate service account to an app (`access.serviceAccounts`, a CI job on a headless Twingate Client), or swapping one for another, needs a code owner; removing one merges by itself. The code owner also gives the account its grant on `*.{{domain}}` (`infra/scripts/twingate/service-account.ts` in the platform repository). | Who holds the account's key (a CI secret outside the platform). |
| `removal` | Removing an app is never merged without a code owner. | |

## Limits

The workflow enforces these rules, not GitHub: anyone with write access can merge a pull request by hand or push to
`{{manifests.branch}}`, and `CODEOWNERS` only requests reviews. A branch rule on `{{manifests.branch}}` narrows that:

- **Require a pull request, with no required approvals.** This stops direct pushes. Someone with write access can still merge
  a pull request by hand before the checks end.
- **Also require a code owner's review.** This stops that too, but `CODEOWNERS` covers every file, so then no change merges by
  itself: a code owner approves each one.

Neither rule has been tested with the merge gate yet. Try it with one pull request first.

A merge publishes, so whatever reaches `{{manifests.branch}}` reaches the cluster, within the bounds the cluster's admission
policy enforces. Write access to an unprotected repository is deploy access to every app's settings.

The files in `platform/` and `.github/` are exported from the offmenu platform repository. Change
them there and export them again; a PR that changes them here needs a code owner and is
overwritten by the next export.
