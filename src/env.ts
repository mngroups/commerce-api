import { defineEnv } from "@mono/server-kit";
import { z } from "zod";
import { isKey32 } from "./lib/secret-box.js";

/** Comma-separated list: entries trimmed, empty ones dropped. */
const list = (fallback: string[] = []) =>
  z
    .string()
    .optional()
    .transform((raw) =>
      raw === undefined
        ? fallback
        : raw
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean)
    );

const int = (fallback: number) => z.coerce.number().int().positive().default(fallback);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: int(8080),
    LOG_LEVEL: z.string().default("info"),

    DATABASE_URL: z.url(),
    DB_POOL_MAX: int(10),

    AUTH_MODE: z.enum(["credentials", "sso"]),
    AUTH_ISSUER: z.url(),
    AUTH_CLIENT_ID: z.string().min(1),
    AUTH_CLIENT_SECRET: z.string().min(1),
    AUTH_REDIRECT_URIS: list(),
    AUTH_IDP_HINT: z.string().min(1).optional(),
    // One deployment = one client: that org's slug, sent as org_hint (sso only).
    AUTH_ORG_HINT: z.string().min(1).optional(),
    AUTH_POST_LOGOUT_REDIRECT_URI: z.url().optional(),
    // monexa-auth's service API; unset → the issuer's origin.
    AUTH_ADMIN_BASE_URL: z.url().optional(),
    // `on`: send each shop's staff limit to monexa-auth, which enforces it. The client needs
    // the `members:limit` scope there first.
    AUTH_STAFF_LIMITS: z.enum(["on", "off"]).default("off"),
    // `on`: the public plan list carries yearly prices. Off until a year can be billed.
    PUBLIC_ANNUAL_PRICES: z.enum(["on", "off"]).default("off"),

    CORS_ORIGINS: list(),
    // Behind a proxy that sets X-Forwarded-For (load balancer, Vercel), so `request.ip`
    // is the real client for anonymous rate limiting.
    TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    RATE_LIMIT_MAX: int(300),
    LOGIN_RATE_LIMIT_MAX: int(10),

    S3_BUCKET: z.string().min(1),
    S3_REGION: z.string().min(1),
    S3_ENDPOINT: z.url().optional(),
    S3_FORCE_PATH_STYLE: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    UPLOAD_MAX_BYTES: int(10485760),
    UPLOAD_ALLOWED_TYPES: list(["application/pdf", "image/jpeg", "image/png"]),
    /** MN's team addresses for paid add-ons and refunds owed; comma-separated, may be empty. */
    ADDONS_NOTIFY_EMAIL: list(),

    // Bearer secret Vercel Cron sends to /internal/cron/*.
    CRON_SECRET: z.string().min(16),
    // Bearer secret Monexa Insight sends to /internal/reports/*. Unset → no report routes.
    REPORTS_SECRET: z.string().min(32).optional(),
    // Docker worker: how often it sweeps expired orders and drains the outbox.
    WORKER_INTERVAL_MS: int(5000),
    // Docker worker: how often the billing job (drafts + overdue rules) runs.
    BILLING_INTERVAL_MS: int(3_600_000),
    // Unset outside production: mail is logged instead of sent.
    SMTP_URL: z.string().min(1).optional(),
    MAIL_FROM: z.string().min(1).default("Monexa <no-reply@monexa.id>"),
    // Where operator alerts (a shop frozen) go; unset = they are only logged.
    PLATFORM_ALERT_EMAIL: z.email().optional(),

    // Jual putus: pin the Store API to this shop and disable creating more.
    SINGLE_SHOP_ID: z.uuid().optional(),
    // SaaS: `<slug><suffix>` hosts resolve to that shop, e.g. `.monexa.shop`.
    PLATFORM_HOST_SUFFIX: z.string().startsWith(".").optional(),

    // Registers each new shop's `<slug><suffix>` on the storefront's Vercel project (its id or
    // name). Token and project go together; the team id too when a team owns the project.
    VERCEL_DOMAINS_TOKEN: z.string().min(1).optional(),
    VERCEL_STOREFRONT_PROJECT: z.string().min(1).optional(),
    VERCEL_TEAM_ID: z.string().min(1).optional(),

    // Store API buyer login.
    OTP_TTL_SECONDS: int(300),
    BUYER_SESSION_DAYS: int(30),
    // WhatsApp sign-in codes. Unset → phone sign-in answers 503 (until project 2c's
    // provider); `console` logs them, for local development only.
    WHATSAPP_SENDER: z.enum(["console"]).optional(),
    // Public base for product media keys (CDN or bucket URL); unset → the bare key.
    MEDIA_BASE_URL: z.url().optional(),
    /** Signs storefront draft-preview tokens; unset turns preview off. */
    STOREFRONT_PREVIEW_SECRET: z.string().min(32).optional(),
    /** The Omza storefront's revalidate endpoint, for shops without their own. */
    STOREFRONT_REVALIDATE_URL: z.url().optional(),
    STOREFRONT_REVALIDATE_SECRET: z.string().min(32).optional(),
    /** IndexNow key (8-128 of A-Z, a-z, 0-9, -): shops serve it at /indexnow.txt. Unset → no pings. */
    INDEXNOW_KEY: z
      .string()
      .regex(/^[A-Za-z0-9-]{8,128}$/)
      .optional(),

    // The mall frontend's server credential for /store/v1/mall/*: 1–2 comma-separated
    // secrets (two while rotating), each ≥ 32 chars. Unset → no mall routes.
    MALL_CLIENT_SECRETS: z
      .string()
      .optional()
      .transform((raw) =>
        raw === undefined
          ? undefined
          : raw
              .split(",")
              .map((entry) => entry.trim())
              .filter(Boolean)
      )
      .refine(
        (secrets) =>
          secrets === undefined ||
          (secrets.length >= 1 && secrets.length <= 2 && secrets.every((s) => s.length >= 32)),
        "MALL_CLIENT_SECRETS must be 1–2 comma-separated secrets of at least 32 characters"
      ),

    // Payment gateways: AES-256 key (base64, 32 bytes) for shop gateway credentials.
    // Unset → online payment is unavailable and every shop uses manual transfer.
    PAYMENT_CREDENTIALS_KEY: z
      .string()
      .refine(isKey32, "PAYMENT_CREDENTIALS_KEY must be 32 bytes, base64")
      .optional(),
    // Public origin of this API, for the webhook URLs sellers paste into their gateway.
    PUBLIC_API_URL: z.url().optional(),
    // Which of MN's own gateway accounts takes invoices to shops (Omza billing).
    PLATFORM_PAYMENT_PROVIDER: z.enum(["xendit", "midtrans"]).default("xendit"),
    // MN's own Midtrans account (server key; `SB-` = sandbox), when the provider is midtrans.
    PLATFORM_MIDTRANS_SERVER_KEY: z.string().min(1).optional(),
    // Its Signature Secret Key (Settings → Access Keys): Midtrans signs notifications with it.
    PLATFORM_MIDTRANS_SIGNATURE_KEY: z.string().min(1).optional(),
    // Its Client Key (public, `SB-` = sandbox): the admin opens Snap in a popup with it.
    PLATFORM_MIDTRANS_CLIENT_KEY: z.string().min(1).optional(),
    // Midtrans API origin (Snap and Core API both); set to a local fake for e2e.
    MIDTRANS_BASE_URL: z.url().optional(),
    // MN's own Xendit account, for invoices to shops (Omza billing). Set both or neither.
    PLATFORM_XENDIT_SECRET_KEY: z.string().min(1).optional(),
    PLATFORM_XENDIT_CALLBACK_TOKEN: z.string().min(1).optional(),
    // Xendit API origin; set to a local fake for e2e (`pnpm dev:fake-xendit`).
    XENDIT_BASE_URL: z.url().optional(),
    // Meta app for reading ad spend (Omza ads report). Set both or neither.
    META_APP_ID: z.string().min(1).optional(),
    META_APP_SECRET: z.string().min(1).optional(),
    // Graph API origin; set to a local fake for tests.
    META_GRAPH_BASE_URL: z.url().optional(),
    // Shops that may connect Meta: comma list of shop ids, `*` for every shop. Unset = nobody.
    META_ADS_SHOP_IDS: list(),
    // Admin origin; Meta's OAuth callback sends the seller back here.
    ADMIN_BASE_URL: z.url().optional(),
    // Biteship API origin; set to a local fake for e2e (`pnpm dev:fake-biteship`).
    BITESHIP_BASE_URL: z.url().optional(),
    // Lets shops with a Biteship test key show couriers at checkout. Never in production: a
    // buyer would pay for a courier that does not come.
    SHIPPING_SANDBOX_CHECKOUT: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
  })
  .superRefine((env, ctx) => {
    if (env.PLATFORM_MIDTRANS_CLIENT_KEY && !env.PLATFORM_MIDTRANS_SERVER_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["PLATFORM_MIDTRANS_CLIENT_KEY"],
        message: "PLATFORM_MIDTRANS_CLIENT_KEY needs PLATFORM_MIDTRANS_SERVER_KEY",
      });
    } else if (
      env.PLATFORM_MIDTRANS_CLIENT_KEY &&
      env.PLATFORM_MIDTRANS_SERVER_KEY &&
      env.PLATFORM_MIDTRANS_CLIENT_KEY.startsWith("SB-") !==
        env.PLATFORM_MIDTRANS_SERVER_KEY.startsWith("SB-")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["PLATFORM_MIDTRANS_CLIENT_KEY"],
        message:
          "PLATFORM_MIDTRANS_CLIENT_KEY and PLATFORM_MIDTRANS_SERVER_KEY must both be sandbox or both production",
      });
    }
    if (Boolean(env.PLATFORM_XENDIT_SECRET_KEY) !== Boolean(env.PLATFORM_XENDIT_CALLBACK_TOKEN)) {
      ctx.addIssue({
        code: "custom",
        path: [
          env.PLATFORM_XENDIT_SECRET_KEY
            ? "PLATFORM_XENDIT_CALLBACK_TOKEN"
            : "PLATFORM_XENDIT_SECRET_KEY",
        ],
        message:
          "PLATFORM_XENDIT_SECRET_KEY and PLATFORM_XENDIT_CALLBACK_TOKEN must be set together",
      });
    }
    if (Boolean(env.VERCEL_DOMAINS_TOKEN) !== Boolean(env.VERCEL_STOREFRONT_PROJECT)) {
      ctx.addIssue({
        code: "custom",
        path: [env.VERCEL_DOMAINS_TOKEN ? "VERCEL_STOREFRONT_PROJECT" : "VERCEL_DOMAINS_TOKEN"],
        message: "VERCEL_DOMAINS_TOKEN and VERCEL_STOREFRONT_PROJECT must be set together",
      });
    }
    if (Boolean(env.META_APP_ID) !== Boolean(env.META_APP_SECRET)) {
      ctx.addIssue({
        code: "custom",
        path: [env.META_APP_ID ? "META_APP_SECRET" : "META_APP_ID"],
        message: "META_APP_ID and META_APP_SECRET must be set together",
      });
    }
    if (env.META_APP_ID && !env.ADMIN_BASE_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["ADMIN_BASE_URL"],
        message: "ADMIN_BASE_URL is required when META_APP_ID is set",
      });
    }
    if (env.META_APP_ID && !env.PUBLIC_API_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["PUBLIC_API_URL"],
        message: "PUBLIC_API_URL is required when META_APP_ID is set",
      });
    }
    if (env.NODE_ENV === "production" && !env.SMTP_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["SMTP_URL"],
        message: "SMTP_URL is required in production",
      });
    }
    if (env.NODE_ENV === "production" && env.WHATSAPP_SENDER === "console") {
      ctx.addIssue({
        code: "custom",
        path: ["WHATSAPP_SENDER"],
        message: "WHATSAPP_SENDER=console would log sign-in codes in production",
      });
    }
    if (env.NODE_ENV === "production" && env.SHIPPING_SANDBOX_CHECKOUT) {
      ctx.addIssue({
        code: "custom",
        path: ["SHIPPING_SANDBOX_CHECKOUT"],
        message: "SHIPPING_SANDBOX_CHECKOUT would sell couriers that never come in production",
      });
    }
    if (Boolean(env.S3_ACCESS_KEY_ID) !== Boolean(env.S3_SECRET_ACCESS_KEY)) {
      ctx.addIssue({
        code: "custom",
        path: [env.S3_ACCESS_KEY_ID ? "S3_SECRET_ACCESS_KEY" : "S3_ACCESS_KEY_ID"],
        message: "S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together",
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Parses `process.env` (or `source`) at boot; the error names keys, never values.
 * An empty value (`AUTH_IDP_HINT=`) counts as unset, as it does in most `.env` tooling.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const set = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ""));
  return defineEnv(envSchema, set);
}
