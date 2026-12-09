import type { FastifyPluginAsync } from "fastify";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import { buyerRoutes } from "../features/buyers/routes.js";
import { createBuyersService } from "../features/buyers/service.js";
import { createBuyerAuth } from "./buyer-auth.js";

/**
 * The Store API, mounted at `/store/v1`. Every route here is `public` to the kit's staff
 * JWT hook: buyers authenticate with their own session (`authorization: Buyer <token>`).
 */
export const storeScope: FastifyPluginAsync<{ db: Db; env: Env }> = async (app, { db, env }) => {
  app.decorateRequest("buyer", null);
  app.addHook("onRoute", (route) => {
    route.config = { ...route.config, public: true };
  });
  const buyers = createBuyersService(db, {
    otpTtlSeconds: env.OTP_TTL_SECONDS,
    sessionDays: env.BUYER_SESSION_DAYS,
  });
  const auth = createBuyerAuth(buyers);
  await app.register(buyerRoutes, { service: buyers, auth });
};
