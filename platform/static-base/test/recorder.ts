// The fetcher's tests run offmenu-fetch only inside the local static image, never under the
// host's shell. One long-lived container per test file ("box": `docker run -d
// --pull=never`, then `docker exec` per case, which costs far less than a `docker run` under load). runFetch runs
// the fetcher there for a few seconds and records where each request goes and what it says, answering nothing: an
// `openssl` stand-in for https (first on PATH), and for plain http a listener on 127.0.0.1:4443, the address the
// box gives the local storage endpoint's host. The box's /tmp allows exec (Docker's tmpfs does not by default), or
// the shell would skip the stand-in and run the real openssl.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

export const IMAGE = process.env.OFFMENU_STATIC_BASE_IMAGE ?? "offmenu-static-base:test";
export const haveImage =
  spawnSync("docker", ["version"], { encoding: "utf8" }).status === 0 && spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" }).status === 0;
/** vitest's skip for a test that needs the image: the reason when it is absent (vitest types skip as a boolean). */
export const NEEDS_IMAGE = (!haveImage && `${IMAGE} not built (docker build -t offmenu-static-base:test platform/static-base)`) as boolean;

/** Removes a test's folder. On Linux the files the container's user wrote are not ours to delete, so its root empties the folder first. */
export function removeWork(dir: string, image = IMAGE): void {
  spawnSync("docker", [
    "run",
    "--rm",
    "--pull=never",
    "--network",
    "none",
    "--user",
    "0",
    "-v",
    `${dir}:/work`,
    "--entrypoint",
    "find",
    image,
    "/work",
    "-mindepth",
    "1",
    "-delete",
  ]);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}

/** One request a stand-in client received: the client, host:port, its arguments and the request's text. */
export interface Recorded {
  client: "nc" | "openssl";
  target: string;
  args: string;
  request: string;
}

/** The local profile's storage endpoint, which the box sends to its own listener. */
export const LOCAL_STORAGE_HOST = "storage.offmenu-storage.svc.cluster.local";

// The openssl stand-in, written into the box once: openssl s_client ... -connect <host:port> ...: the request comes
// on stdin.
const STANDINS = `set -eu
mkdir -p /tmp/standins
cat >/tmp/standins/openssl <<'EOF'
#!/bin/sh
n=$(ls "$REC_DIR" | wc -l | tr -d ' ')
t="" prev=""
for a; do [ "$prev" = -connect ] && t=$a; prev=$a; done
printf 'openssl\\n%s\\n%s\\n' "$t" "$*" >"$REC_DIR/$n.head"
cat >"$REC_DIR/$n.body"
exit 1
EOF
chmod 0755 /tmp/standins/openssl
`;

// One run: a fresh folder, the fetcher for at most FETCH_SECONDS with the stand-ins first on PATH, then its exit
// status, its stderr and each recorded request, each base64 on one line.
const RUN = `d=$(mktemp -d /tmp/run-XXXXXX)
mkdir -p "$d/req" "$d/site" "$d/gcp"
( k=0; while [ ! -f "$d/stop" ]; do nc -l -p 4443 >"$d/listen.$k" 2>/dev/null & echo $! >"$d/nc.pid"; wait $!; k=$((k + 1)); done ) &
listener=$!
REC_DIR="$d/req" PATH="/tmp/standins:$PATH" OFFMENU_SITE="$d/site" OFFMENU_GCP="$d/gcp" TMPDIR="$d" \\
  timeout "$FETCH_SECONDS" sh /usr/local/bin/offmenu-fetch "$@" 2>"$d/stderr" >/dev/null
status=$?
sleep 0.3
touch "$d/stop"
kill "$(cat "$d/nc.pid" 2>/dev/null)" 2>/dev/null
wait "$listener" 2>/dev/null
k=0
while [ -f "$d/listen.$k" ]; do
  if [ -s "$d/listen.$k" ]; then
    n=$(ls "$d/req" | grep -c head)
    printf 'nc\\n${LOCAL_STORAGE_HOST}:4443\\nlistener\\n' >"$d/req/$n.head"
    cp "$d/listen.$k" "$d/req/$n.body"
  fi
  k=$((k + 1))
done
echo "STATUS $status"
echo "STDERR $(base64 -w0 <"$d/stderr")"
i=0
while [ -f "$d/req/$i.head" ]; do
  echo "REQ $(base64 -w0 <"$d/req/$i.head") $( [ -f "$d/req/$i.body" ] && base64 -w0 <"$d/req/$i.body")"
  i=$((i + 1))
done
rm -rf "$d"
`;

export interface Box {
  id: string;
}

/** docker exec in the box, with env and optional stdin. */
export function boxExec(box: Box, command: string[], { env = {}, input }: { env?: Record<string, string>; input?: string } = {}) {
  const args = ["exec", ...(input === undefined ? [] : ["-i"]), ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), box.id, ...command];
  return spawnSync("docker", args, { encoding: "utf8", input, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
}

/** Starts the box (null without the image); call stopBox in afterAll. */
export function startBox(): Box | null {
  if (!haveImage) return null;
  const started = spawnSync(
    "docker",
    ["run", "-d", "--pull=never", "--rm", "--read-only", "--tmpfs", "/tmp:rw,exec,size=64m", "--user", "10001:10001"].concat([
      "--add-host",
      `${LOCAL_STORAGE_HOST}:127.0.0.1`,
      "--entrypoint",
      "sleep",
      IMAGE,
      "3600",
    ]),
    { encoding: "utf8" },
  );
  assert.equal(started.status, 0, started.stderr);
  const box = { id: started.stdout.trim() };
  const setup = boxExec(box, ["sh", "-c", STANDINS]);
  assert.equal(setup.status, 0, setup.stderr);
  return box;
}

export function stopBox(box: Box | null): void {
  if (box) spawnSync("docker", ["rm", "-f", box.id]);
}

/** Writes a file in the box (for a token file a test names). */
export function boxWrite(box: Box, path: string, content: string): void {
  const r = boxExec(box, ["sh", "-c", 'mkdir -p "$(dirname "$0")" && cat >"$0"', path], { input: content });
  assert.equal(r.status, 0, r.stderr);
}

const b64 = (text: string | undefined) => Buffer.from(text ?? "", "base64").toString("utf8");

/** Runs the fetcher in the box for at most <seconds> (3 by default); the stand-ins record each request. */
export function runFetch(box: Box, args: string[], env: Record<string, string> = {}, seconds = 3) {
  const r = boxExec(box, ["sh", "-c", RUN, "sh", ...args], { env: { ...env, FETCH_SECONDS: String(seconds) } });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split("\n");
  const status = Number(lines.find((l) => l.startsWith("STATUS "))!.slice(7));
  const stderr = b64(lines.find((l) => l.startsWith("STDERR "))?.slice(7));
  const requests: Recorded[] = lines
    .filter((l) => l.startsWith("REQ "))
    .map((l) => {
      const [, head, body] = l.split(" ");
      const [client, target, recordedArgs] = b64(head).split("\n");
      return { client: client as Recorded["client"], target, args: recordedArgs, request: b64(body) };
    });
  return { status, stderr, requests };
}

/** The request line of a recorded request ("GET /path HTTP/1.0"). */
export const requestLine = (r: Recorded) => r.request.split("\r\n")[0];
