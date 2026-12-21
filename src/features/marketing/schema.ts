import { z } from "zod";

export const MESSAGES_MARKETING = {
  ga4: "ID GA4 harus seperti G-XXXXXXX",
  meta: "ID Meta Pixel berupa 10–20 angka",
  tiktok: "ID TikTok Pixel tidak valid",
  google: "Kode verifikasi Google tidak valid",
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

export const marketingPatchSchema = z.object({
  ga4_id: id(/^G-[A-Z0-9]{4,15}$/, MESSAGES_MARKETING.ga4, true),
  meta_pixel_id: id(/^\d{10,20}$/, MESSAGES_MARKETING.meta),
  tiktok_pixel_id: id(/^[A-Z0-9]{15,25}$/, MESSAGES_MARKETING.tiktok, true),
  google_site_verification: id(/^[A-Za-z0-9_-]{10,100}$/, MESSAGES_MARKETING.google),
});

export const marketingSchema = z.object({
  ga4_id: z.string().nullable(),
  meta_pixel_id: z.string().nullable(),
  tiktok_pixel_id: z.string().nullable(),
  google_site_verification: z.string().nullable(),
});

export type MarketingPatch = z.infer<typeof marketingPatchSchema>;
export type Marketing = z.infer<typeof marketingSchema>;
