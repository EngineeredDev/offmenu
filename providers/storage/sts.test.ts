// Run: mise exec -- npx vitest run providers/storage/sts.test.ts
// A pod's S3 credential from its web-identity token (sts.ts), and the S3 store's pod and read-only
// write modes (s3.ts), against a fake STS and the fake S3. No socket, no real service.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";

import { s3Store } from "./s3.ts";
import { podCredentials, webIdentityCredentials } from "./sts.ts";
import { fakeS3 } from "./testdata/fake-s3.ts";

const work = mkdtempSync(join(tmpdir(), "offmenu-sts-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzeXN0ZW06c2VydmljZWFjY291bnQifQ.c2lnbmF0dXJlLW9mLXRoZS10b2tlbg";
const tokenFile = join(work, "token");
writeFileSync(tokenFile, `${TOKEN}\n`);
const ROLE = "arn:aws:iam::111122223333:role/offmenu-portal-platform-reader";
const KEY = {
  accessKeyId: "ASIAEXAMPLEKEY000001",
  secretAccessKey: "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
  sessionToken: "FwoGZXIvYXdzEXAMPLESESSIONTOKEN0000",
};

function fakeSts(answer: (body: URLSearchParams) => { status: number; text: string; headers?: Record<string, string> }) {
  const seen: { url: string; body: URLSearchParams; redirect?: string }[] = [];
  const fetchImpl = async (url: string, init: { body?: Buffer; redirect?: string }) => {
    const body = new URLSearchParams(String(init.body));
    seen.push({ url, body, redirect: init.redirect });
    const { status, text, headers = {} } = answer(body);
    return new Response(text, { status, headers: { "content-type": "text/xml", ...headers } });
  };
  return { seen, fetchImpl: fetchImpl as never };
}
const credentialsXml = (expiration: string) =>
  `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>${KEY.accessKeyId}</AccessKeyId><SecretAccessKey>${KEY.secretAccessKey}</SecretAccessKey><SessionToken>${KEY.sessionToken}</SessionToken><Expiration>${expiration}</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`;

test("the token goes in the body of one POST to the configured endpoint, with no redirect followed; the key pair is cached until five minutes before it expires", async () => {
  let clock = Date.parse("2026-12-03T10:00:00Z");
  const sts = fakeSts(() => ({ status: 200, text: credentialsXml("2026-12-03T11:00:00Z") }));
  const source = webIdentityCredentials({
    stsEndpoint: "https://sts.us-east-1.amazonaws.com",
    roleArn: ROLE,
    tokenFile,
    sessionName: "portal",
    fetchImpl: sts.fetchImpl,
    now: () => clock,
  });
  assert.deepEqual(await source(), KEY);
  assert.equal(sts.seen.length, 1);
  assert.equal(sts.seen[0].url, "https://sts.us-east-1.amazonaws.com/");
  assert.equal(sts.seen[0].redirect, "manual");
  assert.equal(sts.seen[0].body.get("Action"), "AssumeRoleWithWebIdentity");
  assert.equal(sts.seen[0].body.get("RoleArn"), ROLE);
  assert.equal(sts.seen[0].body.get("WebIdentityToken"), TOKEN);
  clock += 54 * 60_000;
  await source();
  assert.equal(sts.seen.length, 1, "cached");
  clock += 2 * 60_000;
  await source();
  assert.equal(sts.seen.length, 2, "exchanged again within five minutes of the expiry");
});

test("refused: a redirect, an error (only its code is kept, never the body), an answer with no usable credential, http, a bad role", async () => {
  const make = (answer: Parameters<typeof fakeSts>[0]) =>
    webIdentityCredentials({
      stsEndpoint: "https://sts.us-east-1.amazonaws.com",
      roleArn: ROLE,
      tokenFile,
      sessionName: "portal",
      fetchImpl: fakeSts(answer).fetchImpl,
    });
  await assert.rejects(make(() => ({ status: 307, text: "", headers: { location: "https://elsewhere.example/" } }))(), /307 a redirect, refused/);
  const echo = `<ErrorResponse><Error><Code>InvalidIdentityToken</Code><Message>token ${TOKEN} is bad</Message></Error></ErrorResponse>`;
  const error = await make(() => ({ status: 400, text: echo }))().catch((e: Error) => e);
  assert.equal((error as Error).message, "AssumeRoleWithWebIdentity: 400 InvalidIdentityToken");
  await assert.rejects(
    make(() => ({ status: 200, text: credentialsXml("2026-12-03T11:00:00Z").replace(KEY.sessionToken, "a b\r\nX-Evil: 1") }))(),
    /no usable credential/,
  );
  await assert.rejects(make(() => ({ status: 200, text: credentialsXml("never") }))(), /no expiration/);
  assert.throws(() => webIdentityCredentials({ stsEndpoint: "http://sts.example.com", roleArn: ROLE, tokenFile, sessionName: "portal" }), /https/);
  assert.throws(() => webIdentityCredentials({ stsEndpoint: "https://sts.example.com/path", roleArn: ROLE, tokenFile, sessionName: "portal" }), /no path/);
  assert.throws(
    () => webIdentityCredentials({ stsEndpoint: "https://sts.example.com", roleArn: "offmenu-portal", tokenFile, sessionName: "portal" }),
    /role ARN/,
  );
  assert.throws(() => podCredentials({ AWS_ROLE_ARN: ROLE }, "portal"), /AWS_WEB_IDENTITY_TOKEN_FILE/);
});

test("the S3 store signs with the exchanged key pair; a pod's store writes only to its bucket and never under storage-probe/; a read-only store writes nothing", async () => {
  const s3 = fakeS3({ buckets: ["offmenu-access-log-acme", "offmenu-manifests-acme"], credentials: KEY });
  const sts = fakeSts(() => ({ status: 200, text: credentialsXml("2099-01-01T00:00:00Z") }));
  const credentials = webIdentityCredentials({
    stsEndpoint: "https://sts.us-east-1.amazonaws.com",
    roleArn: ROLE,
    tokenFile,
    sessionName: "collector",
    fetchImpl: sts.fetchImpl,
  });
  const options = { endpoint: s3.endpoint, region: "us-east-1", pathStyle: true, credentials, fetchImpl: s3.fetchImpl as never };
  const pod = s3Store({ ...options, writes: { pod: { bucket: "offmenu-access-log-acme" } } });
  await pod.put("offmenu-access-log-acme", "records/a/1.ndjson", Buffer.from("{}\n"), { ifAbsent: true, contentType: "application/x-ndjson" });
  assert.equal((await pod.get("offmenu-access-log-acme", "records/a/1.ndjson"))!.body.toString(), "{}\n");
  await assert.rejects(
    pod.put("offmenu-manifests-acme", "offmenu/x.yaml", Buffer.from("x"), { contentType: "text/plain" }),
    /writes only to offmenu-access-log-acme/,
  );
  await assert.rejects(
    pod.put("offmenu-access-log-acme", "storage-probe/x.json", Buffer.from("x"), { contentType: "text/plain" }),
    /only the capability probe writes/,
  );
  const reader = s3Store({ ...options, writes: "read-only" });
  assert.equal((await reader.list("offmenu-access-log-acme", "records/", { recursive: true })).length, 1);
  await assert.rejects(reader.put("offmenu-access-log-acme", "records/a/2.ndjson", Buffer.from("x"), { contentType: "text/plain" }), /this store only reads/);
  await assert.rejects(reader.delete("offmenu-access-log-acme", "records/a/1.ndjson"), /this store only reads/);
  assert.equal(sts.seen.length, 1, "one exchange for every request");
});

// A body with no content-length is read only up to the cap, then its stream is cancelled.
test("an endless answer with no content-length is cut at 64 KiB: the stream is cancelled, not read to the end", async () => {
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      if (pulled > 10_000) controller.close();
      else controller.enqueue(new Uint8Array(16 * 1024).fill(65));
    },
    cancel() {
      cancelled = true;
    },
  });
  const fetchImpl = (async () => new Response(endless, { status: 200 })) as never;
  const source = webIdentityCredentials({ stsEndpoint: "https://sts.us-east-1.amazonaws.com", roleArn: ROLE, tokenFile, sessionName: "portal", fetchImpl });
  await assert.rejects(source(), /an answer of more than 65536 bytes/);
  assert.ok(cancelled, "the stream was cancelled");
  assert.ok(pulled < 20, `read ${pulled} chunks of 16 KiB, not the whole body`);
});
