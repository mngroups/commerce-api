import type { OrderStatus } from "@mono/commerce";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  ledgerEntries,
  type OrderRow,
  type ShipmentRow,
  type ShipmentStatus,
} from "../../db/schema/index.js";
import type { CourierOrder } from "../../ports/courier.js";
import { recordIncome } from "../orders/confirm.js";
import { postLedger } from "../orders/ledger.js";
import { ordersRepository } from "../orders/repository.js";
import { transitionOrder } from "../orders/service.js";
import { canTransition, channelKind } from "../orders/state-machine.js";
import { queueServerEvents } from "../server-events/service.js";
import { shipmentsRepository as repo } from "../shipments/repository.js";
import { COURIERS } from "./accounts.js";

/** Biteship's word for a parcel → ours. A word not listed changes no status. */
const STATUS = new Map<string, ShipmentStatus>([
  ["confirmed", "pending"],
  ["scheduled", "pending"],
  ["allocated", "pending"],
  ["picking_up", "pending"],
  ["picked", "picked_up"],
  ["in_transit", "in_transit"],
  ["dropping_off", "in_transit"],
  ["on_hold", "in_transit"],
  ["delivered", "delivered"],
  ["return_in_transit", "returning"],
  ["returned", "returned"],
  ["cancelled", "failed"],
  ["rejected", "failed"],
  ["courier_not_found", "failed"],
  ["disposed", "failed"],
]);

/** A parcel only moves to a higher rank. `delivered`, `failed` and `returned` are final. */
const RANK: Record<ShipmentStatus, number> = {
  booking: 0,
  pending: 1,
  picked_up: 2,
  in_transit: 3,
  returning: 4,
  delivered: 5,
  returned: 5,
  failed: 5,
};
const FINAL: ShipmentStatus[] = ["delivered", "returned", "failed"];

/** The courier has the parcel, so it costs money even if it never arrives. */
const COLLECTED: ShipmentStatus[] = [
  "picked_up",
  "in_transit",
  "returning",
  "delivered",
  "returned",
];

/** How far the parcel takes its order; every step on the way is written to the history. */
const ORDER_STEPS: Partial<Record<ShipmentStatus, OrderStatus[]>> = {
  pending: ["processing"],
  picked_up: ["processing", "shipped"],
  in_transit: ["processing", "shipped"],
  delivered: ["processing", "shipped", "completed"],
  returning: ["processing", "shipped", "returning"],
  returned: ["processing", "shipped", "returning"],
};

/** Posts what the courier charged beyond what was posted before (a reweigh, a return fee). */
async function postCost(tx: Db, order: OrderRow, shipmentId: string, price: number) {
  const [row] = await tx
    .select({ sum: sql<string>`coalesce(sum(${ledgerEntries.amount}), 0)` })
    .from(ledgerEntries)
    .where(
      and(
        eq(ledgerEntries.orderId, order.id),
        eq(ledgerEntries.type, "courier_cost"),
        eq(ledgerEntries.externalRef, shipmentId)
      )
    );
  const amount = -price - Number(row?.sum ?? 0);
  if (amount === 0) return;
  await postLedger(tx, [
    {
      shopId: order.shopId,
      orderId: order.id,
      channelId: order.channelId,
      type: "courier_cost",
      amount,
      externalRef: shipmentId,
    },
  ]);
}

/** The buyer sees the courier that really comes, which may not be the one they picked. */
const courierOf = (order: OrderRow, s: ShipmentRow) =>
  order.courierCode === s.provider && order.serviceCode === s.service
    ? {}
    : {
        courierCode: s.provider,
        serviceCode: s.service,
        courier: COURIERS.find((c) => c.code === s.provider)?.name ?? s.provider.toUpperCase(),
        service: s.service.toUpperCase(),
      };

/**
 * Writes the aggregator's answer about one parcel to the shipment, its order and the ledger.
 * Locks the order, then the shipment. Forward only: answers may come late, twice or out of
 * order, and an odd one never throws.
 */
export async function applyCourierOrder(
  tx: Db,
  p: {
    shipmentId: string;
    answer: CourierOrder;
    /** When the answer was asked for. */
    fetchedAt: Date;
    source?: "seller" | "system";
    actor?: string;
  }
): Promise<void> {
  const { answer, fetchedAt } = p;
  const found = await repo.lockById(tx, p.shipmentId);
  if (!found) return;
  const { shipment } = found;
  if (shipment.externalId && shipment.externalId !== answer.id) return;
  if (shipment.syncedAt && fetchedAt < shipment.syncedAt) return;

  // A booking refused with an unclear past may exist after all: the answer proves it.
  let before = shipment.status;
  if (before === "failed" && !shipment.externalId) {
    if (await repo.liveForOrder(tx, found.order.id)) return;
    before = "booking";
  }

  const said = STATUS.get(answer.status);
  const moves = said !== undefined && !FINAL.includes(before) && RANK[said] > RANK[before];
  const status = moves ? said : before;
  const collected = COLLECTED.includes(status) || answer.status === "disposed";
  const failed = moves && status === "failed";

  await repo.update(tx, shipment.id, {
    status,
    externalId: answer.id,
    trackingNumber: answer.trackingNumber ?? shipment.trackingNumber,
    trackingUrl: answer.trackingUrl ?? shipment.trackingUrl,
    // 0 = Biteship named no price.
    cost: answer.price || shipment.cost,
    codFee: answer.codFee || shipment.codFee,
    failure: failed ? answer.status : status === "failed" ? shipment.failure : null,
    syncedAt: fetchedAt,
  });

  let order = found.order;
  if (status !== "failed") {
    order = await ordersRepository.setCourier(tx, order.id, {
      ...courierOf(order, shipment),
      trackingNumber: answer.trackingNumber ?? order.trackingNumber,
      trackingUrl: answer.trackingUrl ?? order.trackingUrl,
    });
  } else if (failed && !collected && !["shipped", "completed"].includes(order.status)) {
    // Nothing is coming: the buyer must not follow a dead number.
    order = await ordersRepository.setCourier(tx, order.id, {
      trackingNumber: null,
      trackingUrl: null,
    });
  }

  const channel = await ordersRepository.channel(tx, order.channelId);
  const kind = channelKind(channel?.type ?? "own_store");
  const source = p.source ?? "system";
  for (const to of ORDER_STEPS[status] ?? []) {
    if (!canTransition(kind, order.status, to, source)) continue;
    const cashIn = to === "completed" && order.paymentMethod === "cod";
    const now = new Date();
    order = await transitionOrder(tx, {
      order,
      to,
      source,
      actor: p.actor ?? "biteship",
      ...(cashIn ? { patch: { paidAt: now } } : {}),
    });
    if (cashIn) {
      // The courier handed over the cash: the only moment a COD order's income is posted.
      const codFee = answer.codFee || shipment.codFee;
      await recordIncome(
        tx,
        order,
        now,
        codFee > 0
          ? [
              {
                shopId: order.shopId,
                orderId: order.id,
                channelId: order.channelId,
                type: "cod_fee",
                amount: -codFee,
                externalRef: shipment.id,
                occurredAt: now,
              },
            ]
          : []
      );
      // Its paid_at is now, so the Purchase event's time is the moment the cash came in.
      await queueServerEvents(tx, order);
    }
  }
  // Biteship's price for a COD parcel includes the COD fee, which is posted as `cod_fee` on delivery.
  const shippingPrice = answer.price - (answer.codFee || shipment.codFee);
  if (collected && shippingPrice > 0) await postCost(tx, order, shipment.id, shippingPrice);
}
