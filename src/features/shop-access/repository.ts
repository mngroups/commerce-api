import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  orgWideMembers,
  type ShopRow,
  shopAccess,
  shops,
  storefrontConfigs,
} from "../../db/schema/index.js";

/**
 * Queries only. None of these tables is RLS-scoped by shop: call inside `withSystem`, and every
 * query names the org.
 */

/** Every shop the org owns, by name. */
export function orgShops(tx: Db, orgId: string): Promise<ShopRow[]> {
  return tx.select().from(shops).where(eq(shops.orgId, orgId)).orderBy(asc(shops.name));
}

/**
 * The shops of `orgId` that `userId` may use: all of them when the user is org-wide there,
 * otherwise the granted ones (a grant only counts while its shop still belongs to the org).
 */
export async function accessibleShops(
  tx: Db,
  orgId: string,
  userId: string
): Promise<{ orgWide: boolean; shops: ShopRow[] }> {
  const [wide] = await tx
    .select({ userId: orgWideMembers.userId })
    .from(orgWideMembers)
    .where(and(eq(orgWideMembers.orgId, orgId), eq(orgWideMembers.userId, userId)))
    .limit(1);
  if (wide) return { orgWide: true, shops: await orgShops(tx, orgId) };
  const rows = await tx
    .select({ shop: shops })
    .from(shopAccess)
    .innerJoin(shops, eq(shops.id, shopAccess.shopId))
    .where(and(eq(shopAccess.orgId, orgId), eq(shopAccess.userId, userId), eq(shops.orgId, orgId)))
    .orderBy(asc(shops.name));
  return { orgWide: false, shops: rows.map((r) => r.shop) };
}

/** Each shop's logo key: the published storefront's, else the draft's. Absent = none. */
export async function logoKeys(tx: Db, shopIds: string[]): Promise<Map<string, string>> {
  if (shopIds.length === 0) return new Map();
  const rows = await tx
    .select({
      shopId: storefrontConfigs.shopId,
      draft: storefrontConfigs.draft,
      published: storefrontConfigs.published,
    })
    .from(storefrontConfigs)
    .where(inArray(storefrontConfigs.shopId, shopIds));
  const keys = new Map<string, string>();
  for (const row of rows) {
    const key = (row.published ?? row.draft).brand.logo_key;
    if (key) keys.set(row.shopId, key);
  }
  return keys;
}
