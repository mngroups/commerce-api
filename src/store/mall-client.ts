import { timingSafeEqual } from "node:crypto";
import { AppError } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";

/** The mall frontend's server sends its platform client secret in this header. */
export const MALL_CLIENT_HEADER = "x-mall-client";

/**
 * Gate for `/store/v1/mall/*`: the header must equal one of the configured secrets (two
 * during a rotation). Only the mall's own server holds them, so buyers cannot reach the
 * mall channel, and its fee, from a storefront.
 */
export function createMallGuard(secrets: string[]) {
  const expected = secrets.map((s) => Buffer.from(s));
  return async (request: Pick<FastifyRequest, "headers">): Promise<void> => {
    const raw = request.headers[MALL_CLIENT_HEADER];
    const given = Buffer.from(typeof raw === "string" ? raw : "");
    const ok = expected.some((e) => e.length === given.length && timingSafeEqual(e, given));
    if (!ok) throw new AppError(401, "Tidak diizinkan");
  };
}
