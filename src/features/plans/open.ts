import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { ShopSubscriptionRow } from "../../db/schema/index.js";
import { addLocalMonths } from "../../lib/local-time.js";
import { setupState } from "../billing/upfront.js";
import { plansRepository as repo } from "./repository.js";

export const MESSAGES_OPEN = {
  noShop: "Toko tidak ditemukan",
  noSubscription: "Toko belum punya paket",
  alreadyOpen: "Toko sudah dibuka",
  closed: "Toko sedang ditutup. Buka kembali dulu.",
  sandbox: "Matikan Mode uji dulu",
  unpaid: "Setup belum lunas",
} as const;

/**
 * "Buka toko": setup → trial, the only way out of setup, also after a cancel. The free month runs
 * from now. An unpaid setup is refused unless the operator accepts it, which is recorded.
 */
export async function openSubscription(
  tx: Db,
  p: { shopId: string; acceptUnpaid: boolean; actor: string; now: Date }
): Promise<ShopSubscriptionRow> {
  // First, so a second operator sees the shop already open.
  const shop = await repo.lockShopRow(tx, p.shopId);
  if (!shop) throw new AppError(404, MESSAGES_OPEN.noShop);
  const current = await repo.current(tx, shop.id);
  if (!current) throw new AppError(404, MESSAGES_OPEN.noSubscription);
  if (current.sub.status !== "setup") throw new AppError(422, MESSAGES_OPEN.alreadyOpen);
  if (shop.status !== "active") throw new AppError(422, MESSAGES_OPEN.closed);
  // Never skippable: the free month must not run on a test shop.
  if (shop.isSandbox) throw new AppError(422, MESSAGES_OPEN.sandbox);
  const state = await setupState(tx, shop.id);
  const unpaid = state !== "paid" && state !== "waived";
  if (unpaid && !p.acceptUnpaid) throw new AppError(409, MESSAGES_OPEN.unpaid);
  return repo.updateSubscription(tx, current.sub.id, {
    status: "trial",
    currentPeriodStart: p.now,
    currentPeriodEnd: addLocalMonths(p.now, 1, shop.timezone),
    openedAt: p.now,
    openedBy: p.actor,
    openedUnpaid: unpaid,
  });
}
