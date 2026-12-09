import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export const STORE_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";

/**
 * Sets a weak ETag over the response data and the shared cache header. Returns true when
 * the request's `if-none-match` already matches: the 304 is sent and the handler stops.
 */
export function notModified(request: FastifyRequest, reply: FastifyReply, data: unknown): boolean {
  const etag = `W/"${createHash("sha1").update(JSON.stringify(data)).digest("base64url")}"`;
  // The shop may come from `x-shop-host`, so shared caches must not mix hosts on one URL.
  reply
    .header("etag", etag)
    .header("cache-control", STORE_CACHE_CONTROL)
    .header("vary", "x-shop-host");
  if (request.headers["if-none-match"] !== etag) return false;
  reply.code(304).send();
  return true;
}
