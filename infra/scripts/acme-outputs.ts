// What the infra scripts write for a made-up company's configuration (examples/config/acme.json), with
// fake storage and gcloud and no network: the publish report and step summary, the portal index, the CI
// request and release, the access log report. For infra/scripts/acme.test.ts and oss-check.ts. Dev-only.
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { PlatformConfig } from "../../config/load.ts";
import { lastVisitReport, main as accessLog } from "./access-log.ts";
import { checkCiRequest, choosePromotion, ciBaseImage, ciRequestName, inboxImage, makeCiRequest, promotedRelease } from "./ci-releases.ts";
import { fakeBucket } from "./fake-bucket.ts";
import { publish } from "./publish.ts";
import type { PortalIndex } from "./publish-plan.ts";
import { checkoutPlaceholder, publishFromMain, removalCommand, stepSummary } from "./publish-ci.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const ACME_APPS = here("../../generator/testdata/acme/apps");
export const TOKEN = "test-token";

/** A folder holding some of acme's apps; the caller removes it. */
export function appsFolder(...files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "offmenu-acme-apps-"));
  cpSync(ACME_APPS, join(dir, "apps"), { recursive: true, filter: (src) => !src.endsWith(".yaml") || files.some((f) => src.endsWith(`/${f}`)) });
  return dir;
}

/** The gcloud the laptop's publish runs, answered from memory: records its calls and the objects it was asked to copy. */
export function fakePublishGcloud() {
  const calls: string[][] = [];
  const written: { to: string; content: string }[] = [];
  const gcloud = async (args: string[]) => {
    calls.push(args);
    if (args[1] === "objects" && args[2] === "list" && args[3].endsWith("/portal/apps.json")) return { code: 1, stdout: "", stderr: "matched no objects" };
    if (args[1] === "objects" && args[2] === "list") return { code: 0, stdout: "[]", stderr: "" };
    if (args[1] === "rsync") return { code: 0, stdout: "", stderr: "" };
    if (args[1] === "cp") {
      written.push({ to: args[3], content: readFileSync(args[2], "utf8") });
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gcloud ${args.join(" ")}`);
  };
  return { gcloud, calls, written };
}

const GRANTED = { sqliteApps: ["board"], staticApps: ["handbook", "wiki"], platformReaders: ["portal"], tier1Secrets: {} };

/** Publish on merge: a run against an in-memory bucket. */
export async function publishOnMerge(config: PlatformConfig) {
  const repo = appsFolder("board.yaml", "handbook.yaml", "wiki.yaml", "portal.yaml");
  try {
    const bucket = fakeBucket(config.manifests.bucket, TOKEN, {
      "releases/board.json": JSON.stringify({ image: `${config.registry}/board@sha256:${"a".repeat(64)}` }),
    });
    const lines: string[] = [];
    const report = await publishFromMain({ apps: join(repo, "apps"), repo, config, granted: GRANTED, client: bucket.client, log: (line) => lines.push(line) });
    const summary = stepSummary({ ...report, checkout: checkoutPlaceholder(config) });
    const index = JSON.parse(bucket.objects.get("portal/apps.json")!.bytes.toString("utf8")) as PortalIndex;
    return { report, bucket, lines, summary, index, removal: removalCommand(checkoutPlaceholder(config)), text: [...lines, summary].join("\n") };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** The laptop's publish: a run against a fake gcloud. */
export async function publishFromLaptop(config: PlatformConfig, options: { dryRun?: boolean; configFile?: string } = {}) {
  const apps = appsFolder("board.yaml");
  try {
    const fake = fakePublishGcloud();
    const lines: string[] = [];
    const result = await publish({
      apps: join(apps, "apps"),
      releases: { board: { image: `${config.registry}/board@sha256:${"c".repeat(64)}` } },
      config: options.configFile ?? config,
      sqliteGrants: ["board"],
      gcloud: fake.gcloud,
      log: (line) => lines.push(line),
      dryRun: options.dryRun,
    });
    return { result, ...fake, lines };
  } finally {
    rmSync(apps, { recursive: true, force: true });
  }
}

/** The CI request a workflow writes, the promoter's release and its decision, with the images they name. */
export function ciRecords(config: PlatformConfig) {
  const github = {
    repositoryId: "55",
    sha: "e".repeat(40),
    ref: `refs/heads/${config.github.deployBranch}`,
    runId: "9",
    runAttempt: "1",
    actorId: "7",
    eventName: "push",
    workflow: `.github/workflows/deploy.yml@refs/heads/${config.github.deployBranch}`,
  };
  const digest = `sha256:${"d".repeat(64)}`;
  const request = makeCiRequest({ app: "my-app", platform: config, digest, requestedAt: "2027-03-01T10:00:00Z", tag: "abc", github });
  checkCiRequest("my-app", request, config);
  const release = promotedRelease("my-app", request, config);
  const decision = choosePromotion({
    app: "my-app",
    manifest: { source: { githubRepositoryId: "55" } },
    objects: [{ name: ciRequestName("my-app", request), timeCreated: "2027-03-01T10:00:00Z" }],
    readRequest: () => request,
    current: null,
    platform: config,
  });
  return {
    request,
    release,
    decision,
    digest,
    inbox: inboxImage("my-app", config),
    base: ciBaseImage(config),
    text: JSON.stringify({ request, release, decision, base: ciBaseImage(config) }),
  };
}

/** The access log reader's report, with a fake gcloud. */
export async function accessLogReport(config: PlatformConfig) {
  const calls: string[][] = [];
  const out: string[] = [];
  const summary = { readThrough: "2027-03-01T00:00:00Z", historySince: "2027-01-01T00:00:00Z", gaps: [], lastVisit: { notes: "2027-02-28T00:00:00Z" } };
  const now = Date.parse("2027-03-01T00:05:00Z");
  const code = await accessLog(["last"], {
    gcloud: async (args) => (calls.push(args), { stdout: JSON.stringify(summary) }),
    now,
    print: (l) => out.push(l),
    config,
  });
  return { code, calls, text: [...out, ...lastVisitReport(summary, now).lines].join("\n") };
}
