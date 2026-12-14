import type { Db } from "../../db/client.js";
import {
  type OrderRow,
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
};
