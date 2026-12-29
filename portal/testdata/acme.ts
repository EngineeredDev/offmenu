// The portal's fixtures (apps.json, summary.json), turned into a second installation's: its domain, its
// owner email domain and its platform group. For portal/acme.test.ts and infra/scripts/oss-check.ts. Dev-only.
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

import type { PlatformConfig } from "../../config/load.ts";
import { handler } from "../server.ts";
import type { Sources } from "../data.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const b64 = (groups: unknown) => Buffer.from(JSON.stringify(groups)).toString("base64");

/** A fixture file with today's domain, owner email domain and platform group replaced by `config`'s. */
export const fixtureText = (name: string, config: PlatformConfig): string =>
  readFileSync(here(name), "utf8")
    .replaceAll(".offmenu.int/", `.${config.domain}/`)
    .replaceAll("@example.org", `@${config.manifests.ownerEmailDomain}`)
    .replaceAll("offmenu-users", config.twingate!.platformGroup);

/** The fixture app index and access summary for `config`, and the headers of a visitor in its platform group. */
export function acmePortalFixtures(config: PlatformConfig) {
  const group = config.twingate!.platformGroup;
  return {
    index: JSON.parse(fixtureText("./apps.json", config)),
    summary: JSON.parse(fixtureText("./summary.json", config)),
    alice: { "x-user": `alice@${config.manifests.ownerEmailDomain}`, "x-user-groups": b64([group]) } as Record<string, string>,
  };
}

/** Every page the portal serves, each as {status, body}, through its request handler with fake data and no socket. */
export async function portalPages(config: PlatformConfig): Promise<Record<string, { status: number; body: string }>> {
  const { index, summary, alice } = acmePortalFixtures(config);
  const data: Sources = { index: async () => structuredClone(index), summary: async () => structuredClone(summary), deploys: async () => [] };
  const handle = handler({ config, data, now: () => Date.parse("2027-03-10T12:00:00.000Z"), log: () => {} });
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const result = { status: 0, body: "" };
    const req = { method: "GET", url: path, headersDistinct: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])) };
    const res = {
      writeHead(status: number) {
        result.status = status;
      },
      end(body?: string) {
        result.body = body ?? "";
      },
    };
    await handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return result;
  };
  return {
    apps: await get("/", alice),
    mine: await get("/mine", alice),
    whoami: await get("/whoami", alice),
    security: await get("/security", alice),
    securityApp: await get("/security/manuals", alice),
    securityMissing: await get("/security/nowhere", alice),
    catalog: await get("/catalog", alice),
    recipe: await get("/catalog/headers", alice),
    noIdentity: await get("/"),
    missing: await get("/nowhere", alice),
  };
}
