# atlas: a test fixture

Atlas is a made-up review tool. This folder is a recipe that uses every part of the recipe format, for the tests. It is
not in the catalog, and `offmenu install atlas` does not find it. `recipes/recipes.test.ts` fills the template with the
values of `generator/testdata/atlas.yaml` and checks that the result is that file.

## What it is

A made-up tool, web and worker in one pod, beside Postgres, Redis and RabbitMQ.

## Upstream

None. The addresses in `recipe.yaml` are examples.

## Image

Not published: the digest is a placeholder. No smoke test.

- `app/config/ca-bundle.pem`: a public CA bundle; no key.
- `usr/local/lib/node_modules/npm/.npmrc`: npm's own configuration from the base image; no token.

## Sign-in

Header mode: the app reads `X-User-Id`, `X-User` and `X-User-Groups`, which Envoy sets from the verified token and
removes from a client's request.

## Data

Postgres on the claim `data`, and files in the app's bucket.

## Settings

Each `env` line is that of `generator/testdata/atlas.yaml`. The installation's values are tokens and parameters.

## Tier and credentials

Tier 1: it holds a storage key and, optionally, a GitHub app's key.

## Outbound calls

The app's bucket, and `api.github.com` when the GitHub app is set.

## Install

Not installable. A tier 1 recipe is for the cloud only.

## After install

A person sets the storage key and the GitHub app's key.

## Upgrade and remove

Not applicable.

## Limits

A test fixture only.

## Checked

By `recipes/recipes.test.ts` on every run.
