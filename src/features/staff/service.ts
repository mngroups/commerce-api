import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { askAuth, MESSAGES_AUTH } from "../../integrations/auth-errors.js";
import type { AppMember, AppRole, AuthService } from "../../integrations/auth-service.js";
import { queueStaffLimit } from "../plans/service.js";
import { deliverStaffLimit } from "../plans/staff-limit.js";
import {
  assertStaffRoom,
  forgetMember,
  grantShop,
  type MemberAccess,
  memberAccessIn,
  revokeShop,
  setOrgWide,
  shopIdsOf,
} from "../shop-access/grants.js";
import { assertMayHoldShop } from "../shop-access/multi-shop.js";
import { isOwner, OWNER_ROLE_NAME } from "../shop-access/owner-role.js";
import { MESSAGES_SHOP_ACCESS } from "../shop-access/resolve.js";
import type { AddStaffBody, StaffMember } from "./schema.js";

export const MESSAGES_STAFF = {
  ...MESSAGES_AUTH,
  noAccess: MESSAGES_SHOP_ACCESS.noAccess,
  roleNotAllowed: "Anda tidak bisa memberikan peran ini",
  notMember: "Staf tidak ditemukan",
  ownerOrgWide: `Peran ${OWNER_ROLE_NAME} hanya untuk toko miliknya, jadi tidak bisa digabung dengan akses semua toko`,
  self: "Anda tidak bisa mengubah akses toko Anda sendiri",
} as const;

/** A role a restricted manager (a client owner) may give: shop permissions only. */
const isShopRole = (role: AppRole) => role.permissions.every((p) => p.startsWith("shop."));

const NO_ACCESS: MemberAccess = { orgWide: false, shopIds: [] };
const noAccess = () => new AppError(403, MESSAGES_STAFF.noAccess);

export type StaffDeps = {
  db: Db;
  /** `SINGLE_SHOP_ID`: the deployment has one shop, so every org member is org-wide. */
  singleShopId?: string;
  /**
   * The plan's staff limit is checked per shop here and sent to monexa-auth as the org's limit
   * (`syncsStaffLimits`). Off: a deployment without plan limits.
   */
  limitStaff?: boolean;
  log?: { warn(obj: object, msg: string): void };
};

/**
 * The people of the caller's active shop. Accounts and roles live in monexa-auth (org-wide: it
 * checks the staff limit, no change to oneself, when a password may be reset); which shops a
 * member may use lives here, and so do the rules for restricted managers: they act only on
 * restricted members whose every shop they also hold.
 */
export function createStaffService(auth: AuthService, deps: StaffDeps) {
  const { db, singleShopId, log, limitStaff = false } = deps;

  const ask = <T>(request: Promise<T>) =>
    askAuth(request, (err) => log?.warn({ err }, "staff: no auth"));

  async function accessMap(orgId: string): Promise<(userId: string) => MemberAccess> {
    const map = await memberAccessIn(db, orgId);
    return (userId) => {
      const access = map.get(userId) ?? NO_ACCESS;
      return singleShopId ? { ...access, orgWide: true } : access;
    };
  }

  /** Fails (409) when the shop's plan has no room for one more person on its staff. */
  async function checkRoom(caller: ShopCaller, p: { adding: "new" | "existing"; exempt: boolean }) {
    if (!limitStaff) return;
    await assertStaffRoom(db, {
      ...p,
      shopId: caller.shopId,
      orgId: caller.orgId,
      memberCount: async () => (await ask(auth.listMembers(caller.orgId))).length,
    });
  }

  /** Org-wide members raise the org's limit in monexa-auth, so a change in them is sent on. */
  async function resendLimit(caller: ShopCaller) {
    if (!limitStaff) return;
    // system: queues the event for the org of the active shop.
    await withSystem(db, (tx) => queueStaffLimit(tx, caller.shopId));
  }

  /**
   * What `caller` may see of `member`. A restricted manager sees an org-wide member's name only:
   * no email, roles or shops, and a neutral `active: true` that tells nothing about the account.
   */
  function view(
    caller: ShopCaller,
    member: AppMember,
    access: MemberAccess,
    callerShops?: Set<string>
  ): StaffMember {
    const base = {
      ...member,
      is_self: member.user_id === caller.userId,
      access: access.orgWide ? ("org_wide" as const) : ("shop" as const),
      shop_ids: callerShops ? access.shopIds.filter((id) => callerShops.has(id)) : access.shopIds,
    };
    if (callerShops && access.orgWide) {
      return {
        ...base,
        email: "",
        active: true,
        roles: [],
        can_reset_password: false,
        shop_ids: [],
      };
    }
    return base;
  }

  /** The shops a restricted caller holds; `undefined` for an org-wide caller. */
  async function callerShopsOf(caller: ShopCaller): Promise<Set<string> | undefined> {
    if (caller.orgWide) return undefined;
    return new Set(await shopIdsOf(db, caller.orgId, caller.userId));
  }

  /**
   * Refuses a restricted caller acting on an org-wide member or on one holding a shop the caller
   * lacks. `inShop`: the member must also hold the active shop (everything but a grant).
   */
  async function guard(caller: ShopCaller, userId: string, inShop: boolean) {
    const accessOf = await accessMap(caller.orgId);
    const access = accessOf(userId);
    const callerShops = await callerShopsOf(caller);
    if (callerShops) {
      if (access.orgWide) throw noAccess();
      if (inShop && !access.shopIds.includes(caller.shopId)) throw noAccess();
      // A member with no shop may be partner staff added in auth admin: not the client's to adopt.
      if (access.shopIds.length === 0) throw noAccess();
      if (!access.shopIds.every((id) => callerShops.has(id))) throw noAccess();
    }
    return { access, callerShops };
  }

  async function allowedRoles(caller: ShopCaller): Promise<AppRole[]> {
    const roles = await ask(auth.listRoles(caller.orgId));
    return caller.orgWide ? roles : roles.filter(isShopRole);
  }

  async function checkRoles(caller: ShopCaller, roleIds: string[]) {
    if (caller.orgWide) return;
    const allowed = new Set((await allowedRoles(caller)).map((role) => role.id));
    if (!roleIds.every((id) => allowed.has(id))) {
      throw new AppError(403, MESSAGES_STAFF.roleNotAllowed);
    }
  }

  /** An owner uses only their own shops, so the owner role never goes with org-wide access. */
  async function refuseOwnerRole(caller: ShopCaller, roleIds: string[]) {
    if (singleShopId) return;
    const roles = await ask(auth.listRoles(caller.orgId));
    if (isOwner(roles.filter((role) => roleIds.includes(role.id)))) {
      throw new AppError(409, MESSAGES_STAFF.ownerOrgWide);
    }
  }

  async function memberOf(caller: ShopCaller, userId: string): Promise<AppMember> {
    const member = (await ask(auth.listMembers(caller.orgId))).find((m) => m.user_id === userId);
    if (!member) throw new AppError(404, MESSAGES_STAFF.notMember);
    return member;
  }

  const scope = (caller: ShopCaller) => ({
    orgId: caller.orgId,
    shopId: caller.shopId,
    by: caller.userId,
  });

  const notSelf = (caller: ShopCaller, userId: string) => {
    if (userId === caller.userId) throw new AppError(403, MESSAGES_STAFF.self);
  };

  /**
   * Takes this shop away from `userId`; when that leaves them with no shop and they are not
   * org-wide, they leave the org too (auth first, so a refusal there changes nothing).
   */
  async function revoke(caller: ShopCaller, userId: string, access: MemberAccess) {
    const left = access.shopIds.filter((id) => id !== caller.shopId);
    const leavesOrg = !access.orgWide && left.length === 0;
    if (leavesOrg) {
      await ask(auth.removeMember(caller.orgId, caller.userId, userId));
      await forgetMember(db, caller.orgId, userId);
    } else {
      await revokeShop(db, {
        shopId: caller.shopId,
        userId,
        singleShop: Boolean(singleShopId),
      });
    }
    return { user_id: userId, removed_from_org: leavesOrg };
  }

  return {
    async list(caller: ShopCaller) {
      const members = await ask(auth.listMembers(caller.orgId));
      const accessOf = await accessMap(caller.orgId);
      const callerShops = await callerShopsOf(caller);
      const items: StaffMember[] = [];
      const unassigned: StaffMember[] = [];
      for (const member of members) {
        const access = accessOf(member.user_id);
        const holds = access.shopIds.includes(caller.shopId);
        // A restricted caller sees this shop's own people only: org-wide members are not theirs.
        if (callerShops ? !access.orgWide && holds : access.orgWide || holds) {
          items.push(view(caller, member, access, callerShops));
        } else if (!callerShops && access.shopIds.length === 0) {
          unassigned.push(view(caller, member, access));
        }
      }
      return { items, unassigned };
    },

    async roles(caller: ShopCaller) {
      return { items: await allowedRoles(caller) };
    },

    async add(caller: ShopCaller, body: AddStaffBody) {
      const { org_wide: orgWide = false, ...input } = body;
      if (orgWide && !caller.orgWide) throw noAccess();
      await checkRoles(caller, input.role_ids);
      if (orgWide) await refuseOwnerRole(caller, input.role_ids);
      await checkRoom(caller, { adding: "new", exempt: orgWide });
      // Auth's org limit is the sum of the shops' plans plus the org-wide members: send it with
      // this member already counted, or auth refuses an org-wide add the plans exempt.
      if (orgWide && limitStaff) {
        await ask(deliverStaffLimit({ db, auth, log }, caller.orgId, { extraOrgWide: 1 }));
      }
      // monexa-auth answers 409 `member_exists` for someone already in the org, so `add` never
      // adopts an existing member (that is what grant is for, within the rules above).
      const added = await ask(auth.addMember(caller.orgId, caller.userId, input));
      const userId = added.member.user_id;
      if (orgWide) {
        await setOrgWide(db, { ...scope(caller), userId, orgWide: true });
        await resendLimit(caller);
      } else {
        await grantShop(db, { shopId: caller.shopId, userId, by: caller.userId });
      }
      const access = (await accessMap(caller.orgId))(userId);
      return { ...added, member: view(caller, added.member, access) };
    },

    async setRoles(caller: ShopCaller, userId: string, roleIds: string[]) {
      const { access, callerShops } = await guard(caller, userId, true);
      await checkRoles(caller, roleIds);
      if (access.orgWide) await refuseOwnerRole(caller, roleIds);
      const member = await ask(auth.setMemberRoles(caller.orgId, caller.userId, userId, roleIds));
      return view(caller, member, access, callerShops);
    },

    async setActive(caller: ShopCaller, userId: string, active: boolean) {
      const { access, callerShops } = await guard(caller, userId, true);
      const member = await ask(auth.setMemberActive(caller.orgId, caller.userId, userId, active));
      return view(caller, member, access, callerShops);
    },

    async grant(caller: ShopCaller, userId: string) {
      notSelf(caller, userId);
      const { access, callerShops } = await guard(caller, userId, false);
      const member = await memberOf(caller, userId);
      await checkRoom(caller, {
        adding: "existing",
        exempt: access.orgWide || access.shopIds.includes(caller.shopId),
      });
      await assertMayHoldShop(db, {
        orgId: caller.orgId,
        userId,
        name: member.name,
        shopId: caller.shopId,
      });
      await grantShop(db, { shopId: caller.shopId, userId, by: caller.userId });
      return view(caller, member, (await accessMap(caller.orgId))(userId), callerShops);
    },

    async revoke(caller: ShopCaller, userId: string) {
      notSelf(caller, userId);
      const { access } = await guard(caller, userId, true);
      // Nothing to revoke: never let that turn into a removal from the org.
      if (!access.orgWide && !access.shopIds.includes(caller.shopId)) {
        throw new AppError(404, MESSAGES_STAFF.notMember);
      }
      return revoke(caller, userId, access);
    },

    async setOrgWide(caller: ShopCaller, userId: string, orgWide: boolean) {
      if (!caller.orgWide) throw noAccess();
      notSelf(caller, userId);
      const member = await memberOf(caller, userId);
      if (orgWide && !singleShopId && isOwner(member.roles)) {
        throw new AppError(409, MESSAGES_STAFF.ownerOrgWide);
      }
      if (!orgWide) await checkRoom(caller, { adding: "existing", exempt: false });
      await setOrgWide(db, { ...scope(caller), userId, orgWide });
      await resendLimit(caller);
      return view(caller, member, (await accessMap(caller.orgId))(userId));
    },

    /** An org-wide caller removes the member from the org; a restricted one revokes this shop. */
    async remove(caller: ShopCaller, userId: string) {
      notSelf(caller, userId);
      const { access, callerShops } = await guard(caller, userId, true);
      if (callerShops) return revoke(caller, userId, access);
      await ask(auth.removeMember(caller.orgId, caller.userId, userId));
      await forgetMember(db, caller.orgId, userId);
      await resendLimit(caller);
      return { user_id: userId, removed_from_org: true };
    },

    async resetPassword(caller: ShopCaller, userId: string) {
      await guard(caller, userId, true);
      return ask(auth.resetMemberPassword(caller.orgId, caller.userId, userId));
    },
  };
}

export type StaffService = ReturnType<typeof createStaffService>;
