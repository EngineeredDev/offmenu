// A small notes app, written for test/agent-notes.sh from skills/offmenu/SKILL.md alone: what an agent that follows the
// skill would put in the app folder of the node-sqlite template. Only node: modules.
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

const PORT = 8080;
// The platform sets DATABASE_PATH. The deploy's smoke test does not, and has a read-only root, so fall back to /tmp.
const path = process.env.DATABASE_PATH ?? "/tmp/app.db";

const db = new DatabaseSync(path);
db.exec("PRAGMA busy_timeout = 5000");
if (db.prepare("PRAGMA journal_mode = WAL").get().journal_mode !== "wal") throw new Error("the database is not in WAL mode");
db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, author TEXT NOT NULL, body TEXT NOT NULL, created TEXT NOT NULL)");
const addNote = db.prepare("INSERT INTO notes (author, body, created) VALUES (?, ?, ?)");
const allNotes = db.prepare("SELECT id, author, body, created FROM notes ORDER BY id DESC LIMIT 200");

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const render = (user) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Team notes</title></head>
<body>
  <h1>Team notes</h1>
  <p>Signed in as <strong id="who">${escape(user ?? "nobody")}</strong></p>
  <form method="post" action="/notes">
    <input name="body" maxlength="500" required autofocus>
    <button>Add note</button>
  </form>
  <ul id="notes">
${allNotes
  .all()
  .map((n) => `    <li data-id="${n.id}">${escape(n.body)} <small>${escape(n.author)}, ${escape(n.created)}</small></li>`)
  .join("\n")}
  </ul>
</body>
</html>
`;

const reply = (res, status, type, body, headers = {}) => {
  res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", ...headers });
  res.end(body);
};

// A page on another site could make the visitor's browser post here; refuse a post that says it came from elsewhere.
const sameSite = (req) => {
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
};

const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://app");
  const user = req.headers["x-user"] ?? null;
  if (req.method === "GET" && pathname === "/healthz") return reply(res, 200, "text/plain", "ok\n");
  if (req.method === "GET" && pathname === "/") return reply(res, 200, "text/html; charset=utf-8", render(user));
  if (req.method === "POST" && pathname === "/notes") {
    if (!user) return reply(res, 401, "text/plain", "no X-User header\n");
    if (!sameSite(req)) return reply(res, 403, "text/plain", "cross-site post refused\n");
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 4096) req.destroy();
    });
    req.on("end", () => {
      const body = (new URLSearchParams(raw).get("body") ?? "").trim();
      if (!body || body.length > 500) return reply(res, 400, "text/plain", "a note is 1 to 500 characters\n");
      addNote.run(user, body, new Date().toISOString());
      reply(res, 303, "text/plain", "saved\n", { location: "/" });
    });
    return;
  }
  reply(res, 404, "text/plain", "not found\n");
});
server.listen(PORT, "0.0.0.0", () => console.log(`team notes: ${path}, listening on ${PORT}`));

// The app is process 1 of its container: without a handler, SIGTERM is ignored and the pod waits for its kill timeout.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close();
    db.close();
    process.exit(0);
  });
}
