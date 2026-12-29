// A stand-in for the local profile's storage emulator, for tests that run the real local storage route
// (storage-local.ts jsonApiGcloud) end to end: an in-memory Cloud Storage JSON API over HTTP on 127.0.0.1, like
// fake-gcs-server (current generations only, DELETE ignores its precondition, pages of 3). The same shape as the one
// in storage-local.test.ts. The caller closes it.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { md5 } from "./publish-plan.ts";
import { jsonApiGcloud } from "./testdata/gcloud-json-api.ts";

export interface StoredObject {
  bytes: Buffer;
  generation: number;
  contentType: string;
  created: string;
}

export async function fakeEmulator(buckets: string[]) {
  const store = new Map<string, Map<string, StoredObject>>(buckets.map((b) => [b, new Map()]));
  /** Every write and delete, in order: "+ <name>" or "- <name>". */
  const writes: string[] = [];
  let counter = 1_000_000;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const json = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      const meta = (name: string, o: StoredObject) => ({
        name,
        generation: String(o.generation),
        md5Hash: md5(o.bytes),
        timeCreated: o.created,
        updated: o.created,
        size: String(o.bytes.length),
      });
      const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
      if (upload && req.method === "POST") {
        const objects = store.get(upload[1]);
        if (!objects) return json(404, { error: { message: "bucket does not exist" } });
        const name = url.searchParams.get("name")!;
        const want = url.searchParams.get("ifGenerationMatch");
        if (want !== null && want !== String(objects.get(name)?.generation ?? 0)) return json(412, { error: { message: "conditionNotMet" } });
        counter += 7;
        objects.set(name, { bytes: body, generation: counter, contentType: String(req.headers["content-type"]), created: new Date().toISOString() });
        writes.push(`+ ${name}`);
        return json(200, { name });
      }
      const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
      if (list && req.method === "GET") {
        const objects = store.get(list[1]);
        if (!objects) return json(404, { error: { message: "The specified bucket does not exist." } });
        const prefix = url.searchParams.get("prefix") ?? "";
        const names = [...objects.keys()].filter((n) => n.startsWith(prefix)).sort();
        const start = Number(url.searchParams.get("pageToken") ?? 0);
        return json(200, {
          items: names.slice(start, start + 3).map((n) => meta(n, objects.get(n)!)),
          ...(start + 3 < names.length ? { nextPageToken: String(start + 3) } : {}),
        });
      }
      const one = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
      if (one) {
        const objects = store.get(one[1]);
        if (!objects) return json(404, { error: { message: "bucket does not exist" } });
        const name = decodeURIComponent(one[2]);
        const object = objects.get(name);
        if (!object) return json(404, { error: { message: "No such object" } });
        if (req.method === "DELETE") {
          objects.delete(name);
          writes.push(`- ${name}`);
          return res.writeHead(204).end();
        }
        const generation = url.searchParams.get("generation");
        if (generation !== null && generation !== String(object.generation)) return json(404, { error: { message: "No such object (old generation)" } });
        if (url.searchParams.get("alt") === "media") return res.writeHead(200, { "content-type": object.contentType }).end(object.bytes);
        return json(200, meta(name, object));
      }
      json(400, { error: { message: `unexpected ${req.method} ${url.pathname}` } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const put = (bucket: string, name: string, text: string) => {
    counter += 7;
    store.get(bucket)!.set(name, { bytes: Buffer.from(text), generation: counter, contentType: "application/json", created: new Date().toISOString() });
  };
  return { base, store, writes, put, gcloud: jsonApiGcloud({ base }), close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
