import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { createFlatRateProvider } from "../adapters/shipping/flat-rate.js";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import { buyerRoutes } from "../features/buyers/routes.js";
import { createBuyersService } from "../features/buyers/service.js";
import { cartRoutes } from "../features/cart/routes.js";
import { createCartService } from "../features/cart/service.js";
import { checkoutRoutes } from "../features/checkout/routes.js";
import { createCheckoutService } from "../features/checkout/service.js";
import { createPaymentService } from "../features/payments/ensure.js";
import { paymentRoutes } from "../features/payments/routes.js";
import { storeCatalogRoutes } from "../features/store-catalog/routes.js";
import { createStoreCatalogService } from "../features/store-catalog/service.js";
import { storeVoucherRoutes } from "../features/vouchers/routes.js";
import type { VouchersService } from "../features/vouchers/service.js";
import type { SecretBox } from "../lib/secret-box.js";
import type { GatewayRegistry } from "../ports/payment.js";
import { createBuyerAuth } from "./buyer-auth.js";
import { resolveShop } from "./resolve-shop.js";

/**
 * The Store API, mounted at `/store/v1`. Every route here is `public` to the kit's staff
 * JWT hook: buyers authenticate with their own session (`authorization: Buyer <token>`).
 */
export const storeScope: FastifyPluginAsync<{
  db: Db;
  env: Env;
  vouchers: VouchersService;
  gateways: GatewayRegistry;
  box: SecretBox | null;
}> = async (app, { db, env, vouchers, gateways, box }) => {
  app.decorateRequest("buyer", null);
  app.addHook("onRoute", (route) => {
    route.config = { ...route.config, public: true };
  });

  /** The storefront server forwards the buyer's host as `x-shop-host`. */
  const shopOf = async (request: FastifyRequest, slug?: string) => {
    const host = request.headers["x-shop-host"];
    return (await resolveShop(db, { host: typeof host === "string" ? host : undefined, slug }, env))
      .id;
  };

  const buyers = createBuyersService(db, {
    otpTtlSeconds: env.OTP_TTL_SECONDS,
    sessionDays: env.BUYER_SESSION_DAYS,
  });
  const auth = createBuyerAuth(buyers);
  await app.register(buyerRoutes, { service: buyers, auth });
  await app.register(storeCatalogRoutes, {
    service: createStoreCatalogService(db, { mediaBaseUrl: env.MEDIA_BASE_URL }),
    shopOf,
  });
  const carts = createCartService(db);
  const payments = createPaymentService(db, { gateways, box });
  await app.register(cartRoutes, { service: carts, auth });
  await app.register(checkoutRoutes, {
    service: createCheckoutService(db, {
      gateways,
      box,
      payments,
      log: app.log,
      shipping: createFlatRateProvider(),
      carts,
    }),
    auth,
  });
  await app.register(storeVoucherRoutes, { service: vouchers });
  await app.register(paymentRoutes, { db, gateways, payments, box });
};
