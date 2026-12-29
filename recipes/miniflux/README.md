# miniflux: a feed reader

A recipe for Miniflux, a small, fast feed reader. Install it with `offmenu install miniflux`; each
person who may open it gets their own account, signed in from the platform's identity.

## What it is

A feed reader: a person adds the addresses of blogs and news sites (feeds), and Miniflux fetches new
articles and lists them to read. It has its own database, so it keeps feeds, articles and read marks.
It is for people who want one private place to follow sources, and for people who want to see how a
recipe with a database and header sign-in works. The platform proves who each visitor is, so there is
no sign-up and no password. Each person sees only their own feeds.

## Upstream

- Project: <https://miniflux.app/>, source <https://github.com/miniflux/v2>, by Frederic Guillot and
  contributors. Licence: Apache-2.0.
- Pages read on 2026-12-02, and what each confirms:
  - The configuration reference (<https://miniflux.app/docs/configuration.html>) and the manual page
    (<https://miniflux.app/miniflux.1.html>): `AUTH_PROXY_HEADER` names the header that carries the
    user name; it needs `TRUSTED_REVERSE_PROXY_NETWORKS`, "a comma-separated list of networks (CIDR
    notation) allowed to use the proxy authentication header"; `AUTH_PROXY_USER_CREATION=1` creates
    users from that header ("when disabled, users must already exist"); `DISABLE_LOCAL_AUTH` hides
    the password form and rejects password sign-in; `RUN_MIGRATIONS=1` runs the database migrations;
    `LISTEN_ADDR`, `DATABASE_URL`, `BASE_URL`, `POLLING_FREQUENCY`; the `-healthcheck` flag.
  - The Docker page (<https://miniflux.app/docs/docker.html>): the image listens on 8080, a
    `DATABASE_URL` is a PostgreSQL connection, `RUN_MIGRATIONS=1`, and a version tag such as `2.3.6`
    should be pinned.
  - The source of release 2.3.6, which the docs do not spell out
    (<https://github.com/miniflux/v2/blob/2.3.6/internal/ui/auth_proxy_middleware.go>, and
    `internal/config/parser.go` beside it): the header is read only for a request from an address in
    `TRUSTED_REVERSE_PROXY_NETWORKS` (other peers are logged and ignored); with `AUTH_PROXY_HEADER` set
    and that list empty, Miniflux refuses to start; the header is read on `GET /` only, and only when
    the request has no session yet; the new user is not an admin and has no password; the health page
    is `GET /healthcheck`; no option sends anything to the project (no telemetry, no update check).

## Image

- Repository `docker.io/miniflux/miniflux`, tag `2.3.6` (released 2026-11-29).
- Index digest `sha256:80e9be0525e4aa9f73af94eeead7aa95bbbde719539ca0622ff9c344c6c7e4bf`, the digest
  that tag had on 2026-12-02, read from the registry (the same value as
  `docker buildx imagetools inspect docker.io/miniflux/miniflux:2.3.6` prints).
- Platforms in the index: `linux/amd64`, `linux/arm64`, `linux/arm/v6`, `linux/arm/v7`,
  `linux/riscv64`, and five attestation entries (`unknown/unknown`) that install ignores. The recipe
  lists the first two.
- Size: about 14 MB compressed (three layers): Alpine, CA certificates, time zone files and one
  program, `/usr/bin/miniflux`.
- The image declares user 65534 (`nobody`). The cluster runs it as uid 10001 with a read-only root
  file system and no capabilities. Miniflux writes nothing to disk, so it needs none of them.
- The image screen is expected to flag nothing, so the recipe has no `allowPaths`.
- `smokeTest: false`: Miniflux does not start without its database, which is a sidecar of the
  deployed pod and not part of the smoke test.

## Sign-in

- **Header.** `AUTH_PROXY_HEADER: X-User`. Envoy sets `X-User` to the visitor's address from the
  verified token. The recipe reads no other header.
- **Trust.** `TRUSTED_REVERSE_PROXY_NETWORKS: '{{podRange}}'`, the cluster's pod range, where
  Envoy's pods run. Miniflux ignores the header from any other address. This is the second lock. The
  first is the network: the only pods that may open a connection to the app are Envoy's.
- **Accounts.** `AUTH_PROXY_USER_CREATION: '1'`. A first visit creates the account, named by the
  address in lower case. A second person gets a second, separate account. No account is an admin and
  none has a password, so nobody can manage another person's account.
- **Own login off.** `DISABLE_LOCAL_AUTH: '1'`. A password sign-in at `/login`, and basic
  authentication to the API, are refused (the log says "local auth is disabled"). Miniflux's
  own login page has no form then. No account has a password anyway.
- **A forged header.** Envoy removes a client's `X-User` and sets it again from the token. With no
  token, the request gets 401 from Envoy and never reaches Miniflux. With a token, Miniflux sees
  the token's user, whatever `X-User` the client sent.
- **Two people in one browser.** Miniflux reads the header only when a request has no Miniflux
  session. After the first visit it uses its own session cookie, kept in the database and valid for
  30 days. If a second person uses the same browser profile, their requests carry the first person's
  Miniflux cookie, and Miniflux shows the first person's account. Envoy still checks the second
  person's token and access, but Miniflux does not look at the header again. Use a separate browser
  profile for each person, or remove the site's cookies when switching. (This is Miniflux's behaviour,
  not the platform's.)
- **The session cookie** is `MinifluxSessionID`, host only (no `Domain`, so only the app's own host
  gets it), `Path=/`, `HttpOnly`, `SameSite=Lax`. On a laptop (plain http) it has no `Secure` flag.
  Miniflux adds `Secure` when the proxy says the visit was https, which is how every visit reaches
  it in a real installation (not observed here). It lasts 30 days.
- **The same browser, the identity changed.** Alice signs in, then the browser's platform sign-in
  becomes bob's, and the Miniflux cookie stays. Miniflux still answers as alice. It does not compare
  the cookie's user with the header (observed in the run below).
- **Removed access.** A person whose access is removed gets 401 or 403 from Envoy at once. Their
  Miniflux account and data stay in the database.
- **Logout.** Miniflux hides its logout button when header sign-in is on.

## Data

- Everything is in the Postgres sidecar of the pod: accounts, feeds, articles, read marks, API keys
  (stored as hashes), sessions. It is on the app's claim `data` (2 GiB).
- In a real installation a volume snapshot is taken every day, so up to 24 hours of changes can be
  lost in a disaster. On a laptop there is no snapshot.
- A pod restart (including `kubectl delete pod`) loses nothing, and signed-in people stay signed in.
  Nothing else is kept: `/tmp` is empty after a restart, and Miniflux uses it for nothing.
- Miniflux archives read articles after 60 days and unread ones after 180 days (starred ones stay),
  and forgets sessions after 30 days. These are its defaults. A person can export their feeds as OPML
  from Miniflux's Settings, as a copy of their own.

## Settings

| Setting | Meaning |
| --- | --- |
| `LISTEN_ADDR: '0.0.0.0:8080'` | The port and address Miniflux listens on (the platform needs 1024 or more). |
| `BASE_URL: '{{origin}}'` | The app's address, for the links it makes and its cookies. |
| `PGSSLMODE: disable` | The database driver asks for TLS by default; the sidecar listens on the loopback address and has none. |
| `RUN_MIGRATIONS: '1'` | Creates and updates the tables at every start. |
| `DATABASE_MAX_CONNS: '8'` | At most 8 database connections (the sidecar allows 20 in all). |
| `WORKER_POOL_SIZE: '4'`, `BATCH_SIZE: '20'` | Fewer parallel feed fetches than the defaults (16 and 100), for a pod with 256 MiB of memory. |
| `POLLING_FREQUENCY: '{{param.pollingMinutes}}'` | Minutes between looks for new articles. |
| `AUTH_PROXY_HEADER: X-User` | The header that names the user. |
| `AUTH_PROXY_USER_CREATION: '1'` | A first visit creates the account. |
| `TRUSTED_REVERSE_PROXY_NETWORKS: '{{podRange}}'` | The only addresses Miniflux believes the header from. |
| `DISABLE_LOCAL_AUTH: '1'` | The password login is off. |

`DATABASE_URL` is the platform's (`postgresql://app@127.0.0.1:5432/app`), not a setting of the recipe.

Parameter `pollingMinutes`: `15`, `30`, `60` (the default), `180` or `360`. Install it with
`--param pollingMinutes=15`. Shorter means fresher articles and more traffic to the feeds' sites.

## Tier and credentials

Tier 0. The app holds no credential of the platform. Miniflux can store a feed's user name and
password (for a private feed) and the keys of its integrations (Pocket, Telegram and others). It keeps
them in its database as plain values. Do not store a secret that matters in a tier 0 app: add only
public feeds, or feeds whose address is itself a throwaway link.

## Outbound calls

- Miniflux fetches each feed's address, and the feed's icon and the pages of articles a person has
  set to fetch in full, from the public internet. Tier 0 allows any public IPv4 address on any port;
  addresses in private ranges, the cluster's ranges and the metadata server are refused by the
  network rules. Miniflux also refuses them itself (`FETCHER_ALLOW_PRIVATE_NETWORKS` is off), so a
  feed on an internal address cannot be added. Feeds that are reachable only over IPv6 cannot be read.
- It calls the project, or anyone else, for nothing else: it has no telemetry and no update check.
- Integrations (a person turns one on in Settings, with the service's key) call that service.
- Remains: the feed sites see the cluster's outbound address, not the person's.

## Install

On a laptop, after `offmenu up`:

```sh
mise exec -- node cli/offmenu.ts install miniflux --name miniflux --user alice@example.com --user bob@example.com
```

By default only the owner may open the app. Each `--user <address>` replaces that default, so name
the owner too. Or use `--group <name>`, or `--everyone` (tier 0 allows it). Each person who may open
it gets an account on their first visit.

In a real installation: the same command with `--apps <checkout of the manifest repository>/apps`.
It writes the manifest for a pull request; after the merge, run it again to deploy.

## After install

## Upgrade and remove

A new upstream version is a new recipe version. Then
`mise exec -- node cli/offmenu.ts install miniflux --name miniflux --upgrade`. Miniflux migrates its
database forward at start, so an older image may refuse a newer database: to go back, restore the
volume from the snapshot taken before the upgrade (`platform/services/act.ts --restore`).
To remove the app, remove its manifest (a pull request in a real installation; `offmenu down` on a
laptop removes everything). Removing the manifest does not delete the data at once.

## Limits

- No admin: nobody can list, rename or delete accounts. To remove a person's data, remove the app's
  data volume (everyone's data) or ask the platform's operators.
- Two people in one browser profile share the first person's Miniflux session (Sign-in, above).
- One pod with its own Postgres: no replicas. The 2 GiB volume limits how many articles it keeps.
- Programs that read feeds through Miniflux's API, Fever or Google Reader interface (a phone app)
  cannot reach it, because they do not pass the platform's sign-in.

## Checked

2026-12-02 (the run ended 2026-12-03 UTC): `cli/test/local-recipe-miniflux.sh`
installed it on the quickstart (Apple silicon, `linux/arm64`) in one command, 19 s, and all 69 checks
passed. Alice (owner) landed on `/unread` with no sign-in page, and Miniflux's API said
`alice@example.com`, not an admin. Bob got a separate account (user ids 1 and 2); alice's was
unchanged. A category of alice's, her API key, her session and bob's account survived
`kubectl delete pod`, and the web container never restarted. A hand-set `X-User: admin` with no
token got 401; with bob's sign-in and a forged `X-User: alice@example.com` Miniflux still said bob.
A basic-auth request got 401 and the log says "local auth is disabled". The same-browser limit
behaved as described under Sign-in.
