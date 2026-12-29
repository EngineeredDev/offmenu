# Offmenu

Host small internal apps that are never on the public internet.

You write a short manifest that says what the app is and who may open it. Offmenu deploys it, puts it behind your private network, checks every visitor, and tells the app who they are in an `X-User` header. The app needs no login code.

> **Status: early.** Offmenu works, but it has run in only one installation so far. Expect rough edges and breaking changes.

## Try it on a laptop

You need Docker, git and [mise](https://mise.jdx.dev). Ports 80 and 5001 must be free.

```sh
git clone https://github.com/EngineeredDev/offmenu.git
cd offmenu
mise trust && mise install
mise exec -- node cli/offmenu.ts up
```

This starts the whole platform in a local Kubernetes cluster, then prints the address of its portal. The laptop version uses a stand-in for sign-in: you pick who you are on a web page. The [quickstart](docs/quickstart.md) goes on to deploy two apps and shows one visitor let in and another refused. `mise exec -- node cli/offmenu.ts down` removes everything.

## What an app looks like

```yaml
name: notes
description: A small notes API.
owner: alice@example.com
tier: 0
source:
  laptop: true
type: container
port: 8080
access:
  groups:
    - team-a
database: sqlite
```

- **Static sites or containers.** `offmenu new` starts one from a template. `offmenu install` adds a ready-made tool, such as Grafana or Miniflux.
- **Data.** SQLite with backups, or Postgres, Redis and RabbitMQ beside the app.
- **Idle apps sleep** and wake on the next visit.
- **AI agents can build and deploy apps** through an MCP server that refuses anything a person should approve. See [AGENTS.md](AGENTS.md).

## How it works

1. **A visit.** The identity gateway proves who the visitor is and signs a token. Envoy checks the token and the app's access rule, removes any identity header the browser sent, and sets its own. Only Envoy can reach the app.
2. **A deploy.** A manifest is checked, turned into Kubernetes objects, and written to a storage bucket. Flux applies them from there. An admission policy in the cluster checks every object a second time.

In the cloud, Offmenu runs on a private GKE cluster and uses [Twingate](https://www.twingate.com) for private access and identity. Identity, storage, secrets and the image registry each sit behind an interface in `providers/`, so support for another product can be added there. Twingate is the only cloud identity provider today.

## Security limits

- The laptop version is for trying Offmenu. It is not a security boundary.
- An app's owner can run any code in their app. The platform limits what that code can reach, not what it does with the data its visitors give it.
- Tier 0 apps can reach the public internet. Tier 1 apps can connect only to the hosts in their manifest, through a proxy. DNS lookups do not go through that proxy, so an app that wants to can still send data out in them. The merge gate holds every change to them for a code owner. A person with write access to the manifest repository can go around the gate, unless you protect its branch (`manifest/repo/README.md`, "Limits").
- Cluster administrators can read everything in the cluster.

Please report a vulnerability privately, through the repository's Security tab, and not in a public issue.

## Configuration

One file describes an installation. A command uses `--config <file>`, then `$OFFMENU_CONFIG`, then `generator/platform.json`. Three do it differently: `up` and `down` use `examples/config/local.json` when you name no file, the tenant tools in `infra/scripts/twingate/` ignore `$OFFMENU_CONFIG`, and the deploy action uses the file built into it. `generator/platform.json` is an example (`"example": true`). Every `offmenu` command and platform script that reaches a cloud or a real cluster refuses it, so write your own file, without that line, before you use the cloud profile. `examples/config/` has more examples, and `config/load.ts` checks every key.

## Development

```sh
mise install
mise exec -- npm ci --ignore-scripts
mise exec -- npm run check      # types, lint, format, tests
```

| Folder | What it holds |
| --- | --- |
| `cli/` | the `offmenu` command and the MCP server |
| `manifest/`, `generator/` | the manifest's schema and checks; manifests to Kubernetes objects |
| `platform/` | what runs in the cluster; a file with a `.tmpl` beside it is made by `node platform/render.ts --write` |
| `providers/` | identity, storage, secrets and registry providers |
| `portal/`, `reaper/` | the app list; the clean-up of idle apps |
| `recipes/`, `templates/` | ready-made tools; starter apps |
| `infra/` | Terraform for Google Cloud, and the publishing scripts |

[docs/error-codes.md](docs/error-codes.md) lists the exit and error codes for scripts.

## License

[Apache License 2.0](LICENSE). Copyright 2026 EngineeredDev. See [NOTICE](NOTICE).
