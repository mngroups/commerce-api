import { count, desc, eq, or } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type SalesChannelRow, type ShopRow, salesChannels, shops } from "../../db/schema/index.js";
import type { ShopTimezone } from "../../lib/local-time.js";

/** Queries only. `shops` is not RLS-scoped; channels are (call inside withShop). */
export function createShopsRepository() {
  return {
    async findClash(tx: Db, id: string, slug: string): Promise<boolean> {
      const rows = await tx
        .select({ id: shops.id })
        .from(shops)
        .where(or(eq(shops.id, id), eq(shops.slug, slug)))
        .limit(1);
      return rows.length > 0;
    },

    async insertShop(
      tx: Db,
      values: {
        id: string;
        slug: string;
        name: string;
        domain?: string;
        timezone: ShopTimezone;
        billingEmail?: string;
      }
    ): Promise<ShopRow> {
      const [row] = await tx.insert(shops).values(values).returning();
      return row as ShopRow;
    },

    async insertDefaultChannels(tx: Db, shopId: string): Promise<void> {
      await tx.insert(salesChannels).values([
        { shopId, type: "own_store", name: "Toko Online" },
        { shopId, type: "mall", name: "Monexa Mall" },
      ]);
    },

    async list(tx: Db, p: { offset: number; limit: number }) {
      const [rows, totals] = await Promise.all([
        tx.select().from(shops).orderBy(desc(shops.createdAt)).limit(p.limit).offset(p.offset),
        tx.select({ total: count() }).from(shops),
      ]);
      return { rows, total: (totals[0] as { total: number }).total };
    },

    async findShop(tx: Db, id: string): Promise<ShopRow | null> {
      const [row] = await tx.select().from(shops).where(eq(shops.id, id));
      return row ?? null;
    },

    async updateShop(tx: Db, id: string, values: Partial<ShopRow>): Promise<ShopRow> {
      const [row] = await tx.update(shops).set(values).where(eq(shops.id, id)).returning();
      return row as ShopRow;
    },

    listChannels(tx: Db): Promise<SalesChannelRow[]> {
      return tx.select().from(salesChannels).orderBy(salesChannels.createdAt);
    },
  };
}

export type ShopsRepository = ReturnType<typeof createShopsRepository>;
