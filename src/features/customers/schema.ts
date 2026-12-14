import { ORDER_STATUSES } from "@mono/commerce";
import { z } from "zod";

export const customerListQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
});

export const customerSchema = z.object({
  buyer_id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  order_count: z.number(),
  total_spent: z.number(),
  last_order_at: z.string(),
  marketing_consent: z.boolean(),
});
export const customerListSchema = z.object({ items: z.array(customerSchema), total: z.number() });

export const customerDetailSchema = customerSchema.extend({
  first_order_at: z.string(),
  note: z.string(),
  orders: z.array(
    z.object({
      id: z.string(),
      number: z.string(),
      status: z.enum(ORDER_STATUSES),
      total: z.number(),
      created_at: z.string(),
    })
  ),
});

export const customerParamsSchema = z.object({ buyerId: z.uuid() });
export const customerPatchSchema = z.object({ note: z.string().max(2000) });

export type CustomerListQuery = z.infer<typeof customerListQuerySchema>;
export type Customer = z.infer<typeof customerSchema>;
export type CustomerDetail = z.infer<typeof customerDetailSchema>;
