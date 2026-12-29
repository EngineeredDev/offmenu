# {{name}}

A static site: HTML, CSS and JavaScript files that the platform serves as they are. It has no server code and no image to build.

| File | What it is |
| --- | --- |
| `README.md` | This file. It is not part of the site. |
| `site/index.html` | The page. Every file in `site/` is served. `index.html` must be at the top of the folder. |

The app's manifest is not in this folder. `offmenu new` wrote it to the manifest folder as `{{name}}.yaml` and printed where.

## Deploy

`offmenu new` printed the command. It looks like this, with your folder in place of `<this folder>`:

```sh
mise exec -- node cli/offmenu.ts deploy {{name}} --dist <this folder>/site
```

On a laptop installation the page is live about 30 seconds later. The pod checks for a new upload every 30 seconds.

## What the page can know about the visitor

The platform sends the visitor's name to the app in the `X-User` header. A static site has no server code to read it, so the platform's static server answers for it at `/_offmenu/whoami`, on the site's own address:

```json
{"user":"alice@example.com"}
```

The page's script asks that address and writes the name with `textContent`, never as HTML. Do the same in your own pages: a name is text, and writing it as HTML would let a strange name change the page.

- `user` is `null` when no `X-User` header came with the request.
- With `identity: { id: true }` in the manifest the answer also has `id` (`X-User-Id`). With `identity: { groups: true }` it has `groupsBase64` (`X-User-Groups`: base64 of a JSON array of group names). Without them, those fields are left out.
- Everything under `/_offmenu/` belongs to the platform. A file of yours there is never served.
- The answer changes with each visitor, so the platform tells browsers not to keep it. Only pages on this site can read it.
- If the page cannot get an answer, it says so and links the portal's "Who am I" page. That happens when the page is opened from a file, or when the installation runs a static server from before `/_offmenu/whoami` existed.

A page that needs more than the visitor's name, such as saving data per visitor, needs server code: use a container template (`node-sqlite` or `python-web`).

## Rules

- **Who may open it.** The manifest lists the owner only (`access.users`). To let a team in, list its groups; to let everyone with an identity in, write `access: { everyone: true }`. A manifest change is a change to `<name>.yaml` in the manifest folder.
- **No secrets in the site.** Everything in `site/` is sent to every visitor. The deploy command refuses files such as `.env` or `*.key`. It cannot see a secret you typed into a page.
- **No login.** The network has already checked the visitor before the request reaches the site. Do not add a login page.
- **Files under `/assets/` are cached for a year.** Give them content-hashed names (a build tool does this) or visitors keep old copies.
