// The identity gateway interface.
// Types only: every provider module implements
// IdentityProvider, and providers/identity/index.ts is the only way to get one.
import type { InvariantEntry, KubeObject } from "../../generator/objects.ts";
import type { PlatformConfig } from "../../generator/records.ts";

export type Profile = PlatformConfig["profile"];

/** Which token claim holds what. Constants of the provider module, never configuration or manifest values. */
export interface ClaimMap {
  /**
   * Copied to jwt.userHeader (X-User); matched by access.users; the access log's `user`. A String claim
   * whose value is an email address: access.users must be email addresses (manifest/schema.json).
   */
  username: string;
  /** Copied to X-User-Id when the manifest sets identity.id. */
  id: string;
  /** Matched by access.groups; copied to X-User-Groups. A StringArray claim. */
  groups: string;
  /** Matched by access.serviceAccounts; null when the provider has no service accounts (the validator refuses the field). */
  serviceAccount: { claim: string; valueType: "String" | "StringArray" } | null;
}

/** A source Envoy's proxy port accepts traffic from (a NetworkPolicy peer): pods, by namespace and labels. No address-range form. */
export interface GatewayPeer {
  namespace: string;
  podLabels: Record<string, string>;
}

/** What a provider learns of one web app: its name, owners and access rule, and whether it is archived. */
export interface AccessInput {
  name: string;
  owner: string;
  coOwner?: string;
  groups: string[] | null;
  users: string[] | null;
  archived: boolean;
}

export interface AccessOutput {
  /** Objects in an app's folder, by app name. */
  perApp: Map<string, KubeObject[]>;
  /** Objects in the platform folder. */
  platform: KubeObject[];
  /** Lines for the summary, per app. */
  notes: Map<string, string[]>;
  /** The summary's fields; a provider with no access objects leaves them out. */
  summary: { operatorMode?: boolean; wildcardGroups?: string[] };
}

export interface IdentityProvider {
  readonly name: string;
  /** How messages name it: "Twingate", "stand-in". */
  readonly label: string;
  /** Where it may run. index.ts refuses any other profile. */
  readonly profiles: readonly Profile[];
  readonly claims: ClaimMap;
  readonly forwardedProto: "https" | "http";
  /** Problems with the jwt group (and forwardedProto) for this provider, one line each (`jwt.<key>: …`). */
  jwtProblems(jwt: PlatformConfig["jwt"], config: PlatformConfig): string[];
  /** The only sources of Envoy's proxy port. */
  gatewayPeers(config: PlatformConfig): GatewayPeer[];
  /** Kinds it may add, kind to apiVersion. A reviewed constant of the module, never configuration. */
  readonly accessKinds: Readonly<Record<string, string>>;
  accessObjects(apps: AccessInput[], config: PlatformConfig): AccessOutput;
  /** Its share of checkInvariants for an object of one of accessKinds; throws through `fail`. */
  checkAccessObject(entry: InvariantEntry, config: PlatformConfig, fail: (message: string) => never): void;
  /** The shape of a service account ID (manifest access.serviceAccounts); null refuses the field. */
  readonly serviceAccountId: RegExp | null;
  /** Group names a manifest may not use. */
  readonly reservedGroups: readonly string[];
  /** Namespaces of the gateway itself. */
  platformNamespaces(config: PlatformConfig): string[];
}
