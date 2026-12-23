import { z } from "zod";

export const MESSAGES_MARKETING = {
  ga4: "ID GA4 harus seperti G-XXXXXXX",
  meta: "ID Meta Pixel berupa 10–20 angka",
  tiktok: "ID TikTok Pixel tidak valid",
  google: "Kode verifikasi Google tidak valid",
  bing: "Kode verifikasi Bing tidak valid",
  testCode: "Kode uji Meta tidak valid",
  token: "Token tidak valid",
} as const;

/** Blank → null; otherwise trimmed (and upper-cased where the id is case-insensitive). */
const id = (re: RegExp, message: string, upper = false) =>
  z
    .string()
    .trim()
    .transform((v) => (upper ? v.toUpperCase() : v))
    .refine((v) => v === "" || re.test(v), { message })
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional();

/** A token to store: blank → null (clear); absent → unchanged. */
const token = z
  .string()
  .trim()
  .max(1000)
  .refine((v) => v === "" || /^[\x21-\x7e]{20,}$/.test(v), { message: MESSAGES_MARKETING.token })
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .optional();

export const marketingPatchSchema = z.object({
  ga4_id: id(/^G-[A-Z0-9]{4,15}$/, MESSAGES_MARKETING.ga4, true),
  meta_pixel_id: id(/^\d{10,20}$/, MESSAGES_MARKETING.meta),
  tiktok_pixel_id: id(/^[A-Z0-9]{15,25}$/, MESSAGES_MARKETING.tiktok, true),
  google_site_verification: id(/^[A-Za-z0-9_-]{10,100}$/, MESSAGES_MARKETING.google),
  bing_site_verification: id(/^[A-Fa-f0-9]{32}$/, MESSAGES_MARKETING.bing),
  meta_test_event_code: id(/^[A-Za-z0-9_-]{4,40}$/, MESSAGES_MARKETING.testCode),
  meta_capi_token: token,
  tiktok_events_token: token,
});

const deliverySchema = z
  .object({ last_sent_at: z.string().nullable(), last_error: z.string().nullable() })
  .nullable();

export const marketingSchema = z.object({
  ga4_id: z.string().nullable(),
  meta_pixel_id: z.string().nullable(),
  tiktok_pixel_id: z.string().nullable(),
  google_site_verification: z.string().nullable(),
  bing_site_verification: z.string().nullable(),
  meta_test_event_code: z.string().nullable(),
  /** Tokens are never returned, only whether one is stored. */
  meta_capi_token_set: z.boolean(),
  tiktok_events_token_set: z.boolean(),
  /** The last Conversions API delivery per provider; null = never tried. */
  server_events: z.object({ meta: deliverySchema, tiktok: deliverySchema }),
  /** What the shop's plan includes. */
  features: z.object({
    server_events: z.boolean(),
    seo_overrides: z.boolean(),
    catalog_feed: z.boolean(),
  }),
  /** Absolute storefront feed URLs; null without `catalog_feed`, in mode uji or without a host. */
  feed_urls: z.object({ google: z.url(), meta: z.url() }).nullable(),
});

export type MarketingPatch = z.infer<typeof marketingPatchSchema>;
export type Marketing = z.infer<typeof marketingSchema>;
