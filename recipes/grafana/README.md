# grafana: dashboards for the team

A recipe for Grafana OSS, the dashboard and chart tool. Visitors are signed in from the platform's
identity header, each under their own address, and everything Grafana stores is in the app's own
Postgres.

## What it is

Grafana is a web tool to build dashboards and look at data from other systems. This recipe runs the
open source edition for a team on the platform: the owner is the administrator, and everyone else
the manifest lets in gets an account on their first visit (role Viewer, or Editor by a parameter).
There is no login page and no password to keep. It is for a team that wants one shared Grafana
behind the platform's access rule.

## Upstream

- Project: <https://github.com/grafana/grafana>, by Grafana Labs. Licence: AGPL-3.0-only. The recipe
  runs the unmodified image. The AGPL asks that the source of a modified version be offered to its
  users; nothing here modifies it.
- Pages read on 2026-12-02, and what each confirms:
  - <https://grafana.com/docs/grafana/latest/setup-grafana/configure-security/configure-authentication/auth-proxy/>:
    `[auth.proxy]` has `enabled`, `header_name`, `header_property` (`username` or `email`),
    `auto_sign_up` (default `true`) and `whitelist` (the addresses allowed to send the header; CIDR
    ranges are accepted).
  - <https://grafana.com/docs/grafana/latest/setup-grafana/configure-security/configure-authentication/grafana/>:
    `[auth] disable_login_form = true` hides the login form and `[auth.basic] enabled = false` turns
    basic auth off.
  - <https://grafana.com/docs/grafana/latest/setup-grafana/configure-grafana/>: every setting is
    `GF_<SECTION>_<KEY>` in the environment; the defaults of `[paths]`, `[server]` (port 3000),
    `[database]` (`postgres`, `host`, `name`, `user`, `ssl_mode`), `[users]`, `[security]`,
    `[analytics]`, `[news]` and `[plugins]`; the calls Grafana makes by itself (usage reports,
    update checks, Gravatar, plugin downloads, snapshot publishing).
  - <https://grafana.com/docs/grafana/latest/setup-grafana/configure-docker/>: the image's paths
    (`GF_PATHS_*`), and that its settings are given as environment variables.
  - <https://grafana.com/docs/grafana/latest/developers/http_api/other/>: `GET /api/health` answers
    with the version and `"database": "ok"`.
- Grafana supports PostgreSQL 12 and later
  (<https://grafana.com/docs/grafana/latest/setup-grafana/installation/>). The recipe asks the
  platform for Postgres 17.
- Read in the pinned image on 2026-12-02: `/run.sh` (it makes `$GF_PATHS_PLUGINS` with `mkdir` and
  no `-p`, so the recipe puts that folder directly in `/tmp`) and
  `/usr/share/grafana/conf/defaults.ini` (the defaults above, and `[plugins] preinstall_disabled`).

## Image

- Repository `docker.io/grafana/grafana`, tag `13.3.2` (released 2026-11-24).
- Index digest `sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101`, read with
  `docker buildx imagetools inspect docker.io/grafana/grafana:13.3.2` on 2026-12-02.
- Platforms in the index: `linux/amd64`, `linux/arm64`, `linux/arm/v7`. The recipe lists the first
  two.
- Size, as Docker reports it after the pull: `linux/arm64` 1,374,543,135 bytes (1,311 MiB),
  `linux/amd64` 1,470,008,627 bytes (1,402 MiB). Both are above the default limit of 1,024 MiB, so
  the recipe sets `sizeLimitMiB: 1536`. That leaves about 134 MiB for the next release.
- The image declares user 472. In the cluster it runs as uid 10001 with a read-only root file system
  and no capabilities. Its folders are open to any user and every path it writes is set to `/tmp`.
- The image screen flags nothing, so the recipe has no `allowPaths`.
- `smokeTest` is `false`: Grafana cannot start without its Postgres, which exists only in the pod.
  The rollout's readiness check shows that it listens.

## Sign-in

- Grafana reads `X-User`, which Envoy sets from the verified token and removes from every request a
  client sends (`GF_AUTH_PROXY_HEADER_NAME`). Grafana's own default header name, `X-WEBAUTH-USER`,
  is not one that Envoy cleans, so the name is always set. `GF_AUTH_PROXY_HEADER_PROPERTY` is
  `email`: the visitor's address is the account's login and email.
- A first visit creates the account (`GF_AUTH_PROXY_AUTO_SIGN_UP`). Its role is the `role`
  parameter: Viewer by default, or Editor. The owner's account exists from the first start as
  Grafana's administrator (`GF_SECURITY_ADMIN_USER` and `GF_SECURITY_ADMIN_EMAIL` are the owner's
  address), and the first header with that address is signed in as it. An owner who is not in the
  manifest's `access` cannot open the app, so list yourself with `--user` or `--group`.
- Grafana trusts the header only from the cluster's pod range, which holds Envoy's pods
  (`GF_AUTH_PROXY_WHITELIST` is the platform's `podRange`). This is a second lock: the network policy
  already lets only Envoy's pods reach Grafana. A request from the pod's own address with a forged
  `X-User` gets 401, and Grafana's log says `auth-proxy.invalid-ip`.
- Grafana's own login is off: no login form (`GF_AUTH_DISABLE_LOGIN_FORM`), no basic auth
  (`GF_AUTH_BASIC_ENABLED`), no sign-up (`GF_USERS_ALLOW_SIGN_UP`). The administrator's default
  password (`admin`) exists in the database but no route accepts it: `POST /login` answers 400
  (`auth.client.notConfigured`) and basic auth answers 401. These settings are the recipe's
  `signIn.settings`; an installer cannot change them.
- A forged header: without a token Envoy answers 401. With a member's token Grafana still sees the
  token's address, because Envoy removes the forged `X-User`. Grafana's default header
  `X-WEBAUTH-USER` and `X_User` mean nothing to it in this setup.
- A second identity in the same browser: Grafana makes no session of its own (the login token
  setting stays off), so it reads the header again on every request. The next request after a change
  of identity is served as the new identity, and no Grafana cookie remains for the old one. A person
  whose access is removed gets 403 from Envoy at once. Only a WebSocket that is already open
  (Grafana Live, used by streaming panels) stays open until it reconnects.

## Data

- Everything Grafana stores (accounts, dashboards, folders, data sources, alert rules, preferences)
  is in the Postgres sidecar of the pod: database `app`, user `app`, no password, on the loopback
  only (`services: { postgres: 17 }`). It is on the app's 2 GiB volume, so it survives a pod restart.
- Backup: in the cloud, a volume snapshot every day (up to 24 hours of changes can be lost). On a
  laptop, none.
- Lost on restart: only `/tmp` (Grafana's cache folders for exported files and search, and the
  plugins folder, which stays empty).

## Settings

Every `env` line of `manifest.yaml`:

- `GF_PATHS_DATA: /tmp/grafana`, `GF_PATHS_PLUGINS: /tmp/plugins`: the only writable place is `/tmp`.
- `GF_LOG_MODE: console`: logs go to the pod's log, not to a file.
- `GF_SERVER_ROOT_URL: '{{origin}}/'`: the address people use, for the links Grafana makes.
- `GF_DATABASE_TYPE: postgres`, `GF_DATABASE_HOST: '127.0.0.1:5432'`, `GF_DATABASE_NAME: app`,
  `GF_DATABASE_USER: app`, `GF_DATABASE_SSL_MODE: disable`: the Postgres sidecar.
- `GF_AUTH_PROXY_ENABLED: 'true'`, `GF_AUTH_PROXY_HEADER_NAME: X-User`,
  `GF_AUTH_PROXY_HEADER_PROPERTY: email`, `GF_AUTH_PROXY_AUTO_SIGN_UP: 'true'`,
  `GF_AUTH_PROXY_WHITELIST: '{{podRange}}'`: the header sign-in (see "Sign-in").
- `GF_AUTH_DISABLE_LOGIN_FORM: 'true'`, `GF_AUTH_BASIC_ENABLED: 'false'`,
  `GF_USERS_ALLOW_SIGN_UP: 'false'`: Grafana's own login is off.
- `GF_AUTH_DISABLE_SIGNOUT_MENU: 'true'`: hides the sign-out link, which would do nothing here.
- `GF_USERS_AUTO_ASSIGN_ORG_ROLE: '{{param.role}}'`: the role of a new account.
- `GF_SECURITY_ADMIN_USER: '{{owner}}'`, `GF_SECURITY_ADMIN_EMAIL: '{{owner}}'`: the owner is the
  administrator.
- `GF_ANALYTICS_REPORTING_ENABLED`, `GF_ANALYTICS_CHECK_FOR_UPDATES`,
  `GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES` and `GF_NEWS_NEWS_FEED_ENABLED` are `'false'`: no usage
  report, no update check, no news feed.
- `GF_PLUGINS_PLUGIN_ADMIN_ENABLED: 'false'`, `GF_PLUGINS_PREINSTALL_DISABLED: 'true'`: no plugin is
  installed at run time, so no code outside the pinned image runs.
- `GF_SECURITY_DISABLE_GRAVATAR: 'true'`, `GF_SNAPSHOTS_EXTERNAL_ENABLED: 'false'`: no profile
  pictures from Gravatar, no snapshot publishing to Grafana's server.
- `GF_PUBLIC_DASHBOARDS_ENABLED: 'false'`: no public dashboard links.
- Parameter `role` (`Viewer` or `Editor`, default `Viewer`): the role a visitor gets on the first
  visit. The owner can change a person's role afterwards in Grafana.

## Tier and credentials

Tier 0: no secret. The platform has no secret store at this tier, so do not give Grafana a data
source that needs a password or token that matters. Grafana encrypts what it stores with a default
key that is in the image, which is not a secret, and every person the manifest lets in can reach
the app. Use data sources that need no credential, or a read-only one made for this.

## Outbound calls

A tier 0 app may reach public HTTPS (in the cloud, the platform's DNS forwarder logs each name per
app). With these settings Grafana calls nothing by itself: no usage report to `stats.grafana.org`,
no update check to GitHub or `grafana.com`, no news feed, no plugin download, no Gravatar, no
snapshot publishing. What remains is what a person sets up: a data source or an alert contact point
that points at another host.

## Install

On a laptop, after `offmenu up`:

```sh
mise exec -- node cli/offmenu.ts install grafana --name grafana --user alice@example.com --user bob@example.com
```

`--user` and `--group` say who may open it. `--user` replaces the default of the owner alone, so
name the owner too. Add `--param role=Editor` to make new accounts editors. The first run pulls a
1.3 GiB image and takes a few minutes, and Grafana needs a minute more to start its database.

In a real installation: the same command with `--apps <checkout of the manifest repository>/apps`.
It writes the manifest for a pull request; after the merge, run it again to deploy.

## After install

## Upgrade and remove

A new upstream version is a new recipe version. Then
`mise exec -- node cli/offmenu.ts install grafana --name grafana --upgrade`. Grafana migrates its
database forward when it starts, so an older image may refuse a database that a newer one has
changed. To go back, restore the volume from the snapshot taken before the upgrade
(`platform/services/act.ts --restore`). A move to a newer Postgres major is the owner's pull request
(`services: { postgres: 18 }`); the platform dumps and loads the data and keeps the old copy until
the owner confirms. To remove the app, remove its manifest (a pull request in a real installation;
`offmenu down` on a laptop removes everything).

## Limits

- One replica. A restart takes about a minute: Grafana waits for Postgres, then migrates.
- API keys and service accounts exist as in any Grafana, but a request needs the platform's token as
  well, so a script outside the platform cannot call Grafana's API.
- No plugins beyond those in the image, no email (no mail server is set), and no alert notification
  to a host that a tier 0 app cannot reach.
- Roles come from the `role` parameter and from what the owner changes later. The platform's groups
  do not map to Grafana teams or roles.
- A person who loses access keeps their Grafana account and dashboards; only their access is gone.

## Checked

2026-12-02: `cli/test/local-recipe-grafana.sh` ran on a fresh `offmenu up` with
the image not cached (61 checks passed, `linux/arm64` node) and covered the following.

- One command, `offmenu install grafana --name grafana --user alice@example.com --user
  bob@example.com`, pulled the image by digest and rolled out in 36 s (the whole command took 89 s).
- Alice, the owner, got `/api/user` with her own address as login and email, as Grafana's
  administrator, with no redirect to a login page and no Grafana cookie. `/login` sent her to the
  home page.
- Bob got a separate account (id 2, alice's is 1), role Viewer, and was not an administrator. Alice's
  account did not change. Alice saw exactly two accounts.
- A folder and a dashboard that alice made were still there, with the same accounts and the same
  ids, after `kubectl delete pod`. The accounts are rows of the Postgres sidecar's database.
- `X-User: admin` or `X-User: alice@example.com` with no token got 401 from the gateway. With bob's
  token and `X-User: alice@example.com` (or `X-User: admin`, `X-WEBAUTH-USER` and `X_User`) Grafana
  still said bob, who is not an administrator.
- `POST /login` with the default password got 400. Basic auth with it, inside the pod and straight to
  Grafana, got 401, and so did a request with no header. A forged `X-User` from the pod's own address
  got 401 and the log line `auth-proxy.invalid-ip`. Sign-up answered "User signup is disabled".
- One cookie file used first as alice and then as bob: Grafana said alice, then bob, and the file
  held no Grafana cookie.
- `down` left no cluster, container, state folder, image tag or volume of the installation.

Not checked here: a real installation (the cloud profile), and `linux/amd64` (the image was pulled
and measured, not run).
