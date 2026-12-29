// Acceptance: "another app cannot read the secret".
// For each Kubernetes ServiceAccount it asks the cluster for a 10-minute token with the workload
// pool's audience (a TokenRequest: the one cluster write), exchanges it at sts.googleapis.com as
// the secrets fetcher does, and tries to read the secret's latest version from Secret Manager.
// It prints HTTP statuses and, for a 200, the sha256 of the value; never a token or a value.
//
//   OFFMENU_CONFIG=<file> KUBECONFIG=$HOME/.local/state/offmenu/kubeconfig mise exec -- node platform/tier1/test/cross-app.ts \
//     --context offmenu --secret offmenu-tier1-test-TEST_TOKEN \
//     --allowed tier1-test/secrets --denied notes/litestream --denied tier1-test/default
//
// Exit 0 only if every --allowed account reads it (200) and every --denied account is refused (403).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

import { loadConfig, requireCloudProfile } from "../../../config/load.ts";

/** One account's attempt: STS's status, then Secret Manager's (null when STS refused). */
type ReadResult = { account: string; sts: number; access: number | null; sha256?: string; bytes?: number; reason?: string | null };

const platform = loadConfig();
try {
  requireCloudProfile(platform, "cross-app");
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
const POOL = platform.sqlite.workloadPool!;
const AUDIENCE = `identitynamespace:${POOL}:${platform.sqlite.workloadIdentityProvider}`;
const PROJECT = platform.tier1.secretsProject;

const { values } = parseArgs({
  options: {
    context: { type: "string" },
    secret: { type: "string" },
    allowed: { type: "string", multiple: true, default: [] },
    denied: { type: "string", multiple: true, default: [] },
  },
  strict: true,
});
if (!values.context?.includes("offmenu") || !/^offmenu-[a-z0-9-]+-[A-Z][A-Z0-9_]*$/.test(values.secret ?? "")) {
  console.error("usage: cross-app.ts --context <offmenu context> --secret offmenu-<app>-<NAME> --allowed <ns>/<sa> --denied <ns>/<sa>...");
  process.exit(2);
}

async function tryRead(account: string): Promise<ReadResult> {
  const [ns, sa] = account.split("/");
  if (!/^[a-z0-9-]+$/.test(ns ?? "") || !/^[a-z0-9-]+$/.test(sa ?? "")) throw new Error(`not <namespace>/<serviceaccount>: ${account}`);
  // --context was checked above, before any call.
  const token = execFileSync("kubectl", ["--context", values.context!, "-n", ns, "create", "token", sa, "--audience", POOL, "--duration", "10m"], {
    encoding: "utf8",
  }).trim();
  const sts = await fetch("https://sts.googleapis.com/v1/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      audience: AUDIENCE,
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
      scope: "https://www.googleapis.com/auth/cloud-platform",
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
      subjectToken: token,
    }),
  });
  if (sts.status !== 200) return { account, sts: sts.status, access: null };
  const { access_token: accessToken } = (await sts.json()) as { access_token: string };
  const response = await fetch(`https://secretmanager.googleapis.com/v1/projects/${PROJECT}/secrets/${values.secret}/versions/latest:access`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const result: ReadResult = { account, sts: 200, access: response.status };
  if (response.status === 200) {
    const data = Buffer.from(((await response.json()) as { payload: { data: string } }).payload.data, "base64");
    result.sha256 = createHash("sha256").update(data).digest("hex");
    result.bytes = data.length;
  } else {
    result.reason = ((await response.json().catch(() => ({}))) as { error?: { status?: string } })?.error?.status ?? null;
  }
  return result;
}

let ok = true;
for (const [list, want] of [
  [values.allowed, 200],
  [values.denied, 403],
] as const) {
  for (const account of list) {
    const result = await tryRead(account);
    const pass = result.access === want;
    ok &&= pass;
    console.log(`${pass ? "PASS" : "FAIL"}  ${account.padEnd(28)} expected ${want}: ${JSON.stringify(result)}`);
  }
}
console.log(ok ? "RESULT: PASS" : "RESULT: FAIL");
process.exitCode = ok ? 0 : 1;
