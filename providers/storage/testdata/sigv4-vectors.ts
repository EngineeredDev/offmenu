// AWS's published Signature Version 4 examples, for providers/storage/sigv4.test.ts.
//
// SUITE: cases of AWS's Signature Version 4 test suite (aws-sig-v4-test-suite, 2015-08-30; the same files ship with
// AWS's SDKs, for example botocore's tests/unit/auth/aws4_testsuite). Each case is the request as the suite gives it
// and the signature its .authz file holds. Service "service", region us-east-1.
//
// S3: the four examples of the Amazon S3 API Reference, "Examples: Signature Calculations in AWS Signature Version 4"
// (header-based authentication): GET Object, PUT Object, GET Bucket lifecycle and GET Bucket (list objects).
//
// The keys below are AWS's own published sample credentials (AKIDEXAMPLE, AKIAIOSFODNN7EXAMPLE and their secrets),
// kept exactly as published. They are not secrets and sign nothing real.

export const SUITE_CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
export const SUITE_DATE = "20150830T123600Z";
export const S3_CREDENTIALS = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
export const S3_DATE = "20130524T000000Z";
export const S3_HOST = "examplebucket.s3.amazonaws.com";

const STS_TOKEN =
  "AQoDYXdzEPT//////////wEXAMPLEtc764bNrC9SAPBSM22wDOk4x4HIZ8j4FZTwdQWLWsKWHGBuFqwAeMicRXmxfpSPfIeoIYRqTflfKD8YUuwthAx7mSEI/qkPpKPi/kMcGdQrmGdeehM4IC1NtBmUpp2wUE8phUZampKsburEDy0KPkyQDYwT7WZ0wq5VSXDvp75YU9HFvlRd8Tx6q6fE8YQcHNVXAkiY9q6d+xo0rKwT38xVqr7ZD0u0iPPkUL64lIZbqBAz+scqKmlzm8FDrypNC9Yjc8fPOLn9FX9KSYvKTr4rvx3iSIlTJabIQwj2ICCR/oLxBA==";

export interface SuiteCase {
  name: string;
  method: string;
  /** The path as the suite's request line gives it (not encoded). */
  path: string;
  query: [string, string][];
  /** Beside Host: example.amazonaws.com and X-Amz-Date, which every case has. */
  headers: [string, string][];
  body: string;
  signature: string;
}

export const SUITE: SuiteCase[] = [
  { name: "get-vanilla", method: "GET", path: "/", query: [], headers: [], body: "", signature: "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31" },
  { name: "get-vanilla-empty-query-key", method: "GET", path: "/", query: [["Param1", "value1"]], headers: [], body: "", signature: "a67d582fa61cc504c4bae71f336f98b97f1ea3c7a6bfe1b6e45aec72011b9aeb" },
  { name: "get-vanilla-query-order-key-case", method: "GET", path: "/", query: [["Param2", "value2"], ["Param1", "value1"]], headers: [], body: "", signature: "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500" },
  { name: "get-vanilla-query-order-key", method: "GET", path: "/", query: [["Param1", "value2"], ["Param1", "Value1"]], headers: [], body: "", signature: "eedbc4e291e521cf13422ffca22be7d2eb8146eecf653089df300a15b2382bd1" },
  { name: "get-vanilla-query-order-value", method: "GET", path: "/", query: [["Param1", "value2"], ["Param1", "value1"]], headers: [], body: "", signature: "5772eed61e12b33fae39ee5e7012498b51d56abc0abb7c60486157bd471c4694" },
  {
    name: "get-vanilla-query-unreserved",
    method: "GET",
    path: "/",
    query: [["-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz", "-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"]],
    headers: [],
    body: "",
    signature: "9c3e54bfcdf0b19771a7f523ee5669cdf59bc7cc0884027167c21bb143a40197",
  },
  { name: "get-vanilla-utf8-query", method: "GET", path: "/", query: [["ሴ", "bar"]], headers: [], body: "", signature: "2cdec8eed098649ff3a119c94853b13c643bcf08f8b0a1d91e12c9027818dd04" },
  { name: "get-utf8", method: "GET", path: "/ሴ", query: [], headers: [], body: "", signature: "8318018e0b0f223aa2bbf98705b62bb787dc9c0e678f255a891fd03141be5d85" },
  { name: "get-space", method: "GET", path: "/example space/", query: [], headers: [], body: "", signature: "652487583200325589f1fba4c7e578f72c47cb61beeca81406b39ddec1366741" },
  {
    name: "get-unreserved",
    method: "GET",
    path: "/-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
    query: [],
    headers: [],
    body: "",
    signature: "07ef7494c76fa4850883e2b006601f940f8a34d404d0cfa977f52a65bbf5f24f",
  },
  {
    name: "get-header-key-duplicate",
    method: "GET",
    path: "/",
    query: [],
    headers: [["My-Header1", "value2"], ["My-Header1", "value2"], ["My-Header1", "value1"]],
    body: "",
    signature: "c9d5ea9f3f72853aea855b47ea873832890dbdd183b4468f858259531a5138ea",
  },
  {
    name: "get-header-value-order",
    method: "GET",
    path: "/",
    query: [],
    headers: [["My-Header1", "value4"], ["My-Header1", "value1"], ["My-Header1", "value3"], ["My-Header1", "value2"]],
    body: "",
    signature: "08c7e5a9acfcfeb3ab6b2185e75ce8b1deb5e634ec47601a50643f830c755c01",
  },
  { name: "get-header-value-trim", method: "GET", path: "/", query: [], headers: [["My-Header1", " value1"], ["My-Header2", ' "a   b   c"']], body: "", signature: "acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736" },
  { name: "post-vanilla", method: "POST", path: "/", query: [], headers: [], body: "", signature: "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b" },
  { name: "post-header-key-sort", method: "POST", path: "/", query: [], headers: [["My-Header1", "value1"]], body: "", signature: "c5410059b04c1ee005303aed430f6e6645f61f4dc9e1461ec8f8916fdf18852c" },
  { name: "post-header-value-case", method: "POST", path: "/", query: [], headers: [["My-Header1", "VALUE1"]], body: "", signature: "cdbc9802e29d2942e5e10b5bccfdd67c5f22c7c4e8ae67b53629efa58b974b7d" },
  { name: "post-vanilla-query", method: "POST", path: "/", query: [["Param1", "value1"]], headers: [], body: "", signature: "28038455d6de14eafc1f9222cf5aa6f1a96197d7deb8263271d420d138af7f11" },
  {
    name: "post-x-www-form-urlencoded",
    method: "POST",
    path: "/",
    query: [],
    headers: [["Content-Type", "application/x-www-form-urlencoded"]],
    body: "Param1=value1",
    signature: "ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
  },
  {
    name: "post-x-www-form-urlencoded-parameters",
    method: "POST",
    path: "/",
    query: [],
    headers: [["Content-Type", "application/x-www-form-urlencoded; charset=utf8"]],
    body: "Param1=value1",
    signature: "1a72ec8f64bd914b0e42e42607c7fbce7fb2c7465f63e3092b3b0d39fa77a6fe",
  },
  {
    name: "post-sts-header-before (the session token signed)",
    method: "POST",
    path: "/",
    query: [],
    headers: [["X-Amz-Security-Token", STS_TOKEN]],
    body: "",
    signature: "85d96828115b5dc0cfc3bd16ad9e210dd772bbebba041836c64533a82be05ead",
  },
];

export interface S3Case {
  name: string;
  method: string;
  path: string;
  query: [string, string][];
  /** Every header the example signs, Host included. */
  headers: [string, string][];
  body: string;
  signature: string;
}

const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const WELCOME = "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072";

export const S3_EXAMPLES: S3Case[] = [
  {
    name: "GET Object",
    method: "GET",
    path: "/test.txt",
    query: [],
    headers: [["Host", S3_HOST], ["Range", "bytes=0-9"], ["x-amz-content-sha256", EMPTY], ["x-amz-date", S3_DATE]],
    body: "",
    signature: "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  },
  {
    name: "PUT Object (a reserved $ in the key)",
    method: "PUT",
    path: "/test$file.text",
    query: [],
    headers: [
      ["Date", "Fri, 24 May 2013 00:00:00 GMT"],
      ["Host", S3_HOST],
      ["x-amz-date", S3_DATE],
      ["x-amz-storage-class", "REDUCED_REDUNDANCY"],
      ["x-amz-content-sha256", WELCOME],
    ],
    body: "Welcome to Amazon S3.",
    signature: "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
  },
  {
    name: "GET Bucket lifecycle (a query key with no value)",
    method: "GET",
    path: "/",
    query: [["lifecycle", ""]],
    headers: [["Host", S3_HOST], ["x-amz-content-sha256", EMPTY], ["x-amz-date", S3_DATE]],
    body: "",
    signature: "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
  },
  {
    name: "GET Bucket (list objects)",
    method: "GET",
    path: "/",
    query: [["max-keys", "2"], ["prefix", "J"]],
    headers: [["Host", S3_HOST], ["x-amz-content-sha256", EMPTY], ["x-amz-date", S3_DATE]],
    body: "",
    signature: "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
  },
];
