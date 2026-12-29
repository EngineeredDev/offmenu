// The `artifact-registry` registry provider: Google's
// Artifact Registry through gcloud. The argument lists are the ones the callers ran before this step (cli/offmenu.ts,
// cli/lib/docker.ts, deploy-action/src/ci-deploy.ts, infra/scripts/ci-releases.ts, reaper/lifecycle.ts,
// infra/scripts/preview-cleanup.ts), byte for byte: every test that records gcloud calls passes unchanged.
import { gcpGroup, slotOf } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { APP_NAME, RegistryError } from "./types.ts";
import type { RegistryProvider, RegistrySession, RegistryTools, Tool } from "./types.ts";

const REPOSITORY = /^([a-z0-9-]+)-docker\.pkg\.dev\/[^/]+\/([^/]+)$/;
const NOT_FOUND = /NOT_FOUND|not found/i;
const lastLine = (text: string) => text.trim().split("\n").pop() ?? "";

/** The Artifact Registry location and repository of the configuration's `registry` (<location>-docker.pkg.dev/<project>/<repository>). */
export function registryOf(registry: string): { location: string; repository: string } {
  const match = REPOSITORY.exec(registry);
  if (!match) throw new Error(`registry ${registry} is not an Artifact Registry repository (<location>-docker.pkg.dev/<project>/<repository>)`);
  return { location: match[1], repository: match[2] };
}

const hostOf = (config: Pick<PlatformConfig, "registry">) => config.registry.split("/")[0];

function gcloudOf(tools: RegistryTools): Tool {
  if (!tools.gcloud) throw new Error("no gcloud for the registry");
  return tools.gcloud;
}

export const artifactRegistry: RegistryProvider = {
  name: "artifact-registry",
  deletesByDigest: false,

  configProblems(config) {
    const problems: string[] = [];
    if (!REPOSITORY.test(config.registry))
      problems.push(`registry: ${config.registry} is not an Artifact Registry repository (<location>-docker.pkg.dev/<project>/<repository>)`);
    if ((config.registryAuth ?? "gcloud") !== "gcloud") problems.push(`registryAuth: must be "gcloud" with providers.registry "artifact-registry"`);
    return problems;
  },

  async login(session: RegistrySession, host, config, tools) {
    if (host !== hostOf(config)) throw new Error(`docker login: ${host} is not the configured registry's host`);
    const token = tools.token ? (await tools.token()).trim() : (await gcloudOf(tools)(["auth", "print-access-token"], { sensitive: true })).stdout.trim();
    if (!token) throw new Error("gcloud printed no access token; run gcloud auth login");
    await session.docker(["login", "--username", "oauth2accesstoken", "--password-stdin", `https://${host}`], { input: `${token}\n`, sensitive: true });
    return true;
  },

  async digestOf(reference, config, tools) {
    if (!reference.startsWith(`${hostOf(config)}/`)) throw new RegistryError(`${reference} is not on the configured registry's host`);
    const args = ["artifacts", "docker", "images", "describe", reference, "--format=value(image_summary.digest)"];
    if (tools.accessTokenFile) args.push(`--access-token-file=${tools.accessTokenFile}`);
    const result = await gcloudOf(tools)(args, { allowFailure: true });
    if (result.code !== 0) {
      if (NOT_FOUND.test(result.stderr)) return null;
      throw new RegistryError(`reading ${reference} from the registry failed`, { detail: result.stderr.trim() });
    }
    return result.stdout.trim() || null;
  },

  imagesLabel(app, config) {
    const registry = registryOf(config.registry);
    return `the image package ${registry.location}-docker.pkg.dev/…/${registry.repository}/${app} (every digest)`;
  },

  async deleteImages(app, digests, config, tools) {
    if (!APP_NAME.test(app) || slotOf(app)) throw new Error(`${app} is not an app name`);
    const registry = registryOf(config.registry);
    const result = await gcloudOf(tools)(["artifacts", "packages", "delete", app, `--repository=${registry.repository}`, `--location=${registry.location}`], {
      allowFailure: true,
      timeout: 600_000,
    });
    if (result.code === 0) return { deleted: [...digests], problems: [] };
    if (NOT_FOUND.test(result.stderr)) return { deleted: [], problems: [] };
    return { deleted: [], problems: [`deleting package ${app}: ${lastLine(result.stderr)}`] };
  },

  async slotImagesPresent(slot, _digests, config, tools) {
    if (!slotOf(slot)) throw new Error(`${slot} is not a preview's slot folder <app>-pv<1-5>`);
    if (!tools.gcloud) return null;
    const match = REPOSITORY.exec(config.registry);
    if (!match) return null;
    const result = await tools.gcloud(
      ["artifacts", "packages", "describe", slot, `--repository=${match[2]}`, `--location=${match[1]}`, "--format=value(name)"],
      {
        allowFailure: true,
      },
    );
    if (result.code === 0) return true;
    return NOT_FOUND.test(result.stderr) ? false : null;
  },

  async deleteSlotImages(slot, _digests, config, tools) {
    if (!slotOf(slot)) throw new Error(`${slot} is not a preview's slot folder <app>-pv<1-5>`);
    const gcloud = gcloudOf(tools);
    const match = REPOSITORY.exec(config.registry);
    if (!match) throw new Error(`registry ${config.registry} is not an Artifact Registry repository`);
    const result = await gcloud(["artifacts", "packages", "delete", slot, `--repository=${match[2]}`, `--location=${match[1]}`], {
      allowFailure: true,
      timeout: 600_000,
    });
    if (result.code === 0) return "deleted";
    if (NOT_FOUND.test(result.stderr)) return "none";
    throw new Error(`deleting package ${slot}: ${lastLine(result.stderr)}`);
  },

  // One repository per app, offmenu-ci-<app>, because Artifact Registry cannot limit a push to one path in a repository.
  ciInbox(app, config) {
    if (!APP_NAME.test(app)) throw new Error(`${app} is not an app name`);
    return `${hostOf(config)}/${gcpGroup(config, "Artifact Registry").project}/offmenu-ci-${app}/${app}`;
  },
};
