import { CHANNEL_TYPES, ORDER_STATUSES } from "@mono/commerce";
import { z } from "zod";

export const dashboardSchema = z.object({
  orders_today: z.number(),
  awaiting_payment: z.number(),
  /** COD orders the seller has to accept or reject. */
  awaiting_confirmation: z.number(),
  ready_to_ship: z.number(),
  /** Sales net of discounts this month in the shop's zone, in rupiah. */
  revenue_month: z.number(),
  /** Last month over the same stretch of days (1st up to the same point), for comparison. */
  revenue_prev_month: z.number(),
  /** Orders placed this month in the shop's zone, and over the same days of last month. */
  orders_month: z.number(),
  orders_prev_month: z.number(),
  /** Sales net of discounts per day in the shop's zone, the last 30 days, oldest first, zero-filled. */
  revenue_daily: z.array(z.object({ date: z.string(), amount: z.number() })),
  /** Up to 5 tracked variants of active products with 5 or fewer available, lowest first. */
  low_stock: z.array(
    z.object({
      product_id: z.string(),
      product_name: z.string(),
      sku: z.string(),
      available: z.number(),
    })
  ),
  /** The 5 newest orders. */
  recent_orders: z.array(
    z.object({
      id: z.string(),
      number: z.string(),
      status: z.enum(ORDER_STATUSES),
      total: z.number(),
      buyer_name: z.string(),
      created_at: z.string(),
    })
  ),
  revenue_by_channel: z.array(
    z.object({ channel_type: z.enum(CHANNEL_TYPES), amount: z.number() })
  ),
});

export type Dashboard = z.infer<typeof dashboardSchema>;
