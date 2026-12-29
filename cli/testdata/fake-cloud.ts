// A fake gcloud, docker and kubectl on PATH for the `--json` tests (cli/json.test.ts): they answer from one world file,
// keep the objects a command writes (so a deploy, a publish and a rollout see each other), and record every call.
// Nothing leaves the laptop. Dev-only; the scripts are plain CommonJS so they need no install.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface FakeObject {
  content: string;
  generation: number;
  created: string;
}

export interface World {
  account: string;
  callsFile: string;
  /** gs://bucket/path -> object */
  objects: Record<string, FakeObject>;
  /** The digest `docker push` reports. */
  pushDigest: string;
  nextGeneration: number;
  /** kubectl: the static fetcher's status, or "auto" for one that serves whatever the app's pointer names. */
  fetchStatus: Record<string, Record<string, string> | "auto">;
}

const PRELUDE = `
const fs = require("node:fs");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const worldFile = process.env.FAKE_WORLD;
const world = JSON.parse(fs.readFileSync(worldFile, "utf8"));
const save = () => fs.writeFileSync(worldFile, JSON.stringify(world));
const args = process.argv.slice(2);
fs.appendFileSync(world.callsFile, require("node:path").basename(process.argv[1]) + " " + args.join(" ") + "\\n");
const fail = (message, code = 1) => { process.stderr.write(message + "\\n"); process.exit(code); };
const md5 = (text) => crypto.createHash("md5").update(text).digest("base64");
const positional = args.filter((a) => !a.startsWith("--"));
const bucketOf = (url) => url.replace(/^gs:\\/\\/([^/]+)\\/.*$/, "$1");
`;

const GCLOUD = `${PRELUDE}
const verb = positional.slice(0, 2).join(" ");
const strip = (url) => url.split("#")[0];
const put = (url, content) => {
  const old = world.objects[url];
  world.objects[url] = { content, generation: ++world.nextGeneration, created: "2026-12-01T10:00:00+0000" };
  return old;
};
if (world.failList && verb === "storage objects" && positional[2] === "list") fail("ERROR: (gcloud.storage.objects.list) 403 forbidden");
// A person with read-only rights on the bucket.
if (world.failWrite && (verb === "storage cp" || verb === "storage rm")) fail("ERROR: (gcloud.storage) HTTPError 403: does not have storage.objects.create access");
if (verb === "config get-value") process.stdout.write(world.account + "\\n");
else if (verb === "auth print-access-token") process.stdout.write("fake-token\\n");
else if (verb === "storage cat") {
  const object = world.objects[strip(positional[2])];
  if (!object) fail("ERROR: (gcloud.storage.cat) No URLs matched: " + positional[2]);
  process.stdout.write(object.content);
} else if (verb === "storage objects" && positional[2] === "list") {
  const pattern = positional[3];
  const glob = pattern.endsWith("/**") ? "deep" : pattern.endsWith("/*") ? "shallow" : null;
  const prefix = glob ? pattern.slice(0, pattern.lastIndexOf("/") + 1) : pattern;
  const found = Object.entries(world.objects).filter(([key]) => {
    if (!glob) return key === pattern;
    if (!key.startsWith(prefix)) return false;
    return glob === "deep" || !key.slice(prefix.length).includes("/");
  });
  process.stdout.write(JSON.stringify(found.map(([key, o]) => ({
    name: key.replace(/^gs:\\/\\/[^/]+\\//, ""), generation: String(o.generation), md5_hash: md5(o.content),
    creation_time: o.created, update_time: o.created, size: String(o.content.length),
  }))));
} else if (verb === "storage objects" && positional[2] === "describe") {
  const object = world.objects[positional[3]];
  if (!object) fail("ERROR: (gcloud.storage.objects.describe) not found: 404");
  process.stdout.write(JSON.stringify({ generation: String(object.generation), creation_time: object.created }));
} else if (verb === "storage rm") {
  // The slot claims and the gcloud route's clock objects are deleted at their generation.
  const url = positional[2];
  const match = args.find((a) => a.startsWith("--if-generation-match="));
  if (!world.objects[url]) fail("ERROR: (gcloud.storage.rm) The following URLs matched no objects or files:\\n-" + url);
  if (match && match.split("=")[1] !== String(world.objects[url].generation)) fail("ERROR: 412 conditionNotMet: precondition failed");
  delete world.objects[url];
  save();
} else if (verb === "storage cp") {
  const [, , file, url] = positional;
  const match = args.find((a) => a.startsWith("--if-generation-match="));
  if (match) {
    const want = match.split("=")[1];
    const have = String(world.objects[url]?.generation ?? 0);
    if (want !== have) fail("ERROR: 412 conditionNotMet: precondition failed");
  }
  put(url, fs.readFileSync(file, "utf8"));
  save();
  // World.noCreatedLine is a gcloud that wrote but printed no "Created:" line.
  if (args.includes("--print-created-message") && !world.noCreatedLine) process.stderr.write("Created: " + url + "#" + world.objects[url].generation + "\\n");
} else if (verb === "storage rsync") {
  const [, , dir, target] = positional;
  const files = cp.execFileSync("find", [dir, "-type", "f"], { encoding: "utf8" }).split("\\n").filter(Boolean);
  const keep = new Set();
  for (const file of files) {
    const rel = file.slice(dir.length + 1);
    const url = target + "/" + rel;
    keep.add(url);
    const content = fs.readFileSync(file, "utf8");
    if (world.objects[url]?.content !== content) put(url, content);
  }
  for (const url of Object.keys(world.objects)) if (url.startsWith(target + "/") && !keep.has(url)) delete world.objects[url];
  save();
  process.stderr.write("Copying " + files.length + " file(s)\\n");
} else if (verb === "secrets versions") {
  const id = positional[3];
  world.secrets = world.secrets || {};
  if (positional[2] === "list") {
    if (!world.secrets[id]) fail("ERROR: NOT_FOUND: secret " + id);
    process.stdout.write(JSON.stringify(world.secrets[id]));
  } else {
    // What arrived on standard input: its length and hash only, never the value.
    const input = fs.readFileSync(0);
    world.secretInputs = (world.secretInputs || []).concat([{ id, bytes: input.length, sha256: crypto.createHash("sha256").update(input).digest("hex") }]);
    world.secrets[id] = (world.secrets[id] || []).concat([{ name: "projects/1/secrets/" + id + "/versions/" + ((world.secrets[id] || []).length + 1), state: "ENABLED", createTime: "2026-12-01T10:00:00Z" }]);
    save();
  }
} else if (verb === "artifacts docker") {
  process.stdout.write(world.pushDigest + "\\n");
} else fail("fake gcloud: unexpected " + args.join(" "));
`;

const DOCKER = `${PRELUDE}
const line = args.join(" ");
if (args[0] === "context") process.stdout.write("unix:///fake-docker.sock\\n");
else if (args[0] === "info") process.stdout.write("buildx " + process.argv[1] + "\\n");
else if (args[0] === "image" && args[1] === "inspect") {
  if (args.includes("--format")) process.stdout.write("sha256:" + "a".repeat(64) + "\\n");
  else if (args[args.length - 1].startsWith("missing")) fail("Error: No such image", 1);
  else process.stdout.write(JSON.stringify([{ Id: "sha256:" + "a".repeat(64), Os: "linux", Architecture: "amd64", Size: 1000000, Config: { User: "10001" } }]));
} else if (args[0] === "tag" || args[0] === "rmi" || args[0] === "rm" || args[0] === "login" || args[0] === "pull" || (args[0] === "image" && args[1] === "rm")) {
} else if (args[0] === "create") process.stdout.write("container1\\n");
else if (args[0] === "export") {
  const dir = fs.mkdtempSync(require("node:os").tmpdir() + "/fake-docker-");
  fs.mkdirSync(dir + "/app");
  fs.writeFileSync(dir + "/app/server", "x");
  cp.execFileSync("tar", ["-cf", "-", "-C", dir, "."], { stdio: ["ignore", "inherit", "inherit"] });
} else if (args[0] === "push") process.stdout.write("latest: digest: " + world.pushDigest + " size: 1\\n");
else fail("fake docker: unexpected " + line);
`;

const KUBECTL = `${PRELUDE}
const ns = args[args.indexOf("-n") + 1];
const deploymentOf = (app) => {
  const published = world.objects["gs://" + world.manifestsBucket + "/offmenu/" + app + "/deployment-" + app + ".yaml"];
  if (!published) return null;
  return JSON.parse(published.content);
};
if (args.includes("kustomizations.kustomize.toolkit.fluxcd.io")) {
  // Flux-system's Kustomizations; by default the single layout's and one per published app, all Ready.
  process.stdout.write(JSON.stringify({ items: world.kustomizations || ["offmenu-apps", ...new Set(Object.keys(world.objects).map((url) => /\\/offmenu\\/([a-z0-9-]+)\\/deployment-/.exec(url)).filter(Boolean).map((m) => "offmenu-app-" + m[1]))].map((name) => ({
    metadata: { name },
    spec: {},
    status: {
      conditions: [{ type: "Ready", status: "True", reason: "ReconciliationSucceeded", message: "Applied revision: sha256:" + "e".repeat(64), lastTransitionTime: "2026-12-01T10:00:00Z" }],
      lastAppliedRevision: "sha256:" + "e".repeat(64),
      lastAttemptedRevision: "sha256:" + "e".repeat(64),
      history: [{ lastReconciled: "2026-12-01T10:05:00Z" }],
    },
  })) }));
} else if (args.includes("buckets.source.toolkit.fluxcd.io")) {
  // By default Flux fetched the bucket just now.
  process.stdout.write(JSON.stringify(world.fluxBucket || {
    spec: { interval: "1m0s" },
    status: { artifact: { revision: "sha256:" + "e".repeat(64), lastUpdateTime: new Date().toISOString() }, conditions: [{ type: "Ready", status: "True" }] },
  }));
} else if (args.includes("deployment")) {
  const d = deploymentOf(ns);
  if (!d || (world.noDeployment || []).includes(ns)) fail('Error from server (NotFound): deployments.apps "' + ns + '" not found');
  const replicas = (world.replicas || {})[ns] ?? 1;
  process.stdout.write(JSON.stringify({
    metadata: { generation: 1, labels: { "kustomize.toolkit.fluxcd.io/name": "offmenu-apps" } },
    spec: { replicas, template: { spec: { containers: [{ image: d.spec.template.spec.containers[0].image }] } } },
    status: { observedGeneration: 1, updatedReplicas: replicas, replicas, availableReplicas: replicas, readyReplicas: replicas, conditions: [{ type: "Available", status: replicas ? "True" : "False" }] },
  }));
} else if (args.includes("pods")) {
  const digest = (world.podDigest || {})[ns];
  process.stdout.write(JSON.stringify({ items: digest ? [{
    metadata: { name: ns + "-pod", creationTimestamp: "2026-12-01T10:00:00Z" },
    status: { phase: "Running", containerStatuses: [{ name: "web", imageID: "registry/x@" + digest }], initContainerStatuses: (world.litestreamFiles || {})[ns] ? [{ name: "litestream", ready: true, restartCount: 0, state: { running: {} } }] : [] },
  }] : [] }));
} else if (args.includes("exec") && args.includes("litestream")) {
  const files = (world.litestreamFiles || {})[ns];
  if (files === "forbidden") fail('Error from server (Forbidden): pods "' + ns + '-pod" is forbidden: cannot create resource "pods/exec"');
  process.stdout.write(JSON.stringify(files));
} else if (args.includes("exec")) {
  let status = world.fetchStatus[ns];
  if (!status) fail("Error from server (NotFound): pod not found");
  if (status === "auto") {
    const pointer = world.objects["gs://" + world.staticBucket + "/" + ns + "/current.json"];
    const digest = pointer ? JSON.parse(pointer.content).digest : "";
    status = { served: digest, servedSince: "2026-12-01T10:00:20Z", rejected: "", checkedAt: "2026-12-01T10:01:00Z", error: "" };
  }
  process.stdout.write(JSON.stringify(status));
} else fail("fake kubectl: unexpected " + args.join(" "));
`;

export interface FakeCloud {
  /** The world file's path; change the world with `edit`. */
  edit(change: (world: World & Record<string, unknown>) => void): void;
  read(): World & Record<string, any>;
  /** Every call the three tools received, one line each. */
  calls(): string[];
  /** Puts an object in the fake bucket. */
  put(url: string, content: string, created?: string): void;
  /** The directory to put first on PATH, and the environment to run a command in. */
  bin: string;
  env: Record<string, string>;
}

/** Writes the three tools into `<work>/bin` and an empty world; `manifestsBucket` is the configuration's. */
export function installFakeCloud(
  work: string,
  { account = "pat.deployer@example.org", manifestsBucket, staticBucket }: { account?: string; manifestsBucket: string; staticBucket: string },
): FakeCloud {
  const bin = join(work, "bin");
  mkdirSync(bin, { recursive: true });
  const worldFile = join(work, "world.json");
  const callsFile = join(work, "calls.log");
  writeFileSync(callsFile, "");
  const world = { account, callsFile, objects: {}, pushDigest: `sha256:${"d".repeat(64)}`, nextGeneration: 1000, fetchStatus: {}, manifestsBucket, staticBucket };
  writeFileSync(worldFile, JSON.stringify(world));
  for (const [name, body] of [
    ["gcloud", GCLOUD],
    ["docker", DOCKER],
    ["kubectl", KUBECTL],
  ] as const) {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`);
    chmodSync(join(bin, name), 0o755);
  }
  const read = () => JSON.parse(readFileSync(worldFile, "utf8"));
  return {
    bin,
    env: { FAKE_WORLD: worldFile },
    read,
    edit(change) {
      const current = read();
      change(current);
      writeFileSync(worldFile, JSON.stringify(current));
    },
    put(url, content, created = "2026-12-01T10:00:00+0000") {
      this.edit((w) => {
        w.objects[url] = { content, generation: ++w.nextGeneration, created };
      });
    },
    calls: () => readFileSync(callsFile, "utf8").split("\n").filter(Boolean),
  };
}
