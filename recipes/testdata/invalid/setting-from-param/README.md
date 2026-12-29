# headers: the request headers an app receives

A recipe for `traefik/whoami`, a small web server that answers every request with the request it
received. It is the test fixture of `offmenu install`, and a quick way to see
what the platform sends an app.

## What it is

One page that lists every header of the request the app received, so a person can see what the
platform adds: `X-User` (the visitor's address), `X-Forwarded-Proto`, and nothing the visitor
could forge. It has no accounts and keeps nothing. It is for people who build apps on the platform
and want to check what their app will see.

## Upstream

- Project: <https://github.com/traefik/whoami>, by Traefik Labs. Licence: Apache-2.0.
- Page read on 2026-12-02: the project's README (<https://github.com/traefik/whoami>). It confirms
  that the server answers with the request's headers, that it has no login and no state, and that
  `WHOAMI_PORT_NUMBER` sets the port it listens on.

## Image

- Repository `docker.io/traefik/whoami`, tag `v1.12.0`.
- Index digest `sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44`, read with
  `docker buildx imagetools inspect docker.io/traefik/whoami:v1.12.0` on 2026-12-02.
- Platforms in the index: `linux/amd64`, `linux/arm64`, `linux/arm/v7`, and two attestation
  entries (`unknown/unknown`) that install ignores. The recipe lists the first two.
- Size: about 12 MB. One program (`/whoami`), CA certificates and time zone files.
- The image declares no user (root). It runs as uid 10001 with a read-only root file system and no
  capabilities in the cluster and in install's smoke test; it needs none of them.
- The image screen flags nothing, so the recipe has no `allowPaths`.

## Sign-in

The tool has no accounts (`signIn.mode: none`). Envoy's access rule is the only gate: by default
only the installer may open it. The page shows the `X-User` header Envoy set from the verified
token. A forged `X-User` from the visitor is removed by Envoy before the request reaches the app:
without a token the request gets 401, with a token the page still shows the token's user. A second
identity in the same browser is simply shown: the tool keeps no session.

## Data

None. Nothing is written; nothing is backed up; nothing is lost on a restart.

## Settings

- `WHOAMI_PORT_NUMBER: '8080'`: the port the server listens on (the platform needs 1024 or more).
- No parameters.

## Tier and credentials

Tier 0. The page shows request headers, so do not send it anything secret; the platform removes
the Twingate token before the request reaches the app.

## Outbound calls

None. The server makes no outbound call.

## Install

On a laptop, after `offmenu up`:

```sh
mise exec -- node cli/offmenu.ts install headers --name headers
```

In a real installation: the same command with `--apps <checkout of the manifest repository>/apps`.
It writes the manifest for a pull request; after the merge, run it again to deploy.

## After install

## Upgrade and remove

A new upstream version is a new recipe version. Then
`mise exec -- node cli/offmenu.ts install headers --name headers --upgrade`. To remove the app,
remove its manifest (a pull request in a real installation; `offmenu down` on a laptop removes
everything).

## Limits

It shows headers only: it is a check, not a tool to keep. Request bodies are echoed back too, so do
not post anything secret to it.

## Checked

2026-12-02, `Cli/test/local-install.sh` installed it on the quickstart in one
command; alice got 200 and a page with `X-User: alice@example.com`, bob got 403, no identity 401,
a forged `X-User` without a token 401 and with alice's token still alice.
