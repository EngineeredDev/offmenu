// A fake OCI registry for the tests of providers/registry/oci.ts: an in-process HTTP server on
// 127.0.0.1 that answers the distribution API's manifest HEAD and DELETE, signs in with Basic or a Bearer token from a
// token service on its own origin (or, to test the refusal, another one), and can answer a redirect or an oversized
// error. It records every request it received, with the Authorization header it carried. Dev-only.
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** One request the fake received. */
export interface Received {
  method: string;
  path: string;
  authorization: string | null;
  accept: string | null;
}

export interface FakeRegistryOptions {
  /** How it asks for a sign-in. "bearer-elsewhere": its token service is on `elsewhere`. */
  auth?: "none" | "basic" | "bearer" | "bearer-elsewhere";
  /** The user and password Basic and the token service accept. */
  user?: string;
  password?: string;
  /** The origin a Bearer challenge names with "bearer-elsewhere". */
  elsewhere?: string;
  /** The origin its own challenge names (the configured https://<host> when a test routes the cloud client here). */
  publicOrigin?: string;
  /** Every request under /v2/ is answered with this redirect. */
  redirectTo?: string;
  /** DELETE answers 405, as a registry with deletes turned off. */
  deletesDisabled?: boolean;
  /** Answers every DELETE with this status and a body of `errorBytes` bytes, and a header that must never be echoed. */
  failDelete?: { status: number; errorBytes: number };
}

export interface FakeRegistry {
  origin: string;
  port: number;
  received: Received[];
  /** repository -> digest -> media type. */
  manifests: Map<string, Map<string, string>>;
  /** `<repository>:<tag>` -> digest. */
  tags: Map<string, string>;
  /** Adds a manifest, with a tag when one is given. */
  add(repository: string, digest: string, { tag, mediaType }?: { tag?: string; mediaType?: string }): void;
  close(): Promise<void>;
}

const TOKEN = "fake-registry-token.abc";
export const FAKE_HEADER_SECRET = "header-value-that-must-not-be-echoed";

export async function fakeRegistry(options: FakeRegistryOptions = {}): Promise<FakeRegistry> {
  const { auth = "none", user = "robot", password = "pw-for-tests-only" } = options;
  const received: Received[] = [];
  const manifests = new Map<string, Map<string, string>>();
  const tags = new Map<string, string>();
  let origin = "";
  const basic = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fake");
    received.push({ method: req.method ?? "", path: `${url.pathname}${url.search}`, authorization: req.headers.authorization ?? null, accept: req.headers.accept ?? null });
    req.resume();
    const send = (status: number, headers: Record<string, string> = {}, body = "") => {
      res.writeHead(status, { "content-length": String(Buffer.byteLength(body)), ...headers });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    if (url.pathname === "/token") {
      if (req.headers.authorization !== basic) return send(401, {}, "bad credentials");
      return send(200, { "content-type": "application/json" }, JSON.stringify({ token: TOKEN }));
    }
    const match = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(url.pathname);
    if (!match) return send(404, {}, "{}");
    if (options.redirectTo) return send(307, { location: `${options.redirectTo}${url.pathname}` });
    const authorized =
      auth === "none" || (auth === "basic" && req.headers.authorization === basic) || (auth.startsWith("bearer") && req.headers.authorization === `Bearer ${TOKEN}`);
    if (!authorized) {
      const challenge =
        auth === "basic"
          ? 'Basic realm="fake"'
          : `Bearer realm="${auth === "bearer-elsewhere" ? options.elsewhere : (options.publicOrigin ?? origin)}/token",service="fake",scope="repository:${match[1]}:pull,delete"`;
      return send(401, { "www-authenticate": challenge }, '{"errors":[{"code":"UNAUTHORIZED"}]}');
    }
    const [, repository, ref] = match;
    const digest = ref.startsWith("sha256:") ? ref : tags.get(`${repository}:${ref}`);
    const held = digest ? manifests.get(repository)?.get(digest) : undefined;
    if (req.method === "HEAD") {
      if (!digest || !held) return send(404);
      return send(200, { "content-type": held, "docker-content-digest": digest });
    }
    if (req.method === "DELETE") {
      if (options.failDelete)
        return send(options.failDelete.status, { "x-registry-secret": FAKE_HEADER_SECRET }, `${"E".repeat(options.failDelete.errorBytes - 1)}\n`);
      if (options.deletesDisabled) return send(405, {}, '{"errors":[{"code":"UNSUPPORTED"}]}');
      if (!digest || !held) return send(404, {}, '{"errors":[{"code":"MANIFEST_UNKNOWN"}]}');
      manifests.get(repository)!.delete(digest);
      for (const [key, value] of tags) if (value === digest && key.startsWith(`${repository}:`)) tags.delete(key);
      return send(202);
    }
    return send(405);
  };

  const server: Server = createServer(handler);
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    port,
    received,
    manifests,
    tags,
    add(repository, digest, { tag, mediaType = "application/vnd.oci.image.manifest.v1+json" } = {}) {
      if (!manifests.has(repository)) manifests.set(repository, new Map());
      manifests.get(repository)!.set(digest, mediaType);
      if (tag) tags.set(`${repository}:${tag}`, digest);
    },
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.closeAllConnections();
        server.close(() => resolvePromise());
      }),
  };
}

/** A fetch that sends the cloud profile's https://<host> requests to the fake on 127.0.0.1, unchanged otherwise (redirects included). */
export function routedFetch(from: string, to: string): typeof fetch {
  return ((url: string | URL, init?: RequestInit) => {
    const text = String(url);
    if (!text.startsWith(`${from}/`)) throw new Error(`the client asked ${new URL(text).origin}, not ${from}`);
    return fetch(`${to}${text.slice(from.length)}`, init);
  }) as typeof fetch;
}
