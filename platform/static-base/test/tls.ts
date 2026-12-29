// A throwaway certificate authority and server certificates for the fetcher's
// tests over https (the fetcher signs and exchanges only over https), made with the host's openssl.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const haveOpenssl = spawnSync("openssl", ["version"], { encoding: "utf8" }).status === 0;

/** A throwaway certificate authority, a certificate it signs for host.docker.internal, one for another name, and a self-signed one. */
export function certificates(work: string) {
  const dir = mkdtempSync(join(work, "tls-"));
  const ssl = (...args: string[]) => {
    const r = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=offmenu-test-ca", "-days", "1");
  for (const name of ["host.docker.internal", "other.example"]) {
    ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`);
    writeFileSync(join(dir, `${name}.ext`), `subjectAltName=DNS:${name}\n`);
    ssl(
      "x509",
      "-req",
      "-in",
      `${name}.csr`,
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-out",
      `${name}.pem`,
      "-days",
      "1",
      "-extfile",
      `${name}.ext`,
    );
  }
  ssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "self.key",
    "-out",
    "self.pem",
    "-subj",
    "/CN=host.docker.internal",
    "-addext",
    "subjectAltName=DNS:host.docker.internal",
    "-days",
    "1",
  );
  const read = (f: string) => readFileSync(join(dir, f), "utf8");
  return {
    ca: join(dir, "ca.pem"),
    good: { key: read("host.docker.internal.key"), cert: read("host.docker.internal.pem") },
    otherName: { key: read("other.example.key"), cert: read("other.example.pem") },
    selfSigned: { key: read("self.key"), cert: read("self.pem") },
  };
}
