import {
  CHANNEL_TYPES,
  LEDGER_TYPES,
  ORDER_STATUSES,
  PAYMENT_CHANNELS,
  REFUND_STATUSES,
} from "@mono/commerce";
import { z } from "zod";
import { STATUS_SOURCES } from "../../db/schema/index.js";
import { orderCourierSchema } from "../shipping/schema.js";

export const orderListQuerySchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  channel_id: z.uuid().optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
});

const channelRef = z.object({ id: z.string(), type: z.enum(CHANNEL_TYPES), name: z.string() });

export const orderListItemSchema = z.object({
  id: z.string(),
  number: z.string(),
  status: z.enum(ORDER_STATUSES),
  channel: channelRef,
  buyer_name: z.string(),
  total: z.number(),
  payment_method: z.string(),
  created_at: z.string(),
});
export const orderListSchema = z.object({ items: z.array(orderListItemSchema), total: z.number() });

export const orderDetailSchema = orderListItemSchema.extend({
  external_order_id: z.string().nullable(),
  /** COD orders only: this buyer's number in this shop, before deciding to accept. */
  buyer_history: z.object({ completed: z.number(), refused: z.number() }).nullable(),
  buyer: z.object({
    email: z.string().nullable(),
    name: z.string().nullable(),
    phone: z.string().nullable(),
  }),
  address: z.record(z.string(), z.string()),
  subtotal: z.number(),
  discount_amount: z.number(),
  voucher_code: z.string().nullable(),
  shipping_cost: z.number(),
  tax_amount: z.number(),
  payment: z.object({
    method: z.string(),
    expires_at: z.string().nullable(),
    paid_at: z.string().nullable(),
    channel: z.enum(PAYMENT_CHANNELS).nullable(),
  }),
  shipment: z.object({
    courier: z.string(),
    service: z.string(),
    tracking_number: z.string().nullable(),
  }),
  courier: orderCourierSchema.nullable(),
  /** A courier can be booked for this order right now. */
  can_book: z.boolean(),
  /** The seller may mark the order shipped by hand: not in the trial, never for COD. */
  can_ship_manually: z.boolean(),
  ship_deadline_at: z.string().nullable(),
  buyer_protected: z.boolean(),
  refund: z
    .object({
      status: z.enum(REFUND_STATUSES),
      amount: z.number(),
      failure: z.string().nullable(),
      updated_at: z.string(),
    })
    .nullable(),
  lines: z.array(
    z.object({
      variant_id: z.string(),
      product_name: z.string(),
      variant_label: z.string(),
      sku: z.string(),
      unit_price: z.number(),
      qty: z.number(),
      line_total: z.number(),
    })
  ),
  history: z.array(
    z.object({
      from_status: z.enum(ORDER_STATUSES).nullable(),
      to_status: z.enum(ORDER_STATUSES),
      source: z.enum(STATUS_SOURCES),
      actor: z.string(),
      note: z.string(),
      created_at: z.string(),
    })
  ),
  ledger: z.array(
    z.object({ type: z.enum(LEDGER_TYPES), amount: z.number(), occurred_at: z.string() })
  ),
});

export const orderIdParamsSchema = z.object({ id: z.uuid() });
export const shipBodySchema = z.object({
  courier: z.string().trim().min(1).max(60).optional(),
  tracking_number: z.string().trim().min(1).max(64),
});
export const cancelBodySchema = z.object({
  reason: z.string().trim().min(1).max(500),
  /** The seller already returned the money: posts a `refund` ledger entry. */
  refunded: z.boolean().default(false),
});
export const statusTokenSchema = z.object({ status_token: z.string() });

export type OrderListQuery = z.infer<typeof orderListQuerySchema>;
export type OrderListItem = z.infer<typeof orderListItemSchema>;
export type OrderDetail = z.infer<typeof orderDetailSchema>;
export type ShipBody = z.infer<typeof shipBodySchema>;
export type CancelBody = z.infer<typeof cancelBodySchema>;
