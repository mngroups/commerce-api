import { and, count, eq, like, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { orders } from "../../db/schema/index.js";

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

/** `YYMMDD` of the Jakarta (WIB) calendar day. */
export function wibDay(now: Date): string {
  return new Date(now.getTime() + WIB_OFFSET_MS).toISOString().slice(2, 10).replaceAll("-", "");
}

/**
 * `INV/YYMMDD/NNNN`, counting the shop's orders that day. The advisory lock (held to the
 * end of the transaction) serializes concurrent checkouts of one shop on one day.
 */
export async function nextOrderNumber(tx: Db, shopId: string, now: Date): Promise<string> {
  const day = wibDay(now);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${shopId}:${day}`}))`);
  const prefix = `INV/${day}/`;
  const [row] = await tx
    .select({ n: count() })
    .from(orders)
    .where(and(eq(orders.shopId, shopId), like(orders.number, `${prefix}%`)));
  return `${prefix}${String((row?.n ?? 0) + 1).padStart(4, "0")}`;
}
