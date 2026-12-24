import { and, asc, count, desc, eq, inArray, type SQL } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type AddonPurchaseRow,
  type AddonPurchaseStatus,
  type AddonRow,
  addonPurchases,
  addons,
  type PlatformInvoiceRow,
  platformInvoices,
  products,
  shops,
} from "../../db/schema/index.js";

export type PurchaseWithInvoice = {
  purchase: AddonPurchaseRow;
  invoice: PlatformInvoiceRow;
  addonCode: string;
};

const purchaseColumns = {
  purchase: addonPurchases,
  invoice: platformInvoices,
  addonCode: addons.code,
};

export const addonsRepository = {
  catalog(tx: Db, opts: { activeOnly: boolean }): Promise<AddonRow[]> {
    return tx
      .select()
      .from(addons)
      .where(opts.activeOnly ? eq(addons.active, true) : undefined)
      .orderBy(asc(addons.position), asc(addons.name));
  },

  async byCode(tx: Db, code: string): Promise<AddonRow | null> {
    const [row] = await tx.select().from(addons).where(eq(addons.code, code));
    return row ?? null;
  },

  async byId(tx: Db, id: string): Promise<AddonRow | null> {
    const [row] = await tx.select().from(addons).where(eq(addons.id, id));
    return row ?? null;
  },

  async insertAddon(tx: Db, values: typeof addons.$inferInsert): Promise<AddonRow> {
    const [row] = await tx.insert(addons).values(values).returning();
    return row!;
  },

  async updateAddon(
    tx: Db,
    id: string,
    values: Partial<typeof addons.$inferInsert>
  ): Promise<AddonRow | null> {
    const [row] = await tx.update(addons).set(values).where(eq(addons.id, id)).returning();
    return row ?? null;
  },

  async shop(tx: Db, shopId: string) {
    const [row] = await tx.select().from(shops).where(eq(shops.id, shopId));
    return row ?? null;
  },

  /** How many of `ids` are products of the shop. */
  async ownProductCount(tx: Db, shopId: string, ids: string[]): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(products)
      .where(and(eq(products.shopId, shopId), inArray(products.id, ids)));
    return row?.n ?? 0;
  },

  async productNames(tx: Db, shopId: string, ids: string[]) {
    if (ids.length === 0) return [];
    return tx
      .select({ id: products.id, name: products.name })
      .from(products)
      .where(and(eq(products.shopId, shopId), inArray(products.id, ids)));
  },

  async openPurchase(tx: Db, shopId: string, addonId: string): Promise<AddonPurchaseRow | null> {
    const [row] = await tx
      .select()
      .from(addonPurchases)
      .where(
        and(
          eq(addonPurchases.shopId, shopId),
          eq(addonPurchases.addonId, addonId),
          eq(addonPurchases.status, "awaiting_payment")
        )
      );
    return row ?? null;
  },

  async insertPurchase(
    tx: Db,
    values: typeof addonPurchases.$inferInsert
  ): Promise<AddonPurchaseRow> {
    const [row] = await tx.insert(addonPurchases).values(values).returning();
    return row!;
  },

  async updatePurchase(
    tx: Db,
    id: string,
    values: Partial<typeof addonPurchases.$inferInsert>
  ): Promise<AddonPurchaseRow> {
    const [row] = await tx
      .update(addonPurchases)
      .set(values)
      .where(eq(addonPurchases.id, id))
      .returning();
    return row!;
  },

  async purchaseByInvoice(
    tx: Db,
    invoiceId: string,
    opts: { lock?: boolean } = {}
  ): Promise<AddonPurchaseRow | null> {
    const q = tx.select().from(addonPurchases).where(eq(addonPurchases.invoiceId, invoiceId));
    const [row] = await (opts.lock ? q.for("update") : q);
    return row ?? null;
  },

  async purchase(
    tx: Db,
    id: string,
    opts: { shopId?: string; lock?: boolean } = {}
  ): Promise<PurchaseWithInvoice | null> {
    const filters: SQL[] = [eq(addonPurchases.id, id)];
    if (opts.shopId) filters.push(eq(addonPurchases.shopId, opts.shopId));
    const q = tx
      .select(purchaseColumns)
      .from(addonPurchases)
      .innerJoin(platformInvoices, eq(platformInvoices.id, addonPurchases.invoiceId))
      .innerJoin(addons, eq(addons.id, addonPurchases.addonId))
      .where(and(...filters));
    const [row] = await (opts.lock ? q.for("update", { of: addonPurchases }) : q);
    return row ?? null;
  },

  async purchases(
    tx: Db,
    p: {
      shopId?: string;
      statuses?: readonly AddonPurchaseStatus[];
      oldestPaidFirst?: boolean;
      offset: number;
      limit: number;
    }
  ): Promise<{ rows: (PurchaseWithInvoice & { shopName: string })[]; total: number }> {
    const filters: SQL[] = [];
    if (p.shopId) filters.push(eq(addonPurchases.shopId, p.shopId));
    if (p.statuses) filters.push(inArray(addonPurchases.status, [...p.statuses]));
    const where = filters.length ? and(...filters) : undefined;
    const [rows, totals] = await Promise.all([
      tx
        .select({ ...purchaseColumns, shopName: shops.name })
        .from(addonPurchases)
        .innerJoin(platformInvoices, eq(platformInvoices.id, addonPurchases.invoiceId))
        .innerJoin(addons, eq(addons.id, addonPurchases.addonId))
        .innerJoin(shops, eq(shops.id, addonPurchases.shopId))
        .where(where)
        .orderBy(
          p.oldestPaidFirst ? asc(addonPurchases.paidAt) : desc(addonPurchases.createdAt),
          desc(addonPurchases.createdAt)
        )
        .limit(p.limit)
        .offset(p.offset),
      tx.select({ total: count() }).from(addonPurchases).where(where),
    ]);
    return { rows, total: totals[0]?.total ?? 0 };
  },
};
