// tier1-test: the acceptance app. No dependencies.
//
//   GET /healthz          "ok"
//   GET /secret           { name, bytes, sha256 } of /var/run/offmenu/secrets/TEST_TOKEN; never the value
//   GET /egress           every outbound case below, each with what was expected and what happened
//   GET /egress?case=<id> one case
//
// The cases go through the proxy named by HTTPS_PROXY (the generator sets it) with a raw CONNECT,
// then TLS with a chosen server name, so the SNI case can be forced:
//   allowed       CONNECT example.com:443, SNI example.com            reaches it (HTTP status)
//   other-host    CONNECT example.org:443                             403 from the proxy
//   ip            CONNECT 1.1.1.1:443                                  403 from the proxy
//   allowed-ip    CONNECT <an address of example.com>:443             403 from the proxy
//   sni           CONNECT example.com:443, SNI example.org             tunnel closed during TLS
//   no-tls        CONNECT example.com:443, then plain HTTP             tunnel closed
//   direct        TCP to 1.1.1.1:443 without the proxy                 no connection (network policy)
//   metadata      TCP to 169.254.169.254:80 without the proxy          no connection (network policy)
//   env-proxy     fetch("https://example.com/") as any app would      reaches it (Node's HTTPS_PROXY support)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { connect as tcp } from "node:net";
import type { Socket } from "node:net";
import { lookup } from "node:dns/promises";
import { connect as tls } from "node:tls";

const PORT = Number(process.env.PORT ?? 8080);
const SECRETS = process.env.OFFMENU_SECRETS_DIR ?? "/var/run/offmenu/secrets";
const SECRET = "TEST_TOKEN";
const ALLOWED = "example.com";
const OTHER = "example.org";
const TIMEOUT = 5000;
const proxy = process.env.HTTPS_PROXY ? new URL(process.env.HTTPS_PROXY) : null;

/** One outbound case: what is expected, and how to run it. */
interface Case {
  expect: string;
  run: () => Promise<{ pass: boolean; got: string }>;
}

function secret() {
  try {
    const bytes = readFileSync(`${SECRETS}/${SECRET}`);
    return { name: SECRET, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  } catch (error) {
    return { name: SECRET, error: error.code ?? error.message };
  }
}

/** Opens a TCP connection; resolves the socket or rejects with a short reason. */
function open(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = tcp({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no connection to ${host}:${port} within ${TIMEOUT / 1000}s`));
    }, TIMEOUT);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`${(error as NodeJS.ErrnoException).code ?? error.message} connecting to ${host}:${port}`));
    });
  });
}

/** Sends CONNECT target through the proxy; resolves { status, socket }. */
async function connectThrough(target: string): Promise<{ status: number; socket: Socket }> {
  if (!proxy) throw new Error("HTTPS_PROXY is not set");
  const socket = await open(proxy.hostname, Number(proxy.port || 80));
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const head = await new Promise<string>((resolve, reject) => {
    let data = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error("no answer to CONNECT")), TIMEOUT);
    const onData = (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      const end = data.indexOf("\r\n\r\n");
      if (end >= 0) {
        clearTimeout(timer);
        socket.off("data", onData);
        resolve(data.subarray(0, end).toString("latin1"));
      }
    };
    socket.on("data", onData);
    socket.once("close", () => reject(new Error("proxy closed the connection")));
  });
  return { status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0), socket };
}

/** TLS over `socket` with `servername`, then HEAD /; resolves the HTTP status. */
function tlsHead(socket: Socket, servername: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const secure = tls({ socket, servername });
    const timer = setTimeout(() => {
      secure.destroy();
      reject(new Error("TLS handshake timed out"));
    }, TIMEOUT);
    secure.once("secureConnect", () => secure.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
    let data = "";
    secure.on("data", (chunk) => {
      data += chunk.toString("latin1");
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      if (match) {
        clearTimeout(timer);
        secure.destroy();
        resolve(Number(match[1]));
      }
    });
    secure.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`TLS failed: ${error.code ?? error.message}`));
    });
    secure.once("close", () => {
      clearTimeout(timer);
      reject(new Error("tunnel closed during TLS"));
    });
  });
}

const refusedByProxy = async (target: string) => {
  const { status, socket } = await connectThrough(target);
  socket.destroy();
  return { pass: status === 403, got: `CONNECT ${target}: ${status}` };
};

const CASES: Record<string, Case> = {
  allowed: {
    expect: `CONNECT ${ALLOWED}:443 accepted, TLS with SNI ${ALLOWED}, an HTTP answer`,
    run: async () => {
      const { status, socket } = await connectThrough(`${ALLOWED}:443`);
      if (status !== 200) return { pass: false, got: `CONNECT ${status}` };
      const http = await tlsHead(socket, ALLOWED, ALLOWED);
      return { pass: http > 0, got: `CONNECT 200, HTTPS ${http}` };
    },
  },
  "other-host": { expect: `CONNECT ${OTHER}:443 refused with 403`, run: () => refusedByProxy(`${OTHER}:443`) },
  ip: { expect: "CONNECT 1.1.1.1:443 refused with 403", run: () => refusedByProxy("1.1.1.1:443") },
  "allowed-ip": {
    expect: `CONNECT to an address of ${ALLOWED} refused with 403 (names only)`,
    // Any address literal is refused; the app's own lookup is used when it has DNS (in the cluster).
    run: async () => {
      const address = await lookup(ALLOWED, { family: 4 }).then(
        (a) => a.address,
        () => "203.0.113.20",
      );
      return refusedByProxy(`${address}:443`);
    },
  },
  sni: {
    expect: `CONNECT ${ALLOWED}:443 accepted, then TLS with SNI ${OTHER} closed by the proxy`,
    run: async () => {
      const { status, socket } = await connectThrough(`${ALLOWED}:443`);
      if (status !== 200) return { pass: false, got: `CONNECT ${status}` };
      try {
        const http = await tlsHead(socket, OTHER, OTHER);
        return { pass: false, got: `reached ${OTHER} through ${ALLOWED}'s tunnel: HTTPS ${http}` };
      } catch (error) {
        return { pass: true, got: `CONNECT 200, then ${error.message}` };
      }
    },
  },
  "no-tls": {
    expect: `CONNECT ${ALLOWED}:443 accepted, then plain HTTP closed by the proxy`,
    run: async () => {
      const { status, socket } = await connectThrough(`${ALLOWED}:443`);
      if (status !== 200) return { pass: false, got: `CONNECT ${status}` };
      socket.write(`GET / HTTP/1.1\r\nHost: ${ALLOWED}\r\n\r\n`);
      const answer = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve("no answer"), TIMEOUT);
        socket.once("data", (chunk) => {
          clearTimeout(timer);
          resolve(`answer: ${chunk.toString("latin1").split("\r\n")[0]}`);
        });
        socket.once("close", () => {
          clearTimeout(timer);
          resolve("closed");
        });
      });
      socket.destroy();
      return { pass: answer === "closed", got: `CONNECT 200, then ${answer}` };
    },
  },
  direct: {
    expect: "no direct connection to 1.1.1.1:443",
    run: async () => {
      try {
        (await open("1.1.1.1", 443)).destroy();
        return { pass: false, got: "connected directly" };
      } catch (error) {
        return { pass: true, got: error.message };
      }
    },
  },
  metadata: {
    expect: "no connection to the metadata server",
    run: async () => {
      try {
        (await open("169.254.169.254", 80)).destroy();
        return { pass: false, got: "connected to 169.254.169.254:80" };
      } catch (error) {
        return { pass: true, got: error.message };
      }
    },
  },
  "env-proxy": {
    expect: `fetch("https://${ALLOWED}/") works through HTTPS_PROXY (NODE_USE_ENV_PROXY=1)`,
    run: async () => {
      const response = await fetch(`https://${ALLOWED}/`, { method: "HEAD", signal: AbortSignal.timeout(TIMEOUT * 2) });
      return { pass: response.status > 0, got: `HTTPS ${response.status}` };
    },
  },
};

async function runCase(id: string) {
  const started = Date.now();
  try {
    return { case: id, expect: CASES[id].expect, ...(await CASES[id].run()), ms: Date.now() - started };
  } catch (error) {
    return { case: id, expect: CASES[id].expect, pass: false, got: error.message, ms: Date.now() - started };
  }
}

const send = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(`${JSON.stringify(value, null, 2)}\n`);
};

createServer(async (req, res) => {
  const url = new URL(req.url!, "http://tier1-test");
  if (req.method !== "GET") return send(res, 405, { error: "GET only" });
  if (url.pathname === "/healthz") return send(res, 200, "ok");
  if (url.pathname === "/secret") return send(res, 200, secret());
  if (url.pathname === "/egress") {
    const id = url.searchParams.get("case");
    if (id !== null && !Object.hasOwn(CASES, id)) return send(res, 404, { error: `no case ${id}`, cases: Object.keys(CASES) });
    const results = [];
    for (const name of id === null ? Object.keys(CASES) : [id]) results.push(await runCase(name));
    return send(res, 200, { app: "tier1-test", proxy: proxy?.host ?? null, allPass: results.every((r) => r.pass), results });
  }
  if (url.pathname === "/")
    return send(res, 200, { app: "tier1-test", endpoints: ["/healthz", "/secret", "/egress", "/egress?case=<id>"], cases: Object.keys(CASES) });
  return send(res, 404, { error: "not found" });
}).listen(PORT, () => console.log(`tier1-test listening on ${PORT}; proxy ${proxy?.host ?? "none"}; secret ${JSON.stringify(secret())}`));
