import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { ShopRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { askAuth, MESSAGES_AUTH } from "../../integrations/auth-errors.js";
import type { AppMember, AuthService } from "../../integrations/auth-service.js";
import { queueStaffLimit } from "../plans/service.js";
import {
  assertStaffRoom,
  forgetMember,
  grantShop,
  memberAccessIn,
  revokeShop,
  setOrgWide,
} from "../shop-access/grants.js";
import { assertMayHoldShop } from "../shop-access/multi-shop.js";
import type { AddedOwner, AddOwnerBody, ShopOwner } from "./schema.js";

export const MESSAGES_OWNERS = {
  notOwner: "Pemilik tidak ditemukan",
} as const;

export type OwnersDeps = {
  db: Db;
  auth?: AuthService;
  /** `SHOP_ACCESS_ENFORCED`, passed on to the staff-room check. */
  enforced: boolean;
  /** Per-shop staff limits are on (`AUTH_STAFF_LIMITS`). */
  limitStaff: boolean;
  /** The id of the "Pemilik Toko" role in the org's auth (422 when it is missing). */
  ownerRole: (orgId: string) => Promise<string>;
  /** The shop, or 404. */
  shop: (id: string) => Promise<ShopRow>;
};

/** The owners of a shop: restricted members who hold it and have the "Pemilik Toko" role. */
export function createOwnersService(deps: OwnersDeps) {
  const { db } = deps;
  const authOf = (): AuthService => {
    if (!deps.auth) throw new AppError(503, MESSAGES_AUTH.unavailable);
    return deps.auth;
  };

  const toOwner = (member: AppMember, shopCount: number): ShopOwner => ({
    user_id: member.user_id,
    name: member.name,
    email: member.email,
    active: member.active,
    shop_count: shopCount,
  });

  async function ownersOf(shop: ShopRow): Promise<ShopOwner[]> {
    const roleId = await deps.ownerRole(shop.orgId);
    const members = await askAuth(authOf().listMembers(shop.orgId));
    const access = await memberAccessIn(db, shop.orgId);
    const items: ShopOwner[] = [];
    for (const member of members) {
      const a = access.get(member.user_id);
      if (!a || a.orgWide || !a.shopIds.includes(shop.id)) continue;
      if (!member.roles.some((r) => r.id === roleId)) continue;
      items.push(toOwner(member, a.shopIds.length));
    }
    return items;
  }

  async function listOwners(shopId: string): Promise<{ items: ShopOwner[] }> {
    return { items: await ownersOf(await deps.shop(shopId)) };
  }

  return {
    listOwners,
    /**
     * Makes `email` an owner of the shop. Every refusal (no role, no staff room, the
     * multi-shop rule) comes before the first write, and auth is never called inside a
     * transaction. Asking again for someone who already is an owner changes nothing.
     */
    async addOwner(shopId: string, actor: { id: string }, body: AddOwnerBody): Promise<AddedOwner> {
      const auth = authOf();
      const shop = await deps.shop(shopId);
      const orgId = shop.orgId;
      const roleId = await deps.ownerRole(orgId);
      const members = await askAuth(auth.listMembers(orgId));
      const email = body.email.trim().toLowerCase();
      const found = members.find((m) => m.email.toLowerCase() === email);
      const access = found ? (await memberAccessIn(db, orgId)).get(found.user_id) : undefined;
      const holds = Boolean(access && !access.orgWide && access.shopIds.includes(shop.id));
      const hasRole = Boolean(found?.roles.some((r) => r.id === roleId));

      if (found && holds && hasRole) {
        return { owner: toOwner(found, access?.shopIds.length ?? 1) };
      }

      if (deps.limitStaff && !holds) {
        await assertStaffRoom(db, {
          shopId: shop.id,
          orgId,
          adding: found ? "existing" : "new",
          exempt: false,
          enforced: deps.enforced,
          memberCount: async () => members.length,
        });
      }
      // An org-wide member ends up with this shop only, so the multi-shop rule cannot trip.
      if (found && access && !access.orgWide && !holds) {
        await assertMayHoldShop(db, {
          orgId,
          userId: found.user_id,
          name: found.name,
          shopId: shop.id,
        });
      }

      if (!found) {
        const added = await askAuth(
          auth.addMember(orgId, actor.id, { email, name: body.name, role_ids: [roleId] })
        );
        await grantShop(db, { shopId: shop.id, userId: added.member.user_id, by: actor.id });
        return {
          owner: toOwner(added.member, 1),
          ...(added.temporary_password ? { temporary_password: added.temporary_password } : {}),
        };
      }

      let member = found;
      if (!hasRole) {
        const roleIds = [...found.roles.map((r) => r.id), roleId];
        member = await askAuth(auth.setMemberRoles(orgId, actor.id, found.user_id, roleIds));
      }
      if (access?.orgWide) {
        await setOrgWide(db, {
          orgId,
          userId: found.user_id,
          orgWide: false,
          shopId: shop.id,
          by: actor.id,
        });
        if (deps.limitStaff) {
          // system: queues the event for the org of this shop.
          await withSystem(db, (tx) => queueStaffLimit(tx, shop.id));
        }
      } else if (!holds) {
        await grantShop(db, { shopId: shop.id, userId: found.user_id, by: actor.id });
      }
      const shopCount = (await memberAccessIn(db, orgId)).get(found.user_id)?.shopIds.length ?? 1;
      return { owner: toOwner(member, shopCount) };
    },

    /**
     * Takes this shop (only) from an owner of it. With their last shop they leave the org too, as
     * in the staff screen's revoke (auth first, so a refusal there changes nothing): a member with
     * no access row would be made org-wide by the access backfill.
     */
    async removeOwner(
      shopId: string,
      actor: { id: string },
      userId: string
    ): Promise<{ user_id: string }> {
      const shop = await deps.shop(shopId);
      const owner = (await ownersOf(shop)).find((o) => o.user_id === userId);
      if (!owner) throw new AppError(404, MESSAGES_OWNERS.notOwner);
      if (owner.shop_count === 1) {
        await askAuth(authOf().removeMember(shop.orgId, actor.id, userId));
        await forgetMember(db, shop.orgId, userId);
      } else {
        await revokeShop(db, { shopId: shop.id, userId });
      }
      return { user_id: userId };
    },
  };
}

export type OwnersService = ReturnType<typeof createOwnersService>;
