import { eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { shops } from "../../db/schema/index.js";
import type { ShopTimezone } from "../../lib/local-time.js";

/** The zone a shop keeps its calendar in; WITA when the row cannot be seen. */
export async function shopTimezone(tx: Db, shopId: string): Promise<ShopTimezone> {
  const [row] = await tx
    .select({ timezone: shops.timezone })
    .from(shops)
    .where(eq(shops.id, shopId));
  return row?.timezone ?? "Asia/Makassar";
}
