// Finds the layer that stalls when per-app-rehearsal.sh sees an unanswered request (run it with DIAG=<folder>).
// Each target is asked every 250 ms on a new connection, one request at a time, until SIGTERM. Targets that stall at
// the same moment share the cause: the registry is a container outside the cluster (the laptop or Docker), the API
// server is in the cluster's node (the node), the sign-in page and the site pass Envoy (the site without a sign-in, so
// Envoy refuses it; the rehearsal's own poll, signed in, is the one that reaches the app's pod).
// `self` is this process's own timer: late when the laptop has no CPU to give.
//
//   node platform/flux/test/stall-probe.ts run <out.jsonl> <node container> <name>=<url>[,<Host header>]...
//   node platform/flux/test/stall-probe.ts report <out.jsonl> [<threshold ms>]
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { loadavg } from "node:os";
import { fileURLToPath } from "node:url";

const EVERY_MS = 250;
const TIMEOUT_MS = 10_000;

/** One request: when it started, how long it took, and the status code or the error's code. */
export interface Sample {
  t: number;
  target: string;
  ms: number;
  result: string;
}

export interface Stall {
  target: string;
  from: number;
  to: number;
  results: string[];
}

/** Pure: per target, the slow or failed samples, joined while they follow each other within a second. */
export function stallsOf(samples: Sample[], thresholdMs: number): Stall[] {
  const stalls: Stall[] = [];
  for (const target of new Set(samples.map((s) => s.target))) {
    let open: Stall | undefined;
    for (const s of samples.filter((x) => x.target === target).sort((a, b) => a.t - b.t)) {
      if (s.ms < thresholdMs && /^([1-4]\d\d|late)$/.test(s.result)) continue;
      if (open && s.t - open.to <= 1000) {
        open.to = Math.max(open.to, s.t + s.ms);
        open.results.push(s.result);
      } else {
        open = { target, from: s.t, to: s.t + s.ms, results: [s.result] };
        stalls.push(open);
      }
    }
  }
  return stalls.sort((a, b) => a.from - b.from);
}

/** Pure: the stalls that overlap in time, as one event each. */
export function eventsOf(stalls: Stall[]): Stall[][] {
  const events: { to: number; stalls: Stall[] }[] = [];
  for (const stall of stalls) {
    const last = events.at(-1);
    if (last && stall.from <= last.to) {
      last.stalls.push(stall);
      last.to = Math.max(last.to, stall.to);
    } else events.push({ to: stall.to, stalls: [stall] });
  }
  return events.map((e) => e.stalls);
}

function ask(url: string, host: string | undefined): Promise<string> {
  return new Promise((resolve) => {
    // The API server's certificate is the throwaway cluster's own, and nothing secret is sent.
    const options = { agent: false, headers: host ? { Host: host } : {}, signal: AbortSignal.timeout(TIMEOUT_MS), rejectUnauthorized: false };
    const request = (url.startsWith("https:") ? https : http).get(url, options, (response) => {
      response.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
      response.on("end", () => resolve(String(response.statusCode)));
      response.resume();
    });
    request.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
  });
}

function run(out: string, node: string, targets: string[]) {
  const write = (line: object) => appendFileSync(out, `${JSON.stringify(line)}\n`);
  for (const target of targets) {
    const [, name, url, host] = /^([a-z]+)=([^,]+)(?:,(.+))?$/.exec(target)!;
    const next = async () => {
      const t = Date.now();
      const result = await ask(url, host);
      write({ t, target: name, ms: Date.now() - t, result } satisfies Sample);
      setTimeout(next, EVERY_MS);
    };
    void next();
  }
  let due = Date.now() + EVERY_MS;
  setInterval(() => {
    const now = Date.now();
    if (now - due > 200) write({ t: due, target: "self", ms: now - due, result: "late" } satisfies Sample);
    due = now + EVERY_MS;
  }, EVERY_MS);
  // The node's own account of waiting (Linux pressure stall information), beside the laptop's load.
  setInterval(() => {
    const files = ["cpu", "io", "memory"].map((kind) => `/proc/pressure/${kind}`);
    execFile("docker", ["exec", node, "grep", "-H", "some", ...files], { timeout: TIMEOUT_MS }, (error, stdout) =>
      write({ t: Date.now(), load: loadavg()[0], pressure: error ? "no answer" : stdout.trim().split("\n") }),
    );
  }, 5000);
}

function report(file: string, thresholdMs: number) {
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const samples = lines.filter((l): l is Sample => "target" in l);
  const clock = (t: number) => new Date(t).toTimeString().slice(0, 8);
  for (const target of new Set(samples.map((s) => s.target))) {
    const own = samples.filter((s) => s.target === target);
    console.log(`probe ${target}: ${own.length} samples, slowest ${Math.max(...own.map((s) => s.ms))} ms`);
  }
  const events = eventsOf(stallsOf(samples, thresholdMs));
  console.log(`stalls of ${thresholdMs} ms or more, or failed: ${events.length}`);
  for (const event of events) {
    console.log(`  ${clock(event[0].from)}`);
    for (const s of event) console.log(`    ${s.target}: ${clock(s.from)} for ${s.to - s.from} ms (${[...new Set(s.results)].join(", ")})`);
    const near = lines.findLast((l) => "pressure" in l && l.t <= event[0].from + 5000);
    if (near) console.log(`    load ${near.load.toFixed(1)}; ${[near.pressure].flat().join("; ")}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, file, ...rest] = process.argv.slice(2);
  if (command === "run" && rest.length > 1) run(file, rest[0], rest.slice(1));
  else if (command === "report" && file) report(file, Number(rest[0] ?? 1000));
  else {
    console.error("usage: stall-probe.ts run <out.jsonl> <node container> <name>=<url>[,<Host>]... | report <out.jsonl> [<threshold ms>]");
    process.exitCode = 2;
  }
}
