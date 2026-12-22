import { and, count, eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type ShopRow, shipments } from "../../db/schema/index.js";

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
