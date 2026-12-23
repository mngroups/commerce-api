import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  not,
  sql,
} from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type CheckoutRow,
  checkouts,
  type OrderLineRow,
  type OrderRow,
  type OrderStatusHistoryRow,
  orderLines,
  orderStatusHistory,
  orders,
  products,
  type SalesChannelRow,
  type ShipmentRow,
  type ShopRow,
  salesChannels,
  shipmentOrders,
  shipments,
  shops,
  type VariantRow,
  variants,
} from "../../db/schema/index.js";

type OrderInsert = typeof orders.$inferInsert;
type LineInsert = typeof orderLines.$inferInsert;
type HistoryInsert = typeof orderStatusHistory.$inferInsert;

/**
 * Queries only. Seller code passes a withShop transaction; checkout and the sweep run
 * outside RLS, so lookups that could cross shops take the shop id explicitly.
 */
export const ordersRepository = {
  async shop(tx: Db, id: string): Promise<ShopRow | null> {
    const [row] = await tx.select().from(shops).where(eq(shops.id, id));
    return row ?? null;
  },

  async shopNames(tx: Db, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await tx
      .select({ id: shops.id, name: shops.name })
      .from(shops)
      .where(inArray(shops.id, ids));
    return new Map(rows.map((r) => [r.id, r.name]));
  },

  async channel(tx: Db, id: string): Promise<SalesChannelRow | null> {
    const [row] = await tx.select().from(salesChannels).where(eq(salesChannels.id, id));
    return row ?? null;
  },

  async shopChannel(
    tx: Db,
    shopId: string,
    type: "own_store" | "mall"
  ): Promise<SalesChannelRow | null> {
    const [row] = await tx
      .select()
      .from(salesChannels)
      .where(and(eq(salesChannels.shopId, shopId), eq(salesChannels.type, type)))
      .orderBy(asc(salesChannels.createdAt))
      .limit(1);
    return row ?? null;
  },

  async insertCheckout(
    tx: Db,
    v: { buyerId: string | null; email: string; total: number }
  ): Promise<CheckoutRow> {
    const [row] = await tx.insert(checkouts).values(v).returning();
    return row as CheckoutRow;
  },

  async insertOrder(tx: Db, v: OrderInsert): Promise<OrderRow> {
    const [row] = await tx.insert(orders).values(v).returning();
    return row as OrderRow;
  },

  async insertLines(tx: Db, v: LineInsert[]): Promise<OrderLineRow[]> {
    return tx.insert(orderLines).values(v).returning();
  },

  async insertHistory(tx: Db, v: HistoryInsert) {
    await tx.insert(orderStatusHistory).values(v);
  },

  /** Moves status only from the status the caller read; null when it changed meanwhile. */
  async setStatus(tx: Db, order: OrderRow, patch: Partial<OrderInsert>): Promise<OrderRow | null> {
    const [row] = await tx
      .update(orders)
      .set(patch)
      .where(and(eq(orders.id, order.id), eq(orders.status, order.status)))
      .returning();
    return row ?? null;
  },

  /** Payment fields only; status changes go through `transitionOrder`. */
  async setPayment(
    tx: Db,
    id: string,
    v: { paymentRef?: string; paymentUrl?: string }
  ): Promise<OrderRow[]> {
    return tx.update(orders).set(v).where(eq(orders.id, id)).returning();
  },

  /** Which courier carries the order, and where to follow it. */
  async setCourier(
    tx: Db,
    id: string,
    v: Partial<
      Pick<
        OrderRow,
        "courier" | "service" | "courierCode" | "serviceCode" | "trackingNumber" | "trackingUrl"
      >
    >
  ): Promise<OrderRow> {
    const [row] = await tx.update(orders).set(v).where(eq(orders.id, id)).returning();
    return row as OrderRow;
  },

  async byExternal(tx: Db, channelId: string, externalOrderId: string): Promise<OrderRow | null> {
    const [row] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.channelId, channelId), eq(orders.externalOrderId, externalOrderId)));
    return row ?? null;
  },

  async byTokenHash(tx: Db, hash: string): Promise<OrderRow | null> {
    const [row] = await tx.select().from(orders).where(eq(orders.statusTokenHash, hash));
    return row ?? null;
  },

  /** The buyer's latest orders; only `shopId`'s when given (a storefront). */
  async byBuyer(tx: Db, buyerId: string, limit: number, shopId?: string): Promise<OrderRow[]> {
    return tx
      .select()
      .from(orders)
      .where(
        shopId
          ? and(eq(orders.buyerId, buyerId), eq(orders.shopId, shopId))
          : eq(orders.buyerId, buyerId)
      )
      .orderBy(desc(orders.createdAt))
      .limit(limit);
  },

  /** One of the buyer's orders; only `shopId`'s when given (a storefront). */
  async ofBuyer(tx: Db, buyerId: string, id: string, shopId?: string): Promise<OrderRow | null> {
    const [row] = await tx
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.id, id),
          eq(orders.buyerId, buyerId),
          ...(shopId ? [eq(orders.shopId, shopId)] : [])
        )
      );
    return row ?? null;
  },

  /** Every status change of these orders, oldest first. */
  async historyOf(tx: Db, orderIds: string[]): Promise<OrderStatusHistoryRow[]> {
    if (orderIds.length === 0) return [];
    return tx
      .select()
      .from(orderStatusHistory)
      .where(inArray(orderStatusHistory.orderId, orderIds))
      .orderBy(asc(orderStatusHistory.createdAt), asc(orderStatusHistory.id));
  },

  /** The latest shipment of each order that has one. */
  async latestShipments(tx: Db, orderIds: string[]): Promise<Map<string, ShipmentRow>> {
    if (orderIds.length === 0) return new Map();
    const rows = await tx
      .select({ orderId: shipmentOrders.orderId, shipment: shipments })
      .from(shipmentOrders)
      .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
      .where(inArray(shipmentOrders.orderId, orderIds))
      .orderBy(desc(shipments.createdAt), desc(shipments.id));
    const latest = new Map<string, ShipmentRow>();
    for (const r of rows) if (!latest.has(r.orderId)) latest.set(r.orderId, r.shipment);
    return latest;
  },

  async lock(tx: Db, id: string): Promise<OrderRow | null> {
    const [row] = await tx.select().from(orders).where(eq(orders.id, id)).for("update");
    return row ?? null;
  },

  async duePending(tx: Db, now: Date, limit: number): Promise<{ id: string; shopId: string }[]> {
    return tx
      .select({ id: orders.id, shopId: orders.shopId })
      .from(orders)
      .where(
        and(
          inArray(orders.status, ["pending_payment", "awaiting_confirmation"]),
          lt(orders.paymentExpiresAt, now)
        )
      )
      .orderBy(asc(orders.paymentExpiresAt))
      .limit(limit);
  },

  /** COD orders that lapse within `before` and whose seller has an address to be reminded at. */
  async dueCodReminders(
    tx: Db,
    now: Date,
    before: Date,
    limit: number
  ): Promise<{ id: string; shopId: string }[]> {
    return tx
      .select({ id: orders.id, shopId: orders.shopId })
      .from(orders)
      .innerJoin(shops, eq(shops.id, orders.shopId))
      .where(
        and(
          eq(orders.status, "awaiting_confirmation"),
          isNull(orders.codRemindedAt),
          gt(orders.paymentExpiresAt, now),
          lte(orders.paymentExpiresAt, before),
          isNotNull(shops.billingEmail)
        )
      )
      .orderBy(asc(orders.paymentExpiresAt))
      .limit(limit);
  },

  /** Protected orders whose ship deadline falls within `before` and whose seller has an address. */
  async dueShipReminders(
    tx: Db,
    now: Date,
    before: Date,
    limit: number
  ): Promise<{ id: string; shopId: string }[]> {
    return tx
      .select({ id: orders.id, shopId: orders.shopId })
      .from(orders)
      .innerJoin(shops, eq(shops.id, orders.shopId))
      .where(
        and(
          eq(orders.buyerProtected, true),
          inArray(orders.status, ["paid", "processing"]),
          isNull(orders.shipRemindedAt),
          gt(orders.shipDeadlineAt, now),
          lte(orders.shipDeadlineAt, before),
          isNotNull(shops.billingEmail)
        )
      )
      .orderBy(asc(orders.shipDeadlineAt))
      .limit(limit);
  },

  async markShipReminded(tx: Db, id: string, at: Date): Promise<void> {
    await tx.update(orders).set({ shipRemindedAt: at }).where(eq(orders.id, id));
  },

  /**
   * Paid orders past their ship deadline that no sweep has settled yet. An order whose courier
   * already moved (past `pending`) is left to the courier's own update, so it never crowds the batch.
   */
  async dueShipDeadlines(
    tx: Db,
    now: Date,
    limit: number
  ): Promise<{ id: string; shopId: string; buyerProtected: boolean }[]> {
    return (
      tx
        .select({ id: orders.id, shopId: orders.shopId, buyerProtected: orders.buyerProtected })
        .from(orders)
        .where(
          and(
            inArray(orders.status, ["paid", "processing"]),
            isNull(orders.deadlineMissedAt),
            lt(orders.shipDeadlineAt, now),
            not(
              exists(
                tx
                  .select({ one: sql`1` })
                  .from(shipmentOrders)
                  .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
                  .where(
                    and(
                      eq(shipmentOrders.orderId, orders.id),
                      eq(shipments.providerKind, "aggregator"),
                      inArray(shipments.status, [
                        "picked_up",
                        "in_transit",
                        "delivered",
                        "returning",
                      ])
                    )
                  )
              )
            )
          )
        )
        // Orders the sweep just failed on go last, so they cannot fill every batch for good.
        .orderBy(sql`${orders.sweepFailedAt} asc nulls first`, asc(orders.shipDeadlineAt))
        .limit(limit)
    );
  },

  async markSweepFailed(tx: Db, id: string, at: Date): Promise<void> {
    await tx.update(orders).set({ sweepFailedAt: at }).where(eq(orders.id, id));
  },

  async markDeadlineMissed(
    tx: Db,
    id: string,
    at: Date,
    miss: "missed" | "quota" = "missed"
  ): Promise<void> {
    await tx
      .update(orders)
      .set({ deadlineMissedAt: at, deadlineMiss: miss })
      .where(eq(orders.id, id));
  },

  async extendShipDeadline(tx: Db, order: OrderRow, ms: number, at: Date): Promise<void> {
    await tx
      .update(orders)
      .set({
        shipDeadlineExtendedAt: at,
        shipDeadlineAt: new Date((order.shipDeadlineAt ?? at).getTime() + ms),
      })
      .where(eq(orders.id, order.id));
  },

  async markCodReminded(tx: Db, id: string, at: Date): Promise<void> {
    await tx.update(orders).set({ codRemindedAt: at }).where(eq(orders.id, id));
  },

  async linesOf(tx: Db, orderIds: string[]): Promise<OrderLineRow[]> {
    if (orderIds.length === 0) return [];
    return tx
      .select()
      .from(orderLines)
      .where(inArray(orderLines.orderId, orderIds))
      .orderBy(asc(orderLines.id));
  },

  /** False for a variant sold without stock counting. */
  async tracked(tx: Db, variantId: string): Promise<boolean> {
    const [row] = await tx
      .select({ track: variants.trackStock })
      .from(variants)
      .where(eq(variants.id, variantId));
    return row?.track ?? false;
  },

  async shopVariants(
    tx: Db,
    shopId: string,
    ids: string[]
  ): Promise<(VariantRow & { productName: string })[]> {
    if (ids.length === 0) return [];
    const rows = await tx
      .select({ variant: variants, productName: products.name })
      .from(variants)
      .innerJoin(products, eq(products.id, variants.productId))
      .where(and(eq(variants.shopId, shopId), inArray(variants.id, ids)));
    return rows.map((r) => ({ ...r.variant, productName: r.productName }));
  },
};
