import { z } from "zod";
import {
  INVOICE_KINDS,
  INVOICE_LINE_KINDS,
  INVOICE_STATUSES,
  SETUP_STATES,
} from "../../db/schema/index.js";

export const invoiceLineViewSchema = z.object({
  id: z.string(),
  kind: z.enum(INVOICE_LINE_KINDS),
  description: z.string(),
  quantity: z.number(),
  amount: z.number(),
  created_by: z.string(),
});

/** Opens Midtrans Snap in a popup instead of `payment_url`; null keeps the hosted page. */
export const snapPopupSchema = z
  .object({
    provider: z.literal("midtrans"),
    token: z.string(),
    client_key: z.string(),
    /** Load the sandbox Snap.js, not the production one. */
    sandbox: z.boolean(),
  })
  .nullable();

export const invoiceViewSchema = z.object({
  id: z.string(),
  shop_id: z.string(),
  shop_name: z.string(),
  period: z.string(),
  kind: z.enum(INVOICE_KINDS),
  /** The add-on purchase an `addon` invoice pays for; null on the others. */
  addon_purchase_id: z.string().nullable(),
  number: z.string(),
  status: z.enum(INVOICE_STATUSES),
  total: z.number(),
  due_at: z.string().nullable(),
  issued_at: z.string().nullable(),
  paid_at: z.string().nullable(),
  payment_url: z.string().nullable(),
  popup: snapPopupSchema,
  lines: z.array(invoiceLineViewSchema),
});
export const invoiceListSchema = z.object({
  items: z.array(invoiceViewSchema),
  total: z.number(),
});

const page = {
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
};
export const sellerInvoiceQuerySchema = z.object(page);
export const platformInvoiceQuerySchema = z.object({
  ...page,
  status: z.enum(INVOICE_STATUSES).optional(),
  kind: z.enum(INVOICE_KINDS).optional(),
  period: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
});
export const invoiceIdParamsSchema = z.object({ id: z.uuid() });
export const invoiceLineParamsSchema = z.object({ id: z.uuid(), lineId: z.uuid() });
export const adjustmentBodySchema = z.object({
  description: z.string().trim().min(1).max(200),
  amount: z
    .number()
    .int()
    .refine((n) => n !== 0, "Jumlah tidak boleh nol"),
});
/** `POST /v1/platform/shops/:id/setup-invoice`; the agreed setup price is always on it. */
export const setupInvoiceBodySchema = z.strictObject({
  /** Two invoices of half each; not for Mulai. */
  split: z.boolean().default(false),
  extras: z
    .array(
      z.strictObject({
        description: z.string().trim().min(1).max(160),
        amount: z.number().int().min(1000).max(1_000_000_000),
      })
    )
    .max(10)
    .default([]),
});
/** The drafts just made, in order; none when setup is free and there are no extras. */
export const setupInvoiceResultSchema = z.object({
  items: z.array(invoiceViewSchema),
  setup_state: z.enum(SETUP_STATES),
});
export type SetupInvoiceBody = z.infer<typeof setupInvoiceBodySchema>;
export type SetupInvoiceResult = z.infer<typeof setupInvoiceResultSchema>;

export const runDraftsBodySchema = z.object({ now: z.iso.datetime().optional() }).default({});
export const buildResultSchema = z.object({
  created: z.number(),
  updated: z.number(),
  skipped: z.number(),
});

export type InvoiceView = z.infer<typeof invoiceViewSchema>;
export type PlatformInvoiceQuery = z.infer<typeof platformInvoiceQuerySchema>;
export type AdjustmentBody = z.infer<typeof adjustmentBodySchema>;

export const attentionSchema = z.object({
  trials_ended: z.array(
    z.object({
      shop_id: z.string(),
      shop_name: z.string(),
      plan_code: z.string(),
      trial_ended_at: z.string(),
    })
  ),
  overdue: z.array(
    z.object({
      invoice_id: z.string(),
      kind: z.enum(INVOICE_KINDS),
      number: z.string(),
      shop_id: z.string(),
      shop_name: z.string(),
      total: z.number().int(),
      due_at: z.string(),
      days_overdue: z.number().int(),
    })
  ),
});
export type Attention = z.infer<typeof attentionSchema>;
