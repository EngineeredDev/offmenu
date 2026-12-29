// A stand-in for the egress proxy's `google` listener, for local-secrets.sh only: it answers the
// two requests the secrets fetcher makes, in Google's response format, for one test value.
//   node fake-google.ts <port> <expected subject token> <secret id> <value file>
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

/** The STS token exchange request: the fields this stand-in checks. */
type StsRequest = { subjectToken?: unknown; audience?: unknown };

const [port, subject, id, file] = process.argv.slice(2);
const value = readFileSync(file);
createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    console.error(`${req.method} ${req.url} ${req.headers.authorization ? "with token" : "no token"}`);
    if (req.method === "POST" && req.url === "/sts/v1/token") {
      let request: StsRequest = {};
      try {
        request = JSON.parse(body) as StsRequest;
      } catch {}
      if (request.subjectToken !== subject || !String(request.audience).startsWith("identitynamespace:")) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end('{"error":"invalid_grant"}');
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        '{\n  "access_token": "federated",\n  "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",\n  "token_type": "Bearer",\n  "expires_in": 3599\n}\n',
      );
    }
    const path = `/secretmanager/v1/projects/not-a-google-project/secrets/${id}/versions/latest:access`;
    if (req.method === "GET" && req.url === path && req.headers.authorization === "Bearer federated") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        `{\n  "name": "projects/210987654321/secrets/${id}/versions/1",\n  "payload": {\n    "data": "${value.toString("base64")}",\n    "dataCrc32c": "1"\n  }\n}\n`,
      );
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end('{"error":{"code":404,"message":"Secret Version [projects/1/secrets/x/versions/latest] not found."}}');
  });
}).listen(Number(port), "0.0.0.0");
