import { randomUUID } from "node:crypto";
import { REFUND_CONSENT_VERSION } from "@mono/commerce";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  orders,
  orgWideMembers,
  type PlanCode,
  plans,
  platformCategories,
  products,
  type ShopSubscriptionRow,
  type SubscriptionStatus,
  salesChannels,
  shopConsents,
  shopSubscriptions,
  shops,
  variants,
} from "../db/schema/index.js";
import { SHOP_A, SHOP_B } from "./helpers.js";

/**
 * Inserts a shop row (bypassing RLS; tests run as the table owner) in an org of the same id,
 * where the harness's default user (`user-1`) works in every shop.
 */
export async function seedShop(db: Db, id = SHOP_A, slug = id === SHOP_B ? "toko-b" : "toko-a") {
  const [shop] = await db
    .insert(shops)
    .values({ id, orgId: id, slug, name: `Toko ${slug}`, trialGraduatedAt: new Date() })
    .returning();
  await db.insert(orgWideMembers).values({ orgId: id, userId: "user-1" });
  const [ownStore] = await db
    .insert(salesChannels)
    .values({ shopId: id, type: "own_store", name: "Toko Online" })
    .returning();
  const [mall] = await db
    .insert(salesChannels)
    .values({ shopId: id, type: "mall", name: "Monexa Mall" })
    .returning();
  return { shop: shop!, ownStore: ownStore!, mall: mall! };
}

/** The columns a suspended shop needs; a check constraint refuses `status` alone. */
export const SUSPENDED = {
  status: "suspended",
  suspendedReason: "overdue",
  suspendedAt: new Date("2026-01-01T00:00:00Z"),
} as const;

/** Puts a shop in (or out of) the trial; `seedShop` shops start graduated. */
export async function markTrial(db: Db, shopId = SHOP_A, trial = true) {
  await db
    .update(shops)
    .set({ trialGraduatedAt: trial ? null : new Date() })
    .where(eq(shops.id, shopId));
}

/** Mode uji: the shop runs on sandbox payment and test courier keys only. */
export async function markSandbox(db: Db, shopId = SHOP_A, sandbox = true) {
  await db.update(shops).set({ isSandbox: sandbox }).where(eq(shops.id, shopId));
}

export async function seedProduct(
  db: Db,
  shopId: string,
  opts: { slug?: string; price?: number; onHand?: number; sku?: string } = {}
) {
  const slug = opts.slug ?? "kaos";
  const [product] = await db
    .insert(products)
    .values({ shopId, slug, name: "Kaos", description: "", status: "active" })
    .returning();
  const [variant] = await db
    .insert(variants)
    .values({
      shopId,
      productId: product!.id,
      sku: opts.sku ?? `${slug}-m`,
      options: { Ukuran: "M" },
      price: opts.price ?? 75000,
      weightGrams: 200,
      onHand: opts.onHand ?? 0,
    })
    .returning();
  return { product: product!, variant: variant! };
}

/** A bare pending order on the shop's own-store channel. */
export async function seedOrder(db: Db, shopId: string, number = randomUUID().slice(0, 8)) {
  const [channel] = await db
    .select()
    .from(salesChannels)
    .where(eq(salesChannels.shopId, shopId))
    .limit(1);
  const [order] = await db
    .insert(orders)
    .values({
      shopId,
      channelId: channel!.id,
      buyerSnapshot: { email: "a@x.com", name: "A", phone: "08123456789" },
      number,
      status: "pending_payment",
      statusTokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
      subtotal: 0,
      total: 0,
      address: {},
      courier: "flat",
      service: "reguler",
    } as typeof orders.$inferInsert)
    .returning();
  return order!;
}

/** A current subscription (default: tumbuh, trial, no override) running one month from now. */
export async function seedSubscription(
  db: Db,
  shopId: string,
  opts: { plan?: PlanCode; status?: SubscriptionStatus; override?: number | null } = {}
): Promise<ShopSubscriptionRow> {
  const now = new Date();
  const planCode = opts.plan ?? "tumbuh";
  const [plan] = await db.select().from(plans).where(eq(plans.code, planCode));
  const [row] = await db
    .insert(shopSubscriptions)
    .values({
      shopId,
      planCode,
      agreedMonthlyPrice: plan!.monthlyPrice,
      agreedAnnualPrice: plan!.annualPrice,
      agreedSetupPrice: plan!.setupPrice,
      status: opts.status ?? "trial",
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 3600_000),
      mallFeeBpsOverride: opts.override ?? null,
      createdBy: "test",
    })
    .returning();
  return row!;
}

/** `n` bare draft products, for plan-limit tests. */
export async function seedProducts(db: Db, shopId: string, n: number): Promise<void> {
  if (n === 0) return;
  await db.insert(products).values(
    Array.from({ length: n }, (_, i) => ({
      shopId,
      slug: `p-${i}`,
      name: `Produk ${i}`,
      description: "",
      status: "draft" as const,
    }))
  );
}

/** The id of a seeded mall category (`pakaian-wanita`, under `fashion`). */
export async function seedPlatformCategory(db: Db, slug = "pakaian-wanita"): Promise<string> {
  const [row] = await db
    .select({ id: platformCategories.id })
    .from(platformCategories)
    .where(eq(platformCategories.slug, slug));
  return row!.id;
}

/** A refund consent the shop gave (current unless `withdrawn`); trial shops need one for online payment. */
export async function seedConsent(
  db: Db,
  shopId = SHOP_A,
  over: Partial<typeof shopConsents.$inferInsert> = {}
) {
  const [row] = await db
    .insert(shopConsents)
    .values({
      shopId,
      kind: "auto_refund",
      version: REFUND_CONSENT_VERSION,
      textSha256: "seed",
      acceptedByUserId: "u1",
      acceptedByName: "Ani",
      ...over,
    })
    .returning();
  return row!;
}

/** Lets `userId` work in every shop of `orgId` (the seeded org of the same id as the shop). */
export async function seedOrgWide(db: Db, userId: string, orgId = SHOP_A): Promise<void> {
  await db.insert(orgWideMembers).values({ orgId, userId }).onConflictDoNothing();
}
