import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import {
  type AppMember,
  type AuthService,
  AuthServiceError,
} from "../../integrations/auth-service.js";
import type { AddStaffBody, StaffMember } from "./schema.js";

export const MESSAGES_STAFF = {
  unavailable: "Layanan akun sedang tidak bisa dihubungi. Coba lagi sebentar.",
  refused: "Perubahan ditolak oleh layanan akun",
} as const;

/** Refusals about the request itself; anything else is our or monexa-auth's trouble. */
const PASSED_ON = new Set([403, 404, 409, 422]);

function toAppError(err: unknown): unknown {
  if (!(err instanceof AuthServiceError)) return err;
  if (err.status && PASSED_ON.has(err.status)) {
    return new AppError(err.status, err.publicMessage ?? MESSAGES_STAFF.refused, {
      data: err.reason ? { reason: err.reason } : undefined,
    });
  }
  return new AppError(503, MESSAGES_STAFF.unavailable);
}

/**
 * The shop's people. They live in monexa-auth, which holds the rules (staff limit, no change to
 * oneself, when a password may be reset); this passes on who asks and for which shop, both from
 * the caller's token.
 */
export function createStaffService(
  auth: AuthService,
  log?: { warn(obj: object, msg: string): void }
) {
  async function ask<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (err) {
      const mapped = toAppError(err);
      if (mapped instanceof AppError && mapped.code === 503) log?.warn({ err }, "staff: no auth");
      throw mapped;
    }
  }
  const view = (caller: ShopCaller, member: AppMember): StaffMember => ({
    ...member,
    is_self: member.user_id === caller.userId,
  });

  return {
    async list(caller: ShopCaller) {
      const members = await ask(auth.listMembers(caller.shopId));
      return { items: members.map((m) => view(caller, m)) };
    },

    async roles(caller: ShopCaller) {
      return { items: await ask(auth.listRoles(caller.shopId)) };
    },

    async add(caller: ShopCaller, body: AddStaffBody) {
      const added = await ask(auth.addMember(caller.shopId, caller.userId, body));
      return { ...added, member: view(caller, added.member) };
    },

    async setRoles(caller: ShopCaller, userId: string, roleIds: string[]) {
      return view(
        caller,
        await ask(auth.setMemberRoles(caller.shopId, caller.userId, userId, roleIds))
      );
    },

    async setActive(caller: ShopCaller, userId: string, active: boolean) {
      return view(
        caller,
        await ask(auth.setMemberActive(caller.shopId, caller.userId, userId, active))
      );
    },

    async remove(caller: ShopCaller, userId: string) {
      await ask(auth.removeMember(caller.shopId, caller.userId, userId));
      return { user_id: userId };
    },

    resetPassword(caller: ShopCaller, userId: string) {
      return ask(auth.resetMemberPassword(caller.shopId, caller.userId, userId));
    },
  };
}

export type StaffService = ReturnType<typeof createStaffService>;
