import { and, desc, eq, isNull, notInArray, or } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import {
  type OrderRow,
  orders,
  type ShipmentProviderKind,
  type ShipmentRow,
  shipmentOrders,
  shipments,
} from "../../db/schema/index.js";

/** Queries only. Both tables are shop-owned: call inside withShop. */
export const shipmentsRepository = {
  /** One shipment for one order, created by the order's own shop and already with the courier. */
  async createForOrder(
    tx: Db,
    p: {
      order: Pick<OrderRow, "id" | "shopId">;
      providerKind: ShipmentProviderKind;
      provider: string;
      service: string;
      trackingNumber: string | null;
      cost: number;
    }
  ): Promise<ShipmentRow> {
    const [row] = await tx
      .insert(shipments)
      .values({
        operatorShopId: p.order.shopId,
        providerKind: p.providerKind,
        provider: p.provider,
        service: p.service,
        trackingNumber: p.trackingNumber,
        status: "picked_up",
        cost: p.cost,
      })
      .returning();
    const shipment = row as ShipmentRow;
    await tx
      .insert(shipmentOrders)
      .values({ shipmentId: shipment.id, orderId: p.order.id, shopId: p.order.shopId });
    return shipment;
  },

  /** The parcel an order rides in now: anything but `failed` or `returned`. */
  async liveForOrder(tx: Db, orderId: string): Promise<ShipmentRow | null> {
    const [row] = await tx
      .select({ shipment: shipments })
      .from(shipments)
      .innerJoin(shipmentOrders, eq(shipmentOrders.shipmentId, shipments.id))
      .where(
        and(
          eq(shipmentOrders.orderId, orderId),
          notInArray(shipments.status, ["failed", "returned"])
        )
      )
      .orderBy(desc(shipments.createdAt))
      .limit(1);
    return row?.shipment ?? null;
  },

  async latestForOrder(tx: Db, orderId: string): Promise<ShipmentRow | null> {
    const [row] = await tx
      .select({ shipment: shipments })
      .from(shipments)
      .innerJoin(shipmentOrders, eq(shipmentOrders.shipmentId, shipments.id))
      .where(eq(shipmentOrders.orderId, orderId))
      .orderBy(desc(shipments.createdAt), desc(shipments.id))
      .limit(1);
    return row?.shipment ?? null;
  },

  /**
   * A courier about to be asked for; its id is the reference the aggregator gets. `provider` and
   * `service` hold the aggregator's codes, so the same booking can be repeated later.
   */
  async insertBooking(
    tx: Db,
    p: {
      order: OrderRow;
      accountId: string;
      courierCode: string;
      serviceCode: string;
      cost: number;
      codAmount: number;
    }
  ): Promise<ShipmentRow> {
    const [row] = await tx
      .insert(shipments)
      .values({
        operatorShopId: p.order.shopId,
        providerKind: "aggregator",
        provider: p.courierCode,
        service: p.serviceCode,
        status: "booking",
        cost: p.cost,
        codAmount: p.codAmount,
        shippingAccountId: p.accountId,
      })
      .returning();
    const shipment = row as ShipmentRow;
    await tx
      .insert(shipmentOrders)
      .values({ shipmentId: shipment.id, orderId: p.order.id, shopId: p.order.shopId });
    return shipment;
  },

  /** The account's shipment an aggregator order belongs to: by its id there, or by ours. */
  async ofAccount(
    tx: Db,
    accountId: string,
    ref: { id: string; referenceId: string | null }
  ): Promise<ShipmentRow | null> {
    const ours = z.uuid().safeParse(ref.referenceId);
    const [row] = await tx
      .select()
      .from(shipments)
      .where(
        and(
          eq(shipments.shippingAccountId, accountId),
          or(
            eq(shipments.externalId, ref.id),
            ours.success
              ? and(eq(shipments.id, ours.data), isNull(shipments.externalId))
              : undefined
          )
        )
      );
    return row ?? null;
  },

  /** Locks the order, then the shipment: the order every path takes them in. */
  async lockById(tx: Db, id: string): Promise<{ shipment: ShipmentRow; order: OrderRow } | null> {
    const [link] = await tx
      .select({ orderId: shipmentOrders.orderId })
      .from(shipmentOrders)
      .where(eq(shipmentOrders.shipmentId, id))
      .limit(1);
    if (!link) return null;
    const [order] = await tx.select().from(orders).where(eq(orders.id, link.orderId)).for("update");
    const [shipment] = await tx.select().from(shipments).where(eq(shipments.id, id)).for("update");
    return order && shipment ? { shipment, order } : null;
  },

  async update(
    tx: Db,
    id: string,
    patch: Partial<typeof shipments.$inferInsert>
  ): Promise<ShipmentRow> {
    const [row] = await tx.update(shipments).set(patch).where(eq(shipments.id, id)).returning();
    return row as ShipmentRow;
  },
};
