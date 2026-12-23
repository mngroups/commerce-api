import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import {
  accessibleShops,
  deleteOrgShopAccess,
  deleteOrgWide,
  deleteShopAccess,
  insertOrgWide,
  insertShopAccess,
  orgMemberAccess,
  orgOfShop,
} from "./repository.js";

/** What a member of an org may use there: every shop, or the granted ones. */
export type MemberAccess = { orgWide: boolean; shopIds: string[] };

/** Who may use which shops of `orgId`. A member absent from the map has no access. */
export function memberAccessIn(db: Db, orgId: string): Promise<Map<string, MemberAccess>> {
  // system: shop access spans the org's shops; the query names the org.
  return withSystem(db, (tx) => orgMemberAccess(tx, orgId));
}

/** The ids of the shops of `orgId` that `userId` may use. */
export function shopIdsOf(db: Db, orgId: string, userId: string): Promise<string[]> {
  // system: shop access spans the org's shops; the query names the org.
  return withSystem(db, async (tx) =>
    (await accessibleShops(tx, orgId, userId)).shops.map((shop) => shop.id)
  );
}

/** Lets `userId` use `shopId`. The grant's org is the shop's own. */
export function grantShop(
  db: Db,
  p: { shopId: string; userId: string; by: string }
): Promise<void> {
  // system: shop access is not RLS-scoped; the org is read from the named shop.
  return withSystem(db, async (tx) => {
    const orgId = await orgOfShop(tx, p.shopId);
    if (!orgId) throw new Error(`grantShop: shop ${p.shopId} not found`);
    await insertShopAccess(tx, { orgId, userId: p.userId, shopId: p.shopId, createdBy: p.by });
  });
}

export function revokeShop(db: Db, p: { shopId: string; userId: string }): Promise<void> {
  // system: shop access is not RLS-scoped; the query names the shop and the member.
  return withSystem(db, (tx) => deleteShopAccess(tx, p.userId, p.shopId));
}

/**
 * Org-wide: the member may use every shop of the org. Restricted: they keep only `shopId`
 * (the shop the change is made from), so nobody is left with no shop by accident.
 */
export function setOrgWide(
  db: Db,
  p: { orgId: string; userId: string; orgWide: boolean; shopId: string; by: string }
): Promise<void> {
  // system: org-wide membership spans the org's shops; every query names the org.
  return withSystem(db, async (tx) => {
    if (p.orgWide) {
      await insertOrgWide(tx, { orgId: p.orgId, userId: p.userId, createdBy: p.by });
      return;
    }
    await deleteOrgWide(tx, p.orgId, p.userId);
    await deleteOrgShopAccess(tx, p.orgId, p.userId);
    const shopOrg = await orgOfShop(tx, p.shopId);
    if (shopOrg !== p.orgId) throw new Error(`setOrgWide: shop ${p.shopId} not in org`);
    await insertShopAccess(tx, {
      orgId: p.orgId,
      userId: p.userId,
      shopId: p.shopId,
      createdBy: p.by,
    });
  });
}

/** Drops every access `userId` held in `orgId`, once they are out of the org. */
export function forgetMember(db: Db, orgId: string, userId: string): Promise<void> {
  // system: shop access spans the org's shops; every query names the org.
  return withSystem(db, async (tx) => {
    await deleteOrgWide(tx, orgId, userId);
    await deleteOrgShopAccess(tx, orgId, userId);
  });
}
