// Signature Version 4 (sigv4.ts) against AWS's published examples (testdata/sigv4-vectors.ts),
// and the canonical request's edge cases the S3 store depends on.
import assert from "node:assert/strict";
import { test } from "vitest";

import { authorization, canonicalRequest, EMPTY_SHA256, queryPairs, sha256Hex, signS3Request, uriEncode } from "./sigv4.ts";
import { S3_CREDENTIALS, S3_DATE, S3_EXAMPLES, SUITE, SUITE_CREDENTIALS, SUITE_DATE } from "./testdata/sigv4-vectors.ts";

const signatureOf = (header: string) => /Signature=([0-9a-f]{64})$/.exec(header)?.[1];

for (const c of SUITE) {
  test(`AWS's test suite: ${c.name}`, () => {
    const headers: [string, string][] = [["Host", "example.amazonaws.com"], ["X-Amz-Date", SUITE_DATE], ...c.headers];
    const header = authorization(
      { method: c.method, path: uriEncode(c.path, true), query: c.query, headers, payloadHash: sha256Hex(c.body) },
      SUITE_CREDENTIALS,
      SUITE_DATE,
      "us-east-1",
      "service",
    );
    assert.equal(signatureOf(header), c.signature);
    assert.ok(header.startsWith(`AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=`));
  });
}

for (const c of S3_EXAMPLES) {
  test(`AWS's S3 example: ${c.name}`, () => {
    const header = authorization(
      { method: c.method, path: uriEncode(c.path, true), query: c.query, headers: c.headers, payloadHash: sha256Hex(c.body) },
      S3_CREDENTIALS,
      S3_DATE,
      "us-east-1",
      "s3",
    );
    assert.equal(signatureOf(header), c.signature);
  });
}

const lines = (method: string, path: string, query: [string, string][], headers: [string, string][]) =>
  canonicalRequest({ method, path, query, headers, payloadHash: EMPTY_SHA256 }).text.split("\n");

test("an empty path is /; repeated slashes are kept as sent (S3 never normalizes a key)", () => {
  assert.equal(lines("GET", "", [], [["host", "h"]])[1], "/");
  assert.equal(lines("GET", "/bucket/a//b/", [], [["host", "h"]])[1], "/bucket/a//b/");
  assert.equal(uriEncode("/bucket/a//b/", true), "/bucket/a//b/");
});

test("every reserved character of a key and a query value is percent-encoded once, in uppercase hex; unreserved ones are not", () => {
  const reserved = "!#$&'()*+,/:;=?@[]% \"<>\\^`{|}";
  assert.equal(uriEncode(reserved), "%21%23%24%26%27%28%29%2A%2B%2C%2F%3A%3B%3D%3F%40%5B%5D%25%20%22%3C%3E%5C%5E%60%7B%7C%7D");
  assert.equal(uriEncode(reserved, true), "%21%23%24%26%27%28%29%2A%2B%2C/%3A%3B%3D%3F%40%5B%5D%25%20%22%3C%3E%5C%5E%60%7B%7C%7D");
  assert.equal(uriEncode("AZaz09-._~"), "AZaz09-._~");
  assert.equal(uriEncode("é"), "%C3%A9");
  assert.equal(lines("GET", "/", [["prefix", "a b/c+d=e&f"]], [["host", "h"]])[2], "prefix=a%20b%2Fc%2Bd%3De%26f");
  // The query of a request built with uriEncode reads back as the same pairs.
  assert.deepEqual(queryPairs(`?prefix=${uriEncode("a b/c+d")}&list-type=2&x=`), [
    ["prefix", "a b/c+d"],
    ["list-type", "2"],
    ["x", ""],
  ]);
});

test("a repeated query key is sorted by value; names sort by their encoded form", () => {
  assert.equal(
    lines(
      "GET",
      "/",
      [
        ["b", "2"],
        ["a", "z"],
        ["a", "y"],
        ["B", "1"],
      ],
      [["host", "h"]],
    )[2],
    "B=1&a=y&a=z&b=2",
  );
});

test("header values: trimmed, inner whitespace collapsed to one space, names in lowercase and sorted, a repeated name joined with commas", () => {
  const text = lines(
    "GET",
    "/",
    [],
    [
      ["X-B", "  one   two  "],
      ["host", "h"],
      ["X-A", "\tv\t"],
      ["x-b", "three"],
    ],
  );
  assert.deepEqual(text.slice(3, 7), ["host:h", "x-a:v", "x-b:one two,three", ""]);
  assert.equal(text[7], "host;x-a;x-b");
});

test("signS3Request: x-amz-content-sha256 of the body, the session token signed, the host with a custom port and path-style addressing", () => {
  const credentials = { ...SUITE_CREDENTIALS, sessionToken: "token-example" };
  const now = new Date("2015-08-30T12:36:00Z");
  const headers = signS3Request({
    method: "PUT",
    host: "127.0.0.1:9000",
    path: "/offmenu-manifests-test/previews/a%20b.json",
    search: "",
    headers: { "If-None-Match": "*", "content-type": "application/json" },
    body: Buffer.from("{}"),
    region: "us-east-1",
    credentials,
    now,
  });
  assert.equal(headers["x-amz-content-sha256"], sha256Hex("{}"));
  assert.equal(headers["x-amz-date"], "20150830T123600Z");
  assert.equal(headers["x-amz-security-token"], "token-example");
  assert.equal(headers.host, undefined, "fetch sets Host from the URL; it is signed, not sent");
  assert.match(headers.authorization, /SignedHeaders=content-type;host;if-none-match;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=/);
  // The same request signed by hand from its canonical form: host with its port, the path exactly as sent.
  const expected = authorization(
    {
      method: "PUT",
      path: "/offmenu-manifests-test/previews/a%20b.json",
      query: [],
      headers: [
        ["host", "127.0.0.1:9000"],
        ["if-none-match", "*"],
        ["content-type", "application/json"],
        ["x-amz-date", "20150830T123600Z"],
        ["x-amz-content-sha256", sha256Hex("{}")],
        ["x-amz-security-token", "token-example"],
      ],
      payloadHash: sha256Hex("{}"),
    },
    credentials,
    "20150830T123600Z",
    "us-east-1",
    "s3",
  );
  assert.equal(headers.authorization, expected);
  const empty = signS3Request({ method: "GET", host: "h", path: "/", search: "", headers: {}, body: null, region: "r", credentials: SUITE_CREDENTIALS, now });
  assert.equal(empty["x-amz-content-sha256"], EMPTY_SHA256);
  assert.equal(empty["x-amz-security-token"], undefined);
  assert.ok(!JSON.stringify(empty).includes(SUITE_CREDENTIALS.secretAccessKey), "the secret is never in what is sent");
});
