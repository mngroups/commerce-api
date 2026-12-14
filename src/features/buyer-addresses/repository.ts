import { and, asc, count, desc, eq, ne } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type BuyerAddressRow, buyerAddresses, buyers } from "../../db/schema/index.js";

export type AddressValues = Omit<
  typeof buyerAddresses.$inferInsert,
  "id" | "buyerId" | "createdAt" | "updatedAt"
>;

/** Queries only. Every query names the buyer: another buyer's address is never touched. */
export const buyerAddressesRepository = {
  list(tx: Db, buyerId: string): Promise<BuyerAddressRow[]> {
    return tx
      .select()
      .from(buyerAddresses)
      .where(eq(buyerAddresses.buyerId, buyerId))
      .orderBy(
        desc(buyerAddresses.isDefault),
        asc(buyerAddresses.createdAt),
        asc(buyerAddresses.id)
      );
  },

  async find(tx: Db, buyerId: string, id: string): Promise<BuyerAddressRow | null> {
    const [row] = await tx
      .select()
      .from(buyerAddresses)
      .where(and(eq(buyerAddresses.buyerId, buyerId), eq(buyerAddresses.id, id)))
      .for("update");
    return row ?? null;
  },

  /** Serialises one buyer's address writes (the 20 limit and the single default). */
  async lockBuyer(tx: Db, buyerId: string): Promise<void> {
    await tx.select({ id: buyers.id }).from(buyers).where(eq(buyers.id, buyerId)).for("update");
  },

  async count(tx: Db, buyerId: string): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(buyerAddresses)
      .where(eq(buyerAddresses.buyerId, buyerId));
    return row?.n ?? 0;
  },

  async clearDefault(tx: Db, buyerId: string, except?: string): Promise<void> {
    await tx
      .update(buyerAddresses)
      .set({ isDefault: false })
      .where(
        and(
          eq(buyerAddresses.buyerId, buyerId),
          eq(buyerAddresses.isDefault, true),
          ...(except ? [ne(buyerAddresses.id, except)] : [])
        )
      );
  },

  async insert(tx: Db, buyerId: string, v: AddressValues): Promise<BuyerAddressRow> {
    const [row] = await tx
      .insert(buyerAddresses)
      .values({ ...v, buyerId })
      .returning();
    return row as BuyerAddressRow;
  },

  async update(
    tx: Db,
    buyerId: string,
    id: string,
    v: Partial<AddressValues>
  ): Promise<BuyerAddressRow> {
    const [row] = await tx
      .update(buyerAddresses)
      .set(v)
      .where(and(eq(buyerAddresses.buyerId, buyerId), eq(buyerAddresses.id, id)))
      .returning();
    return row as BuyerAddressRow;
  },

  async remove(tx: Db, buyerId: string, id: string): Promise<void> {
    await tx
      .delete(buyerAddresses)
      .where(and(eq(buyerAddresses.buyerId, buyerId), eq(buyerAddresses.id, id)));
  },

  /** The oldest remaining address becomes the default; none left, nothing happens. */
  async promoteOldest(tx: Db, buyerId: string): Promise<void> {
    const [oldest] = await tx
      .select({ id: buyerAddresses.id })
      .from(buyerAddresses)
      .where(eq(buyerAddresses.buyerId, buyerId))
      .orderBy(asc(buyerAddresses.createdAt), asc(buyerAddresses.id))
      .limit(1);
    if (oldest) {
      await tx
        .update(buyerAddresses)
        .set({ isDefault: true })
        .where(eq(buyerAddresses.id, oldest.id));
    }
  },
};
