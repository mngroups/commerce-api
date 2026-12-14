import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type ShopApiKeyRow, type ShopApiScope, shopApiKeys } from "../../db/schema/index.js";

/** Queries only. */
export const apiKeysRepository = {
  async insert(
    tx: Db,
    v: {
      shopId: string;
      name: string;
      keyPrefix: string;
      keyHash: string;
      scopes: ShopApiScope[];
      createdBy: string;
    }
  ): Promise<ShopApiKeyRow> {
    const [row] = await tx.insert(shopApiKeys).values(v).returning();
    return row as ShopApiKeyRow;
  },

  /** A live key by hash, stamped as used. */
  async useByHash(tx: Db, keyHash: string, now: Date): Promise<ShopApiKeyRow | null> {
    const [row] = await tx
      .update(shopApiKeys)
      .set({ lastUsedAt: now })
      .where(and(eq(shopApiKeys.keyHash, keyHash), isNull(shopApiKeys.revokedAt)))
      .returning();
    return row ?? null;
  },

  async revoke(tx: Db, id: string, now: Date): Promise<void> {
    await tx
      .update(shopApiKeys)
      .set({ revokedAt: now })
      .where(and(eq(shopApiKeys.id, id), isNull(shopApiKeys.revokedAt)));
  },
};
