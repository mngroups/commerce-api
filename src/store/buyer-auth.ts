import { AppError } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { BuyerRow } from "../db/schema/index.js";
import { type BuyersService, MESSAGES_BUYERS } from "../features/buyers/service.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by `requireBuyer`; Store API routes only. */
    buyer: BuyerRow | null;
  }
}

/** The token from `authorization: Buyer <token>`, or null. */
export function buyerTokenOf(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  const match = header?.match(/^Buyer\s+(\S+)$/);
  return match?.[1] ?? null;
}

/** Buyer-session helpers for the Store API (staff JWTs never apply there). */
export function createBuyerAuth(service: BuyersService) {
  async function buyerOf(request: FastifyRequest): Promise<BuyerRow | null> {
    const token = buyerTokenOf(request);
    return token ? service.buyerByToken(token) : null;
  }
  return {
    buyerOf,
    /** preHandler: 401 without a live session, otherwise sets `request.buyer`. */
    async requireBuyer(request: FastifyRequest): Promise<void> {
      const buyer = await buyerOf(request);
      if (!buyer) throw new AppError(401, MESSAGES_BUYERS.signIn);
      request.buyer = buyer;
    },
  };
}

export type BuyerAuth = ReturnType<typeof createBuyerAuth>;

/** For handlers behind `requireBuyer`. */
export function currentBuyer(request: FastifyRequest): BuyerRow {
  if (!request.buyer) throw new AppError(401, MESSAGES_BUYERS.signIn);
  return request.buyer;
}
