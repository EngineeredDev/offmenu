// What the deploy action prints and writes for one push of app `board`, for deploy-action/acme.test.ts
// and infra/scripts/oss-check.ts. Dev-only: the action's export (infra/scripts/deploy-action-build.ts)
// copies only what src/ imports.
import type { PlatformConfig } from "../../generator/records.ts";
import { ciBaseImage, ciRequestName, inboxImage, makeCiRequest } from "../../infra/scripts/ci-releases.ts";
import { actionSettings, pushReport } from "../src/inputs.ts";

const github = {
  repositoryId: "555000111",
  sha: "c".repeat(40),
  ref: "refs/heads/release",
  runId: "19234567890",
  runAttempt: "1",
  actorId: "4242",
  eventName: "push",
  workflow: ".github/workflows/offmenu.yml@refs/heads/release",
};

/** Everything the action reports and writes for one push of app `board`, as one text. */
export function reported(platform: PlatformConfig): string {
  const settings = actionSettings(platform);
  const request = makeCiRequest({
    app: "board",
    platform,
    digest: `sha256:${"d".repeat(64)}`,
    requestedAt: "2030-01-02T03:04:05.000Z",
    tag: "ccccccc-r1.1",
    github,
  });
  const url = `gs://${settings.bucket}/${ciRequestName("board", request)}`;
  const report = pushReport({ app: "board", image: request.image, url, domain: platform.domain });
  const base = ciBaseImage({ ...platform, staticBaseImage: `${platform.registry}/static-base@sha256:${"b".repeat(64)}`, staticBaseImageIsPlaceholder: false });
  return [
    `output provider=${settings.provider}`,
    `output project=${settings.project}`,
    `static base: ${base}`,
    `pushed: ${inboxImage("board", platform)}@sha256:${"d".repeat(64)}`,
    JSON.stringify(request, null, 2),
    `request written: ${url}`,
    report.summary,
    report.next,
  ].join("\n");
}
