import type { Db } from "../../db/client.js";
import { shops } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { type AuthService, AuthServiceError } from "../../integrations/auth-service.js";
import { queueStaffLimit } from "../plans/service.js";
import { isOwner } from "./owner-role.js";
import {
  deleteOrgWide,
  grantedShopIds,
  insertShopAccess,
  isOrgWide,
  lockOrgAccess,
  lockOrgShops,
} from "./repository.js";

export const TIDY_ACTOR = "owner-tidy";

type Ref = { orgId: string; userId: string };

/**
 * An owner uses only their own shops: takes org-wide access from every member with the
 * "Pemilik Toko" role. They keep the shops already granted to them; with none, they get the org's
 * shop when it has just one. In an org of several shops nobody can tell which is theirs, so they
 * are left with none (`withoutShop`) until an operator adds them on the shop's Pemilik card.
 * Members without the role are not touched. Idempotent. An org auth does not know (seeds) is
 * skipped; any other auth error aborts.
 */
export async function narrowOwners(
  db: Db,
  deps: { auth: Pick<AuthService, "listMembers">; limitStaff?: boolean }
): Promise<{ narrowed: Ref[]; withoutShop: Ref[] }> {
  // system: reads every org that owns a shop.
  const orgIds = await withSystem(db, async (tx) =>
    (await tx.selectDistinct({ orgId: shops.orgId }).from(shops)).map((r) => r.orgId)
  );
  const narrowed: Ref[] = [];
  const withoutShop: Ref[] = [];
  for (const orgId of orgIds) {
    let members: Awaited<ReturnType<AuthService["listMembers"]>>;
    try {
      members = await deps.auth.listMembers(orgId);
    } catch (err) {
      if (err instanceof AuthServiceError && err.status === 404) continue;
      throw err;
    }
    const owners = members.filter((m) => isOwner(m.roles)).map((m) => m.user_id);
    if (owners.length === 0) continue;
    // system: org-wide membership is not RLS-scoped; every query names the org.
    const done = await withSystem(db, async (tx) => {
      // Locked: a shop being deleted right now is not one to leave an owner with.
      const owned = await lockOrgShops(tx, orgId);
      // And a grant being revoked right now does not count as theirs.
      await lockOrgAccess(tx, orgId);
      const [first] = owned;
      const wide: Ref[] = [];
      const lost: Ref[] = [];
      for (const userId of owners) {
        if (!(await isOrgWide(tx, orgId, userId))) continue;
        await deleteOrgWide(tx, orgId, userId);
        wide.push({ orgId, userId });
        if ((await grantedShopIds(tx, orgId, userId)).length > 0) continue;
        if (first && owned.length === 1) {
          await insertShopAccess(tx, { orgId, userId, shopId: first.id, createdBy: TIDY_ACTOR });
        } else {
          lost.push({ orgId, userId });
        }
      }
      // Org-wide members raise the org's limit in monexa-auth.
      if (deps.limitStaff && first && wide.length > 0) await queueStaffLimit(tx, first.id);
      return { wide, lost };
    });
    narrowed.push(...done.wide);
    withoutShop.push(...done.lost);
  }
  return { narrowed, withoutShop };
}
