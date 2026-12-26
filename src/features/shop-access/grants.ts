import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { limitsFor, upgradeName } from "../plans/service.js";
import {
  accessibleShops,
  deleteOrgShopAccess,
  deleteOrgWide,
  deleteShopAccess,
  insertOrgWide,
  insertShopAccess,
  isOrgWide,
  lockGrants,
  lockOrgShops,
  orgMemberAccess,
  orgOfShop,
  orgShops,
  shopRestrictedCount,
} from "./repository.js";

export const MESSAGES_GRANTS = {
  accessChanged: "Akses orang ini baru saja berubah. Muat ulang, lalu coba lagi.",
} as const;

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

/**
 * Takes one shop from someone who keeps other access. The caller saw that other access before
 * this ran: if it is gone by now (their other shop was just deleted or revoked), refuses (409),
 * so nobody stays in the org with no shop. `singleShop`: access there does not need a grant.
 */
export function revokeShop(
  db: Db,
  p: { shopId: string; userId: string; singleShop?: boolean }
): Promise<void> {
  // system: shop access is not RLS-scoped; the queries name the shop, its org and the member.
  return withSystem(db, async (tx) => {
    const orgId = await orgOfShop(tx, p.shopId);
    if (orgId && !p.singleShop) {
      const held = await lockGrants(tx, orgId, p.userId);
      const last = held.length === 1 && held[0] === p.shopId;
      if (last && !(await isOrgWide(tx, orgId, p.userId))) {
        throw new AppError(409, MESSAGES_GRANTS.accessChanged);
      }
    }
    await deleteShopAccess(tx, p.userId, p.shopId);
  });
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
    const owned = await lockOrgShops(tx, p.orgId);
    await deleteOrgWide(tx, p.orgId, p.userId);
    await deleteOrgShopAccess(tx, p.orgId, p.userId);
    if (!owned.some((shop) => shop.id === p.shopId))
      throw new Error(`setOrgWide: shop ${p.shopId} not in org`);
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

export const MESSAGES_STAFF_LIMIT = {
  reached: (max: number, plan?: string) =>
    `Batas ${max} staf untuk paket ini sudah tercapai${
      plan ? `. Naik ke paket ${plan} untuk menambah staf` : ""
    }`,
} as const;

/**
 * Refuses (409) putting one more member on `shopId`'s staff when its plan's `max_staff` is used
 * up. In an org with one shop every member counts, org-wide ones too, so `memberCount` (auth's
 * count) is asked; with several shops only restricted members granted the shop count, and an
 * org-wide addition counts against no shop (auth's org limit backstops it). `counted`: the person
 * is already counted (an existing member, an org-wide one, one already on the shop): nothing to
 * check with several shops, and nothing ever with one.
 */
export async function assertStaffRoom(
  db: Db,
  p: {
    shopId: string;
    orgId: string;
    /** Adding a new person, or giving an existing one this shop. */
    adding: "new" | "existing";
    /** The person is org-wide, or already holds this shop. */
    exempt: boolean;
    memberCount: () => Promise<number>;
  }
): Promise<void> {
  // system: reads the plan and the access of the shops named here.
  const room = await withSystem(db, async (tx) => {
    const max = (await limitsFor(tx, p.shopId, { singleShop: false }))?.limits.max_staff ?? null;
    if (max === null) return null;
    const multi = (await orgShops(tx, p.orgId)).length > 1;
    const used = multi && !p.exempt ? await shopRestrictedCount(tx, p.shopId) : 0;
    const next = await upgradeName(tx, (l) => l.max_staff === null || l.max_staff > max);
    return { max, multi, used, next };
  });
  if (!room) return;
  let used = room.used;
  if (room.multi) {
    if (p.exempt) return;
  } else {
    if (p.adding === "existing") return;
    used = await p.memberCount();
  }
  if (used >= room.max) {
    throw new AppError(409, MESSAGES_STAFF_LIMIT.reached(room.max, room.next), {
      data: { reason: "member_limit" },
    });
  }
}
