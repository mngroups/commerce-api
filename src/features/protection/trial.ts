import { and, count, eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type ShopRow, shipments, shops } from "../../db/schema/index.js";
import { enqueue } from "../../jobs/outbox.js";
import { missedDeadlines, recordEvent, setGraduated } from "./repository.js";
import { GRADUATE_DELIVERED, PROTECTION_WINDOW_MS } from "./rules.js";

/** A shop is in the trial ("masa awal") until it graduates. */
export const inTrial = (shop: Pick<ShopRow, "trialGraduatedAt">): boolean =>
  shop.trialGraduatedAt === null;

/** Delivered aggregator (Biteship) shipments of the shop: what graduation counts. */
export async function deliveredCount(tx: Db, shopId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(shipments)
    .where(
      and(
        eq(shipments.operatorShopId, shopId),
        eq(shipments.providerKind, "aggregator"),
        eq(shipments.status, "delivered")
      )
    );
  return row?.n ?? 0;
}

/**
 * Graduates a shop in its trial once it has GRADUATE_DELIVERED delivered orders and no missed
 * deadline in the protection window. A frozen shop is left to operators. True when it graduated.
 */
export async function graduateIfEarned(tx: Db, shopId: string, now: Date): Promise<boolean> {
  const [shop] = await tx
    .select({ trialGraduatedAt: shops.trialGraduatedAt, ordersFrozenAt: shops.ordersFrozenAt })
    .from(shops)
    .where(eq(shops.id, shopId));
  if (!shop || !inTrial(shop) || shop.ordersFrozenAt) return false;
  if ((await deliveredCount(tx, shopId)) < GRADUATE_DELIVERED) return false;
  if ((await missedDeadlines(tx, shopId, new Date(now.getTime() - PROTECTION_WINDOW_MS))) > 0) {
    return false;
  }
  if (!(await setGraduated(tx, shopId, now))) return false;
  await recordEvent(tx, { shopId, action: "graduate", note: "", actor: "system" });
  await enqueue(tx, { shopId, topic: "storefront.changed", payload: { tags: ["config"] } });
  return true;
}
