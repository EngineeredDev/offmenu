// The CLI run against a made-up company's configuration with a fake gcloud and kubectl on PATH that
// record every call and answer "not found" or an empty list; nothing leaves the laptop. For
// cli/acme.test.ts and infra/scripts/oss-check.ts. Dev-only.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { main } from "../offmenu.ts";
import { WORKFLOW_PATH } from "../lib/static.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const APPS = here("../../generator/testdata/acme/apps");
export const SITE = here("../../platform/static-base/test-site");

export interface FakeTools {
  /** The file every fake gcloud and kubectl call is appended to. */
  calls: string;
  /** Puts PATH, HOME and KUBECONFIG back. */
  restore(): void;
}

/** Puts a fake gcloud and kubectl first on PATH, and a HOME inside `work`, for this process. */
export function installFakeTools(work: string): FakeTools {
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: process.env.KUBECONFIG };
  const bin = join(work, "bin");
  const calls = join(work, "calls.log");
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} KUBECONFIG=$KUBECONFIG $*" >> "${calls}"\n${body}`);
    chmodSync(join(bin, name), 0o755);
  };
  mkdirSync(bin);
  fake(
    "gcloud",
    `case "$1 $2 $3" in
  "config get-value account") echo pat.lee@acme.example ;;
  "storage objects list") echo '[]' ;;
  "secrets versions list") echo '[]' ;;
  *) echo "ERROR: not found: 404" >&2; exit 1 ;;
esac
`,
  );
  fake("kubectl", 'echo "Error from server (NotFound): not found" >&2\nexit 1\n');
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.HOME = join(work, "home");
  delete process.env.KUBECONFIG;
  return {
    calls,
    restore() {
      Object.assign(process.env, saved);
      if (saved.KUBECONFIG === undefined) delete process.env.KUBECONFIG;
    },
  };
}

/** Runs one command in this process; returns its lines and, if it failed, the error's message. */
export async function cli(configPath: string, args: string[], stdin?: string): Promise<{ code: number | null; text: string }> {
  const lines: string[] = [];
  const input =
    stdin === undefined
      ? undefined
      : (async function* () {
          yield Buffer.from(stdin);
        })();
  try {
    const code = await main([...args, "--config", configPath], (line) => lines.push(line), input);
    return { code, text: lines.join("\n") };
  } catch (error) {
    return { code: null, text: [...lines, `error: ${error.message}`].join("\n") };
  }
}

/**
 * The commands that print or write the most, each as {code, text}, with the workflow `init` wrote and the
 * calls the fakes recorded. Needs installFakeTools() first; `work` is a folder to write the repository in.
 */
export async function acmeCliRuns(configPath: string, work: string, tools: FakeTools) {
  const repo = mkdtempSync(join(work, "repo-"));
  const runs = {
    "init --dry-run": await cli(configPath, ["init", "handbook", "--apps", APPS, "--repo", repo, "--build", "true", "--out", "site", "--dry-run"]),
    init: await cli(configPath, ["init", "handbook", "--apps", APPS, "--repo", repo, "--build", "true", "--out", "site"]),
    status: await cli(configPath, ["status", "--apps", APPS]),
    log: await cli(configPath, ["log", "board", "--apps", APPS]),
    "deploy static --dry-run": await cli(configPath, ["deploy", "wiki", "--apps", APPS, "--dist", SITE, "--dry-run"]),
    "publish --dry-run": await cli(configPath, ["publish", "--apps", APPS, "--dry-run"]),
    "secret set --dry-run": await cli(configPath, ["secret", "set", "ledger", "API_TOKEN", "--apps", APPS, "--dry-run"], "not-a-real-value"),
    "secret list": await cli(configPath, ["secret", "list", "ledger", "--apps", APPS]),
  };
  const workflow = readFileSync(join(repo, WORKFLOW_PATH), "utf8");
  const gcloudAndKubectl = readFileSync(tools.calls, "utf8");
  rmSync(repo, { recursive: true, force: true });
  return { runs, workflow, gcloudAndKubectl };
}
