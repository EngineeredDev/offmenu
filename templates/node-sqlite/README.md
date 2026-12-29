# {{name}}

A small web app in Node with a SQLite database. It shows who the visitor is and keeps notes. It uses only Node's own modules: there is no `package.json` and nothing to install.

| File | What it is |
| --- | --- |
| `README.md` | This file. It is not in the image. |
| `Dockerfile` | The image: Node (pinned by digest), the one source file, a non-root user. |
| `.dockerignore` | Keeps this file and itself out of the build. |
| `server.mjs` | The whole app: the page, the notes, the database. |

The app's manifest is not in this folder. `offmenu new` wrote it to the manifest folder as `{{name}}.yaml` and printed where.

## Deploy

`offmenu new` printed the command. It looks like this, with your folder in place of `<this folder>`:

```sh
mise exec -- node cli/offmenu.ts deploy {{name}} --context <this folder>
```

The deploy builds the image, checks it against the platform's rules, runs it once on your laptop with the cluster's limits, and then starts it.

## How the platform runs it

- **Port.** The app listens on 8080 (`port: 8080` in the manifest). Change both together.
- **Who is the visitor.** The platform puts the visitor's verified address in the `X-User` header. `server.mjs` reads it and shows it. Envoy removes any `X-User` header the browser sent, so the app can trust the header and does not need to check it.
- **Data.** `database: sqlite` gives the app a 1 GiB volume at `/data` and the file `/data/app.db`, named in `DATABASE_PATH`. A backup copies it to storage about every second. The app follows the SQLite contract: WAL mode, one connection (one writer), and the file is never replaced. Do not write other files: the rest of the file system is read-only (`/tmp` is a small scratch folder that is lost on restart).
- **One copy.** The platform runs one replica of the app.
- **User.** The platform runs the container as user 10001 whatever the image says. Keep the app working as any user that is not root.
- **Health.** The platform checks that port 8080 accepts a connection. `GET /healthz` answers `ok` for your own checks.

## Rules

- **Never write a login.** The network has already checked the visitor.
- **Trust `X-User`, and only that.** Do not read the name from a query string, a cookie or a form field.
- **Escape what you show.** `server.mjs` escapes names and notes before it puts them in HTML. Keep doing that.
- **Check where a form post came from.** `server.mjs` refuses a post that a page on another site sent. Keep that check when you add routes that change data.
- **Who may open it.** The manifest lists the owner only (`access.users`). To let a team in, list its groups; to let everyone with an identity in, write `access: { everyone: true }`.
- **No secrets in the image or the manifest.** Anything here is readable by people who can read the image or the manifest.
- **A cloud installation may need a grant first.** A new SQLite app needs a storage grant for its backup there. The deploy command says so if it is missing.
