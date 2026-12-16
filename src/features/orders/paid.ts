import type { OrderStatus } from "@mono/commerce";
import type { OrderRow } from "../../db/schema/index.js";

const GOODS_OUT: OrderStatus[] = ["paid", "processing", "shipped", "completed", "returning"];

/** The goods left the stock and are not back yet. */
export const stockHasLeft = (status: OrderStatus): boolean => GOODS_OUT.includes(status);

/**
 * The shop holds the buyer's money. A returned order still counts: its income stands until the
 * seller refunds it.
 */
export const moneyReceived = (o: Pick<OrderRow, "status" | "paymentMethod">): boolean =>
  stockHasLeft(o.status) || o.status === "returned";
