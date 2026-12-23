import { AppError } from "@mono/server-kit";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { mediaUrlOf } from "../store-catalog/service.js";
import { accessibleShops, logoKeys, orgShops } from "./repository.js";

export const MESSAGES_SHOP_ACCESS = {
  pickShop: "Pilih toko terlebih dahulu",
  // Also the answer for a shop that does not exist, so shop ids cannot be probed.
  noAccess: "Anda tidak punya akses ke toko ini",
  noShop: "Belum ada toko untuk akun ini",
} as const;

const isUuid = (value: string) => z.uuid().safeParse(value).success;

/**
 * The shop a member of `orgId` acts in. `requested` is the `X-Omza-Shop` header. With
 * `enforced` off every org member is org-wide (the rule before per-shop access). A
 * `singleShopId` deployment always acts in that shop.
 */
export async function resolveShop(
  tx: Db,
  p: { orgId: string; userId: string; requested?: string; enforced: boolean; singleShopId?: string }
): Promise<{ shopId: string; orgWide: boolean }> {
  const noAccess = () => new AppError(403, MESSAGES_SHOP_ACCESS.noAccess);
  if (p.requested !== undefined && !isUuid(p.requested)) throw noAccess();

  if (p.singleShopId) {
    if (p.requested !== undefined && p.requested !== p.singleShopId) throw noAccess();
    const owned = await orgShops(tx, p.orgId);
    if (!owned.some((shop) => shop.id === p.singleShopId)) throw noAccess();
    return { shopId: p.singleShopId, orgWide: true };
  }

  const { orgWide, shops } = p.enforced
    ? await accessibleShops(tx, p.orgId, p.userId)
    : { orgWide: true, shops: await orgShops(tx, p.orgId) };
  if (p.requested !== undefined) {
    if (!shops.some((shop) => shop.id === p.requested)) throw noAccess();
    return { shopId: p.requested, orgWide };
  }
  const [only, ...more] = shops;
  if (!only) throw new AppError(403, MESSAGES_SHOP_ACCESS.noShop);
  if (more.length > 0) throw new AppError(400, MESSAGES_SHOP_ACCESS.pickShop);
  return { shopId: only.id, orgWide };
}

export type MyShops = {
  items: { id: string; name: string; slug: string; logo_url: string | null }[];
  org_wide: boolean;
};

/** The shops the caller may pick in their org, for the shop switcher. */
export function myShops(
  db: Db,
  p: { orgId: string; userId: string; enforced: boolean; mediaBaseUrl?: string }
): Promise<MyShops> {
  const mediaUrl = mediaUrlOf(p.mediaBaseUrl);
  // system: shop access spans the org's shops; every query names the org.
  return withSystem(db, async (tx) => {
    const { orgWide, shops } = p.enforced
      ? await accessibleShops(tx, p.orgId, p.userId)
      : { orgWide: true, shops: await orgShops(tx, p.orgId) };
    const logos = await logoKeys(
      tx,
      shops.map((shop) => shop.id)
    );
    return {
      org_wide: orgWide,
      items: shops.map((shop) => {
        const logo = logos.get(shop.id);
        return {
          id: shop.id,
          name: shop.name,
          slug: shop.slug,
          logo_url: logo ? mediaUrl(logo) : null,
        };
      }),
    };
  });
}
