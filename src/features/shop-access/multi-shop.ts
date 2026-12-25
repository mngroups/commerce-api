import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { PlanCode } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import {
  currentPlanCodes,
  grantedShopIds,
  isOrgWide,
  restrictedHoldersWithOtherShop,
} from "./repository.js";

export const MESSAGES_MULTI_SHOP = {
  needsMultichannel: (name: string) =>
    `${name} sudah memegang toko lain. Pemilik dengan banyak toko butuh paket Multi-channel di semua tokonya.`,
  downgradeBlocked: (names: string) =>
    `Paket tidak bisa diturunkan: ${names} juga memegang toko lain. Cabut aksesnya ke toko lain dulu.`,
};

/**
 * A restricted member may hold several shops only when every shop they hold is on Multi-channel.
 * Org-wide members are exempt. `newPlan` is the plan `shopId` is about to have (a shop not created
 * yet, or a plan change); otherwise its current plan counts, whatever the subscription's status.
 */
export async function assertMayHoldShop(
  db: Db,
  p: { orgId: string; userId: string; name: string; shopId: string; newPlan?: PlanCode }
): Promise<void> {
  // system: reads the member's grants across the org's shops; every query names the org.
  const plans = await withSystem(db, async (tx) => {
    if (await isOrgWide(tx, p.orgId, p.userId)) return null;
    const held = [...new Set([...(await grantedShopIds(tx, p.orgId, p.userId)), p.shopId])];
    if (held.length <= 1) return null;
    return { held, codes: await currentPlanCodes(tx, held) };
  });
  if (!plans) return;
  const ok = plans.held.every(
    (id) => (id === p.shopId && p.newPlan ? p.newPlan : plans.codes.get(id)) === "multichannel"
  );
  if (!ok) throw new AppError(409, MESSAGES_MULTI_SHOP.needsMultichannel(p.name));
}

/** Restricted members of `shopId` who also hold another shop: user ids. */
export function restrictedHoldersOfOtherShops(db: Db, shopId: string): Promise<string[]> {
  // system: reads grants across the org of the named shop.
  return withSystem(db, (tx) => restrictedHoldersWithOtherShop(tx, shopId));
}
