import { AppError, type AuthUser } from "@mono/server-kit";

export const MESSAGE_NO_ORG = "Organisasi aktif tidak ditemukan";

/** A seller staff member acting in their active shop (= monexa-auth org). */
export type ShopCaller = {
  userId: string;
  userName: string;
  shopId: string;
  permissions: ReadonlySet<string>;
};

/** Every seller query is scoped to `shopId`: never read or write outside it. */
/** A display name for audit columns: the name claim, the username, else the user id. */
export function actorNameOf(user: AuthUser): string {
  const { name, preferred_username: username } = user.claims;
  return (
    (typeof name === "string" && name) || (typeof username === "string" && username) || user.id
  );
}

export function shopCallerOf(user: AuthUser | null | undefined): ShopCaller {
  if (!user?.orgId) throw new AppError(403, MESSAGE_NO_ORG);
  return {
    userId: user.id,
    userName: actorNameOf(user),
    shopId: user.orgId,
    permissions: user.permissions,
  };
}
