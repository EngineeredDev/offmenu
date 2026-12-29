// An in-memory Cloud Storage JSON API behind a fetch function, for the store tests. No socket:
// tests that open a server on 127.0.0.1 can take a port another test's server holds on every interface, and answer
// its requests. Current generations only; pages of 3; conditions honoured on upload and delete.
// Every answer carries a Date header from the server's clock (`now`, which also sets each object's
// creation time), and `deleteIgnoresCondition` behaves as the local profile's emulator does (fake-gcs-server ignores
// ifGenerationMatch on DELETE).
import { createHash } from "node:crypto";

interface MemoryObject {
  bytes: Buffer;
  generation: number;
  created: string;
  contentType: string;
}

export function memoryJsonApi(
  buckets: string[],
  { pageSize = 3, now = () => new Date(), deleteIgnoresCondition = false }: { pageSize?: number; now?: () => Date; deleteIgnoresCondition?: boolean } = {},
) {
  const store = new Map<string, Map<string, MemoryObject>>(buckets.map((b) => [b, new Map()]));
  const requests: { method: string; url: URL; headers: Record<string, string> }[] = [];
  let counter = 1_000_000;
  const date = () => now().toUTCString();
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", date: date() } });
  const meta = (name: string, o: MemoryObject) => ({
    name,
    generation: String(o.generation),
    md5Hash: createHash("md5").update(o.bytes).digest("base64"),
    timeCreated: o.created,
    updated: o.created,
    size: String(o.bytes.length),
  });
  const pick = (item: Record<string, string>, fields: string | null) => {
    const wanted = /^items\(([^)]*)\)/.exec(fields ?? "")?.[1].split(",");
    return wanted ? Object.fromEntries(Object.entries(item).filter(([k]) => wanted.includes(k))) : item;
  };
  async function fetchImpl(url: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}): Promise<Response> {
    const u = new URL(url);
    const method = init.method ?? "GET";
    requests.push({ method, url: u, headers: { ...init.headers } });
    const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(u.pathname);
    const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(u.pathname);
    const one = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(u.pathname);
    const objects = store.get(decodeURIComponent((upload ?? list ?? one)?.[1] ?? ""));
    if (!objects) return json(404, { error: { message: "The specified bucket does not exist." } });
    const condition = u.searchParams.get("ifGenerationMatch");
    if (upload && method === "POST") {
      const name = u.searchParams.get("name")!;
      if (condition !== null && condition !== String(objects.get(name)?.generation ?? 0)) return json(412, { error: { message: "conditionNotMet" } });
      counter += 7;
      objects.set(name, { bytes: Buffer.from(init.body ?? ""), generation: counter, created: now().toISOString(), contentType: init.headers?.["content-type"] ?? "" });
      return json(200, { name, generation: String(counter) });
    }
    if (list && method === "GET") {
      const prefix = u.searchParams.get("prefix") ?? "";
      const flat = u.searchParams.get("delimiter") === "/";
      const names = [...objects.keys()].filter((n) => n.startsWith(prefix) && (!flat || !n.slice(prefix.length).includes("/"))).sort();
      const start = Number(u.searchParams.get("pageToken") ?? 0);
      return json(200, {
        items: names.slice(start, start + pageSize).map((n) => pick(meta(n, objects.get(n)!), u.searchParams.get("fields"))),
        ...(start + pageSize < names.length ? { nextPageToken: String(start + pageSize) } : {}),
      });
    }
    if (!one) return json(400, { error: { message: `unexpected ${method} ${u.pathname}` } });
    const name = decodeURIComponent(one[2]);
    const object = objects.get(name);
    if (!object) return json(404, { error: { message: "No such object" } });
    if (method === "DELETE") {
      if (!deleteIgnoresCondition && condition !== null && condition !== String(object.generation)) return json(412, { error: { message: "conditionNotMet" } });
      objects.delete(name);
      return new Response(null, { status: 204, headers: { date: date() } });
    }
    const generation = u.searchParams.get("generation");
    if (generation !== null && generation !== String(object.generation)) return json(404, { error: { message: "No such object (old generation)" } });
    if (u.searchParams.get("alt") === "media") return new Response(object.bytes, { status: 200, headers: { "content-type": object.contentType, date: date() } });
    return json(200, meta(name, object));
  }
  const put = (bucket: string, name: string, text: string) => {
    counter += 7;
    store.get(bucket)!.set(name, { bytes: Buffer.from(text), generation: counter, created: now().toISOString(), contentType: "application/json" });
  };
  return { fetchImpl, requests, store, put };
}
