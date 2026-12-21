import { eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type OrderRow,
  orders,
  type ServerEventStatus,
  salesChannels,
  shops,
} from "../../db/schema/index.js";

/** Queries only; the callers' transactions decide RLS. */
export const serverEventsRepository = {
  async channelType(tx: Db, channelId: string): Promise<string | null> {
    const [row] = await tx
      .select({ type: salesChannels.type })
      .from(salesChannels)
      .where(eq(salesChannels.id, channelId));
    return row?.type ?? null;
  },

  async order(tx: Db, id: string): Promise<OrderRow | null> {
    const [row] = await tx.select().from(orders).where(eq(orders.id, id));
    return row ?? null;
  },

  /** Merges one provider's status, leaving the other's as it is. */
  async recordStatus(
    tx: Db,
    shopId: string,
    provider: "meta" | "tiktok",
    status: ServerEventStatus
  ): Promise<void> {
    await tx
      .update(shops)
      .set({
        serverEvents: sql`${shops.serverEvents} || ${JSON.stringify({ [provider]: status })}::jsonb`,
      })
      .where(eq(shops.id, shopId));
  },
};
