// Run: mise exec -- npx vitest run platform/static-base/test/fetch-args.test.ts
// Offmenu-fetch's optional third argument, the storage endpoint, with stand-in network clients
// that record each request. The stand-ins are the fetcher's two clients (it no
// longer runs wget, which follows redirects), and the fetcher runs only inside the local image, in one container for
// the file (test/recorder.ts); every assertion keeps its meaning. Skipped without
// the image.
import assert from "node:assert/strict";
import { afterAll, test } from "vitest";

import { NEEDS_IMAGE, requestLine, runFetch, startBox, stopBox } from "./recorder.ts";

const box = startBox();
afterAll(() => stopBox(box));
const BUCKET = "offmenu-static-offmenu-local";

/** Runs the fetcher in the box for a few seconds; the stand-in clients record each request. */
const run = (args: string[]) => {
  const r = runFetch(box!, args);
  return { ...r, wget: r.requests };
};

test("the arguments: <bucket> <app> or <bucket> <app> <endpoint>, nothing else", { skip: NEEDS_IMAGE, timeout: 120_000 }, () => {
  for (const args of [[], [BUCKET], [BUCKET, "site", "http://x:4443", "extra"]]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /usage: offmenu-fetch <bucket> <app> \[<storage endpoint>\]/);
  }
});

test("the endpoint is http(s)://<host>[:<port>] and nothing else", { skip: NEEDS_IMAGE, timeout: 120_000 }, () => {
  for (const bad of [
    "ftp://x:4443",
    "http://x/path",
    "http://user@x",
    "http://x:123456",
    "x",
    "http://",
    "http://-x",
    "http://x y",
    "http://x?a=b",
    "http://x:4443/",
    "",
    "http://x:4443\nhttp://y:4443",
    "http://x:4443\n",
    "http://x:4443\t",
    " http://x:4443",
    "http://x:4443 ",
    "http://x\r",
  ]) {
    const r = run([BUCKET, "site", bad]);
    assert.equal(r.status, 2, JSON.stringify(bad));
    assert.match(r.stderr, /not a storage endpoint/, JSON.stringify(bad));
    assert.deepEqual(r.wget, []);
  }
});

test(
  "with an endpoint: reads <endpoint>/storage/v1/b/<bucket>/o/<app>%2Fcurrent.json, no token exchange and no Authorization header",
  { skip: NEEDS_IMAGE, timeout: 120_000 },
  () => {
    for (const endpoint of ["http://storage.offmenu-storage.svc.cluster.local:4443", "https://storage.example.test"]) {
      const r = run([BUCKET, "site", endpoint]);
      assert.notEqual(r.status, 2, r.stderr);
      assert.ok(r.wget.length >= 1, r.stderr);
      const url = new URL(endpoint);
      assert.equal(r.wget[0].target, `${url.hostname}:${url.port || 443}`);
      assert.equal(requestLine(r.wget[0]), `GET /storage/v1/b/${BUCKET}/o/site%2Fcurrent.json?alt=media HTTP/1.0`);
      assert.ok(!r.wget.some((x) => /^authorization:/im.test(x.request) || x.target.startsWith("sts.") || x.request.startsWith("POST")));
      assert.ok(!/audience|token exchange/.test(r.stderr), r.stderr);
    }
  },
);

test("without an endpoint it is today's fetcher: it needs the credential file first, and asks for no endpoint", { skip: NEEDS_IMAGE, timeout: 120_000 }, () => {
  const r = run([BUCKET, "site"]);
  assert.notEqual(r.status, 2);
  assert.match(r.stderr, /audience|credentials\.json/, "the token exchange is tried first");
  assert.deepEqual(r.wget, [], "no read before a token");
});
