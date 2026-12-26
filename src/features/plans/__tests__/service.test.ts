import { eq, inArray } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedProducts, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { plans, products, shopSubscriptions } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { assertCanAddProducts, assertCanUseDomain, entitlementOf, limitsFor } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

const inA = <T>(fn: Parameters<typeof withShop<T>>[2]) => withShop(t.db, SHOP_A, fn);
const multi = { singleShop: false };

describe("plan entitlements", () => {
  it("plans hold the approved prices", async () => {
    const rows = await t.db.select().from(plans).orderBy(plans.monthlyPrice);
    expect(rows.map((r) => [r.code, r.monthlyPrice, r.setupPrice])).toEqual([
      ["mulai", 179_000, 1_000_000],
      ["tumbuh", 549_000, 3_500_000],
      ["multichannel", 1_500_000, 5_000_000],
    ]);
    expect(rows.map((r) => r.limits.customer_export)).toEqual([true, true, true]);
  });

  it("no subscription: no entitlement, and the cheapest active plan's limits", async () => {
    expect(await inA((tx) => entitlementOf(tx, SHOP_A))).toBeNull();
    expect(await inA((tx) => limitsFor(tx, SHOP_A, multi))).toMatchObject({
      planName: "Omza Mulai",
      limits: { max_products: 100 },
    });
    await expect(inA((tx) => assertCanAddProducts(tx, SHOP_A, 500, multi))).rejects.toMatchObject({
      code: 403,
    });
    await expect(inA((tx) => assertCanUseDomain(tx, SHOP_A, multi))).rejects.toMatchObject({
      code: 403,
    });
    await t.db.update(plans).set({ active: false }).where(eq(plans.code, "mulai"));
    expect((await inA((tx) => limitsFor(tx, SHOP_A, multi)))?.planName).toBe("Omza Tumbuh");
  });

  it("a cancelled subscription counts as none", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "multichannel", status: "cancelled" });
    expect((await inA((tx) => limitsFor(tx, SHOP_A, multi)))?.planName).toBe("Omza Mulai");
  });

  it("late payment keeps the plan's own limits, and a single shop has none", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh", status: "past_due" });
    expect(await inA((tx) => limitsFor(tx, SHOP_A, multi))).toMatchObject({
      planName: "Omza Tumbuh",
      limits: { max_products: 1000, vouchers: true },
    });
    expect(await inA((tx) => limitsFor(tx, SHOP_A, { singleShop: true }))).toBeNull();
  });

  it("uses the override, even 0, before the plan rate", async () => {
    const sub = await seedSubscription(t.db, SHOP_A, { plan: "tumbuh", override: 0 });
    expect((await inA((tx) => entitlementOf(tx, SHOP_A)))?.mallFeeBps).toBe(0);
    await t.db.delete(shopSubscriptions);
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh", override: null });
    expect((await inA((tx) => entitlementOf(tx, SHOP_A)))?.mallFeeBps).toBe(200);
    expect(sub.mallFeeBpsOverride).toBe(0);
  });

  it("uses a non-zero override", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh", override: 50 });
    expect((await inA((tx) => entitlementOf(tx, SHOP_A)))?.mallFeeBps).toBe(50);
  });

  it("blocks only new products past the limit, naming the next plan", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "mulai" });
    await seedProducts(t.db, SHOP_A, 99);
    await expect(inA((tx) => assertCanAddProducts(tx, SHOP_A, 1, multi))).resolves.toBeUndefined();
    await expect(inA((tx) => assertCanAddProducts(tx, SHOP_A, 2, multi))).rejects.toMatchObject({
      code: 403,
      message:
        "Batas 100 produk untuk paket ini sudah tercapai. Naik ke paket Omza Tumbuh untuk menambah produk",
    });
  });

  it("archived products do not count toward the limit", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "mulai" });
    await seedProducts(t.db, SHOP_A, 100);
    await t.db
      .update(products)
      .set({ status: "archived" })
      .where(inArray(products.slug, ["p-0", "p-1", "p-2"]));
    await expect(inA((tx) => assertCanAddProducts(tx, SHOP_A, 3, multi))).resolves.toBeUndefined();
    await expect(inA((tx) => assertCanAddProducts(tx, SHOP_A, 4, multi))).rejects.toMatchObject({
      code: 403,
    });
  });

  it("single shop is never limited", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "mulai" });
    await seedProducts(t.db, SHOP_A, 100);
    await expect(
      inA((tx) => assertCanAddProducts(tx, SHOP_A, 1, { singleShop: true }))
    ).resolves.toBeUndefined();
    await expect(
      inA((tx) => assertCanUseDomain(tx, SHOP_A, { singleShop: true }))
    ).resolves.toBeUndefined();
  });

  it("custom domain: blocked on mulai, allowed on tumbuh", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "mulai" });
    await expect(inA((tx) => assertCanUseDomain(tx, SHOP_A, multi))).rejects.toMatchObject({
      code: 403,
      message: "Domain sendiri tidak termasuk paket ini. Tersedia di paket Omza Tumbuh",
    });
    await t.db.delete(shopSubscriptions);
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await expect(inA((tx) => assertCanUseDomain(tx, SHOP_A, multi))).resolves.toBeUndefined();
  });

  it("omits the upgrade name when no active plan allows it", async () => {
    await t.db.update(plans).set({ active: false }).where(eq(plans.code, "multichannel"));
    await seedSubscription(t.db, SHOP_A, { plan: "mulai" });
    await seedProducts(t.db, SHOP_A, 100);
    await expect(
      inA((tx) => assertCanAddProducts(tx, SHOP_A, 5_000_000, multi))
    ).rejects.toMatchObject({ message: "Batas 100 produk untuk paket ini sudah tercapai" });
  });
});
