import { PLAN_FEATURES, type ShopPlanFeature } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { PlanCode, PlanLimits, PlanRow, ShopSubscriptionRow } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import type { AuthService } from "../../integrations/auth-service.js";
import { enqueue } from "../../jobs/outbox.js";
import { addLocalMonths } from "../../lib/local-time.js";
import { setupState } from "../billing/upfront.js";
import { MESSAGES_MULTI_SHOP, restrictedHoldersOfOtherShops } from "../shop-access/multi-shop.js";
import {
  orgOfShop,
  orgShops,
  orgWideCount,
  shopRestrictedCount,
} from "../shop-access/repository.js";
import { createPlanEditService } from "./edit.js";
import { openSubscription } from "./open.js";
import { PLAN_REFRESH_TAGS, plansRepository as repo } from "./repository.js";
import type {
  ChangeSubscriptionBody,
  OpenShopBody,
  PublicPlan,
  ShopBrand,
  ShopPlan,
  StaffUsage,
  StartSubscriptionBody,
  SubscriptionView,
} from "./schema.js";

const availableIn = (plan?: string) => (plan ? `. Tersedia di paket ${plan}` : "");

export const MESSAGES_PLANS = {
  productLimit: (n: number, plan?: string) =>
    `Batas ${n} produk untuk paket ini sudah tercapai${
      plan ? `. Naik ke paket ${plan} untuk menambah produk` : ""
    }`,
  customDomain: (plan?: string) => `Domain sendiri tidak termasuk paket ini${availableIn(plan)}`,
  vouchers: (plan?: string) => `Voucher tidak termasuk paket ini${availableIn(plan)}`,
  vouchersEndOnly: (plan?: string) =>
    `Voucher lama hanya bisa diakhiri di paket ini${availableIn(plan)}`,
  customerExport: (plan?: string) =>
    `Ekspor pelanggan tidak termasuk paket ini${availableIn(plan)}`,
  analyticsRange: "Rentang 90 hari tersedia mulai paket Tumbuh",
  analyticsExport: "Unduh CSV analisis tersedia mulai paket Tumbuh",
  serverEvents: "Conversions API tersedia mulai paket Tumbuh",
  seoOverrides: "SEO per produk tersedia mulai paket Tumbuh",
  aiVisibility: "Info toko dan visibilitas AI tersedia mulai paket Tumbuh",
  adsReport: "Laporan iklan tersedia mulai paket Tumbuh",
  noPlan: "Paket tidak ditemukan",
  offSale: "Paket ini sudah tidak dijual",
  badTransition: "Status langganan tidak bisa diubah ke sini",
  notOpen: "Toko masih disiapkan. Buka toko dulu.",
} as const;

/** `null` = no current subscription: not mall-eligible, and `limitsFor` gives the limits. */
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
export async function upgradeName(tx: Db, allows: (l: PlanLimits) => boolean) {
  return (await repo.listPlans(tx)).find((p) => p.active && allows(p.limits))?.name;
}

/** What a shop may do now, and the plan that says so. */
export type ShopLimits = { limits: PlanLimits; planName: string };

/**
 * The limits to enforce: the current plan's (a trial's and a late payer's included), or the
 * cheapest active plan's without a subscription. `null` = unlimited: a single-shop deployment,
 * or no plans at all.
 */
export async function limitsFor(
  tx: Db,
  shopId: string,
  opts: { singleShop: boolean }
): Promise<ShopLimits | null> {
  if (opts.singleShop) return null;
  const ent = await entitlementOf(tx, shopId);
  if (ent) return { limits: ent.limits, planName: ent.plan.name };
  const plan = await fallbackPlan(tx);
  return plan ? { limits: plan.limits, planName: plan.name } : null;
}

/** The plan a shop without a current subscription is held to: the cheapest active one. */
async function fallbackPlan(tx: Db): Promise<PlanRow | null> {
  const all = await repo.listPlans(tx);
  return all.find((p) => p.active) ?? all[0] ?? null;
}

/** `null` = unlimited, so it is above any number. */
const atLeast = (limit: number | null, n: number) => limit === null || limit >= n;

/** Limits block new creates only: existing products above the limit stay as they are. */
export async function assertCanAddProducts(
  tx: Db,
  shopId: string,
  adding: number,
  opts: { singleShop: boolean }
): Promise<void> {
  const max = (await limitsFor(tx, shopId, opts))?.limits.max_products ?? null;
  if (max === null) return;
  const total = (await repo.countProducts(tx, shopId)) + adding;
  if (total <= max) return;
  const next = await upgradeName(tx, (l) => atLeast(l.max_products, total));
  throw new AppError(403, MESSAGES_PLANS.productLimit(max, next));
}

/** A feature a plan either has or has not. */
type Feature = "custom_domain" | "vouchers" | "customer_export" | "custom_logo";

/** Refuses when the shop's plan lacks `feature`, naming the plan that has it. */
async function assertFeature(
  tx: Db,
  shopId: string,
  feature: Feature,
  opts: { singleShop: boolean },
  message: (plan?: string) => string
): Promise<void> {
  const current = await limitsFor(tx, shopId, opts);
  if (!current || current.limits[feature]) return;
  throw new AppError(403, message(await upgradeName(tx, (l) => l[feature])));
}

type Check = (tx: Db, shopId: string, opts: { singleShop: boolean }) => Promise<void>;

export const assertCanUseDomain: Check = (tx, shopId, opts) =>
  assertFeature(tx, shopId, "custom_domain", opts, MESSAGES_PLANS.customDomain);

export const assertCanUseVouchers: Check = (tx, shopId, opts) =>
  assertFeature(tx, shopId, "vouchers", opts, MESSAGES_PLANS.vouchers);

/** The same limit for a voucher that already exists, worded for someone editing it. */
export const assertCanEditVouchers: Check = (tx, shopId, opts) =>
  assertFeature(tx, shopId, "vouchers", opts, MESSAGES_PLANS.vouchersEndOnly);

export const assertCanExportCustomers: Check = (tx, shopId, opts) =>
  assertFeature(tx, shopId, "customer_export", opts, MESSAGES_PLANS.customerExport);

/** A growth feature: on or off per plan, always on without limits. */
export type GrowthFeature =
  | "analytics_advanced"
  | "server_events"
  | "seo_overrides"
  | "catalog_feed"
  | "ai_visibility"
  | "ads_report";

export async function hasFeature(
  tx: Db,
  shopId: string,
  feature: GrowthFeature,
  opts: { singleShop: boolean }
): Promise<boolean> {
  const current = await limitsFor(tx, shopId, opts);
  return !current || current.limits[feature] === true;
}

/** Sources, products, 90 days and the CSV in analytics; always on without limits. */
export function hasAdvancedAnalytics(
  tx: Db,
  shopId: string,
  opts: { singleShop: boolean }
): Promise<boolean> {
  return hasFeature(tx, shopId, "analytics_advanced", opts);
}

/** Boolean limit keys: every one of them has a catalog entry in `PLAN_FEATURES`. */
type BooleanLimitKey = {
  [K in keyof PlanLimits]: PlanLimits[K] extends boolean ? K : never;
}[keyof PlanLimits];

/** The cheapest active plan (`all` is ordered by price) that `allows`, or null. */
const cheapestWith = (all: PlanRow[], allows: (l: PlanLimits) => boolean): string | null =>
  all.find((p) => p.active && allows(p.limits))?.name ?? null;

/** The cheapest active plan whose limits have the boolean `key`, or null when none has it. */
const cheapestWithFeature = (all: PlanRow[], key: BooleanLimitKey) =>
  cheapestWith(all, (l) => l[key] === true);

/** The catalog with what this shop has and which plan unlocks the rest. */
function featuresOf(all: PlanRow[], limits: PlanLimits | null): ShopPlanFeature[] {
  return PLAN_FEATURES.map(({ key, label, description }) => {
    const has = !limits || limits[key] === true;
    return {
      key,
      label,
      description,
      has,
      unlocked_by: has ? null : cheapestWithFeature(all, key),
    };
  });
}

/** The plans that lift the current limits; null where nothing is limited. */
function unlocksOf(all: PlanRow[], limits: PlanLimits | null): ShopPlan["unlocks"] {
  const more = (key: "max_products" | "max_staff") => {
    const max = limits?.[key] ?? null;
    if (max === null) return null;
    return cheapestWith(all, (l) => atLeast(l[key], max + 1));
  };
  const feature = (key: Feature) => (!limits || limits[key] ? null : cheapestWithFeature(all, key));
  return {
    more_products: more("max_products"),
    custom_domain: feature("custom_domain"),
    more_staff: more("max_staff"),
    vouchers: feature("vouchers"),
    customer_export: feature("customer_export"),
    custom_logo: feature("custom_logo"),
  };
}

async function periodFrom(tx: Db, shopId: string, now: Date) {
  const tz = await repo.shopTimezone(tx, shopId);
  if (!tz) throw new AppError(404, "Toko tidak ditemukan");
  return { currentPeriodStart: now, currentPeriodEnd: addLocalMonths(now, 1, tz) };
}

/**
 * monexa-auth enforces the org's member limit; this queues telling it. The event is filed under
 * the shop and names the org, whose limit is the one that changes.
 */
export async function queueStaffLimit(tx: Db, shopId: string) {
  const orgId = await repo.orgOfShop(tx, shopId);
  await enqueue(tx, {
    shopId,
    topic: "staff_limit.changed",
    payload: orgId ? { org_id: orgId } : {},
  });
}

/**
 * The storefront caches the feed and product SEO under `products`, and the shop view under
 * `config`; both follow the plan. Queued with the change, only when the plan in force changes.
 */
async function queuePlanRefresh(
  tx: Db,
  shopId: string,
  before: string | null,
  after: string | null
): Promise<void> {
  if (before === after) return;
  await enqueue(tx, {
    shopId,
    topic: "storefront.changed",
    payload: { tags: PLAN_REFRESH_TAGS },
  });
}

/** Cancelled before "Buka toko". A subscription from before setup existed counts as opened. */
const neverOpened = (sub: ShopSubscriptionRow | null) =>
  Boolean(sub?.setupBilledUpfront && !sub.openedAt && !sub.activatedAt);

/**
 * Cancels the current subscription (if any) and starts a new one-period subscription. A plan
 * off sale is refused, except to the shop that is on it now. A shop in setup stays in setup, also
 * when it was cancelled there: only `openSubscription` starts its trial. The opening and the way
 * setup is billed carry over; a start outside setup is itself an opening.
 */
export async function startSubscription(
  tx: Db,
  p: {
    shopId: string;
    planCode: PlanCode;
    status: "setup" | "trial" | "active";
    override: number | null;
    actor: string;
    now: Date;
    /** Whether monexa-auth enforces staff limits for this deployment. */
    syncStaff: boolean;
    /** What the shop agreed to pay; each missing price is the plan's. `annual: null` = none. */
    prices?: { monthly?: number; annual?: number | null; setup?: number };
  }
): Promise<ShopSubscriptionRow> {
  const plan = await repo.byCode(tx, p.planCode);
  if (!plan) throw new AppError(404, MESSAGES_PLANS.noPlan);
  await repo.lockShop(tx, p.shopId);
  const current = await repo.current(tx, p.shopId);
  if (!plan.active && current?.plan.code !== p.planCode) {
    throw new AppError(422, MESSAGES_PLANS.offSale);
  }
  const inSetup = current
    ? current.sub.status === "setup"
    : neverOpened(await repo.newest(tx, p.shopId));
  if (inSetup && p.status === "active") throw new AppError(422, MESSAGES_PLANS.notOpen);
  if (current) await repo.updateSubscription(tx, current.sub.id, { status: "cancelled" });
  if (p.syncStaff) await queueStaffLimit(tx, p.shopId);
  const status = inSetup ? "setup" : p.status;
  const opening = current?.sub ?? {
    setupBilledUpfront: true,
    // Always set on a start outside setup: `neverOpened` relies on it.
    ...(status === "setup" ? {} : { openedAt: p.now, openedBy: p.actor, openedUnpaid: false }),
  };
  const before = current?.plan.code ?? (await fallbackPlan(tx))?.code ?? null;
  await queuePlanRefresh(tx, p.shopId, before, p.planCode);
  return repo.insertSubscription(tx, {
    shopId: p.shopId,
    planCode: p.planCode,
    status,
    ...(await periodFrom(tx, p.shopId, p.now)),
    // A plan change keeps the first activation, so an older shop's setup is billed once.
    activatedAt: p.status === "active" ? (current?.sub.activatedAt ?? p.now) : null,
    mallFeeBpsOverride: p.override,
    agreedMonthlyPrice: p.prices?.monthly ?? plan.monthlyPrice,
    agreedAnnualPrice: p.prices?.annual === undefined ? plan.annualPrice : p.prices.annual,
    agreedSetupPrice: p.prices?.setup ?? plan.setupPrice,
    setupBilledUpfront: opening.setupBilledUpfront,
    openedAt: opening.openedAt,
    openedBy: opening.openedBy,
    openedUnpaid: opening.openedUnpaid,
    createdBy: p.actor,
  });
}

const MOVES: Record<string, readonly string[]> = {
  active: ["trial", "past_due"],
  cancelled: ["setup", "trial", "active", "past_due"],
};

/** Operator moves: trial|past_due → active, any current → cancelled; and the fee override. */
export async function changeSubscription(
  tx: Db,
  p: {
    shopId: string;
    status?: "active" | "cancelled";
    override?: number | null;
    now: Date;
    syncStaff: boolean;
  }
): Promise<ShopSubscriptionRow> {
  await repo.lockShop(tx, p.shopId);
  const current = await repo.current(tx, p.shopId);
  if (!current) throw new AppError(404, MESSAGES_PLANS.noPlan);
  const { sub } = current;
  const values: Partial<ShopSubscriptionRow> = {};
  if (p.override !== undefined) values.mallFeeBpsOverride = p.override;
  if (p.status === "active" && sub.status === "setup") {
    throw new AppError(422, MESSAGES_PLANS.notOpen);
  }
  if (p.status && p.status !== sub.status) {
    if (!MOVES[p.status]?.includes(sub.status)) {
      throw new AppError(422, MESSAGES_PLANS.badTransition);
    }
    values.status = p.status;
    if (p.status === "active" && !sub.activatedAt) {
      values.activatedAt = p.now;
      Object.assign(values, await periodFrom(tx, p.shopId, p.now));
    }
  } else if (p.status) {
    throw new AppError(422, MESSAGES_PLANS.badTransition);
  }
  if (values.status && p.syncStaff) await queueStaffLimit(tx, p.shopId);
  // Trial or past_due to active keeps the plan; a cancelled shop falls back to the cheapest.
  if (values.status === "cancelled") {
    await queuePlanRefresh(tx, p.shopId, current.plan.code, (await fallbackPlan(tx))?.code ?? null);
  }
  return Object.keys(values).length ? repo.updateSubscription(tx, sub.id, values) : sub;
}

async function toSubscriptionView(tx: Db, sub: ShopSubscriptionRow): Promise<SubscriptionView> {
  const plan = (await repo.byCode(tx, sub.planCode)) as PlanRow;
  return {
    id: sub.id,
    plan_code: sub.planCode,
    status: sub.status,
    setup_state: await setupState(tx, sub.shopId),
    opened_at: sub.openedAt?.toISOString() ?? null,
    opened_unpaid: sub.openedUnpaid,
    current_period_start: sub.currentPeriodStart.toISOString(),
    current_period_end: sub.currentPeriodEnd.toISOString(),
    activated_at: sub.activatedAt?.toISOString() ?? null,
    agreed_monthly_price: sub.agreedMonthlyPrice,
    agreed_annual_price: sub.agreedAnnualPrice,
    agreed_setup_price: sub.agreedSetupPrice,
    billing_cycle: sub.billingCycle,
    prepaid_until: sub.prepaidUntil?.toISOString() ?? null,
    mall_fee_bps_override: sub.mallFeeBpsOverride,
    effective_mall_fee_bps: sub.mallFeeBpsOverride ?? plan.mallFeeBps,
    created_by: sub.createdBy,
    created_at: sub.createdAt.toISOString(),
  };
}

/** What the public pricing page may see of a plan: list prices, limits and catalog features. */
const toPublicPlan = (p: PlanRow, annualPrices: boolean): PublicPlan => ({
  code: p.code,
  name: p.name,
  monthly_price: p.monthlyPrice,
  annual_price: annualPrices ? p.annualPrice : null,
  setup_price: p.setupPrice,
  price_from: p.priceFrom,
  setup_from: p.setupFrom,
  recommended: p.recommended,
  max_products: p.limits.max_products ?? null,
  max_staff: p.limits.max_staff ?? null,
  themes: p.limits.themes ?? null,
  features: PLAN_FEATURES.map(({ key, label, description }) => ({
    key,
    label,
    description,
    has: p.limits[key] === true,
  })),
});

/** The active plans in price order, for the public pricing page. */
export async function listPublicPlans(
  db: Db,
  opts: { annualPrices: boolean }
): Promise<PublicPlan[]> {
  // system: plans is a platform table, and only what is public leaves this function.
  const rows = await withSystem(db, (tx) => repo.listPlans(tx));
  return rows.filter((p) => p.active).map((p) => toPublicPlan(p, opts.annualPrices));
}

/** MN operators: plans and each shop's subscription. */
export function createPlatformPlansService(
  db: Db,
  opts: {
    syncStaff: boolean;
    auth?: Pick<AuthService, "listMembers">;
    /** Whether the public pricing page may show yearly prices. */
    annualPrices?: boolean;
  }
) {
  /** Leaving Multi-channel is refused while someone holds this shop and another one. */
  async function assertMayLeaveMultichannel(shopId: string, to: PlanCode): Promise<void> {
    if (to === "multichannel") return;
    // system: operators read any shop's plan; the query names the shop.
    const leaving = await withSystem(db, async (tx) => {
      const current = await repo.current(tx, shopId);
      if (current?.sub.planCode !== "multichannel") return null;
      return { orgId: await orgOfShop(tx, shopId) };
    });
    if (!leaving) return;
    const holders = await restrictedHoldersOfOtherShops(db, shopId);
    if (holders.length === 0) return;
    const found = { holders, orgId: leaving.orgId };
    let names: string[];
    try {
      if (!opts.auth || !found.orgId) throw new Error("no auth");
      const members = await opts.auth.listMembers(found.orgId);
      names = found.holders.map((id) => members.find((m) => m.user_id === id)?.name ?? "1 orang");
    } catch {
      names = [`${found.holders.length} orang`];
    }
    throw new AppError(409, MESSAGES_MULTI_SHOP.downgradeBlocked(names.join(", ")));
  }

  return {
    ...createPlanEditService(db, opts),

    listPublic: () => listPublicPlans(db, { annualPrices: opts.annualPrices === true }),

    getSubscription(shopId: string): Promise<SubscriptionView | null> {
      // system: operators manage any shop's subscription; every query names the shop.
      return withSystem(db, async (tx) => {
        const current = await repo.current(tx, shopId);
        return current ? toSubscriptionView(tx, current.sub) : null;
      });
    },

    async start(
      shopId: string,
      body: StartSubscriptionBody,
      actor: string
    ): Promise<SubscriptionView> {
      await assertMayLeaveMultichannel(shopId, body.plan_code);
      // system: operators manage any shop's subscription; every query names the shop.
      return withSystem(db, async (tx) => {
        const sub = await startSubscription(tx, {
          shopId,
          planCode: body.plan_code,
          status: body.status,
          override: body.mall_fee_bps_override,
          prices: {
            monthly: body.agreed_monthly_price,
            annual: body.agreed_annual_price,
            setup: body.agreed_setup_price,
          },
          actor,
          now: new Date(),
          syncStaff: opts.syncStaff,
        });
        return toSubscriptionView(tx, sub);
      });
    },

    change(shopId: string, body: ChangeSubscriptionBody): Promise<SubscriptionView> {
      // system: operators manage any shop's subscription; every query names the shop.
      return withSystem(db, async (tx) => {
        const sub = await changeSubscription(tx, {
          shopId,
          status: body.status,
          override: body.mall_fee_bps_override,
          now: new Date(),
          syncStaff: opts.syncStaff,
        });
        return toSubscriptionView(tx, sub);
      });
    },

    /** "Buka toko": ends setup and starts the free month. */
    open(shopId: string, body: OpenShopBody, actor: string): Promise<SubscriptionView> {
      // system: operators manage any shop's subscription; every query names the shop.
      return withSystem(db, async (tx) => {
        const sub = await openSubscription(tx, {
          shopId,
          acceptUnpaid: body.accept_unpaid === true,
          actor,
          now: new Date(),
        });
        return toSubscriptionView(tx, sub);
      });
    },
  };
}

export type PlatformPlansService = ReturnType<typeof createPlatformPlansService>;

export function createPlansService(
  db: Db,
  opts: {
    singleShopId?: string;
    /** Set where monexa-auth enforces staff limits. */
    auth?: Pick<AuthService, "getMemberLimit">;
    log?: { warn(obj: object, msg: string): void };
  }
) {
  const plan = { singleShop: Boolean(opts.singleShopId) };
  return {
    shopPlan(caller: ShopCaller): Promise<ShopPlan> {
      return withShop(db, caller.shopId, async (tx) => {
        const ent = await entitlementOf(tx, caller.shopId);
        const current = await limitsFor(tx, caller.shopId, plan);
        const all = await repo.listPlans(tx);
        return {
          plan: ent
            ? {
                code: ent.plan.code,
                name: ent.plan.name,
                monthly_price: ent.sub.agreedMonthlyPrice,
              }
            : null,
          status: ent?.sub.status ?? null,
          current_period_end: ent?.sub.currentPeriodEnd.toISOString() ?? null,
          mall_fee_bps: ent?.mallFeeBps ?? null,
          limits: current?.limits ?? null,
          limits_plan_name: current?.planName ?? null,
          usage: { products: await repo.countProducts(tx, caller.shopId) },
          unlocks: unlocksOf(all, current?.limits ?? null),
          features: featuresOf(all, current?.limits ?? null),
          single_shop: plan.singleShop,
        };
      });
    },

    async brand(caller: ShopCaller): Promise<ShopBrand> {
      const current = await withShop(db, caller.shopId, (tx) => limitsFor(tx, caller.shopId, plan));
      return { custom_logo: current?.limits.custom_logo ?? true };
    },

    /**
     * The shop plan's staff limit and how many use it, counted as `assertStaffRoom` does. In an
     * org with one shop every member counts: monexa-auth's count, asked after the transaction has
     * ended (when it does not answer, the page still gets the maximum). A restricted caller does
     * not see the org-wide members there, so they are taken off both numbers. With several shops
     * only this shop's restricted members count, never the org's headcount.
     */
    async staffUsage(caller: ShopCaller): Promise<StaffUsage> {
      const current = await withShop(db, caller.shopId, (tx) => limitsFor(tx, caller.shopId, plan));
      const max = current?.limits.max_staff ?? null;
      // system: counts the org's shops, its org-wide members and the caller's shop's grants; named.
      const { restricted, hidden } = await withSystem(db, async (tx) =>
        (await orgShops(tx, caller.orgId)).length > 1
          ? { restricted: await shopRestrictedCount(tx, caller.shopId), hidden: 0 }
          : { restricted: null, hidden: caller.orgWide ? 0 : await orgWideCount(tx, caller.orgId) }
      );
      const seen = (n: number) => Math.max(n - hidden, 0);
      const shown = max === null ? null : seen(max);
      if (!opts.auth) return { max: shown, used: null };
      if (restricted !== null) return { max: shown, used: restricted };
      try {
        const { used } = await opts.auth.getMemberLimit(caller.orgId);
        return { max: shown, used: seen(used) };
      } catch (err) {
        opts.log?.warn({ err, shopId: caller.shopId }, "staff usage unavailable");
        return { max: shown, used: null };
      }
    },
  };
}

export type PlansService = ReturnType<typeof createPlansService>;
