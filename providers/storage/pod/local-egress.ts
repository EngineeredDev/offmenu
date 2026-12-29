// In the local
// profile, a namespace whose pod reads or writes storage itself gets the NetworkPolicy `policy`, egress to
// the in-cluster storage server's pods (namespace and labels below) on the port of `storage.endpoint`. The
// baseline blocks every private address, the server's too. Both storage providers use it in the local profile.
import type { KubeObject } from "../../../generator/objects.ts";
import type { PlatformConfig } from "../../../generator/records.ts";

export const LOCAL_STORAGE = {
  policy: "allow-storage-egress",
  namespace: "offmenu-storage",
  podLabels: { "app.kubernetes.io/name": "storage" },
};

/** The local profile's `allow-storage-egress` for one namespace (LOCAL_STORAGE). */
export function storageEgressPolicy(namespace: string, config: Pick<PlatformConfig, "storage">): KubeObject {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: LOCAL_STORAGE.policy, namespace },
    spec: {
      podSelector: {},
      policyTypes: ["Egress"],
      egress: [
        {
          to: [
            {
              namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": LOCAL_STORAGE.namespace } },
              podSelector: { matchLabels: { ...LOCAL_STORAGE.podLabels } },
            },
          ],
          ports: [{ protocol: "TCP", port: Number(new URL(config.storage.endpoint).port) }],
        },
      ],
    },
  };
}
