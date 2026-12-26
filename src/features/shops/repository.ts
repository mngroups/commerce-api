import { and, asc, between, count, desc, eq, exists, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  orders,
  platformInvoices,
  type SalesChannelRow,
  type ShopRow,
  salesChannels,
  shops,
} from "../../db/schema/index.js";
import type { ShopTimezone } from "../../lib/local-time.js";

/** Queries only. `shops` is not RLS-scoped; channels are (call inside withShop). */
export function createShopsRepository() {
  return {
    async findClash(tx: Db, slug: string): Promise<boolean> {
      const rows = await tx
        .select({ id: shops.id })
        .from(shops)
        .where(eq(shops.slug, slug))
        .limit(1);
      return rows.length > 0;
    },

    async insertShop(
      tx: Db,
      values: {
        id: string;
        orgId: string;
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

    async list(tx: Db, p: { offset: number; limit: number; orgId?: string }) {
      const where = p.orgId ? eq(shops.orgId, p.orgId) : undefined;
      const [rows, totals] = await Promise.all([
        tx
          .select()
          .from(shops)
          .where(where)
          .orderBy(desc(shops.createdAt))
          .limit(p.limit)
          .offset(p.offset),
        tx.select({ total: count() }).from(shops).where(where),
      ]);
      return { rows, total: (totals[0] as { total: number }).total };
    },

    async findShop(tx: Db, id: string): Promise<ShopRow | null> {
      const [row] = await tx.select().from(shops).where(eq(shops.id, id));
      return row ?? null;
    },

    /** At least one order (any status) or platform invoice. Call inside withSystem. */
    async hasTransactions(tx: Db, shopId: string): Promise<boolean> {
      const rows = await tx
        .select({ id: shops.id })
        .from(shops)
        .where(
          and(
            eq(shops.id, shopId),
            or(
              exists(tx.select().from(orders).where(eq(orders.shopId, shopId))),
              exists(tx.select().from(platformInvoices).where(eq(platformInvoices.shopId, shopId)))
            )
          )
        );
      return rows.length > 0;
    },

    async updateShop(tx: Db, id: string, values: Partial<ShopRow>): Promise<ShopRow> {
      const [row] = await tx.update(shops).set(values).where(eq(shops.id, id)).returning();
      return row as ShopRow;
    },

    /**
     * Active, non-demo shops within `radiusM` of a point, nearest first. No PostGIS: a
     * lat/lng box narrows the rows on `shops_lat_lng_idx`, then haversine decides.
     */
    async near(
      tx: Db,
      p: { lat: number; lng: number; radiusM: number }
    ): Promise<{ id: string; distanceM: number }[]> {
      const dLat = p.radiusM / 111320;
      const dLng = dLat / Math.max(Math.cos((p.lat * Math.PI) / 180), 0.01);
      const distance = sql<number>`(6371000 * 2 * asin(sqrt(
        power(sin(radians(${shops.lat}::float8 - ${p.lat}) / 2), 2) +
        cos(radians(${p.lat})) * cos(radians(${shops.lat}::float8)) *
        power(sin(radians(${shops.lng}::float8 - ${p.lng}) / 2), 2))))`;
      const rows = await tx
        .select({ id: shops.id, distanceM: distance.mapWith(Number) })
        .from(shops)
        .where(
          and(
            eq(shops.status, "active"),
            eq(shops.isDemo, false),
            eq(shops.isSandbox, false),
            isNotNull(shops.lat),
            between(shops.lat, p.lat - dLat, p.lat + dLat),
            between(shops.lng, p.lng - dLng, p.lng + dLng),
            sql`${distance} <= ${p.radiusM}`
          )
        )
        .orderBy(asc(distance));
      return rows;
    },

    listChannels(tx: Db): Promise<SalesChannelRow[]> {
      return tx.select().from(salesChannels).orderBy(salesChannels.createdAt);
    },
  };
}

export type ShopsRepository = ReturnType<typeof createShopsRepository>;
