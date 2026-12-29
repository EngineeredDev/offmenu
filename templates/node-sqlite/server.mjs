// {{name}}: a notes page. Shows who the visitor is (the X-User header) and keeps notes in SQLite.
// Only node: modules; Node's built-in node:sqlite. Follows the `database: sqlite` contract:
// WAL mode, one connection (one writer), busy_timeout, the file at DATABASE_PATH.
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PORT = Number(process.env.PORT ?? 8080);
// The platform sets DATABASE_PATH (/data/app.db, on the backed-up volume). The deploy command's local test run does not,
// and the root filesystem is read-only there, so it falls back to /tmp: that copy is not kept.
const path = process.env.DATABASE_PATH ?? "/tmp/app.db";
if (!process.env.DATABASE_PATH) console.log(`DATABASE_PATH is not set; using ${path} (not backed up)`);
mkdirSync(dirname(path), { recursive: true });

const db = new DatabaseSync(path);
db.exec("PRAGMA busy_timeout = 5000");
const mode = db.prepare("PRAGMA journal_mode = WAL").get().journal_mode;
if (mode !== "wal") throw new Error(`journal_mode is ${mode}, not wal`);
db.exec("PRAGMA synchronous = NORMAL");
db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, author TEXT NOT NULL, body TEXT NOT NULL, created TEXT NOT NULL)");
const insert = db.prepare("INSERT INTO notes (author, body, created) VALUES (?, ?, ?)");
const list = db.prepare("SELECT id, author, body, created FROM notes ORDER BY id DESC LIMIT 100");

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The platform's gateway sets X-User from the visitor's verified token and removes any copy the browser sent.
const visitor = (req) => req.headers["x-user"] ?? null;

const page = (user) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>{{name}}</title></head>
<body>
  <h1>{{name}}</h1>
  <p>Hello, <strong>${escape(user ?? "nobody: no X-User header (not behind the platform)")}</strong>.</p>
  <form method="post" action="/notes">
    <input name="text" maxlength="500" required autofocus>
    <button>Add note</button>
  </form>
  <ul>
${list
  .all()
  .map((row) => `    <li>${escape(row.body)} <small>by ${escape(row.author)} at ${escape(row.created)}</small></li>`)
  .join("\n")}
  </ul>
</body>
</html>
`;

const send = (res, status, type, body, headers = {}) => {
  res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", ...headers });
  res.end(body);
};

// A form on another site could make the visitor's browser post here. Refuse a request that says it came from another site.
const sameSite = (req) => {
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
};

const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://app");
  if (pathname === "/healthz" && req.method === "GET") return send(res, 200, "text/plain", "ok\n");
  if (pathname === "/whoami" && req.method === "GET") return send(res, 200, "application/json", `${JSON.stringify({ user: visitor(req) })}\n`);
  if (pathname === "/" && req.method === "GET") return send(res, 200, "text/html; charset=utf-8", page(visitor(req)));
  if (pathname === "/notes" && req.method === "POST") {
    const user = visitor(req);
    if (!user) return send(res, 401, "text/plain", "no X-User header\n");
    if (!sameSite(req)) return send(res, 403, "text/plain", "cross-site request refused\n");
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on("end", () => {
      const text = (new URLSearchParams(body).get("text") ?? "").trim();
      if (!text || text.length > 500) return send(res, 400, "text/plain", "a note is 1 to 500 characters\n");
      insert.run(user, text, new Date().toISOString());
      send(res, 303, "text/plain", "saved\n", { location: "/" });
    });
    return;
  }
  send(res, 404, "text/plain", "not found\n");
});
server.listen(PORT, () => console.log(`{{name}}: ${path} (journal_mode ${mode}), listening on ${PORT}`));

// Close the database cleanly, then exit: the backup process in the pod flushes what is left after this container stops.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close();
    db.close();
    process.exit(0);
  });
}
