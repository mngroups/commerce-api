import { and, count, eq, like, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { orders } from "../../db/schema/index.js";
import { localDayKey } from "../../lib/local-time.js";
import { shopTimezone } from "../shops/timezone.js";

/**
 * `INV/YYMMDD/NNNN`, counting the shop's orders that day in the shop's zone. The advisory lock (held to the
 * end of the transaction) serializes concurrent checkouts of one shop on one day.
 */
export async function nextOrderNumber(tx: Db, shopId: string, now: Date): Promise<string> {
  const day = localDayKey(now, await shopTimezone(tx, shopId));
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${shopId}:${day}`}))`);
  const prefix = `INV/${day}/`;
  const [row] = await tx
    .select({ n: count() })
    .from(orders)
    .where(and(eq(orders.shopId, shopId), like(orders.number, `${prefix}%`)));
  return `${prefix}${String((row?.n ?? 0) + 1).padStart(4, "0")}`;
}
