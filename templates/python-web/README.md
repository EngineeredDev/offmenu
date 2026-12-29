# {{name}}

A small web app in Python. It shows who the visitor is. It uses only the Python standard library: there is no `requirements.txt` and nothing to install.

| File | What it is |
| --- | --- |
| `README.md` | This file. It is not in the image. |
| `Dockerfile` | The image: Python (pinned by digest), the one source file, a non-root user. |
| `.dockerignore` | Keeps this file and itself out of the build. |
| `server.py` | The whole app. |

The app's manifest is not in this folder. `offmenu new` wrote it to the manifest folder as `{{name}}.yaml` and printed where.

## Deploy

`offmenu new` printed the command. It looks like this, with your folder in place of `<this folder>`:

```sh
mise exec -- node cli/offmenu.ts deploy {{name}} --context <this folder>
```

The deploy builds the image, checks it against the platform's rules, runs it once on your laptop with the cluster's limits, and then starts it.

## How the platform runs it

- **Port.** The app listens on 8080 (`port: 8080` in the manifest). Change both together.
- **Who is the visitor.** The platform puts the visitor's verified address in the `X-User` header. `server.py` reads it and shows it. Envoy removes any `X-User` header the browser sent, so the app can trust the header and does not need to check it.
- **No data.** This app keeps nothing between restarts. The file system is read-only (`/tmp` is a small scratch folder that is lost on restart). To keep data, set `database: sqlite` in the manifest and keep to one writer in WAL mode, or use the `node-sqlite` template as a model.
- **One copy.** The platform runs one replica of the app.
- **User.** The platform runs the container as user 10001 whatever the image says. Keep the app working as any user that is not root. That is why the `Dockerfile` sets `PYTHONDONTWRITEBYTECODE`.
- **Health.** The platform checks that port 8080 accepts a connection. `GET /healthz` answers `ok` for your own checks.
- **Packages.** The standard library is enough for a small tool. If you add packages, install them in a build stage of the `Dockerfile`, pin them, and keep pip out of the final image: pip carries a certificate bundle that the deploy command refuses.

## Rules

- **Never write a login.** The network has already checked the visitor.
- **Trust `X-User`, and only that.** Do not read the name from a query string, a cookie or a form field.
- **Escape what you show.** `server.py` escapes the name before it puts it in HTML. Keep doing that.
- **Check where a form post came from.** If you add a route that changes data, refuse a post that a page on another site sent: look at the `Origin` header.
- **Who may open it.** The manifest lists the owner only (`access.users`). To let a team in, list its groups; to let everyone with an identity in, write `access: { everyone: true }`.
- **No secrets in the image or the manifest.** Anything here is readable by people who can read the image or the manifest.
- **`http.server` is for small internal tools.** It handles one request per thread and has no tuning. Put a real server in front of it if the load grows.
