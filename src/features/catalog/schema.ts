import { faqItemSchema, PRODUCT_FAQ_MAX } from "@mono/commerce";
import { z } from "zod";

const money = z.number().int().min(0).max(1_000_000_000);
const options = z.record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(60));

export const variantInputSchema = z.object({
  id: z.uuid().optional(),
  sku: z.string().trim().min(1).max(64),
  options: options.default({}),
  price: money,
  compare_at_price: money.nullable().optional(),
  weight_grams: z.number().int().min(0).max(1_000_000),
  track_stock: z.boolean().default(true),
  /** New variants only: written as a `receive` movement. */
  initial_stock: z.number().int().min(0).max(1_000_000).default(0),
});

/** Blank → null (derived from the name and description again). */
const seoText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v))
    .nullable();

/** Needs `ai_visibility`: without it a write is ignored and the stored FAQ kept. */
const faqList = z.array(faqItemSchema).max(PRODUCT_FAQ_MAX);

export const productCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).default(""),
  category_id: z.uuid().nullable().optional(),
  /** The mall category; null (or absent) keeps the product off the mall. */
  platform_category_id: z.uuid().nullable().optional(),
  status: z.enum(["draft", "active"]).default("draft"),
  /** Needs `seo_overrides` when not null. */
  seo_title: seoText(70).optional(),
  seo_description: seoText(160).optional(),
  faq: faqList.optional(),
  variants: z.array(variantInputSchema).min(1).max(100),
});

export const productPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(10_000),
    category_id: z.uuid().nullable(),
    platform_category_id: z.uuid().nullable(),
    status: z.enum(["draft", "active"]),
    seo_title: seoText(70),
    seo_description: seoText(160),
    faq: faqList,
  })
  .partial();

export const variantsPutSchema = z.object({
  variants: z.array(variantInputSchema).min(1).max(100),
});

export const mediaAddSchema = z.object({
  /** A key from `POST /v1/attachments/presign`. */
  s3_key: z.string().regex(/^uploads\/[0-9a-f-]{36}\/[^/]+$/, "Berkas tidak valid"),
  alt: z.string().trim().max(200).default(""),
});
export const mediaOrderSchema = z.object({ ids: z.array(z.uuid()).min(1).max(50) });

export const productQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["draft", "active", "archived"]).optional(),
  category_id: z.uuid().optional(),
});

export const idParamSchema = z.object({ id: z.uuid() });
export const mediaParamSchema = z.object({ id: z.uuid(), mediaId: z.uuid() });

export const variantSchema = z.object({
  id: z.string(),
  sku: z.string(),
  options: z.record(z.string(), z.string()),
  price: z.number(),
  compare_at_price: z.number().nullable(),
  weight_grams: z.number(),
  track_stock: z.boolean(),
  on_hand: z.number(),
  reserved: z.number(),
});

export const productDetailSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  category_id: z.string().nullable(),
  platform_category_id: z.string().nullable(),
  status: z.enum(["draft", "active", "archived"]),
  seo_title: z.string().nullable(),
  seo_description: z.string().nullable(),
  /** What is stored, whatever the plan. */
  faq: z.array(faqItemSchema),
  variants: z.array(variantSchema),
  media: z.array(
    z.object({ id: z.string(), s3_key: z.string(), alt: z.string(), position: z.number() })
  ),
  created_at: z.string(),
  updated_at: z.string(),
});

export const productListItemSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  status: z.enum(["draft", "active", "archived"]),
  category_id: z.string().nullable(),
  platform_category_id: z.string().nullable(),
  variant_count: z.number(),
  price_min: z.number(),
  price_max: z.number(),
  stock_total: z.number(),
  /** S3 key of the first photo (lowest position), or null without photos. */
  cover_s3_key: z.string().nullable(),
  updated_at: z.string(),
});
export const productListSchema = z.object({
  items: z.array(productListItemSchema),
  total: z.number(),
});

export const categoryInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  position: z.number().int().min(0).max(10_000).optional(),
});
export const categorySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  position: z.number(),
});
export const categoryListSchema = z.object({ items: z.array(categorySchema) });

/** One row of a bulk import (project 2's CSV parsers produce these). */
export const importItemSchema = z.object({
  sku: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).optional(),
  price: money,
  weight_grams: z.number().int().min(0).optional(),
  stock: z.number().int().min(0).optional(),
  options: options.optional(),
  external_item_id: z.string().trim().min(1).max(120).optional(),
});

export type VariantInput = z.infer<typeof variantInputSchema>;
export type ProductCreate = z.infer<typeof productCreateSchema>;
export type ProductPatch = z.infer<typeof productPatchSchema>;
export type ProductQuery = z.infer<typeof productQuerySchema>;
export type ProductDetail = z.infer<typeof productDetailSchema>;
export type ProductListItem = z.infer<typeof productListItemSchema>;
export type CategoryInput = z.infer<typeof categoryInputSchema>;
export type Category = z.infer<typeof categorySchema>;
export type ImportItem = z.input<typeof importItemSchema>;
export type ImportSource = "csv_shopee" | "csv_shopify" | "csv_woocommerce" | "manual";
