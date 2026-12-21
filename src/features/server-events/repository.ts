import { and, eq, isNull, sql } from "drizzle-orm";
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

  /** Marks the order's events queued; false when they already were (a repeat transition). */
  async claimQueued(tx: Db, orderId: string, now: Date): Promise<boolean> {
    const rows = await tx
      .update(orders)
      .set({ serverEventsQueuedAt: now })
      .where(and(eq(orders.id, orderId), isNull(orders.serverEventsQueuedAt)))
      .returning({ id: orders.id });
    return rows.length > 0;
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
