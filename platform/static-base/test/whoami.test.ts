// /_offmenu/whoami in the static image's nginx, against the real image:
//
//   docker buildx build --load -t offmenu-static-base:test platform/static-base
//   mise exec -- npx vitest run platform/static-base/test/whoami.test.ts
//
// OFFMENU_STATIC_BASE_IMAGE names another image. Skipped without docker or without the image. The
// container runs as the pod's `web` container does (uid 10001, read-only root, no capabilities,
// /site read-only), and the requests are written byte for byte on a socket, so header values and
// paths reach nginx exactly as written here (no client checks or cleans them).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, test } from "vitest";

import { tarGz } from "../../../cli/lib/static.ts";
import type { TarEntry } from "../../../cli/lib/static.ts";

const IMAGE = process.env.OFFMENU_STATIC_BASE_IMAGE ?? "offmenu-static-base:test";
const haveImage = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;
const skip = (!haveImage && `${IMAGE} not built`) as boolean;

const INDEX = "<!doctype html><p>the site's index</p>\n";
const FAKE = '{"user":"mallory@example.com"}\n';
const UPPER = "the site's own file at /_OFFMENU/whoami\n";
const ERROR = '{"error":"an identity header is not UTF-8 or holds a control character"}';

type Reply = { status: number; headers: Map<string, string[]>; body: Buffer };

let port = 0;
let bare = 0;
const containers: string[] = [];
const volumes: string[] = [];

const file = (name: string, text: string): TarEntry => ({ name, data: Buffer.from(text), mode: 0o644 });
const dir = (name: string): TarEntry => ({ name, type: "5", mode: 0o755 });

/**
 * Runs the image as the pod's `web` container with `entries` (under releases/r1/) as the site, on a
 * Docker volume, not a folder of this machine: its file system is Linux's, case-sensitive like the
 * pod's emptyDir, so _offmenu and _OFFMENU are two folders. Returns the laptop port.
 */
function start(entries: TarEntry[]): number {
  const volume = `offmenu-static-whoami-${process.pid}-${Date.now()}-${volumes.length}`;
  volumes.push(volume);
  const site = tarGz([
    dir("releases/"),
    dir("releases/r1/"),
    ...entries.map((entry) => ({ ...entry, name: `releases/r1/${entry.name}` })),
    { name: "current", type: "2", linkname: "releases/r1" },
  ]);
  const fill = spawnSync("docker", ["run", "--rm", "-i", "--user", "0", "-v", `${volume}:/site`, "--entrypoint", "tar", IMAGE, "-xzf", "-", "-C", "/site"], {
    input: site,
    encoding: "utf8",
  });
  if (fill.status !== 0) throw new Error(`filling the site volume: ${fill.stderr}`);
  const run = spawnSync(
    "docker",
    [
      "run",
      "-d",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=32m",
      "--user",
      "10001:10001",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "-v",
      `${volume}:/site:ro`,
      "-p",
      "127.0.0.1::8080",
      IMAGE,
    ],
    { encoding: "utf8" },
  );
  if (run.status !== 0) throw new Error(`docker run: ${run.stderr}`);
  const container = run.stdout.trim();
  containers.push(container);
  const mapped = spawnSync("docker", ["port", container, "8080/tcp"], { encoding: "utf8" }).stdout.split("\n")[0];
  return Number(mapped.slice(mapped.lastIndexOf(":") + 1));
}

beforeAll(() => {
  if (!haveImage) return;
  port = start([
    file("index.html", INDEX),
    dir("assets/"),
    file("assets/a-1.js", "console.log(1);\n"),
    dir("_offmenu/"),
    file("_offmenu/whoami", FAKE),
    file("_offmenu/whoami.json", FAKE),
    file("_offmenu/other.txt", FAKE),
    dir("_OFFMENU/"),
    file("_OFFMENU/whoami", UPPER),
  ]);
  bare = start([file("index.html", INDEX)]);
});

afterAll(() => {
  for (const container of containers) spawnSync("docker", ["rm", "-f", container]);
  for (const volume of volumes) spawnSync("docker", ["volume", "rm", "-f", volume]);
});

/** One HTTP/1.1 request written as raw bytes; `headers` are whole header lines without CRLF. */
function raw(method: string, path: string, headers: (string | Buffer)[] = [], to = port): Promise<Reply> {
  const lines: Buffer[] = [Buffer.from(`${method} ${path} HTTP/1.1\r\nHost: demo.offmenu.localhost\r\nConnection: close\r\n`, "latin1")];
  for (const header of headers) lines.push(Buffer.isBuffer(header) ? header : Buffer.from(header, "utf8"), Buffer.from("\r\n"));
  lines.push(Buffer.from("\r\n"));
  return send(Buffer.concat(lines), to);
}

/** Sends `request` exactly as given and reads the reply until nginx closes the connection. */
function send(request: Buffer, to = port): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = connect(to, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      const all = Buffer.concat(chunks);
      const split = all.indexOf("\r\n\r\n");
      const head = all.subarray(0, split).toString("latin1").split("\r\n");
      const status = Number(head[0].split(" ")[1]);
      const map = new Map<string, string[]>();
      for (const line of head.slice(1)) {
        const name = line.slice(0, line.indexOf(":")).toLowerCase();
        map.set(name, [...(map.get(name) ?? []), line.slice(line.indexOf(":") + 1).trim()]);
      }
      let body = all.subarray(split + 4);
      if (map.get("transfer-encoding")?.[0] === "chunked") {
        const parts: Buffer[] = [];
        for (let at = 0; ;) {
          const end = body.indexOf("\r\n", at);
          const size = parseInt(body.subarray(at, end).toString("latin1"), 16);
          if (size === 0) break;
          parts.push(body.subarray(end + 2, end + 2 + size));
          at = end + 2 + size + 2;
        }
        body = Buffer.concat(parts);
      }
      resolve({ status, headers: map, body });
    });
    socket.end(request);
  });
}

const whoami = (headers: (string | Buffer)[] = [], path = "/_offmenu/whoami") => raw("GET", path, headers);
const header = (reply: Reply, name: string) => reply.headers.get(name)?.join(", ");
const xUser = (value: string | Buffer) => Buffer.concat([Buffer.from("X-User: "), Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8")]);

/** The endpoint's response headers, whatever the answer. */
function assertEndpointHeaders(reply: Reply) {
  assert.equal(header(reply, "content-type"), "application/json");
  assert.equal(header(reply, "cache-control"), "no-store");
  assert.equal(header(reply, "x-content-type-options"), "nosniff");
  assert.deepEqual(
    [...reply.headers.keys()].filter((name) => name.startsWith("access-control-")),
    [],
    "no CORS header",
  );
}

/** A 200 whose body is exactly `expected`, strict UTF-8 and JSON, and whose fields are `fields`. */
function assertAnswer(reply: Reply, expected: string, fields: Record<string, unknown>) {
  assert.equal(reply.status, 200);
  assertEndpointHeaders(reply);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(reply.body);
  assert.equal(text, expected);
  assert.deepEqual(JSON.parse(text), fields);
}

describe("/_offmenu/whoami", { skip }, () => {
  test("with no X-User: user is null, and no other field", async () => {
    assertAnswer(await whoami(), '{"user":null}', { user: null });
    assertAnswer(await whoami(["X-User:"]), '{"user":null}', { user: null });
  });

  test("with X-User: the value as a JSON string", async () => {
    assertAnswer(await whoami(["X-User: alice@example.com"]), '{"user":"alice@example.com"}', { user: "alice@example.com" });
  });

  test("id and groups only when the pod receives X-User-Id and X-User-Groups (manifest identity)", async () => {
    const groups = Buffer.from(JSON.stringify(["team-a", "team b"])).toString("base64");
    assertAnswer(
      await whoami(["X-User: alice@example.com", "X-User-Id: local-0123456789abcdef", `X-User-Groups: ${groups}`]),
      `{"user":"alice@example.com","id":"local-0123456789abcdef","groupsBase64":"${groups}"}`,
      { user: "alice@example.com", id: "local-0123456789abcdef", groupsBase64: groups },
    );
    assertAnswer(await whoami(["X-User: alice@example.com", "X-User-Id: 1"]), '{"user":"alice@example.com","id":"1"}', {
      user: "alice@example.com",
      id: "1",
    });
    assertAnswer(await whoami(["X-User-Groups: W10="]), '{"user":null,"groupsBase64":"W10="}', { user: null, groupsBase64: "W10=" });
    assertAnswer(await whoami(["X-User: a", 'X-User-Id: x"y\\']), '{"user":"a","id":"x\\"y\\\\"}', { user: "a", id: 'x"y\\' });
    assertAnswer(await whoami(["X-User: a", "X_User_Id: forged"]), '{"user":"a"}', { user: "a" });
  });

  // [what, the X-User value, the exact body]
  const hostile: [string, string, string][] = [
    ["a quote", 'a"b@example.com', '{"user":"a\\"b@example.com"}'],
    ["a backslash", "a\\b@example.com", '{"user":"a\\\\b@example.com"}'],
    ["a trailing backslash", "alice\\", '{"user":"alice\\\\"}'],
    ["a backslash before a quote", '\\"', '{"user":"\\\\\\""}'],
    ["a field injection", '","admin":true,"x":"', '{"user":"\\",\\"admin\\":true,\\"x\\":\\""}'],
    ["escape sequences as text", "\\n\\u0022\\t", '{"user":"\\\\n\\\\u0022\\\\t"}'],
    ["percent-encoded line feed and quote", "a%0A%22b", '{"user":"a%0A%22b"}'],
    ["a script tag", "</script><script>alert(1)</script>", '{"user":"</script><script>alert(1)</script>"}'],
    ["an HTML comment and entity", "<!--&quot;-->", '{"user":"<!--&quot;-->"}'],
    ["two-byte UTF-8", "zoë@exämple.com", '{"user":"zoë@exämple.com"}'],
    ["three-byte UTF-8", "用户@例子.中国", '{"user":"用户@例子.中国"}'],
    ["four-byte UTF-8", "🙂@example.com", '{"user":"🙂@example.com"}'],
    ["U+2028 and U+2029", "a b c", '{"user":"a b c"}'],
    ["a 4 kB value", "a".repeat(4096), `{"user":"${"a".repeat(4096)}"}`],
    ["a 4 kB value of quotes and backslashes", '"\\'.repeat(2048), `{"user":"${'\\"\\\\'.repeat(2048)}"}`],
  ];
  for (const [what, value, body] of hostile) {
    test(`hostile X-User, ${what}: a correct JSON string that decodes to the value`, async () => {
      const reply = await whoami([xUser(value)]);
      assertAnswer(reply, body, { user: value });
    });
  }

  // [what, the raw X-User bytes]
  const refused: [string, Buffer][] = [
    ["a tab", Buffer.from("a\tb")],
    ["U+0001", Buffer.from("a\x01b", "latin1")],
    ["U+001F", Buffer.from("a\x1fb", "latin1")],
    ["U+007F", Buffer.from("a\x7fb", "latin1")],
    ["a byte that is never UTF-8 (FF)", Buffer.from([0x61, 0xff])],
    ["a Latin-1 byte (E9)", Buffer.from([0x7a, 0x6f, 0xe9])],
    ["an overlong slash (C0 AF)", Buffer.from([0xc0, 0xaf])],
    ["a UTF-16 surrogate (ED A0 80)", Buffer.from([0xed, 0xa0, 0x80])],
    ["a sequence cut short at the end (C3)", Buffer.from([0x61, 0xc3])],
    ["a code point above U+10FFFF (F4 90 80 80)", Buffer.from([0xf4, 0x90, 0x80, 0x80])],
  ];
  for (const [what, value] of refused) {
    test(`X-User with ${what}: 500 and a fixed error, never the value`, async () => {
      const reply = await whoami([xUser(value)]);
      assert.equal(reply.status, 500);
      assertEndpointHeaders(reply);
      assert.equal(reply.body.toString("utf8"), ERROR);
    });
  }

  test("an invalid X-User-Id or X-User-Groups is refused too, and two halves of one sequence in two headers do not pair up", async () => {
    for (const headers of [
      ["X-User: alice@example.com", Buffer.from("X-User-Id: a\x01", "latin1")],
      ["X-User: alice@example.com", Buffer.from([...Buffer.from("X-User-Groups: "), 0xff])],
      [Buffer.from([...Buffer.from("X-User: a"), 0xc3]), Buffer.from([...Buffer.from("X-User-Id: "), 0xa9, 0x62])],
    ]) {
      const reply = await whoami(headers);
      assert.equal(reply.status, 500);
      assert.equal(reply.body.toString("utf8"), ERROR);
    }
  });

  test("what nginx refuses before the endpoint: a NUL byte, a folded header line, a header over 8 kB (400)", async () => {
    assert.equal((await whoami([Buffer.from("X-User: a\0b", "latin1")])).status, 400);
    assert.equal((await whoami(["X-User: alice@example.com\r\n mallory@example.com"])).status, 400);
    assert.equal((await whoami([xUser("a".repeat(9000))])).status, 400);
  });

  test("two X-User headers are joined by nginx and still come out as one correct string (Envoy sends one)", async () => {
    assertAnswer(await whoami(["X-User: alice@example.com", 'X-User: "mallory"']), '{"user":"alice@example.com, \\"mallory\\""}', {
      user: 'alice@example.com, "mallory"',
    });
  });

  test("HEAD: the same status and headers, no body", async () => {
    const reply = await raw("HEAD", "/_offmenu/whoami", ["X-User: alice@example.com"]);
    assert.equal(reply.status, 200);
    assertEndpointHeaders(reply);
    assert.equal(reply.body.length, 0);
  });

  test("every other method is refused with 405 and no CORS header, a preflight included", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]) {
      const reply = await raw(method, "/_offmenu/whoami", ["X-User: alice@example.com", "Origin: http://evil.example", "Access-Control-Request-Method: GET"]);
      assert.equal(reply.status, 405, method);
      assert.deepEqual(
        [...reply.headers.keys()].filter((name) => name.startsWith("access-control-")),
        [],
        method,
      );
      assert.ok(!reply.body.toString().includes("alice"), method);
    }
  });

  test("a request from another origin gets the same answer and no CORS header, so a browser keeps it from that page", async () => {
    const reply = await whoami(["X-User: alice@example.com", "Origin: http://evil.example", "Sec-Fetch-Site: cross-site"]);
    assertAnswer(reply, '{"user":"alice@example.com"}', { user: "alice@example.com" });
  });

  test("a file of the site at the same path never wins", async () => {
    const reply = await whoami(["X-User: alice@example.com"]);
    assertAnswer(reply, '{"user":"alice@example.com"}', { user: "alice@example.com" });
    assert.ok(!reply.body.toString().includes("mallory"));
    assertAnswer(await whoami(), '{"user":null}', { user: null });
  });

  // [path, what it must reach]: "endpoint" (alice's answer), "reserved" (404), "index" (the site's
  // index.html through the fallback), "upper" (the site's own file /_OFFMENU/whoami), "bad" (400).
  const paths: [string, "endpoint" | "reserved" | "index" | "upper" | "bad"][] = [
    ["/_offmenu/whoami?x=1", "endpoint"],
    ["/_offmenu//whoami", "endpoint"],
    ["//_offmenu/whoami", "endpoint"],
    ["/_offmenu/./whoami", "endpoint"],
    ["/x/../_offmenu/whoami", "endpoint"],
    ["/assets/../_offmenu/whoami", "endpoint"],
    ["/%5Foffmenu/whoami", "endpoint"],
    ["/_offmenu/%77hoami", "endpoint"],
    ["/_offmenu%2Fwhoami", "endpoint"],
    ["/_offmenu/whoami/", "reserved"],
    ["/_offmenu/whoami/..", "reserved"],
    ["/_offmenu/whoami%2F", "reserved"],
    ["/_offmenu/whoami.json", "reserved"],
    ["/_offmenu/whoami;x", "reserved"],
    ["/_offmenu/WHOAMI", "reserved"],
    ["/_offmenu/other.txt", "reserved"],
    ["/_offmenu/", "reserved"],
    ["/_offmenu/../index.html", "index"],
    ["/_offmenu/whoami/../../", "index"],
    ["/_Offmenu/whoami", "index"],
    ["/_OFFMENU/whoami", "upper"],
    ["/../_offmenu/whoami", "bad"],
  ];
  for (const [path, reaches] of paths) {
    test(`${path} reaches ${reaches}`, async () => {
      const reply = await whoami(["X-User: alice@example.com"], path);
      const body = reply.body.toString("utf8");
      if (reaches === "endpoint") assertAnswer(reply, '{"user":"alice@example.com"}', { user: "alice@example.com" });
      if (reaches === "reserved") assert.equal(reply.status, 404);
      if (reaches === "index") assert.deepEqual([reply.status, body], [200, INDEX]);
      if (reaches === "upper") assert.deepEqual([reply.status, body, header(reply, "cache-control")], [200, UPPER, "no-cache"]);
      if (reaches === "bad") assert.equal(reply.status, 400);
      assert.ok(!body.includes("mallory"));
    });
  }
});

describe("/_offmenu/whoami: compression, sizes, header framing, other methods and error pages", { skip }, () => {
  /** The whole answer for these values, as JSON.stringify writes it (it escapes " and \\ the same way). */
  const json = (fields: Record<string, string>) => JSON.stringify(fields);

  test("Accept-Encoding: gzip: the body decompresses to the escaped JSON, with Vary, no-store and nosniff", async () => {
    for (const value of ['a"b\\c@example.com', '"\\'.repeat(2048)]) {
      const reply = await whoami([xUser(value), "Accept-Encoding: gzip"]);
      assert.equal(reply.status, 200);
      assertEndpointHeaders(reply);
      assert.equal(header(reply, "content-encoding"), "gzip");
      assert.equal(header(reply, "vary"), "Accept-Encoding");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(gunzipSync(reply.body));
      assert.equal(text, json({ user: value }));
      assert.deepEqual(JSON.parse(text), { user: value });
    }
  });

  // Values of every length near 1, 4 and 8 kB up to the largest nginx takes in one 8 kB header line
  // ("X-User: " + 8182 bytes + CRLF): " or \ just before and at each 1024-byte offset, or filling it.
  const lengths = [1023, 1024, 1025, 4095, 4096, 4097, 8181, 8182];
  const shapes: [string, (length: number) => string][] = [
    ['" at 1024k-1 and 1024k', (length) => at(length, '"')],
    ["\\ at 1024k-1 and 1024k", (length) => at(length, "\\")],
    ['only "', (length) => '"'.repeat(length)],
    ["only \\", (length) => "\\".repeat(length)],
  ];
  function at(length: number, special: string): string {
    const value = Array.from({ length }, () => "a");
    for (let k = 1; 1024 * k <= length; k += 1) {
      value[1024 * k - 1] = special;
      if (1024 * k < length) value[1024 * k] = special;
    }
    return value.join("");
  }
  for (const length of lengths) {
    for (const [what, make] of shapes) {
      test(`a ${length}-byte X-User, ${what}: the exact escaped value`, async () => {
        const value = make(length);
        assert.equal(value.length, length);
        assertAnswer(await whoami([xUser(value)]), json({ user: value }), { user: value });
      });
    }
  }

  test('8182 bytes of " is the largest X-User nginx takes, and it answers it correctly; 8183 bytes is 400', async () => {
    const largest = '"'.repeat(8182);
    assertAnswer(await whoami([xUser(largest)]), json({ user: largest }), { user: largest });
    assert.equal((await whoami([xUser('"'.repeat(8183))])).status, 400);
  });

  test("all three headers at 8000 bytes each: every field exact", async () => {
    const user = '"\\a'.repeat(2667).slice(0, 8000);
    const id = "\\".repeat(8000);
    const groups = '"'.repeat(8000);
    const reply = await whoami([xUser(user), `X-User-Id: ${id}`, `X-User-Groups: ${groups}`]);
    assertAnswer(reply, json({ user, id, groupsBase64: groups }), { user, id, groupsBase64: groups });
  });

  test('duplicate X-User lines are joined with ", " into one correct string, also past 8 kB', async () => {
    assertAnswer(await whoami(['X-User: a"b', "X-User: c\\d", 'X-User: "']), json({ user: 'a"b, c\\d, "' }), { user: 'a"b, c\\d, "' });
    const first = '"'.repeat(5000);
    const second = "\\".repeat(5000);
    const joined = `${first}, ${second}`;
    assertAnswer(await whoami([xUser(first), xUser(second)]), json({ user: joined }), { user: joined });
  });

  test("a tab at the start of the value is 500 with the fixed body", async () => {
    for (const line of ["X-User:\talice@example.com", "X-User: \talice@example.com"]) {
      const reply = await whoami([line]);
      assert.equal(reply.status, 500);
      assertEndpointHeaders(reply);
      assert.equal(reply.body.toString("utf8"), ERROR);
    }
  });

  test("a bare line feed ends a header line, so it never enters a value", async () => {
    const mixed = await send(
      Buffer.from("GET /_offmenu/whoami HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-User: alice@example.com\nX-Other: mallory@example.com\r\n\r\n"),
    );
    assertAnswer(mixed, json({ user: "alice@example.com" }), { user: "alice@example.com" });
    const bareOnly = await send(
      Buffer.from("GET /_offmenu/whoami HTTP/1.1\nHost: x\nConnection: close\nX-User: alice@example.com\nmallory@example.com: x\n\n"),
    );
    assertAnswer(bareOnly, json({ user: "alice@example.com" }), { user: "alice@example.com" });
  });

  test("/_offmenu with no slash: 301 to /_offmenu/, then 404, when the site has a _offmenu folder; the site's index when it has none", async () => {
    const folder = await whoami(["X-User: alice@example.com"], "/_offmenu");
    assert.deepEqual([folder.status, header(folder, "location")], [301, "/_offmenu/"]);
    assert.equal((await whoami(["X-User: alice@example.com"], "/_offmenu/")).status, 404);
    const none = await raw("GET", "/_offmenu", ["X-User: alice@example.com"], bare);
    assert.deepEqual([none.status, none.body.toString("utf8")], [200, INDEX]);
    const endpoint = await raw("GET", "/_offmenu/whoami", ["X-User: alice@example.com"], bare);
    assertAnswer(endpoint, json({ user: "alice@example.com" }), { user: "alice@example.com" });
  });

  test("405 for other methods is made before the location is chosen: nginx's page, no no-store, and no header value in it", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]) {
      const reply = await raw(method, "/_offmenu/whoami", ["X-User: alice-405@example.com", "X-User-Id: id-405"]);
      assert.equal(reply.status, 405, method);
      assert.equal(header(reply, "content-type"), "text/html", method);
      assert.equal(header(reply, "cache-control"), undefined, method);
      assert.equal(header(reply, "x-content-type-options"), undefined, method);
      assert.match(reply.body.toString("utf8"), /^<html>\r\n<head><title>405 Not Allowed<\/title>/, method);
      assert.ok(!/alice-405|id-405/.test(reply.body.toString("utf8")), method);
    }
  });

  test("CONNECT: 400 with a path as its target, 405 with host:port; neither holds a header value", async () => {
    const path = await send(Buffer.from("CONNECT /_offmenu/whoami HTTP/1.1\r\nHost: x\r\nX-User: alice-connect@example.com\r\n\r\n"));
    const authority = await send(
      Buffer.from("CONNECT demo.offmenu.localhost:443 HTTP/1.1\r\nHost: demo.offmenu.localhost:443\r\nX-User: alice-connect@example.com\r\n\r\n"),
    );
    assert.deepEqual([path.status, authority.status], [400, 405]);
    for (const reply of [path, authority]) {
      assert.equal(header(reply, "cache-control"), undefined);
      assert.ok(!reply.body.toString("utf8").includes("alice-connect"));
    }
  });

  test("nginx's own error page inside the location (413, a body over 1k): sub_filter turns its line feeds into quotes; no header value; no-store and nosniff", async () => {
    const reply = await whoami(["X-User: alice-413@example.com", "Content-Length: 2000"]);
    assert.equal(reply.status, 413);
    assert.equal(header(reply, "content-type"), "text/html");
    assert.equal(header(reply, "cache-control"), "no-store");
    assert.equal(header(reply, "x-content-type-options"), "nosniff");
    const body = reply.body.toString("utf8");
    assert.equal(
      body,
      '<html>\r"<head><title>413 Request Entity Too Large</title></head>\r"<body>\r"<center><h1>413 Request Entity Too Large</h1></center>\r"<hr><center>nginx</center>\r"</body>\r"</html>\r"',
    );
    assert.ok(!body.includes("alice-413"));
  });
});

describe("the rest of the site is served as before", { skip }, () => {
  test("pages, the fallback, assets, health and methods", async () => {
    const page = await raw("GET", "/");
    assert.deepEqual([page.status, page.body.toString(), header(page, "content-type")], [200, INDEX, "text/html"]);
    assert.equal(header(page, "cache-control"), "no-cache");
    assert.equal(header(page, "x-content-type-options"), "nosniff");
    assert.equal(header(page, "referrer-policy"), "same-origin");
    const deep = await raw("GET", "/deep/link", ["X-User: alice@example.com"]);
    assert.deepEqual([deep.status, deep.body.toString()], [200, INDEX]);
    const asset = await raw("GET", "/assets/a-1.js");
    assert.deepEqual([asset.status, asset.body.toString(), header(asset, "cache-control")], [200, "console.log(1);\n", "public, max-age=31536000, immutable"]);
    const missing = await raw("GET", "/assets/missing.js");
    assert.deepEqual([missing.status, header(missing, "cache-control")], [404, undefined]);
    assert.deepEqual([(await raw("GET", "/healthz")).status, (await raw("GET", "/livez")).status], [200, 200]);
    assert.equal((await raw("POST", "/")).status, 405);
    assert.equal((await raw("HEAD", "/")).status, 200);
  });
});
