// notes: the acceptance app. POST /rows stores a row, GET /rows lists them, GET /whoami
// shows the X-User header the request carried, GET /healthz answers "ok".
// SQLite through Node's built-in node:sqlite (no dependencies), at DATABASE_PATH,
// following the `database: sqlite` contract: WAL mode, one writer
// (this process, one connection), busy_timeout 5000, synchronous NORMAL.
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PORT = Number(process.env.PORT ?? 8080);
// The cluster always sets DATABASE_PATH. The deploy command's smoke test does not, and the root
// filesystem is read-only, so fall back to /tmp there and say so.
const path = process.env.DATABASE_PATH ?? "/tmp/notes.db";
if (!process.env.DATABASE_PATH) console.log(`DATABASE_PATH is not set; using ${path} (not backed up)`);
mkdirSync(dirname(path), { recursive: true });

const db = new DatabaseSync(path);
db.exec("PRAGMA busy_timeout = 5000");
// The pragma always answers with one row.
const mode = db.prepare("PRAGMA journal_mode = WAL").get()!.journal_mode;
if (mode !== "wal") throw new Error(`journal_mode is ${mode}, not wal`);
db.exec("PRAGMA synchronous = NORMAL");
db.exec("CREATE TABLE IF NOT EXISTS rows (id INTEGER PRIMARY KEY, body TEXT NOT NULL, created TEXT NOT NULL)");
const insert = db.prepare("INSERT INTO rows (body, created) VALUES (?, ?) RETURNING id, body, created");
const list = db.prepare("SELECT id, body, created FROM rows ORDER BY id");
console.log(`notes: ${path} (journal_mode ${mode}, ${list.all().length} rows), listening on ${PORT}`);

const send = (res: ServerResponse, status: number, value: unknown) => {
  const body = typeof value === "string" ? value : `${JSON.stringify(value)}\n`;
  res.writeHead(status, { "content-type": typeof value === "string" ? "text/plain" : "application/json" });
  res.end(body);
};

const server = createServer((req, res) => {
  const url = new URL(req.url!, "http://notes");
  if (url.pathname === "/healthz" && req.method === "GET") return send(res, 200, "ok\n");
  // Shows the identity the platform put on the request (the quickstart's check that the app saw X-User).
  if (url.pathname === "/whoami" && req.method === "GET") return send(res, 200, { user: req.headers["x-user"] ?? null });
  if (url.pathname !== "/rows") return send(res, 404, { error: "not found" });
  if (req.method === "GET") return send(res, 200, list.all());
  if (req.method !== "POST") return send(res, 405, { error: "GET or POST" });
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 4096) req.destroy();
  });
  req.on("end", () => {
    const text = body.trim();
    if (!text) return send(res, 400, { error: "empty body" });
    send(res, 201, insert.get(text, new Date().toISOString()));
  });
});
server.listen(PORT);

// Close the database cleanly so the WAL is checkpointed only by SQLite's own rules, then exit;
// the Litestream sidecar stops after this container and flushes what is left.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close();
    db.close();
    process.exit(0);
  });
}
