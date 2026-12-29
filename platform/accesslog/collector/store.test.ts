// Run: mise exec -- npx vitest run platform/accesslog/collector/store.test.ts
// The collector's bucket client over jsonApiStore (providers/storage/gcs.ts), against an
// in-memory stand-in for Google's token exchange and the JSON API (no socket): one exchange while the token is good,
// a new one after a 401, a missing summary is null, records are created only if absent, the summary is written
// unconditionally.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";

import { memoryJsonApi } from "../../../providers/storage/testdata/memory-json-api.ts";
import { storeClient } from "./collector.ts";

const work = mkdtempSync(join(tmpdir(), "collector-store-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const BASE = "https://storage.test";
const STS = "https://sts.test/v1/token";

function fakeGoogle() {
  const api = memoryJsonApi(["b"]);
  let exchanges = 0;
  let refuse = false;
  const fetchImpl = (async (url: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}) => {
    if (url === STS) {
      exchanges += 1;
      return Response.json({ access_token: `federated-${exchanges}`, expires_in: 3600 });
    }
    if (refuse) {
      refuse = false;
      api.requests.push({ method: init.method ?? "GET", url: new URL(url), headers: { ...init.headers } });
      return Response.json({ error: { message: "expired" } }, { status: 401 });
    }
    return api.fetchImpl(url, init);
  }) as unknown as typeof fetch;
  return { api, fetchImpl, exchanges: () => exchanges, refuseNext: () => (refuse = true) };
}

test("the bucket client: one exchange, null for a missing summary, create-only records, a fresh token after a 401", async () => {
  const google = fakeGoogle();
  const tokenFile = join(work, "token");
  writeFileSync(tokenFile, "projected\n");
  const env = { OFFMENU_BUCKET: "b", OFFMENU_STORAGE_URL: BASE, OFFMENU_STS_URL: STS, OFFMENU_STS_AUDIENCE: "aud", OFFMENU_GCP_TOKEN_FILE: tokenFile };
  const store = storeClient(env, { fetchImpl: google.fetchImpl });
  assert.equal(await store.get("state/summary.json"), null);
  await store.put("records/a/2026-12-01/x.ndjson", '{"app":"a"}\n', { ifGenerationMatch: 0 });
  await assert.rejects(
    store.put("records/a/2026-12-01/x.ndjson", "again\n", { ifGenerationMatch: 0 }),
    /write gs:\/\/b\/records\/a\/2026-12-01\/x\.ndjson: 412 conditionNotMet/,
  );
  await store.put("state/summary.json", '{"v":1}\n', {});
  assert.equal(await store.get("state/summary.json"), '{"v":1}\n');
  assert.equal(google.exchanges(), 1, "the token is exchanged once and cached");
  const [record, , summary] = google.api.requests.filter((r) => r.method === "POST");
  assert.equal(record.url.searchParams.get("ifGenerationMatch"), "0");
  assert.equal(record.headers["content-type"], "application/x-ndjson");
  assert.equal(summary.url.searchParams.get("ifGenerationMatch"), null, "the summary is written unconditionally");
  assert.equal(summary.headers["content-type"], "application/json");
  assert.ok(google.api.requests.every((r) => r.headers.authorization === "Bearer federated-1"));
  google.refuseNext();
  await assert.rejects(store.get("state/summary.json"), /401/);
  assert.equal(await store.get("state/summary.json"), '{"v":1}\n');
  assert.equal(google.exchanges(), 2, "a 401 drops the cached token");
  assert.equal(google.api.requests.at(-1)!.headers.authorization, "Bearer federated-2");
});

test("The token exchange never follows a redirect: the projected token is never sent to another host", async () => {
  const tokenFile = join(work, "token-redirect");
  writeFileSync(tokenFile, "projected\n");
  const seen: { url: string; redirect?: string }[] = [];
  const fetchImpl = (async (url: string, init: { redirect?: string } = {}) => {
    seen.push({ url, redirect: init.redirect });
    return new Response(null, { status: 307, headers: { location: "https://elsewhere.example.com/token" } });
  }) as unknown as typeof fetch;
  const env = { OFFMENU_BUCKET: "b", OFFMENU_STORAGE_URL: BASE, OFFMENU_STS_URL: STS, OFFMENU_STS_AUDIENCE: "aud", OFFMENU_GCP_TOKEN_FILE: tokenFile };
  await assert.rejects(storeClient(env, { fetchImpl }).get("state/summary.json"), /token exchange: 307 a redirect, refused/);
  assert.deepEqual(seen, [{ url: STS, redirect: "manual" }]);
});

// The same client on S3, signed with the collector's role from its web-identity token.
test("s3: one exchange for the role, records created only if absent, the summary overwritten, a missing summary is null; only its own bucket", async () => {
  const { s3StoreClient } = await import("./collector.ts");
  const { fakeS3 } = await import("../../../providers/storage/testdata/fake-s3.ts");
  const key = {
    accessKeyId: "ASIAEXAMPLEKEY000002",
    secretAccessKey: "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
    sessionToken: "FwoGZXIvYXdzEXAMPLESESSIONTOKEN0001",
  };
  const s3 = fakeS3({ buckets: ["offmenu-access-log-acme"], credentials: key });
  let exchanges = 0;
  const fetchImpl = (async (url: string, init: never) => {
    if (url === "https://sts.us-east-1.amazonaws.com/") {
      exchanges += 1;
      return new Response(
        `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>${key.accessKeyId}</AccessKeyId><SecretAccessKey>${key.secretAccessKey}</SecretAccessKey><SessionToken>${key.sessionToken}</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`,
      );
    }
    return s3.fetchImpl(url, init);
  }) as unknown as typeof fetch;
  const token = join(work, "aws-token");
  writeFileSync(token, "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJjb2xsZWN0b3IifQ.c2lnbmF0dXJlLW9mLXRoZS10b2tlbg\n");
  const store = s3StoreClient(
    {
      OFFMENU_BUCKET: "offmenu-access-log-acme",
      OFFMENU_STORAGE_URL: s3.endpoint,
      OFFMENU_S3_PATH_STYLE: "true",
      AWS_REGION: "us-east-1",
      AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/offmenu-offmenu-access-log-collector",
      AWS_WEB_IDENTITY_TOKEN_FILE: token,
      AWS_ENDPOINT_URL_STS: "https://sts.us-east-1.amazonaws.com",
    },
    { fetchImpl },
  );
  assert.equal(await store.get("state/summary.json"), null);
  await store.put("records/a/2026-12-03/1.ndjson", "{}\n", { ifGenerationMatch: 0 });
  await assert.rejects(store.put("records/a/2026-12-03/1.ndjson", "{}\n", { ifGenerationMatch: 0 }), /412/);
  await store.put("state/summary.json", "{}\n", {});
  await store.put("state/summary.json", '{"v":2}\n', {});
  assert.equal(await store.get("state/summary.json"), '{"v":2}\n');
  await assert.rejects(store.put("state/summary.json", "{}", { ifGenerationMatch: 7 }), /create-only or unconditionally/);
  assert.equal(exchanges, 1);
});
