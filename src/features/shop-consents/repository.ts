import { and, desc, eq, isNull } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type ShopConsentRow, shopConsents } from "../../db/schema/index.js";

const KIND = "auto_refund" as const;

/** The shop's newest `auto_refund` row, withdrawn or not. */
export async function latestConsent(tx: Db, shopId: string): Promise<ShopConsentRow | null> {
  const [row] = await tx
    .select()
    .from(shopConsents)
    .where(and(eq(shopConsents.shopId, shopId), eq(shopConsents.kind, KIND)))
    .orderBy(desc(shopConsents.acceptedAt), desc(shopConsents.id))
    .limit(1);
  return row ?? null;
}

export async function insertConsent(
  tx: Db,
  v: {
    shopId: string;
    version: string;
    textSha256: string;
    userId: string;
    userName: string;
    at: Date;
  }
): Promise<ShopConsentRow> {
  const [row] = await tx
    .insert(shopConsents)
    .values({
      shopId: v.shopId,
      kind: KIND,
      version: v.version,
      textSha256: v.textSha256,
      acceptedByUserId: v.userId,
      acceptedByName: v.userName,
      acceptedAt: v.at,
    })
    .returning();
  return row!;
}

/** Sets the withdrawal once; the row, or null when it was already withdrawn. */
export async function withdrawConsent(
  tx: Db,
  id: string,
  by: { userId: string; userName: string; at: Date }
): Promise<ShopConsentRow | null> {
  const [row] = await tx
    .update(shopConsents)
    .set({ withdrawnAt: by.at, withdrawnByUserId: by.userId, withdrawnByName: by.userName })
    .where(and(eq(shopConsents.id, id), isNull(shopConsents.withdrawnAt)))
    .returning();
  return row ?? null;
}

/** Newest first. */
export function consentHistory(tx: Db, shopId: string, limit: number) {
  return tx
    .select()
    .from(shopConsents)
    .where(and(eq(shopConsents.shopId, shopId), eq(shopConsents.kind, KIND)))
    .orderBy(desc(shopConsents.acceptedAt), desc(shopConsents.id))
    .limit(limit);
}
