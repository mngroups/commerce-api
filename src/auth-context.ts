import { AppError, type AuthUser } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { Db } from "./db/client.js";
import { withSystem } from "./db/with-shop.js";
import { resolveShop } from "./features/shop-access/resolve.js";

export const MESSAGE_NO_ORG = "Organisasi aktif tidak ditemukan";

/** The header commerce-admin sends with the active shop's id on every seller call. */
export const SHOP_HEADER = "x-omza-shop";

/** A seller staff member acting in their active shop, one of their org's shops. */
export type ShopCaller = {
  userId: string;
  userName: string;
  shopId: string;
  /** The monexa-auth org that owns the shop. */
  orgId: string;
  /** May use every shop of the org (not only granted ones). */
  orgWide: boolean;
  permissions: ReadonlySet<string>;
};

/** What `shopCallerOf` needs, decorated on the app as `shopAccess`. */
export type ShopAccessDeps = { db: Db; enforced: boolean; singleShopId?: string };

declare module "fastify" {
  interface FastifyInstance {
    shopAccess: ShopAccessDeps;
  }
}

/** Every seller query is scoped to `shopId`: never read or write outside it. */
/** A display name for audit columns: the name claim, the username, else the user id. */
export function actorNameOf(user: AuthUser): string {
  const { name, preferred_username: username } = user.claims;
  return (
    (typeof name === "string" && name) || (typeof username === "string" && username) || user.id
  );
}

/** The org of a signed-in staff member; 403 without one. */
export function orgOf(user: AuthUser | null | undefined): AuthUser & { orgId: string } {
  if (!user?.orgId) throw new AppError(403, MESSAGE_NO_ORG);
  return user as AuthUser & { orgId: string };
}

// Keyed by the request object, so an entry lives exactly as long as its request.
const resolved = new WeakMap<FastifyRequest, Promise<ShopCaller>>();

/**
 * The caller and the shop they act in: the `X-Omza-Shop` header, checked against their org and
 * shop access. Resolved once per request.
 */
export function shopCallerOf(request: FastifyRequest): Promise<ShopCaller> {
  let caller = resolved.get(request);
  if (!caller) {
    caller = resolveCaller(request);
    resolved.set(request, caller);
  }
  return caller;
}

async function resolveCaller(request: FastifyRequest): Promise<ShopCaller> {
  const user = orgOf(request.user);
  const { db, enforced, singleShopId } = request.server.shopAccess;
  const header = request.headers[SHOP_HEADER];
  // A repeated header is never a valid id; an empty one counts as absent.
  const requested = (Array.isArray(header) ? header.join(",") : header)?.trim() || undefined;
  // system: shop access spans the org's shops; resolveShop names the org in every query.
  const { shopId, orgWide } = await withSystem(db, (tx) =>
    resolveShop(tx, { orgId: user.orgId, userId: user.id, requested, enforced, singleShopId })
  );
  return {
    userId: user.id,
    userName: actorNameOf(user),
    shopId,
    orgId: user.orgId,
    orgWide,
    permissions: user.permissions,
  };
}
