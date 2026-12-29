// The portal's token exchange never follows a redirect, so the projected token
// is never sent to another host.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";

import { loadConfig } from "../config/load.ts";
import { settings, tokenSource } from "./data.ts";
import type { FetchLike } from "./data.ts";

const work = mkdtempSync(join(tmpdir(), "portal-token-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

test("the token exchange: redirect manual, and a 3xx is an error naming the status; the token goes to the exchange only", async () => {
  const cfg = settings(loadConfig());
  writeFileSync(join(work, "subject"), "projected\n");
  const credentials = join(work, "credentials.json");
  writeFileSync(
    credentials,
    JSON.stringify({ type: "external_account", token_url: cfg.stsUrl, audience: "aud", credential_source: { file: join(work, "subject") } }),
  );
  const seen: { url: string; redirect?: string }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({ url, redirect: init.redirect });
    return { ok: false, status: 307, headers: { get: () => "https://elsewhere.example.com/" }, json: async () => ({}), text: async () => "" };
  };
  await assert.rejects(tokenSource({ ...cfg, profile: "cloud", credentials }, { fetchImpl })(), /token exchange: HTTP 307, a redirect, refused/);
  assert.deepEqual(seen, [{ url: cfg.stsUrl, redirect: "manual" }]);
});
