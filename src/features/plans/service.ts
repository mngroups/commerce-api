import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { PlanLimits, PlanRow, ShopSubscriptionRow } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { plansRepository as repo } from "./repository.js";
import type { ShopPlan } from "./schema.js";

export const MESSAGES_PLANS = {
  productLimit: (n: number, plan?: string) =>
    `Batas ${n} produk untuk paket ini sudah tercapai${
      plan ? `. Naik ke paket ${plan} untuk menambah produk` : ""
    }`,
  customDomain: (plan?: string) =>
    `Domain sendiri tidak termasuk paket ini${plan ? `. Tersedia di paket ${plan}` : ""}`,
  noPlan: "Paket tidak ditemukan",
  badTransition: "Status langganan tidak bisa diubah ke sini",
} as const;

/** `null` = no current subscription: nothing is enforced and the shop is not mall-eligible. */
export type Entitlement = {
  plan: PlanRow;
  sub: ShopSubscriptionRow;
  /** The override when set (0 included), else the plan's rate. */
  mallFeeBps: number;
  limits: PlanLimits;
} | null;

export async function entitlementOf(tx: Db, shopId: string): Promise<Entitlement> {
  const row = await repo.current(tx, shopId);
  if (!row) return null;
  return {
    plan: row.plan,
    sub: row.sub,
    mallFeeBps: row.sub.mallFeeBpsOverride ?? row.plan.mallFeeBps,
    limits: row.plan.limits,
  };
}

/** The cheapest active plan that `allows`, for the upgrade hint in a limit message. */
async function upgradeName(tx: Db, allows: (l: PlanLimits) => boolean) {
  return (await repo.listPlans(tx)).find((p) => p.active && allows(p.limits))?.name;
}

/** Limits block new creates only: existing products above the limit stay as they are. */
export async function assertCanAddProducts(
  tx: Db,
  shopId: string,
  adding: number,
  opts: { singleShop: boolean }
): Promise<void> {
  if (opts.singleShop) return;
  const max = (await entitlementOf(tx, shopId))?.limits.max_products;
  if (max === null || max === undefined) return;
  const total = (await repo.countProducts(tx, shopId)) + adding;
  if (total <= max) return;
  const next = await upgradeName(tx, (l) => l.max_products === null || l.max_products >= total);
  throw new AppError(403, MESSAGES_PLANS.productLimit(max, next));
}

export async function assertCanUseDomain(
  tx: Db,
  shopId: string,
  opts: { singleShop: boolean }
): Promise<void> {
  if (opts.singleShop) return;
  const ent = await entitlementOf(tx, shopId);
  if (!ent || ent.limits.custom_domain) return;
  throw new AppError(
    403,
    MESSAGES_PLANS.customDomain(await upgradeName(tx, (l) => l.custom_domain))
  );
}

export function createPlansService(db: Db, opts: { singleShopId?: string }) {
  return {
    shopPlan(caller: ShopCaller): Promise<ShopPlan> {
      return withShop(db, caller.shopId, async (tx) => {
        const ent = await entitlementOf(tx, caller.shopId);
        return {
          plan: ent
            ? { code: ent.plan.code, name: ent.plan.name, monthly_price: ent.plan.monthlyPrice }
            : null,
          status: ent?.sub.status ?? null,
          current_period_end: ent?.sub.currentPeriodEnd.toISOString() ?? null,
          mall_fee_bps: ent?.mallFeeBps ?? null,
          limits: ent?.limits ?? null,
          usage: { products: await repo.countProducts(tx, caller.shopId) },
          single_shop: Boolean(opts.singleShopId),
        };
      });
    },
  };
}

export type PlansService = ReturnType<typeof createPlansService>;
