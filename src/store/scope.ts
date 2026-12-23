import { AppError } from "@mono/server-kit";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import { storeCrawlRoutes, storeEventRoutes } from "../features/analytics/routes.js";
import { createAnalyticsService } from "../features/analytics/service.js";
import { buyerAddressRoutes } from "../features/buyer-addresses/routes.js";
import { createBuyerAddressesService } from "../features/buyer-addresses/service.js";
import { buyerRoutes } from "../features/buyers/routes.js";
import { createBuyersService } from "../features/buyers/service.js";
import { cartRoutes } from "../features/cart/routes.js";
import { createCartService } from "../features/cart/service.js";
import { mallCheckoutRoutes } from "../features/checkout/mall-routes.js";
import { checkoutRoutes } from "../features/checkout/routes.js";
import { createCheckoutService } from "../features/checkout/service.js";
import { storeFeedRoutes } from "../features/feed/routes.js";
import { createFeedService } from "../features/feed/service.js";
import { mallCatalogRoutes } from "../features/mall/routes.js";
import { createMallCatalogService } from "../features/mall/service.js";
import type { PaymentService } from "../features/payments/ensure.js";
import { paymentRoutes } from "../features/payments/routes.js";
import { admitMallItem } from "../features/plans/eligibility.js";
import { createPlatformCategoriesService } from "../features/platform-categories/service.js";
import { regionRoutes } from "../features/regions/routes.js";
import type { BookingService } from "../features/shipping/booking.js";
import type { ShippingQuotes } from "../features/shipping/quotes.js";
import { shippingWebhookRoutes } from "../features/shipping/webhook-routes.js";
import { storeCatalogRoutes } from "../features/store-catalog/routes.js";
import { createStoreCatalogService } from "../features/store-catalog/service.js";
import type { StorefrontService } from "../features/storefront/service.js";
import { storeStorefrontRoutes } from "../features/storefront/store-routes.js";
import { storeVoucherRoutes } from "../features/vouchers/routes.js";
import type { VouchersService } from "../features/vouchers/service.js";
import type { SecretBox } from "../lib/secret-box.js";
import type { GatewayRegistry } from "../ports/payment.js";
import { createBuyerAuth } from "./buyer-auth.js";
import { createMallGuard } from "./mall-client.js";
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
  payments: PaymentService;
  shipping: ShippingQuotes;
  storefront: StorefrontService;
  booking: BookingService;
}> = async (app, { db, env, vouchers, gateways, box, payments, shipping, storefront, booking }) => {
  app.decorateRequest("buyer", null);
  app.addHook("onRoute", (route) => {
    route.config = { ...route.config, public: true };
  });

  /** The storefront server forwards the buyer's host as `x-shop-host`. */
  const shopRow = (request: FastifyRequest, slug?: string) => {
    const host = request.headers["x-shop-host"];
    return resolveShop(db, { host: typeof host === "string" ? host : undefined, slug }, env);
  };
  const shopOf = async (request: FastifyRequest, slug?: string) =>
    (await shopRow(request, slug)).id;
  /** No such shop is fine here; anything else that goes wrong is not. */
  const shopFor = (request: FastifyRequest) =>
    shopRow(request).catch((err) => {
      if (err instanceof AppError && err.code === 404) return null;
      throw err;
    });

  const buyers = createBuyersService(db, {
    otpTtlSeconds: env.OTP_TTL_SECONDS,
    sessionDays: env.BUYER_SESSION_DAYS,
    whatsapp: Boolean(env.WHATSAPP_SENDER),
  });
  const auth = createBuyerAuth(buyers);
  await app.register(buyerRoutes, { db, service: buyers, auth, shopFor });
  const addresses = createBuyerAddressesService(db);
  await app.register(buyerAddressRoutes, { prefix: "/me/addresses", service: addresses, auth });
  await app.register(storeCatalogRoutes, {
    service: createStoreCatalogService(db, {
      mediaBaseUrl: env.MEDIA_BASE_URL,
      singleShopId: env.SINGLE_SHOP_ID,
    }),
    shopOf,
  });
  await app.register(storeStorefrontRoutes, { service: storefront, shopOf: (r) => shopOf(r) });
  const carts = createCartService(db);
  await app.register(cartRoutes, { service: carts, auth });
  const checkout = createCheckoutService(db, {
    gateways,
    box,
    payments,
    log: app.log,
    shipping,
    carts,
  });
  await app.register(checkoutRoutes, { service: checkout, auth, shopOf: (r) => shopOf(r) });
  // The mall: only with its client credential, and never in a single-shop deployment.
  if (env.MALL_CLIENT_SECRETS && !env.SINGLE_SHOP_ID) {
    await app.register(mallCheckoutRoutes, {
      prefix: "/mall",
      service: checkout,
      auth,
      guard: createMallGuard(env.MALL_CLIENT_SECRETS),
    });
    await app.register(cartRoutes, {
      prefix: "/mall",
      service: carts,
      auth,
      guard: createMallGuard(env.MALL_CLIENT_SECRETS),
      admit: admitMallItem,
    });
    await app.register(mallCatalogRoutes, {
      prefix: "/mall",
      service: createMallCatalogService(db, { mediaBaseUrl: env.MEDIA_BASE_URL }),
      categories: createPlatformCategoriesService(db),
      guard: createMallGuard(env.MALL_CLIENT_SECRETS),
    });
    await app.register(buyerAddressRoutes, {
      prefix: "/mall/me/addresses",
      service: addresses,
      auth,
      guard: createMallGuard(env.MALL_CLIENT_SECRETS),
    });
  }
  await app.register(regionRoutes);
  await app.register(storeEventRoutes, {
    service: createAnalyticsService(db, { singleShopId: env.SINGLE_SHOP_ID }),
    shopRow: (r) => shopRow(r),
  });
  await app.register(storeCrawlRoutes, {
    service: createAnalyticsService(db, { singleShopId: env.SINGLE_SHOP_ID }),
    shopRow: (r) => shopRow(r),
  });
  await app.register(storeFeedRoutes, {
    service: createFeedService(db, {
      mediaBaseUrl: env.MEDIA_BASE_URL,
      singleShopId: env.SINGLE_SHOP_ID,
      hostSuffix: env.PLATFORM_HOST_SUFFIX,
    }),
    shopRow: (r) => shopRow(r),
  });
  await app.register(storeVoucherRoutes, { service: vouchers });
  await app.register(paymentRoutes, { db, gateways, payments, box });
  await app.register(shippingWebhookRoutes, { db, booking, box });
};
