import { and, asc, count, desc, eq, inArray, ne, notExists } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  CURRENT_SUBSCRIPTION_STATUSES,
  orgWideMembers,
  type PlanCode,
  type ShopRow,
  shopAccess,
  shopSubscriptions,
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
 * `orgShops`, locked in id order until the transaction ends, so deletes in one org wait for each
 * other here. `no key update`: orders and grants, which only need the shop to exist, go on. Take
 * it before `lockOrgAccess` or any change to the access, so nobody waits in the other order.
 */
export function lockOrgShops(tx: Db, orgId: string): Promise<ShopRow[]> {
  return tx
    .select()
    .from(shops)
    .where(eq(shops.orgId, orgId))
    .orderBy(asc(shops.id))
    .for("no key update");
}

/**
 * Waits for changes to the org's access under way, then holds off new ones: taking access away
 * locks no shop, so `lockOrgShops` alone does not stop it. Read the access after this.
 */
export async function lockOrgAccess(tx: Db, orgId: string): Promise<void> {
  await tx
    .select({ userId: orgWideMembers.userId })
    .from(orgWideMembers)
    .where(eq(orgWideMembers.orgId, orgId))
    .orderBy(asc(orgWideMembers.userId))
    .for("update");
  await tx
    .select({ userId: shopAccess.userId })
    .from(shopAccess)
    .where(eq(shopAccess.orgId, orgId))
    .orderBy(asc(shopAccess.userId), asc(shopAccess.shopId))
    .for("update");
}

/** Locks the grants `userId` holds in `orgId` and returns their shops, as they are once locked. */
export async function lockGrants(tx: Db, orgId: string, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ shopId: shopAccess.shopId })
    .from(shopAccess)
    .where(and(eq(shopAccess.orgId, orgId), eq(shopAccess.userId, userId)))
    .orderBy(asc(shopAccess.shopId))
    .for("update");
  return rows.map((r) => r.shopId);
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

/** Each shop's logo key: the published storefront's, else the draft's. Absent (or no brand) = none. */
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
    // A legacy config may have no brand at all.
    const key = (row.published ?? row.draft)?.brand?.logo_key;
    if (key) keys.set(row.shopId, key);
  }
  return keys;
}

/** Each member of `orgId` with any access there: org-wide, and the org's shops granted to them. */
export async function orgMemberAccess(
  tx: Db,
  orgId: string
): Promise<Map<string, { orgWide: boolean; shopIds: string[] }>> {
  const access = new Map<string, { orgWide: boolean; shopIds: string[] }>();
  const of = (userId: string) => {
    let entry = access.get(userId);
    if (!entry) {
      entry = { orgWide: false, shopIds: [] };
      access.set(userId, entry);
    }
    return entry;
  };
  const wide = await tx
    .select({ userId: orgWideMembers.userId })
    .from(orgWideMembers)
    .where(eq(orgWideMembers.orgId, orgId));
  for (const row of wide) of(row.userId).orgWide = true;
  const grants = await tx
    .select({ userId: shopAccess.userId, shopId: shopAccess.shopId })
    .from(shopAccess)
    .innerJoin(shops, eq(shops.id, shopAccess.shopId))
    .where(and(eq(shopAccess.orgId, orgId), eq(shops.orgId, orgId)))
    .orderBy(asc(shopAccess.shopId));
  for (const row of grants) of(row.userId).shopIds.push(row.shopId);
  return access;
}

/** How many members are org-wide in `orgId`. */
export async function orgWideCount(tx: Db, orgId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(orgWideMembers)
    .where(eq(orgWideMembers.orgId, orgId));
  return row?.n ?? 0;
}

/** Members holding a grant on `shopId` who are not org-wide: the ones that use the shop's own quota. */
export async function shopRestrictedCount(tx: Db, shopId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(shopAccess)
    .where(
      and(
        eq(shopAccess.shopId, shopId),
        notExists(
          tx
            .select({ one: orgWideMembers.userId })
            .from(orgWideMembers)
            .where(
              and(
                eq(orgWideMembers.orgId, shopAccess.orgId),
                eq(orgWideMembers.userId, shopAccess.userId)
              )
            )
        )
      )
    );
  return row?.n ?? 0;
}

/** The org that owns `shopId`, if the shop exists. */
export async function orgOfShop(tx: Db, shopId: string): Promise<string | undefined> {
  const [row] = await tx
    .select({ orgId: shops.orgId })
    .from(shops)
    .where(eq(shops.id, shopId))
    .limit(1);
  return row?.orgId;
}

export async function insertShopAccess(
  tx: Db,
  row: { orgId: string; userId: string; shopId: string; createdBy: string }
): Promise<void> {
  await tx.insert(shopAccess).values(row).onConflictDoNothing();
}

export async function deleteShopAccess(tx: Db, userId: string, shopId: string): Promise<void> {
  await tx
    .delete(shopAccess)
    .where(and(eq(shopAccess.userId, userId), eq(shopAccess.shopId, shopId)));
}

/** Every grant `userId` holds in `orgId`'s shops. */
export async function deleteOrgShopAccess(tx: Db, orgId: string, userId: string): Promise<void> {
  await tx
    .delete(shopAccess)
    .where(and(eq(shopAccess.orgId, orgId), eq(shopAccess.userId, userId)));
}

export async function insertOrgWide(
  tx: Db,
  row: { orgId: string; userId: string; createdBy: string }
): Promise<void> {
  await tx.insert(orgWideMembers).values(row).onConflictDoNothing();
}

export async function deleteOrgWide(tx: Db, orgId: string, userId: string): Promise<void> {
  await tx
    .delete(orgWideMembers)
    .where(and(eq(orgWideMembers.orgId, orgId), eq(orgWideMembers.userId, userId)));
}

/** Whether `userId` is org-wide in `orgId`. */
export async function isOrgWide(tx: Db, orgId: string, userId: string): Promise<boolean> {
  const [row] = await tx
    .select({ userId: orgWideMembers.userId })
    .from(orgWideMembers)
    .where(and(eq(orgWideMembers.orgId, orgId), eq(orgWideMembers.userId, userId)))
    .limit(1);
  return Boolean(row);
}

/** Each shop's current plan code (its current subscription, any status). A shop with none is absent. */
export async function currentPlanCodes(tx: Db, shopIds: string[]): Promise<Map<string, PlanCode>> {
  const codes = new Map<string, PlanCode>();
  if (shopIds.length === 0) return codes;
  const rows = await tx
    .select({ shopId: shopSubscriptions.shopId, planCode: shopSubscriptions.planCode })
    .from(shopSubscriptions)
    .where(
      and(
        inArray(shopSubscriptions.shopId, shopIds),
        inArray(shopSubscriptions.status, [...CURRENT_SUBSCRIPTION_STATUSES])
      )
    )
    .orderBy(desc(shopSubscriptions.createdAt));
  for (const row of rows) if (!codes.has(row.shopId)) codes.set(row.shopId, row.planCode);
  return codes;
}

/** The shops of `orgId` granted to `userId`. */
export async function grantedShopIds(tx: Db, orgId: string, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ shopId: shopAccess.shopId })
    .from(shopAccess)
    .innerJoin(shops, eq(shops.id, shopAccess.shopId))
    .where(and(eq(shopAccess.orgId, orgId), eq(shopAccess.userId, userId), eq(shops.orgId, orgId)));
  return rows.map((r) => r.shopId);
}

/** Restricted (not org-wide) members granted `shopId` who are also granted another shop of its org. */
export async function restrictedHoldersWithOtherShop(tx: Db, shopId: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ userId: shopAccess.userId })
    .from(shopAccess)
    .where(
      and(
        eq(shopAccess.shopId, shopId),
        notExists(
          tx
            .select({ one: orgWideMembers.userId })
            .from(orgWideMembers)
            .where(
              and(
                eq(orgWideMembers.orgId, shopAccess.orgId),
                eq(orgWideMembers.userId, shopAccess.userId)
              )
            )
        )
      )
    );
  if (rows.length === 0) return [];
  const org = await orgOfShop(tx, shopId);
  if (!org) return [];
  const others = await tx
    .selectDistinct({ userId: shopAccess.userId })
    .from(shopAccess)
    .innerJoin(shops, eq(shops.id, shopAccess.shopId))
    .where(
      and(
        eq(shopAccess.orgId, org),
        eq(shops.orgId, org),
        ne(shopAccess.shopId, shopId),
        inArray(
          shopAccess.userId,
          rows.map((r) => r.userId)
        )
      )
    );
  const set = new Set(others.map((r) => r.userId));
  return rows.map((r) => r.userId).filter((id) => set.has(id));
}
