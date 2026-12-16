import type { Db } from "../../db/client.js";
import type { OrderRow } from "../../db/schema/index.js";
import { baseQty, recordMovement } from "../stock/service.js";
import { feeReversal, postLedger } from "./ledger.js";
import { ordersRepository as repo } from "./repository.js";

/** The sold units come back, one `return` movement a line. The caller moves the status. */
export async function returnStock(
  tx: Db,
  order: OrderRow,
  p: { actor: string; note: string }
): Promise<void> {
  const lines = await repo.linesOf(tx, [order.id]);
  // Variant order, like every other stock path, so concurrent writers can't deadlock.
  lines.sort((a, b) => a.variantId.localeCompare(b.variantId));
  for (const line of lines) {
    if (!(await repo.tracked(tx, line.variantId))) continue;
    await recordMovement(tx, {
      shopId: order.shopId,
      variantId: line.variantId,
      type: "return",
      qty: baseQty(line),
      channelId: order.channelId,
      refType: "order",
      refId: order.id,
      actor: p.actor,
      note: p.note,
    });
  }
}

/** The whole order's money goes back to the buyer; the mall fee on it is given back too. */
export async function postRefund(tx: Db, order: OrderRow): Promise<void> {
  const reversal = feeReversal(order, order.total);
  await postLedger(tx, [
    {
      shopId: order.shopId,
      orderId: order.id,
      channelId: order.channelId,
      type: "refund",
      amount: -order.total,
      externalRef: order.number,
    },
    ...(reversal ? [reversal] : []),
  ]);
}
