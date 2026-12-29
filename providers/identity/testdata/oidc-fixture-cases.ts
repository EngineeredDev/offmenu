// Test-only: the admission policy rendered for the OIDC fixture
// and admission cases from the fixture's own generated output, for the throwaway kind run of
// platform/flux/test/local-kind.sh. The policy must admit the fixture's SecurityPolicies and routes (claims
// email, sub, groups) and refuse the same policy with Twingate's claim, Twingate's issuer or a made-up claim.
//
//   node providers/identity/testdata/oidc-fixture-cases.ts --out <dir>   write <dir>/policy.yaml and <dir>/admission/{allow,deny}/*.yaml
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig } from "../../../config/load.ts";
import { generateWith } from "../../../generator/generate.ts";
import type { KubeObject } from "../../../generator/generate.ts";
import { settingsFrom } from "../../../manifest/settings.ts";
import { normalize } from "../../../manifest/validate.ts";
import { renderWith } from "../../../platform/render.ts";
import { OIDC_FIXTURE_PARTS, oidcFixture, oidcFixtureConfig } from "./oidc-fixture.ts";

// Labels Flux writes on every object it applies ([owned] in the policy).
const FLUX = { "kustomize.toolkit.fluxcd.io/name": "offmenu-apps", "kustomize.toolkit.fluxcd.io/namespace": "flux-system" };
const SERVICE_ACCOUNT = "U2VydmljZUFjY291bnQ6MTIzNDU2Nzg5MA==";

export interface FixtureCase {
  file: string;
  expect: string;
  why: string;
  object: KubeObject;
}

/** The fixture's configuration (today's, or $OFFMENU_CONFIG's, with the sketch's jwt values), its policy and its cases. */
export function fixtureCases(): { policy: string; cases: FixtureCase[] } {
  const config = oidcFixtureConfig(loadConfig());
  const settings = settingsFrom(config);
  const owner = `jane.doe@${config.manifests.ownerEmailDomain}`;
  const app = (name: string, edit: object) =>
    normalize({ name, description: "An OIDC fixture app.", owner, tier: 0, source: { laptop: true }, type: "container", port: 8080, ...edit }, { settings });
  // Namespaces local-kind.sh creates as Flux would.
  const manifests = [
    app("static-test", { access: { groups: ["Team A"] }, identity: { id: true, groups: true } }),
    app("notes", { access: { users: [owner] }, identity: { id: true } }),
    app("manuals", { access: { serviceAccounts: [SERVICE_ACCOUNT] } }),
  ];
  const { files } = generateWith(oidcFixture, manifests, config);
  const cases: FixtureCase[] = [];
  const withFlux = (object: KubeObject): KubeObject => ({ ...object, metadata: { ...object.metadata, labels: { ...object.metadata.labels, ...FLUX } } });
  for (const [path, text] of files) {
    const object = JSON.parse(text) as KubeObject;
    if (object.kind !== "SecurityPolicy" && object.kind !== "HTTPRoute") continue;
    cases.push({ file: `allow/oidc-fixture-${path.replace("/", "-")}`, expect: "allow", why: "the OIDC fixture's own output", object: withFlux(object) });
  }
  const policyOf = (name: string) => withFlux(JSON.parse(files.get(`${name}/securitypolicy-${name}.yaml`)!) as KubeObject);
  const deny = (file: string, why: string, edit: (spec: any) => void) => {
    const object = structuredClone(policyOf("static-test"));
    edit(object.spec);
    cases.push({ file: `deny/oidc-fixture-${file}.yaml`, expect: "[policy-jwt]", why, object });
  };
  deny("twingate-username-claim", "Twingate's username claim, which this provider's token does not hold", (spec) => (spec.jwt.providers[0].claimToHeaders[0].claim = "user.username"));
  deny("twingate-groups-claim", "Twingate's groups claim in X-User-Groups", (spec) => (spec.jwt.providers[0].claimToHeaders[2].claim = "user.groups"));
  deny("made-up-claim", "a claim the visitor may control (a display name)", (spec) => (spec.jwt.providers[0].claimToHeaders[1].claim = "name"));
  deny("twingate-issuer", "today's Twingate issuer, not the fixture's", (spec) => (spec.jwt.providers[0].issuer = loadConfig().jwt.issuer));
  deny("other-user-header", "the username in another header", (spec) => (spec.jwt.providers[0].claimToHeaders[0].header = "X-Email"));
  const policy = renderWith(oidcFixture, config, undefined, OIDC_FIXTURE_PARTS).get("flux/admission/policy.yaml")!;
  return { policy, cases };
}

if (process.argv[1]?.endsWith("/oidc-fixture-cases.ts")) {
  const { values } = parseArgs({ options: { out: { type: "string" } }, strict: true });
  if (!values.out) {
    console.error("usage: node providers/identity/testdata/oidc-fixture-cases.ts --out <dir>");
    process.exit(2);
  }
  const { policy, cases } = fixtureCases();
  for (const dir of ["admission/allow", "admission/deny"]) mkdirSync(join(values.out, dir), { recursive: true });
  writeFileSync(join(values.out, "policy.yaml"), policy);
  for (const c of cases) {
    writeFileSync(join(values.out, "admission", c.file), `# op: create\n# needs: none\n# expect: ${c.expect}\n# why: ${c.why}\n${JSON.stringify(c.object, null, 2)}\n`);
  }
  console.log(`wrote the OIDC fixture's policy and ${cases.length} cases to ${values.out}`);
}
