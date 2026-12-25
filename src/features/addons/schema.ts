import { z } from "zod";
import {
  ADDON_COLORS,
  ADDON_FORM_FIELDS,
  ADDON_ICONS,
  ADDON_PURCHASE_STATUSES,
  type AddonFormField,
  INVOICE_STATUSES,
} from "../../db/schema/index.js";
import { normalizePhone } from "../../lib/phone.js";
import { snapPopupSchema } from "../billing/schema.js";

export const MESSAGES_ADDONS = {
  notFound: "Add-on tidak ditemukan",
  purchaseNotFound: "Pembelian tidak ditemukan",
  notBuyable: "Toko ini tidak bisa membeli add-on",
  suspended: "Toko sedang ditangguhkan. Hubungi MN untuk mengaktifkan kembali.",
  inactive: "Add-on ini sedang tidak dijual",
  linkFailed: "Link pembayaran belum bisa dibuat. Coba lagi sebentar lagi.",
  cannotCancel: "Pembelian ini tidak bisa dibatalkan",
  notAwaitingPayment: "Pembelian ini tidak menunggu pembayaran",
  badTransition: "Status pembelian tidak bisa diubah ke sana",
  foreignProduct: "Produk tidak ditemukan di toko ini",
  reasonRequired: "Alasan pembatalan wajib diisi",
  duplicateCode: "Kode add-on sudah dipakai",
  badWhatsapp: "Nomor WhatsApp tidak valid",
} as const;

/** The cancel reasons the system writes itself. */
export const CANCEL_REASONS = {
  seller: "Dibatalkan penjual",
  linkFailed: "Link pembayaran gagal dibuat",
  expired: "Tidak dibayar dalam 14 hari",
} as const;

/** Same rule as catalog media keys: a presigned upload of this app. */
const S3_KEY = /^uploads\/[0-9a-f-]{36}\/[^/]+$/;

const answerFields = {
  contact_whatsapp: z
    .string()
    .trim()
    .transform((v, ctx) => {
      const phone = normalizePhone(v);
      if (!phone) ctx.addIssue({ code: "custom", message: MESSAGES_ADDONS.badWhatsapp });
      return phone ?? v;
    }),
  daily_budget: z.number().int().positive("Budget harian harus lebih dari nol"),
  product_ids: z.array(z.uuid()).min(1, "Pilih minimal satu produk").max(12),
  attachments: z.array(z.string().regex(S3_KEY, "Berkas tidak valid")).max(10).default([]),
  material_link: z
    .url({ protocol: /^https$/, message: "Link materi harus https" })
    .max(500)
    .nullable()
    .default(null),
  notes: z.string().trim().max(1000).nullable().default(null),
} satisfies Record<AddonFormField, z.ZodType>;

/** The answers an add-on asks for: only its own fields, extra keys dropped. */
export function addonAnswersSchema(fields: readonly string[]) {
  const shape: Partial<Record<AddonFormField, z.ZodType>> = {};
  for (const f of fields) {
    if ((ADDON_FORM_FIELDS as readonly string[]).includes(f)) {
      shape[f as AddonFormField] = answerFields[f as AddonFormField];
    }
  }
  return z.object(shape);
}
export type AddonAnswers = Partial<{
  contact_whatsapp: string;
  daily_budget: number;
  product_ids: string[];
  attachments: string[];
  material_link: string | null;
  notes: string | null;
}>;

export const addonViewSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  summary: z.string(),
  description: z.string(),
  price: z.number(),
  form_fields: z.array(z.enum(ADDON_FORM_FIELDS)),
  active: z.boolean(),
  position: z.number(),
  tagline: z.string(),
  highlights: z.array(z.string()),
  icon: z.enum(ADDON_ICONS),
  color: z.enum(ADDON_COLORS),
});
export type AddonView = z.infer<typeof addonViewSchema>;

export const catalogSchema = z.object({
  items: z.array(addonViewSchema),
  buyable: z.boolean(),
  blocked_reason: z.string().nullable(),
});
export type Catalog = z.infer<typeof catalogSchema>;

export const purchaseViewSchema = z.object({
  id: z.string(),
  addon_code: z.string(),
  addon_name: z.string(),
  price: z.number(),
  status: z.enum(ADDON_PURCHASE_STATUSES),
  answers: z.record(z.string(), z.unknown()),
  operator_note: z.string().nullable(),
  operator_note_at: z.string().nullable(),
  cancel_reason: z.string().nullable(),
  invoice: z.object({
    id: z.string(),
    number: z.string(),
    status: z.enum(INVOICE_STATUSES),
    total: z.number(),
    due_at: z.string().nullable(),
    payment_url: z.string().nullable(),
    popup: snapPopupSchema,
  }),
  created_at: z.string(),
  paid_at: z.string().nullable(),
  started_at: z.string().nullable(),
  done_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
});
export type PurchaseView = z.infer<typeof purchaseViewSchema>;

export const purchaseListSchema = z.object({
  items: z.array(purchaseViewSchema),
  total: z.number(),
});

export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
});
export const codeParamsSchema = z.object({ code: z.string().min(1).max(60) });
export const idParamsSchema = z.object({ id: z.uuid() });
export const buyBodySchema = z.object({ answers: z.record(z.string(), z.unknown()) });

/** Every editable field, without defaults: a PATCH must never reset what it omits. */
const addonFieldsSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[a-z0-9-]+$/, "Kode hanya huruf kecil, angka dan tanda hubung"),
  name: z.string().trim().min(1).max(80),
  summary: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(5000),
  price: z.number().int().positive("Harga harus lebih dari nol"),
  form_fields: z
    .array(z.enum(ADDON_FORM_FIELDS))
    .refine((a) => new Set(a).size === a.length, "Kolom tidak boleh ganda"),
  active: z.boolean(),
  position: z.number().int().min(0).max(1000),
  tagline: z.string().trim().max(80),
  highlights: z.array(z.string().trim().min(1).max(80)).max(5),
  icon: z.enum(ADDON_ICONS),
  color: z.enum(ADDON_COLORS),
});
export const addonBodySchema = addonFieldsSchema.extend({
  tagline: addonFieldsSchema.shape.tagline.default(""),
  highlights: addonFieldsSchema.shape.highlights.default([]),
  icon: addonFieldsSchema.shape.icon.default("sparkles"),
  color: addonFieldsSchema.shape.color.default("teal"),
});
export const addonPatchSchema = addonFieldsSchema.partial();
export type AddonBody = z.infer<typeof addonBodySchema>;
export type AddonPatch = z.infer<typeof addonPatchSchema>;
export const addonListSchema = z.object({ items: z.array(addonViewSchema) });

export const operatorPurchaseViewSchema = purchaseViewSchema.extend({
  shop_id: z.string(),
  shop_name: z.string(),
  shop_billing_email: z.string().nullable(),
  products: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type OperatorPurchaseView = z.infer<typeof operatorPurchaseViewSchema>;
export const operatorPurchaseListSchema = z.object({
  items: z.array(purchaseViewSchema.extend({ shop_id: z.string(), shop_name: z.string() })),
  total: z.number(),
});
export const operatorQuerySchema = pageQuerySchema.extend({
  status: z
    .string()
    .default("queued,in_progress")
    .transform((v) => v.split(",").filter(Boolean))
    .pipe(z.array(z.enum(ADDON_PURCHASE_STATUSES)).min(1)),
});
export const cancelBodySchema = z.object({
  reason: z.string().trim().min(1, MESSAGES_ADDONS.reasonRequired).max(200),
});
export const noteBodySchema = z.object({
  note: z.string().trim().max(2000).nullable(),
});
