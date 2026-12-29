// The `secret-manager` secrets provider:
// a value lives only in Google's Secret Manager, secret
// `offmenu-<app>-<NAME>`. At pod start the init container `secrets` exchanges its projected token at STS and
// reads each declared secret through the egress proxy's `google` listener into a memory volume, mounted
// read-only in the app. The code moved here from generator/generate.ts and cli/lib/secret.ts unchanged, so
// the generated objects and every gcloud call stay the same.
import { CONTAINER_SECURITY, emit } from "../../generator/objects.ts";
import type { Container, Volume } from "../../generator/objects.ts";
import { gcpGroup } from "../../generator/records.ts";
import type { PlatformConfig } from "../../generator/records.ts";
import { GCS_POD } from "../storage/pod/gcs.ts";
import { SECRETS_MOUNT, SECRET_NAME } from "./types.ts";
import type { SecretState, SecretsProvider, Tool } from "./types.ts";

/** The fetcher, its ServiceAccount and its memory volume (generator/generate.ts TIER1.secrets is this object). */
export const SECRET_MANAGER = {
  serviceAccount: "secrets",
  container: "secrets",
  volume: SECRETS_MOUNT.volume,
  mount: SECRETS_MOUNT.path,
  size: "1Mi",
  command: ["/bin/sh", "-c"],
  resources: {
    requests: { cpu: "10m", memory: "16Mi", "ephemeral-storage": "8Mi" },
    limits: { cpu: "100m", memory: "32Mi", "ephemeral-storage": "16Mi" },
  },
};

/** The Secret Manager secret ID of an app's secret (infra/terraform/main/tier1.tf names it the same). */
export const secretId = (app: string, name: string): string => `offmenu-${app}-${name}`;

// The init container's program, run as `sh -c SECRETS_SCRIPT offmenu-secrets <project> <app> <NAME>...`
// in the static image (BusyBox: sh, wget, sed, base64). It never prints a token or a value: only
// names, sizes and HTTP status lines. platform/flux/admission/policy.yaml pins it byte for byte
// (`secretsScript`; generator test "the admission policy pins the tier 1 objects"): change both.
export const SECRETS_SCRIPT = String.raw`set -eu
set -o pipefail
umask 077
PROJECT=$1
APP=$2
shift 2
DIR=/var/run/offmenu/secrets
GCP=/var/run/offmenu/gcp
PROXY="http://offmenu-egress-proxy.$APP.svc.cluster.local:3129"
log() { echo "offmenu-secrets: $*" >&2; }
status() { printf '%s' "$1" | grep -o 'HTTP/1\.[01] [0-9][0-9][0-9][A-Za-z ]*' | head -1; }
audience=$(sed -n 's/.*"audience":"\([^"]*\)".*/\1/p' "$GCP/credentials.json")
[ -n "$audience" ] || { log "no audience in $GCP/credentials.json"; exit 1; }
tries=0
while :; do
  request=$(printf '{"audience":"%s","grantType":"urn:ietf:params:oauth:grant-type:token-exchange","requestedTokenType":"urn:ietf:params:oauth:token-type:access_token","scope":"https://www.googleapis.com/auth/cloud-platform","subjectTokenType":"urn:ietf:params:oauth:token-type:jwt","subjectToken":"%s"}' "$audience" "$(cat "$GCP/token")")
  if response=$(wget -q -T 20 -O - --header 'Content-Type: application/json' --post-data "$request" "$PROXY/sts/v1/token" 2>&1); then break; fi
  # The proxy may still be starting (no status) or Google may be busy (5xx): retry for 2 minutes.
  code=$(status "$response")
  case "$code" in *" 4"[0-9][0-9]*) log "token exchange refused: $code"; exit 1 ;; esac
  tries=$((tries + 1))
  [ "$tries" -lt 24 ] || { log "token exchange through $PROXY failed for 2 minutes: $code"; exit 1; }
  sleep 5
done
token=$(printf '%s' "$response" | sed -n 's/.*"access_token" *: *"\([^"]*\)".*/\1/p' | head -1)
[ -n "$token" ] || { log "the token exchange returned no access token"; exit 1; }
for NAME in "$@"; do
  echo "$NAME" | grep -qE '^[A-Z][A-Z0-9_]{0,63}$' || { log "not a secret name: $NAME"; exit 1; }
  id="offmenu-$APP-$NAME"
  if ! body=$(wget -q -T 20 -O - --header "Authorization: Bearer $token" "$PROXY/secretmanager/v1/projects/$PROJECT/secrets/$id/versions/latest:access" 2>&1); then
    log "$NAME: reading secret $id failed: $(status "$body"). A 404 means it has no value yet: offmenu secret set $APP $NAME"
    exit 1
  fi
  data=$(printf '%s' "$body" | sed -n 's/.*"data" *: *"\([A-Za-z0-9+/=]*\)".*/\1/p' | head -1)
  [ -n "$data" ] || { log "$NAME: secret $id returned no payload"; exit 1; }
  printf '%s' "$data" | base64 -d >"$DIR/.$NAME.new"
  chmod 0400 "$DIR/.$NAME.new"
  mv -f "$DIR/.$NAME.new" "$DIR/$NAME"
  log "$NAME: $(wc -c <"$DIR/$NAME") bytes from $id"
done
log "done: $# secret(s) in $DIR"`;

/** The init container that fills the memory volume `secrets` of a tier 1 app. */
export function secretsContainer(name: string, secretNames: string[], config: Pick<PlatformConfig, "static" | "tier1" | "gcp">): Container {
  const secrets = SECRET_MANAGER;
  return {
    name: secrets.container,
    image: config.static.image,
    imagePullPolicy: "IfNotPresent",
    command: [...secrets.command, SECRETS_SCRIPT, "offmenu-secrets"],
    args: [gcpGroup(config, "Secret Manager").project, name, ...secretNames],
    resources: structuredClone(secrets.resources),
    securityContext: CONTAINER_SECURITY(),
    volumeMounts: [
      { name: secrets.volume, mountPath: secrets.mount },
      { name: GCS_POD.volume, mountPath: GCS_POD.mount, readOnly: true },
    ],
  };
}

/** The memory volume that holds a tier 1 app's secrets for the life of its pod. */
export const secretsVolume = (): Volume => ({
  name: SECRET_MANAGER.volume,
  emptyDir: { medium: "Memory", sizeLimit: SECRET_MANAGER.size },
});

/** One entry of `gcloud secrets versions list --format=json(name,state,createTime)`. */
export interface SecretVersion {
  name: string;
  state: string;
  createTime: string;
}

/** The same facts as the CLI's list, as data: set, no_value (a secret with no enabled version) or no_secret (not created yet). */
export function secretStates(app: string, declared: string[], versionsById: Map<string, SecretVersion[] | null>): SecretState[] {
  return declared.map((name) => {
    const id = secretId(app, name);
    const versions = versionsById.get(id);
    if (versions === null || versions === undefined)
      return {
        name,
        secretId: id,
        state: "no_secret",
        version: null,
        addedAt: null,
      };
    const newest = versions.filter((v) => v.state === "ENABLED").sort((a, b) => (a.createTime < b.createTime ? 1 : -1))[0];
    return newest
      ? {
          name,
          secretId: id,
          state: "set",
          version: newest.name.split("/").pop() ?? null,
          addedAt: newest.createTime,
        }
      : { name, secretId: id, state: "no_value", version: null, addedAt: null };
  });
}

/** Read-only: a secret's versions (metadata, never a value), or null when the secret does not exist. */
export async function listVersions(gcloud: Tool, project: string, id: string): Promise<SecretVersion[] | null> {
  const result = await gcloud(["secrets", "versions", "list", id, `--project=${project}`, "--format=json(name,state,createTime)"], {
    allowFailure: true,
  });
  return result.code === 0 ? (JSON.parse(result.stdout || "[]") as SecretVersion[]) : null;
}

/**
 * CHANGES STATE. Adds a version of secret `id`: the value goes to gcloud's standard input (`--data-file=-`), never an
 * argument, a file or a log line. `offmenu secret set` and `offmenu install` (a generated secret) both use this.
 */
export async function addVersion(gcloud: Tool, project: string, id: string, value: Buffer): Promise<void> {
  await gcloud(["secrets", "versions", "add", id, `--project=${project}`, "--data-file=-", "--quiet"], { input: value, sensitive: true });
}

/** Why `offmenu secret delete` does not remove a Secret Manager value: the secret holds data, and Terraform owns it. */
export const removeRefusal = (app: string, name: string): string =>
  `secret-manager: a value in Secret Manager goes with its secret: remove ${name} from apps/${app}.yaml, apply the Terraform plan, ` +
  "then delete the secret by hand";

const needGcloud = (tool: Tool | undefined): Tool => {
  if (!tool) throw new Error("secret-manager: no gcloud to run");
  return tool;
};

export const secretManager: SecretsProvider = Object.freeze<SecretsProvider>({
  name: "secret-manager",
  tier1: true,
  fetcher: "secrets",
  serviceAccount: "secrets",
  volumeType: null,
  proxyListener: "google",
  store: "Secret Manager",
  // The loader holds "secret-manager needs providers.storage gcs" (generator/records.ts providerProblems); a configuration
  // forced past it (the s3 tests) is refused here only when a pod would need the fetcher (the note).
  configProblems: () => [],
  tier1Refusal: () => "",
  podParts: (app, names, config) => {
    if (config.providers.storage !== "gcs")
      throw new Error(`${app}: providers.secrets: secret-manager needs providers.storage "gcs" (its fetcher signs in with the Google pod credential)`);
    return {
      initContainers: [secretsContainer(app, names, config)],
      volumes: [secretsVolume()],
      appMount: {
        name: SECRETS_MOUNT.volume,
        mountPath: SECRETS_MOUNT.path,
        readOnly: true,
      },
      serviceAccount: "secrets",
      fsGroup: false,
    };
  },
  // The fetcher's pod: a tier 1 app only, the fetcher as its first init container (then only service sidecars
  // and a last release step), exactly the platform's, for this app's own secrets, as the secrets ServiceAccount, with
  // the memory volume it fills. No other pod runs as that account, and no Secret volume exists.
  checkPod: ({ dir, tier1, pod, config, isService, isRelease }, fail) => {
    const isSecrets = (c: Container) => c.name === SECRET_MANAGER.container;
    if (!(pod.initContainers ?? []).some(isSecrets)) {
      if (pod.serviceAccountName === SECRET_MANAGER.serviceAccount) fail(`only the secrets fetcher's pod runs as ${SECRET_MANAGER.serviceAccount}`);
      return;
    }
    const fetcher = pod.initContainers!.find(isSecrets)!;
    const names = Array.isArray(fetcher.args) ? fetcher.args.slice(2) : [];
    if (!tier1) fail("the secrets fetcher only in a tier 1 namespace");
    if (
      pod.initContainers![0] !== fetcher ||
      pod
        .initContainers!.slice(1)
        .filter((c) => !isRelease(c))
        .some((c) => !isService(c))
    )
      fail("a tier 1 pod has the secrets fetcher as its first init container, and after it only service sidecars (and a last release init container)");
    if (!names.length || !names.every((n) => typeof n === "string" && SECRET_NAME.test(n))) fail("the secrets fetcher's arguments are secret names");
    if (emit(fetcher) !== emit(secretsContainer(dir, names, config))) fail("the secrets fetcher is exactly the platform's, for this app's secrets");
    if (pod.serviceAccountName !== SECRET_MANAGER.serviceAccount) fail(`the secrets fetcher's pod runs as ${SECRET_MANAGER.serviceAccount}`);
    const memory = (pod.volumes ?? []).find((v) => v.name === SECRET_MANAGER.volume);
    if (emit(memory ?? null) !== emit(secretsVolume())) fail("the secrets volume is the platform's memory emptyDir");
  },
  secretId: (app, name) => secretId(app, name),
  set: async (app, name, value, config, tools) => addVersion(needGcloud(tools.gcloud), gcpGroup(config, "Secret Manager").project, secretId(app, name), value),
  list: async (app, names, config, tools) => {
    const versions = new Map<string, SecretVersion[] | null>();
    for (const name of names)
      versions.set(secretId(app, name), await listVersions(needGcloud(tools.gcloud), gcpGroup(config, "Secret Manager").project, secretId(app, name)));
    return { secrets: secretStates(app, names, versions), undeclared: [] };
  },
  remove: async (app, name) => {
    throw new Error(removeRefusal(app, name));
  },
});
