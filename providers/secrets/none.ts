// The `none` secrets provider: no store for
// secret values, so no tier 1 app. The validator, the manifest gate and generate() refuse tier 1, and no pod
// may hold a secrets fetcher, its ServiceAccount or a Secret volume.
import type { SecretsProvider } from "./types.ts";

const refuse = (): never => {
  throw new Error("providers.secrets is none: this installation keeps no secret values");
};

export const none: SecretsProvider = Object.freeze<SecretsProvider>({
  name: "none",
  tier1: false,
  fetcher: null,
  serviceAccount: null,
  volumeType: null,
  proxyListener: null,
  store: "nothing",
  configProblems: () => [],
  // The local profile keeps the line it has had (generator/local.test.ts holds it).
  tier1Refusal: (app, config) =>
    config.profile === "local"
      ? `${app}: tier 1 needs Secret Manager; the local profile has none`
      : `${app}: tier 1 needs a secrets provider; providers.secrets is none`,
  podParts: refuse,
  checkPod: () => {},
  secretId: refuse,
  set: async () => refuse(),
  list: async () => refuse(),
  remove: async () => refuse(),
});
