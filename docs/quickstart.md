# Try offmenu on your laptop

offmenu hosts small internal apps. No app is ever public. The network layer checks who each visitor is and whether the app's manifest (a short file that names the app and who may open it) lets that person in. The app then gets the visitor's identity in a header, `X-User`, so it needs no login code of its own. This page runs the whole thing on your laptop, in a few minutes, and then removes it again.

On a laptop there is no company network to prove who you are. A small stand-in program takes its place: you choose who you are on a web page. It shows how access works. It is not real authentication (see "What this does not do" at the end).

## What you need

| You need | Check it with | Notes |
| --- | --- | --- |
| Docker, running | `docker version --format '{{.Server.Version}}'` | On Linux, version 28 or later. |
| mise | `mise --version` | It installs the right versions of Node, kubectl, helm and kind for this repository. Get it from <https://mise.jdx.dev>. |
| git | `git --version` | |

Docker must be able to download images the first time. Ports 80 and 5001 on your laptop must be free. If they are not, see "If something goes wrong".

## Run it

Get the code.

```sh
git clone https://github.com/EngineeredDev/offmenu.git
cd offmenu
```

**Every command on this page runs in the `offmenu` folder** (the one you just made with `cd offmenu`). Run the blocks in order.

<!-- run: install -->
```sh
mise trust
mise install
```

<!-- run: up -->
```sh
mise exec -- node cli/offmenu.ts up
```

`up` creates a small Kubernetes cluster inside Docker, installs the platform and starts the portal. On the machine this was tested on (images already downloaded), it took 86 to 121 seconds. The first time it takes longer, because Docker downloads the images. It prints one line for each of its steps, with the time each took, and ends like this:

```text
11  portal: deployed by offmenu deploy portal; http://portal.offmenu.localhost/  14.3 s
up: done in 97.2 s
  identity page: http://offmenu.localhost/.offmenu/identity  (choose a user and groups)
  portal:        http://portal.offmenu.localhost/
  ...
```

`up` is safe to run again: a second run changes nothing.

<!-- run: export -->
```sh
export OFFMENU_CONFIG=~/.local/state/offmenu-local/config.json
```

This tells the next commands which installation to talk to. Set it again in every new terminal.

<!-- run: deploy -->
```sh
mise exec -- node cli/offmenu.ts deploy site --dist examples/quickstart/site
mise exec -- node cli/offmenu.ts deploy notes --context platform/sqlite/test/notes
```

These deploy two sample apps. `site` is a static web page that anyone with an identity may open. `notes` is a small API with a SQLite database, and only people in the group `team-a` may open it. Each command prints what it does and ends with the app's address, `url: http://site.offmenu.localhost/` or `url: http://notes.offmenu.localhost/`. The `notes` deploy builds a Docker image. Its build log is held back and shown only if the build fails (add `--verbose` to the command to see it). It took 16 to 20 seconds in our runs. The `site` deploy took 26 to 31 seconds, because the pod checks for new uploads every 30 seconds.

## What you will see

1. **The identity page.** Open <http://offmenu.localhost/.offmenu/identity> in your browser. It says no identity is chosen, so every app answers 401 ("I do not know who you are"; a browser shows the words `Jwt is missing`). Type `alice@example.com` as the user and `team-a` as the groups, then press "Use this identity". Now you are alice, a member of `team-a`.
2. **The portal.** Open <http://portal.offmenu.localhost/>. It lists the apps you may open: `portal`, `site` and `notes`. Click `site` to see the static page. The portal's "Catalog" page, <http://portal.offmenu.localhost/catalog>, lists the recipes (well-known tools you can install as apps) with the command that installs each one. On a laptop it shows no link to a manifest repository, because a laptop has none.
3. **An allowed visit.** Open <http://notes.offmenu.localhost/rows>. You are in `team-a`, so it answers 200 with `[]`, an empty list. (The `notes` app has no page at `/`. It answers 404 there.) Open <http://notes.offmenu.localhost/whoami> to see the identity the app received: `{"user":"alice@example.com"}`.
4. **A refused visit.** Go back to the identity page and become `bob@example.com` with group `team-b`. Open <http://notes.offmenu.localhost/rows>. It answers 403: bob is known but is not in `team-a`. The portal no longer lists `notes`. `site` still opens, because it is open to everyone with an identity.

Browsers (Chrome and its relatives, Firefox, Safari) send any `*.localhost` name to your own laptop, so you need no certificate and no change to DNS. If a browser does not, or if you use `curl`, see the next section.

### The same visits with curl

Some systems do not resolve `*.localhost` names. These commands avoid the question: they always connect to `127.0.0.1` and send the app's name in a `Host` header. The text in brackets is the status code. They keep the cookie files that hold your chosen identity in `/tmp/offmenu-quickstart`, outside the `offmenu` folder. The first block makes that folder.

<!-- run: curl-nobody -->
```sh
# no identity: 401
mkdir -p /tmp/offmenu-quickstart
curl -s -w ' [%{http_code}]\n' -H 'Host: site.offmenu.localhost' http://127.0.0.1/
```

It prints `Jwt is missing [401]`. ("Jwt" is the name of the signed token that carries your identity.)

<!-- run: curl-alice -->
```sh
# become alice (the stand-in keeps your choice in a cookie file)
curl -s -o /dev/null -c /tmp/offmenu-quickstart/alice.jar -H 'Host: offmenu.localhost' -H 'Origin: http://offmenu.localhost' \
  -d 'user=alice@example.com' -d 'groups=team-a' http://127.0.0.1/.offmenu/identity

# alice: the static site is 200, notes takes a row (201) and returns it (200)
curl -s -w ' [%{http_code}]\n' -b /tmp/offmenu-quickstart/alice.jar -H 'Host: site.offmenu.localhost' http://127.0.0.1/
curl -s -w ' [%{http_code}]\n' -b /tmp/offmenu-quickstart/alice.jar -H 'Host: notes.offmenu.localhost' -X POST -d 'my first note' http://127.0.0.1/rows
curl -s -w ' [%{http_code}]\n' -b /tmp/offmenu-quickstart/alice.jar -H 'Host: notes.offmenu.localhost' http://127.0.0.1/rows
curl -s -w ' [%{http_code}]\n' -b /tmp/offmenu-quickstart/alice.jar -H 'Host: notes.offmenu.localhost' http://127.0.0.1/whoami
```

<!-- run: curl-bob -->
```sh
# become bob: the static site is 200, notes is 403
curl -s -o /dev/null -c /tmp/offmenu-quickstart/bob.jar -H 'Host: offmenu.localhost' -H 'Origin: http://offmenu.localhost' \
  -d 'user=bob@example.com' -d 'groups=team-b' http://127.0.0.1/.offmenu/identity
curl -s -o /dev/null -w '%{http_code}\n' -b /tmp/offmenu-quickstart/bob.jar -H 'Host: site.offmenu.localhost' http://127.0.0.1/
curl -s -o /dev/null -w '%{http_code}\n' -b /tmp/offmenu-quickstart/bob.jar -H 'Host: notes.offmenu.localhost' http://127.0.0.1/rows
```

The alice block prints the static page followed by `[200]`, then `{"id":1,"body":"my first note",...} [201]`, then the list of rows `[200]`, then `{"user":"alice@example.com"} [200]`. The bob block prints `200` and then `403`. If you use another port (see below), add `:<port>` after `127.0.0.1` and after each name in `Host` and `Origin`.

The portal lists the apps each visitor may open:

<!-- run: curl-portal -->
```sh
for who in alice bob; do
  echo "$who sees:"
  curl -s -b /tmp/offmenu-quickstart/$who.jar -H 'Host: portal.offmenu.localhost' http://127.0.0.1/ | grep -o '<h2><a href="[^"]*"' | sed 's/.*href="//; s/"$//'
done
```

It prints `alice sees:` and the addresses of `notes`, `portal` and `site`, then `bob sees:` and the addresses of `portal` and `site` only.

A request that carries its own `X-User` header gains nothing. Add `-H 'X-User: alice@example.com'` to the first command: it is still 401. Only the platform sets that header, from a signed token.

The portal also has a security page, `/security`. For each app it shows the owner, the data tier, who can open it, the outbound hosts (a tier 0 app may reach any public HTTPS host), the sleep state, and the times of the last deploy and the last visit, and never who. An owner sees the apps they own and nothing of anyone else's. A member of an admin group sees every app. The local configuration names one admin group, `offmenu-admins` (`admins.groups` in the configuration). Three rows are always "not available" on a laptop, and the page says why: refused requests (a laptop runs no access-log collector), blocked DNS lookups (no DNS forwarder) and reaper warnings (no reaper). Alice owns all three samples, bob owns none, and carol is in the admin group:

<!-- run: security -->
```sh
curl -s -o /dev/null -c /tmp/offmenu-quickstart/carol.jar -H 'Host: offmenu.localhost' -H 'Origin: http://offmenu.localhost' \
  -d 'user=carol@example.com' -d 'groups=offmenu-admins' http://127.0.0.1/.offmenu/identity
for who in alice bob carol; do
  echo "$who sees:"
  curl -s -b /tmp/offmenu-quickstart/$who.jar -H 'Host: portal.offmenu.localhost' http://127.0.0.1/security | grep -o '<h2><a href="/security/[^"]*"' | sed 's/.*href="//; s/"$//' || true
done
```

It prints `alice sees:` and `/security/notes`, `/security/portal`, `/security/site`, then `bob sees:` and nothing (`|| true` keeps the loop going, because `grep` finds nothing), then `carol sees:` and the same three. A request for another owner's app, such as `/security/notes` as bob, answers 404, the same as for an app that does not exist.

## Change who you are

Open the identity page again, type another user and other groups, and press "Use this identity". "Clear" removes the identity. A user is an email address. Groups are names separated by commas. An app's manifest lists the groups and addresses that may open it (`access:` in `examples/quickstart/apps/notes.yaml`).

## Check the status

<!-- run: status -->
```sh
mise exec -- node cli/offmenu.ts status notes
mise exec -- node cli/offmenu.ts log notes
```

`status` shows the app's manifest, its release, whether it runs the recorded release, its address, Flux's last sync of the app (its own Kustomization, `offmenu-app-notes`: Ready, or why not) and, for `notes`, whether its database backup is current. `log` lists its deploys.

## Sleep and wake (optional)

The platform can put an idle app to sleep (scale it to zero) and wake it when a permitted person visits. Nothing puts an app to sleep on a laptop by itself, so you ask for it.

<!-- run: sleep -->
```sh
mise exec -- node examples/quickstart/sleep.ts notes
mise exec -- node cli/offmenu.ts publish
mise exec -- kubectl --kubeconfig ~/.local/state/offmenu-local/kubeconfig --context kind-offmenu-local -n notes get deploy notes
```

The last command may still show `1/1`. Run it again after a few seconds until it shows `0/0`: no pod runs. Now visit as alice (in a browser, be alice). The first answer is 503. A browser shows a "Waking up" page that reloads by itself. In our checks it was 200 again 9 to 13 seconds later, and the row you wrote is still there. A visit by bob (who may not open the app) does not wake it.

<!-- run: wake -->
```sh
curl -s -o /dev/null -w '%{http_code}\n' -b /tmp/offmenu-quickstart/alice.jar -H 'Host: notes.offmenu.localhost' http://127.0.0.1/rows
```

Run that command again until it prints 200. To remove the sleep request:

<!-- run: unsleep -->
```sh
mise exec -- node examples/quickstart/sleep.ts notes --clear
mise exec -- node cli/offmenu.ts publish
```

## Make your own app

`offmenu new` copies a starter app and writes its manifest. There are three starters, in `templates/`:

| Template | What you get | Shows the visitor's name |
| --- | --- | --- |
| `python-web` | A web page in Python, standard library only. | Yes, from `X-User`. |
| `node-sqlite` | A notes page in Node, with a SQLite database. | Yes, from `X-User`. |
| `static` | One HTML page. | Yes: its script asks `/_offmenu/whoami`, where the platform answers with `X-User`. |

None of them has login code. The platform sends the visitor's name in `X-User`, and the app reads it. A static site has no server code, so the platform's static server reads it for the site and answers at `/_offmenu/whoami`. Make one called `hello`:

<!-- run: new -->
```sh
mise exec -- node cli/offmenu.ts new hello --template python-web --owner alice@example.com
```

It writes two things and prints a command that checks the manifest, then the command that deploys them:

```text
created app folder: hello
created manifest:   examples/quickstart/apps/hello.yaml  (template python-web, owner alice@example.com)
next:
  check first: mise exec -- node cli/offmenu.ts validate examples/quickstart/apps/hello.yaml
  mise exec -- node cli/offmenu.ts deploy hello --context hello
then open http://hello.offmenu.localhost/
```

The folder `hello` holds the code and a short README. The manifest goes into the manifest folder, where `deploy` looks for it, and lets in its owner only. `--owner` names the owner, here `alice@example.com`, a sample user of this laptop installation. `new` checks the manifest before it writes anything. It refuses a bad name with one line:

```text
examples/quickstart/apps/Hello.yaml: name: has the wrong format (got "Hello"). An app name: 2 to 20 characters, ...
```

`new` needs no cluster. It reads `OFFMENU_CONFIG` (set by the `export` step above) to know the owner domain.

Run the command it printed. It builds a Docker image. The build log is held back and shown only if the build fails (add `--verbose` to see it). It took about 20 seconds in our runs (a `static` app: about 10).

<!-- run: deploy-new -->
```sh
mise exec -- node cli/offmenu.ts deploy hello --context hello
```

Then visit the app as alice (she is the owner) and as bob (he is not):

<!-- run: curl-new -->
```sh
curl -s -b /tmp/offmenu-quickstart/alice.jar -H 'Host: hello.offmenu.localhost' http://127.0.0.1/ | grep Hello
curl -s -o /dev/null -w '%{http_code}\n' -b /tmp/offmenu-quickstart/bob.jar -H 'Host: hello.offmenu.localhost' http://127.0.0.1/
```

The first command prints `<p>Hello, <strong>alice@example.com</strong>.</p>`: the app knew who alice is without any login code. The second prints `403`. In a browser, open <http://hello.offmenu.localhost/> as each user.

To change the app, edit the files in `hello` and run the same `deploy` command again. To let more people in, edit `examples/quickstart/apps/hello.yaml` (`access:`), then run `publish`. `offmenu schema` lists the fields, and each template's README says what the platform expects of an app. To remove the example: delete the folder `hello` and the file `hello.yaml`. (`down` removes the cluster anyway.)

In a real installation the steps differ in one place: registering an app is a pull request to the manifest repository, so `new` writes the manifest into a checkout of that repository (`--apps`) and tells you to open the pull request before you deploy.

An AI agent can do these steps for you: [`AGENTS.md`](../AGENTS.md) says how to connect Claude Code to the MCP server and the skill; the agent then builds and deploys an app from a plain request.

## Remove everything

<!-- run: down -->
```sh
mise exec -- node cli/offmenu.ts down
unset OFFMENU_CONFIG
```

This deletes the cluster, the registry container and every file `up` made. It touches only what `up` created. `unset` forgets the configuration file `down` just removed. Docker's network named `kind` (every kind cluster on the machine shares it) and the images Docker downloaded stay.

## If something goes wrong

Some output looks wrong and is not:

- A deploy prints a plan that ends with `check done: nothing uploaded yet`, and later, after the push, prints the real publish. The first is a rehearsal before the real one.
- `deploy site` prints `serving nothing yet (the pod has not found the upload yet; it looks again every 30 s)` while it waits. The pod has not picked up the upload yet. It ends with `done`.
- A deploy prints `deployer: local@offmenu.localhost`, and `status` and `log` say `you`. They are the same person: on a laptop the deploy is recorded under that name.
- mise may print a warning, for example that a newer version exists. You can ignore it.

Output that is wrong:

- **Port 80 or 5001 is taken.** `up` says so before it changes anything. Do not stop the other program. Make a copy of the configuration with other ports and give it to `up`. Every address then has the port in it, for example <http://portal.offmenu.localhost:8080/>. The other commands read the port from `OFFMENU_CONFIG`, so they need no change.

  <!-- run: custom-ports -->
  ```sh
  sed '/"local": {/,/}/ { s/"port": 80,/"port": 8080,/; s/"registryPort": 5001/"registryPort": 15001/; }' examples/config/local.json > my-local.json
  mise exec -- node cli/offmenu.ts up --config my-local.json
  ```

- **A command says the configuration is stale or missing.** `OFFMENU_CONFIG` points at a file that is gone, or you opened a new terminal. Run the `export` line again after `up`. Every command that needs the installation says in one line what to do.
- **`up` stopped half way.** Read the line `up failed at step N` and the `look at:` line under it. Run `up` again: it is safe to repeat. Add `--verbose` to see the portal's build log.
- **A cluster named `offmenu-local` exists that `up` did not make** (or `down` refuses). Both commands refuse to touch what they did not create. If you are sure it is yours to remove, do it by hand:

  ```sh
  mise exec -- kind delete cluster --name offmenu-local
  docker rm -f -v offmenu-local-registry
  docker image rm 127.0.0.1:5001/offmenu/static-base:local 127.0.0.1:5001/offmenu/offmenu-sleep:local 127.0.0.1:5001/offmenu/litestream:local
  rm -rf ~/.local/state/offmenu-local
  ```

  (Use your registry port in the image names if you changed it.)
- **Logs.** An app's logs: `mise exec -- kubectl --kubeconfig ~/.local/state/offmenu-local/kubeconfig --context kind-offmenu-local -n <app> logs deploy/<app>`. The stand-in's: the same with `-n offmenu-identity logs deploy/standin`. The platform's own state is in `~/.local/state/offmenu-local/`.
- **Browsers show nothing for `*.localhost`.** Use the `curl` commands above, or try another browser.

## What this does not do

- **The stand-in is not authentication.** Anything running on your laptop can open the identity page and be anyone. It exists to show what "allowed", 401 and 403 mean. Nothing here is reachable from other machines: the platform listens on `127.0.0.1` only.
- **Storage is only partly separated per app.** An S3 server inside the cluster (SeaweedFS) holds the buckets. Only `offmenu` on your laptop can write the manifests, release records and static sites: it signs with a key pair `up` made for this installation (kept with mode 0600 in `~/.local/state/offmenu-local/`). Pods read without signing. Litestream, the backup container beside a SQLite app, signs with a second pair, also made for this installation. All apps' backup containers share it, and the pair can read and write every app's database backups. An app's own container is not given it. In the cloud each app has its own folder and grant. The server does not keep its data when its pod restarts: release records, deploy records and database backups are then gone (and with them, the apps' manifests until the next publish). `down` removes it too.
- **Left out on a laptop:** the access-log collector (so the portal shows "no visit data"), the idle reaper, volume snapshots, and the DNS forwarder. Tier 1 apps work, with their secrets in Kubernetes Secrets (`offmenu secret set`); the MCP server still refuses tier 1.
- **Tested on macOS with OrbStack on Apple silicon only.** It has not been run on Linux hosts or on Docker Desktop. Firefox and Safari were not tried.
- **It is a demonstration of the access model, not a place to keep data.** Run only your own code on it.
