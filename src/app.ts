import { readFileSync } from "node:fs";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import {
  AppError,
  auth,
  createPresigner,
  createServerOptions,
  envelope,
  errorHandler,
  health,
  requestId,
} from "@mono/server-kit";
import { sql } from "drizzle-orm";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import type { AdsClients } from "./adapters/ads/conversions.js";
import { createMetaMarketing, type MetaMarketing } from "./adapters/ads/meta-marketing.js";
import { gatewaysFromEnv } from "./adapters/payment/registry.js";
import { createBiteship } from "./adapters/shipping/biteship.js";
import { createFlatRateProvider } from "./adapters/shipping/flat-rate.js";
import type { Db } from "./db/client.js";
import type { Env } from "./env.js";
import { addonRoutes } from "./features/addons/routes.js";
import { createAddonsService } from "./features/addons/service.js";
import { analyticsRoutes } from "./features/analytics/routes.js";
import { createAnalyticsService } from "./features/analytics/service.js";
import { attachmentRoutes } from "./features/attachments/routes.js";
import { platformPayment, platformWebhooks } from "./features/billing/issue.js";
import { billingRoutes } from "./features/billing/routes.js";
import { createBillingService } from "./features/billing/service.js";
import { billingWebhookRoutes } from "./features/billing/webhook-routes.js";
import { catalogRoutes } from "./features/catalog/routes.js";
import { createCatalogService } from "./features/catalog/service.js";
import { cronRoutes } from "./features/cron/routes.js";
import { customerRoutes } from "./features/customers/routes.js";
import { createCustomersService } from "./features/customers/service.js";
import { dashboardRoutes } from "./features/dashboard/routes.js";
import { createDashboardService } from "./features/dashboard/service.js";
import { marketingRoutes } from "./features/marketing/routes.js";
import { createMarketingService } from "./features/marketing/service.js";
import { mediaRoutes } from "./features/media/routes.js";
import { metaAdsRoutes } from "./features/meta-ads/routes.js";
import { createMetaAdsService } from "./features/meta-ads/service.js";
import { createPaymentService } from "./features/payments/ensure.js";
import { paymentAccountRoutes } from "./features/payments/seller-routes.js";
import { createPaymentAccountService } from "./features/payments/seller-service.js";
import { planRoutes } from "./features/plans/routes.js";
import { createPlansService, createPlatformPlansService } from "./features/plans/service.js";
import { platformCategoryRoutes } from "./features/platform-categories/routes.js";
import { createPlatformCategoriesService } from "./features/platform-categories/service.js";
import { platformOrgRoutes } from "./features/platform-orgs/routes.js";
import { createPlatformOrgsService } from "./features/platform-orgs/service.js";
import { platformOverviewRoutes } from "./features/platform-overview/routes.js";
import { createPlatformOverviewService } from "./features/platform-overview/service.js";
import { protectionRoutes } from "./features/protection/routes.js";
import { createProtectionService } from "./features/protection/service.js";
import { regionRoutes } from "./features/regions/routes.js";
import { reportRoutes } from "./features/reports/routes.js";
import { createReportsService } from "./features/reports/service.js";
import { sellerOrderRoutes } from "./features/seller-orders/routes.js";
import { createSellerOrdersService } from "./features/seller-orders/service.js";
import { createBookingService } from "./features/shipping/booking.js";
import { orderCourierRoutes } from "./features/shipping/order-routes.js";
import { createShippingQuotes } from "./features/shipping/quotes.js";
import { shippingAccountRoutes } from "./features/shipping/seller-routes.js";
import { createShippingAccountService } from "./features/shipping/seller-service.js";
import { shopAccessRoutes } from "./features/shop-access/routes.js";
import { consentRoutes } from "./features/shop-consents/routes.js";
import { createConsentService } from "./features/shop-consents/service.js";
import { shopExportRoutes } from "./features/shop-export/routes.js";
import { createShopExportService } from "./features/shop-export/service.js";
import { shopInfoRoutes } from "./features/shop-info/routes.js";
import { createShopInfoService } from "./features/shop-info/service.js";
import { createShopLocationService } from "./features/shops/location.js";
import { shopLocationRoutes } from "./features/shops/location-routes.js";
import { shopOwnerRoutes } from "./features/shops/owner-routes.js";
import { createShopsRepository } from "./features/shops/repository.js";
import { shopRoutes } from "./features/shops/routes.js";
import { createShopsService } from "./features/shops/service.js";
import { staffRoutes } from "./features/staff/routes.js";
import { createStaffService } from "./features/staff/service.js";
import { stockRoutes } from "./features/stock/routes.js";
import { createStockService } from "./features/stock/service.js";
import { storefrontRoutes } from "./features/storefront/routes.js";
import { createStorefrontService } from "./features/storefront/service.js";
import { platformThemeRoutes } from "./features/themes/routes.js";
import { createPlatformThemesService } from "./features/themes/service.js";
import { voucherRoutes } from "./features/vouchers/routes.js";
import { createVouchersService } from "./features/vouchers/service.js";
import {
  type AuthService,
  authServiceFromEnv,
  syncsStaffLimits,
} from "./integrations/auth-service.js";
import { storefrontDomainsFromEnv } from "./integrations/vercel-domains.js";
import { createRevalidator, type RevalidateNow } from "./jobs/revalidate.js";
import { createJobs, notifierFromEnv } from "./jobs/runner.js";
import { createSecretBox } from "./lib/secret-box.js";
import type { NotificationSender } from "./ports/notifications.js";
import type { GatewayRegistry } from "./ports/payment.js";
import { storeScope } from "./store/scope.js";

/** App copy that complements the kit's `MESSAGES`. */
export const MESSAGES_APP = {
  rateLimited: "Terlalu banyak permintaan, coba lagi nanti",
} as const;

export type Presigner = ReturnType<typeof createPresigner>;

export type BuildAppOptions = {
  env: Env;
  db: Db;
  closeDb?: () => Promise<void>;
  presigner?: Presigner;
  /** Defaults to SMTP from env, or a console logger when SMTP_URL is unset. */
  notifier?: NotificationSender;
  /** Payment gateways by method, over the defaults; tests inject fakes. */
  gateways?: GatewayRegistry;
  /** Outbound HTTP for jobs (storefront revalidation); tests inject a fake. */
  fetch?: typeof fetch;
  /** monexa-auth's service API; defaults to the one in env. Tests inject a fake. */
  authService?: AuthService;
  /** Meta and TikTok server-event clients; tests inject fakes. */
  ads?: AdsClients;
  /** Meta Marketing API client; defaults to one built from `META_APP_ID`. Tests inject a fake. */
  metaMarketing?: MetaMarketing;
};

export function presignerFromEnv(env: Env): Presigner {
  const { S3_ACCESS_KEY_ID: accessKeyId, S3_SECRET_ACCESS_KEY: secretAccessKey } = env;
  return createPresigner({
    bucket: env.S3_BUCKET,
    region: env.S3_REGION,
    endpoint: env.S3_ENDPOINT,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    // Without static keys the AWS SDK credential chain applies (IAM role, env, profile).
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
  });
}

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
) as { version: string };

const STRICT_RATE_LIMIT_ROUTES = new Set(["/v1/auth/login", "/v1/auth/callback"]);
const PROBE_ROUTES = new Set(["/health", "/ready"]);

/**
 * The FE calls this API from its server, so every request shares one peer address.
 * Key by user when authenticated, by username on login (brute-force protection per
 * account), and by client IP otherwise (real only with TRUST_PROXY behind a proxy).
 */
function rateLimitKey(request: FastifyRequest): string {
  if (request.user) return `user:${request.user.id}`;
  const username = (request.body as { username?: unknown } | undefined)?.username;
  if (request.routeOptions.url === "/v1/auth/login" && typeof username === "string") {
    return `login:${username.trim().toLowerCase()}`;
  }
  return `ip:${request.ip}`;
}

/** Builds the app without listening; `src/server.ts` (Docker) and `api/index.ts` (Vercel) share it. */
export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const { env } = opts;
  const app = Fastify({
    ...createServerOptions({ logLevel: env.LOG_LEVEL }),
    trustProxy: env.TRUST_PROXY,
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // #region handbook:app-wiring
  // Registered first so it sees every route (`pnpm openapi` writes the spec).
  await app.register(swagger, {
    openapi: { info: { title: "Commerce API", version } },
    transform: jsonSchemaTransform,
  });
  await app.register(requestId);
  await app.register(envelope);
  await app.register(errorHandler);
  await app.register(helmet);
  if (env.CORS_ORIGINS.length > 0) await app.register(cors, { origin: env.CORS_ORIGINS });

  // Must run before rate-limit's own onRoute hook reads `config.rateLimit`.
  app.addHook("onRoute", (route) => {
    if (STRICT_RATE_LIMIT_ROUTES.has(route.url)) {
      route.config = {
        ...route.config,
        rateLimit: { max: env.LOGIN_RATE_LIMIT_MAX, timeWindow: "1 minute" },
      };
    }
    // Probes must never be throttled: a 429 on /ready takes the instance out of rotation.
    if (PROBE_ROUTES.has(route.url)) route.config = { ...route.config, rateLimit: false };
  });
  await app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX,
    timeWindow: "1 minute",
    // After auth (onRequest) and body parsing, so the key can be the user or the login name.
    hook: "preHandler",
    keyGenerator: rateLimitKey,
    errorResponseBuilder: () => new AppError(429, MESSAGES_APP.rateLimited),
  });

  await app.register(auth, {
    mode: env.AUTH_MODE,
    issuer: env.AUTH_ISSUER,
    clientId: env.AUTH_CLIENT_ID,
    clientSecret: env.AUTH_CLIENT_SECRET,
    redirectUris: env.AUTH_REDIRECT_URIS,
    idpHint: env.AUTH_IDP_HINT,
    orgHint: env.AUTH_ORG_HINT,
    postLogoutRedirectUri: env.AUTH_POST_LOGOUT_REDIRECT_URI,
  });
  await app.register(health, { checks: { db: () => opts.db.execute(sql`select 1`) } });
  // #endregion

  // Before any seller route: `shopCallerOf` reads it through `request.server`.
  app.decorate("shopAccess", {
    db: opts.db,
    singleShopId: env.SINGLE_SHOP_ID,
  });
  await app.register(shopAccessRoutes, { mediaBaseUrl: env.MEDIA_BASE_URL });

  const presigner = opts.presigner ?? presignerFromEnv(env);
  await app.register(attachmentRoutes, {
    presigner,
    maxBytes: env.UPLOAD_MAX_BYTES,
    allowedTypes: env.UPLOAD_ALLOWED_TYPES,
  });
  await app.register(mediaRoutes, { presigner });

  const authService = opts.authService ?? authServiceFromEnv(env);
  const syncStaff = syncsStaffLimits(env);

  const revalidate = createRevalidator({
    db: opts.db,
    fetch: opts.fetch ?? globalThis.fetch,
    storefront: { url: env.STOREFRONT_REVALIDATE_URL, secret: env.STOREFRONT_REVALIDATE_SECRET },
  });
  // Short: the seller is waiting on the save.
  const revalidateNow: RevalidateNow = (shopId, hook) =>
    revalidate(shopId, ["config"], { timeoutMs: 2000, hook });
  const domains = storefrontDomainsFromEnv(env, opts.fetch);
  const shopsService = createShopsService(opts.db, createShopsRepository(), {
    singleShopId: env.SINGLE_SHOP_ID,
    // Dev storefronts run on http://localhost; production may only call public https hosts.
    allowPrivateRevalidate: env.NODE_ENV !== "production",
    syncStaff,
    auth: authService,
    domains,
    revalidateNow,
    log: app.log,
  });
  await app.register(shopRoutes, { service: shopsService });
  await app.register(shopOwnerRoutes, { service: shopsService });

  await app.register(shopLocationRoutes, {
    service: createShopLocationService(opts.db, createShopsRepository()),
  });

  await app.register(planRoutes, {
    service: createPlansService(opts.db, {
      singleShopId: env.SINGLE_SHOP_ID,
      auth: syncStaff ? authService : undefined,
      log: app.log,
    }),
    platform: createPlatformPlansService(opts.db, {
      syncStaff,
      auth: authService,
      annualPrices: env.PUBLIC_ANNUAL_PRICES === "on",
    }),
  });
  await app.register(staffRoutes, {
    service: createStaffService(authService, {
      db: opts.db,
      singleShopId: env.SINGLE_SHOP_ID,
      limitStaff: syncStaff,
      log: app.log,
    }),
  });

  await app.register(platformOrgRoutes, {
    service: createPlatformOrgsService(authService, { log: app.log }),
  });
  await app.register(platformOverviewRoutes, {
    service: createPlatformOverviewService(opts.db, { auth: authService, log: app.log }),
  });

  const gateways: GatewayRegistry = {
    ...gatewaysFromEnv(env, opts.fetch),
    ...opts.gateways,
  };
  await app.register(protectionRoutes, {
    service: createProtectionService(opts.db, { gateways }),
  });
  const box = env.PAYMENT_CREDENTIALS_KEY ? createSecretBox(env.PAYMENT_CREDENTIALS_KEY) : null;
  await app.register(marketingRoutes, {
    service: createMarketingService(opts.db, {
      box,
      singleShopId: env.SINGLE_SHOP_ID,
      hostSuffix: env.PLATFORM_HOST_SUFFIX,
      revalidateNow,
      log: app.log,
    }),
  });
  const metaMarketing =
    opts.metaMarketing ??
    (env.META_APP_ID && env.META_APP_SECRET
      ? createMetaMarketing({
          appId: env.META_APP_ID,
          appSecret: env.META_APP_SECRET,
          fetch: opts.fetch,
          baseUrl: env.META_GRAPH_BASE_URL,
        })
      : null);
  await app.register(metaAdsRoutes, {
    service: createMetaAdsService(opts.db, {
      client: metaMarketing,
      box,
      env,
      singleShopId: env.SINGLE_SHOP_ID,
      log: app.log,
    }),
  });
  await app.register(consentRoutes, { service: createConsentService(opts.db) });
  await app.register(shopInfoRoutes, {
    service: createShopInfoService(opts.db, {
      singleShopId: env.SINGLE_SHOP_ID,
      revalidateNow,
      log: app.log,
    }),
  });
  const storefront = createStorefrontService(opts.db, {
    singleShopId: env.SINGLE_SHOP_ID,
    previewSecret: env.STOREFRONT_PREVIEW_SECRET,
    hostSuffix: env.PLATFORM_HOST_SUFFIX,
    mediaBaseUrl: env.MEDIA_BASE_URL,
    revalidateNow,
    log: app.log,
    payments: { gateways, box },
  });
  await app.register(storefrontRoutes, { service: storefront });
  await app.register(platformThemeRoutes, {
    service: createPlatformThemesService(opts.db, {
      previewSecret: env.STOREFRONT_PREVIEW_SECRET,
      log: app.log,
    }),
  });
  await app.register(catalogRoutes, {
    service: createCatalogService(opts.db, { singleShopId: env.SINGLE_SHOP_ID }),
  });
  await app.register(platformCategoryRoutes, {
    service: createPlatformCategoriesService(opts.db),
  });
  await app.register(stockRoutes, { service: createStockService(opts.db) });

  const payments = createPaymentService(opts.db, {
    gateways,
    box,
    platformHostSuffix: env.PLATFORM_HOST_SUFFIX,
  });
  const platform = platformPayment(env, gateways);
  await app.register(billingRoutes, {
    service: createBillingService(opts.db, { ...platform, log: app.log }),
  });
  await app.register(addonRoutes, {
    service: createAddonsService(opts.db, { ...platform, log: app.log }),
  });
  await app.register(billingWebhookRoutes, {
    db: opts.db,
    webhooks: platformWebhooks(env, gateways),
    notify: env.ADDONS_NOTIFY_EMAIL,
  });
  await app.register(paymentAccountRoutes, {
    service: createPaymentAccountService(opts.db, { gateways, box }),
    publicApiUrl: env.PUBLIC_API_URL,
  });
  const aggregator = createBiteship({ fetch: opts.fetch, baseUrl: env.BITESHIP_BASE_URL });
  await app.register(shippingAccountRoutes, {
    service: createShippingAccountService(opts.db, {
      aggregator,
      box,
      sandboxCheckout: env.SHIPPING_SANDBOX_CHECKOUT,
    }),
    publicApiUrl: env.PUBLIC_API_URL,
  });

  const booking = createBookingService(opts.db, {
    aggregator,
    box,
    sandboxCheckout: env.SHIPPING_SANDBOX_CHECKOUT,
    log: app.log,
  });
  const sellerOrders = createSellerOrdersService(opts.db, { payments, booking, log: app.log });
  await app.register(sellerOrderRoutes, { service: sellerOrders });
  await app.register(orderCourierRoutes, { booking, orders: sellerOrders });
  await app.register(customerRoutes, {
    service: createCustomersService(opts.db, { singleShopId: env.SINGLE_SHOP_ID }),
  });
  await app.register(shopExportRoutes, {
    service: createShopExportService(opts.db, { mediaBaseUrl: env.MEDIA_BASE_URL }),
  });
  await app.register(dashboardRoutes, { service: createDashboardService(opts.db) });
  await app.register(analyticsRoutes, {
    service: createAnalyticsService(opts.db, {
      singleShopId: env.SINGLE_SHOP_ID,
      metaAdsShopIds: env.META_ADS_SHOP_IDS,
    }),
  });

  const vouchers = createVouchersService(opts.db, { singleShopId: env.SINGLE_SHOP_ID });
  await app.register(voucherRoutes, { service: vouchers });

  await app.register(regionRoutes, { prefix: "/v1" });
  await app.register(storeScope, {
    prefix: "/store/v1",
    db: opts.db,
    env,
    vouchers,
    gateways,
    box,
    payments,
    shipping: createShippingQuotes(opts.db, {
      aggregator,
      flat: createFlatRateProvider(),
      box,
      sandboxCheckout: env.SHIPPING_SANDBOX_CHECKOUT,
      log: app.log,
    }),
    storefront,
    booking,
  });

  const jobs = createJobs({
    db: opts.db,
    notifier: opts.notifier ?? notifierFromEnv(env),
    fetch: opts.fetch,
    log: app.log,
    couriers: booking,
    mediaBaseUrl: env.MEDIA_BASE_URL,
    storefront: { url: env.STOREFRONT_REVALIDATE_URL, secret: env.STOREFRONT_REVALIDATE_SECRET },
    auth: syncStaff ? authService : undefined,
    box,
    hostSuffix: env.PLATFORM_HOST_SUFFIX,
    ads: opts.ads,
    indexnowKey: env.INDEXNOW_KEY,
    alertEmail: env.PLATFORM_ALERT_EMAIL,
    gateways,
    domains,
    shopAccess: {
      auth: authService,
      singleShopId: env.SINGLE_SHOP_ID,
      limitStaff: syncStaff,
    },
    metaAds: { meta: metaMarketing, env, singleShopId: env.SINGLE_SHOP_ID },
  });
  app.decorate("jobs", jobs);
  await app.register(cronRoutes, { secret: env.CRON_SECRET, jobs });

  if (env.REPORTS_SECRET) {
    await app.register(reportRoutes, {
      secret: env.REPORTS_SECRET,
      service: createReportsService(opts.db),
    });
  }

  const { closeDb } = opts;
  if (closeDb) app.addHook("onClose", async () => closeDb());

  return app;
}
