// An in-memory bucket behind the Cloud Storage JSON API paths publish-ci.ts uses, for the tests of
// publish-ci.ts: publish-ci.test.ts on the default configuration, acme.test.ts on another (the bucket name
// is an argument). Every answer carries a Date header from `clock` (the server's time of
// ObjectStore.serverTime), and a GET of an object without alt=media answers its metadata (a head, for the slot claims).
import { md5 } from "./publish-plan.ts";
import { storageClient } from "./publish-ci.ts";
import type { StorageRequestInit } from "../../providers/storage/gcs.ts";

/** An object of fakeBucket(). */
export interface FakeObject {
  bytes: Buffer;
  generation: string;
  contentType?: string;
  /** The server's creation time (the clock's at the write). */
  timeCreated?: string;
}
export type FakeBucket = ReturnType<typeof fakeBucket>;

/** An in-memory bucket behind the JSON API paths publish-ci.ts uses. */
export function fakeBucket(BUCKET: string, TOKEN: string, initial: Record<string, string> = {}, clock: () => string = () => new Date().toISOString()) {
  const objects = new Map<string, FakeObject>();
  let generation = 1000;
  const put = (name: string, bytes: string | Buffer) =>
    objects.set(name, { bytes: Buffer.from(bytes), generation: String(++generation), timeCreated: clock() });
  for (const [name, bytes] of Object.entries(initial)) put(name, bytes);
  const requests: { method: string; url: URL }[] = [];
  const writes: string[] = [];
  const date = () => new Date(Date.parse(clock())).toUTCString();
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", date: date() } });
  async function fetchImpl(url: string, init: Partial<StorageRequestInit> = {}) {
    const u = new URL(url);
    const method = init.method ?? "GET";
    requests.push({ method, url: u });
    if (init.headers?.authorization !== `Bearer ${TOKEN}`) return json(401, { error: { message: "no token" } });
    const list = u.pathname === `/storage/v1/b/${BUCKET}/o`;
    const one = u.pathname.match(new RegExp(`^/storage/v1/b/${BUCKET}/o/(.+)$`));
    const upload = u.pathname === `/upload/storage/v1/b/${BUCKET}/o`;
    if (list && method === "GET") {
      const prefix = u.searchParams.get("prefix") ?? "";
      const names = [...objects.keys()].filter((n) => n.startsWith(prefix)).sort();
      const start = Number(u.searchParams.get("pageToken") ?? 0);
      const page = names.slice(start, start + 3);
      const detailed = (u.searchParams.get("fields") ?? "").includes("timeCreated");
      return json(200, {
        items: page.map((name) => {
          const object = objects.get(name)!;
          return detailed
            ? { name, generation: object.generation, timeCreated: object.timeCreated ?? clock(), size: String(object.bytes.length) }
            : { name, md5Hash: md5(object.bytes), generation: object.generation };
        }),
        ...(start + 3 < names.length ? { nextPageToken: String(start + 3) } : {}),
      });
    }
    if (one && method === "GET") {
      const name = decodeURIComponent(one[1]);
      const object = objects.get(name);
      if (u.searchParams.get("alt") !== "media")
        return object
          ? json(200, { name, generation: object.generation, timeCreated: object.timeCreated })
          : json(404, { error: { message: "No such object" } });
      if (!object || object.generation !== u.searchParams.get("generation")) return json(404, { error: { message: "No such object" } });
      return new Response(object.bytes, { headers: { date: date() } });
    }
    const precondition = (name: string) => {
      const want = u.searchParams.get("ifGenerationMatch");
      const have = objects.get(name)?.generation ?? "0";
      return want === have;
    };
    if (upload && method === "POST") {
      const name = u.searchParams.get("name")!;
      if (!precondition(name)) return json(412, { error: { message: "conditionNotMet" } });
      put(name, Buffer.from(await new Response(init.body).arrayBuffer()));
      objects.get(name)!.contentType = init.headers!["content-type"];
      writes.push(`+ ${name}`);
      // The JSON API answers an upload with the object's resource, its generation included.
      return json(200, { name, generation: objects.get(name)!.generation, timeCreated: objects.get(name)!.timeCreated });
    }
    if (one && method === "DELETE") {
      const name = decodeURIComponent(one[1]);
      if (!objects.has(name)) return json(404, { error: { message: "No such object" } });
      if (!precondition(name)) return json(412, { error: { message: "conditionNotMet" } });
      objects.delete(name);
      writes.push(`- ${name}`);
      return new Response(null, { status: 204, headers: { date: date() } });
    }
    return json(400, { error: { message: `unexpected ${method} ${u.pathname}` } });
  }
  return { objects, requests, writes, client: storageClient({ token: TOKEN, bucket: BUCKET, fetchImpl, base: "https://storage.test" }) };
}
