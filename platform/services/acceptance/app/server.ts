// The services acceptance app, image of throwaway-pg and
// throwaway-svc. No dependencies: a minimal client for each service, enough to prove the platform's
// wiring, not a library.
//
//   POST /rows   stores the request body as a row in Postgres (DATABASE_URL)
//   GET  /rows   lists the rows, with the server's version
//   GET  /check  with REDIS_URL: INCR a counter; with AMQP_URL: declare a durable queue, count its
//                messages, publish one persistent message. Both numbers grow across restarts only if
//                the data survives.
//   GET  /healthz "ok"
import net from "node:net";
import type { Socket } from "node:net";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";

const PORT = Number(process.env.PORT ?? 8080);

/** One result row: column name to text (null for SQL NULL). */
type Row = Record<string, string | null>;

/** The startup or query in flight: how to settle it, and what has arrived for it. */
interface Waiting {
  resolve: (rows: Row[]) => void;
  reject: (error: Error) => void;
  rows: Row[];
  fields: string[];
  startup?: boolean;
  error?: Error;
}

// ---- Postgres: startup, trust authentication, simple query protocol, text results ----------------
class Postgres {
  declare options: { host: string; port: number; user: string; database: string };
  declare queue: Promise<unknown>;
  declare socket: Socket;
  declare waiting: Waiting | null;
  constructor(url: string) {
    const u = new URL(url);
    this.options = { host: u.hostname, port: Number(u.port || 5432), user: decodeURIComponent(u.username), database: u.pathname.slice(1) };
    this.queue = Promise.resolve();
  }
  connect(): Promise<Row[]> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.options.port, this.options.host);
      let buffer = Buffer.alloc(0);
      this.socket = socket;
      this.waiting = { resolve, reject, rows: [], fields: [], startup: true };
      socket.on("error", (error) => this.waiting?.reject(error));
      socket.on("close", () => this.waiting?.reject(new Error("postgres connection closed")));
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 5) {
          const length = buffer.readInt32BE(1);
          if (buffer.length < length + 1) break;
          this.message(String.fromCharCode(buffer[0]), buffer.subarray(5, length + 1));
          buffer = buffer.subarray(length + 1);
        }
      });
      const params = Buffer.from(`user\0${this.options.user}\0database\0${this.options.database}\0\0`);
      const head = Buffer.alloc(8);
      head.writeInt32BE(8 + params.length, 0);
      head.writeInt32BE(196608, 4);
      socket.write(Buffer.concat([head, params]));
    });
  }
  message(type: string, body: Buffer) {
    const w = this.waiting!;
    if (type === "R" && body.readInt32BE(0) !== 0)
      w.error = new Error(`postgres asks for authentication method ${body.readInt32BE(0)}; the platform uses none`);
    else if (type === "T") {
      const count = body.readInt16BE(0);
      let at = 2;
      for (let i = 0; i < count; i += 1) {
        const end = body.indexOf(0, at);
        w.fields.push(body.toString("utf8", at, end));
        at = end + 19;
      }
    } else if (type === "D") {
      const count = body.readInt16BE(0);
      let at = 2;
      const row: Row = {};
      for (let i = 0; i < count; i += 1) {
        const length = body.readInt32BE(at);
        at += 4;
        row[w.fields[i]] = length < 0 ? null : body.toString("utf8", at, at + length);
        at += Math.max(length, 0);
      }
      w.rows.push(row);
    } else if (type === "E") {
      const fields = Object.fromEntries(
        body
          .toString("utf8")
          .split("\0")
          .filter(Boolean)
          .map((f) => [f[0], f.slice(1)]),
      );
      w.error = new Error(`postgres: ${fields.M ?? "error"}`);
    } else if (type === "Z") {
      this.waiting = null;
      if (w.error) w.reject(w.error);
      else w.resolve(w.rows);
    }
  }
  query(sql: string): Promise<Row[]> {
    const run = () =>
      new Promise<Row[]>((resolve, reject) => {
        this.waiting = { resolve, reject, rows: [], fields: [] };
        const text = Buffer.from(`${sql}\0`);
        const head = Buffer.alloc(5);
        head.write("Q");
        head.writeInt32BE(4 + text.length, 1);
        this.socket.write(Buffer.concat([head, text]));
      });
    this.queue = this.queue.then(run, run);
    return this.queue as Promise<Row[]>;
  }
}
const literal = (text: unknown) => `'${String(text).replaceAll("'", "''")}'`;

// ---- Redis: one command at a time, RESP replies (simple, error, integer, bulk) -------------------
function redis(url: string, ...args: string[]): Promise<string | number | null> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(u.port || 6379), u.hostname);
    let buffer = "";
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const line = buffer.indexOf("\r\n");
      if (line < 0) return;
      const head = buffer.slice(0, line);
      if (head[0] === "$") {
        const length = Number(head.slice(1));
        if (length < 0) return done(null);
        if (buffer.length < line + 2 + length + 2) return;
        return done(buffer.slice(line + 2, line + 2 + length));
      }
      if (head[0] === "-") return done(new Error(`redis: ${head.slice(1)}`));
      return done(head[0] === ":" ? Number(head.slice(1)) : head.slice(1));
    });
    const done = (value: string | number | null | Error) => {
      socket.end();
      if (value instanceof Error) reject(value);
      else resolve(value);
    };
    socket.write(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(String(a))}\r\n${a}\r\n`).join("")}`);
  });
}

// ---- AMQP 0-9-1: connect with PLAIN, one channel, declare a durable queue, publish, get ---------
function amqpCheck(url: string, queue: string): Promise<{ queued: number; got: string | null }> {
  const u = new URL(url);
  const user = decodeURIComponent(u.username || "guest");
  const pass = decodeURIComponent(u.password || "guest");
  const shortstr = (s: string) => Buffer.concat([Buffer.from([Buffer.byteLength(s)]), Buffer.from(s)]);
  const longstr = (b: Buffer) => {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(b.length);
    return Buffer.concat([n, b]);
  };
  const u16 = (v: number) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(v);
    return b;
  };
  const u32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v);
    return b;
  };
  const frame = (type: number, channel: number, payload: Buffer) =>
    Buffer.concat([Buffer.from([type]), u16(channel), u32(payload.length), payload, Buffer.from([0xce])]);
  const method = (channel: number, cls: number, m: number, ...args: Buffer[]) => frame(1, channel, Buffer.concat([u16(cls), u16(m), ...args]));
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(u.port || 5672), u.hostname);
    let buffer = Buffer.alloc(0);
    let queued: number | null = null;
    let got: string | null = null;
    const body = Buffer.from(`offmenu check ${new Date().toISOString()}`);
    socket.setTimeout(15000, () => socket.destroy(new Error("amqp: timeout")));
    // The server may reset the socket right after Close-Ok; by then the check is complete.
    socket.on("error", (error) => (queued === null ? reject(error) : resolve({ queued, got })));
    socket.on("close", () => (queued === null ? reject(new Error("amqp: closed early")) : resolve({ queued, got })));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8) {
        const size = buffer.readUInt32BE(3);
        if (buffer.length < size + 8) break;
        const type = buffer[0];
        const payload = buffer.subarray(7, 7 + size);
        buffer = buffer.subarray(size + 8);
        if (type === 3) got = payload.toString("utf8");
        if (type !== 1) continue;
        const key = `${payload.readUInt16BE(0)}.${payload.readUInt16BE(2)}`;
        if (key === "10.10") {
          socket.write(method(0, 10, 11, u32(0), shortstr("PLAIN"), longstr(Buffer.from(`\0${user}\0${pass}`)), shortstr("en_US")));
        } else if (key === "10.30") {
          socket.write(method(0, 10, 31, payload.subarray(4, 6), payload.subarray(6, 10), u16(0)));
          socket.write(method(0, 10, 40, shortstr(decodeURIComponent(u.pathname.slice(1)) || "/"), shortstr(""), Buffer.from([0])));
        } else if (key === "10.41") {
          socket.write(method(1, 20, 10, shortstr("")));
        } else if (key === "20.11") {
          socket.write(method(1, 50, 10, u16(0), shortstr(queue), Buffer.from([0x02]), u32(0)));
        } else if (key === "50.11") {
          const nameLength = payload[4];
          queued = payload.readUInt32BE(5 + nameLength);
          socket.write(method(1, 60, 40, u16(0), shortstr(""), shortstr(queue), Buffer.from([0])));
          const header = Buffer.concat([u16(60), u16(0), u32(0), u32(body.length), u16(0x1000), Buffer.from([2])]);
          socket.write(frame(2, 1, header));
          socket.write(frame(3, 1, body));
          // Read one back without removing it (no-ack false, then close: it returns to the queue).
          socket.write(method(1, 60, 70, u16(0), shortstr(queue), Buffer.from([0])));
        } else if (key === "60.71" || key === "60.72") {
          if (key === "60.72") got = null;
        } else if (key === "10.50") {
          socket.destroy(new Error(`amqp: connection closed by the server: ${payload.toString("utf8", 7, 7 + payload[6])}`));
        }
        if (key === "60.71" || key === "60.72") {
          setTimeout(() => socket.write(method(0, 10, 50, u16(200), shortstr("bye"), u16(0), u16(0))), 100);
        } else if (key === "10.51") socket.end();
      }
    });
    socket.write(Buffer.from("AMQP\x00\x00\x09\x01", "binary"));
  });
}

// ---- the app -----------------------------------------------------------------------------------
const pg = process.env.DATABASE_URL ? new Postgres(process.env.DATABASE_URL) : null;
if (pg) {
  await pg.connect();
  await pg.query("CREATE TABLE IF NOT EXISTS rows (id serial PRIMARY KEY, body text NOT NULL, created timestamptz NOT NULL DEFAULT now())");
}
const version = pg ? (await pg.query("SHOW server_version"))[0].server_version : null;
console.log(
  `services-test: postgres ${version ?? "none"}, redis ${process.env.REDIS_URL ? "yes" : "no"}, amqp ${process.env.AMQP_URL ? "yes" : "no"}; listening on ${PORT}`,
);

const send = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": typeof value === "string" ? "text/plain" : "application/json" });
  res.end(typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
};

createServer(async (req, res) => {
  const { pathname } = new URL(req.url!, "http://app");
  try {
    if (pathname === "/healthz") return send(res, 200, "ok\n");
    if (pathname === "/check" && req.method === "GET") {
      const out: { postgres: string | null; redisCounter?: string | number | null; amqp?: { queued: number; got: string | null } } = { postgres: version };
      if (process.env.REDIS_URL) out.redisCounter = await redis(process.env.REDIS_URL, "INCR", "offmenu-check");
      if (process.env.AMQP_URL) out.amqp = await amqpCheck(process.env.AMQP_URL, "offmenu-check");
      return send(res, 200, out);
    }
    if (pathname !== "/rows" || !pg) return send(res, 404, { error: "not found" });
    if (req.method === "GET") return send(res, 200, { postgres: version, rows: await pg.query("SELECT id, body, created FROM rows ORDER BY id") });
    if (req.method !== "POST") return send(res, 405, { error: "GET or POST" });
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4096) return send(res, 413, { error: "too long" });
    }
    if (!body.trim()) return send(res, 400, { error: "empty body" });
    const [row] = await pg.query(`INSERT INTO rows (body) VALUES (${literal(body.trim())}) RETURNING id, body, created`);
    return send(res, 201, row);
  } catch (error) {
    console.error(`services-test: ${error.message}`);
    return send(res, 500, { error: error.message });
  }
}).listen(PORT);

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
