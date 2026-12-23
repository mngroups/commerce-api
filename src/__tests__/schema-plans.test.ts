import { readdirSync, readFileSync } from "node:fs";
import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import {
  type PlanLimits,
  plans,
  salesChannels,
  shopSubscriptions,
  shops,
} from "../db/schema/index.js";
import { withShop } from "../db/with-shop.js";
import { createTestDb } from "./db.js";
import { seedOrder, seedShop } from "./fixtures.js";
import { SHOP_A, SHOP_B } from "./helpers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

const now = new Date();
const sub = (status: "trial" | "active" | "past_due" | "cancelled") => ({
  shopId: SHOP_A,
  planCode: "tumbuh" as const,
  status,
  currentPeriodStart: now,
  currentPeriodEnd: now,
  createdBy: "test",
});

/** Re-runs the backfill section of the plans migration (seeded shops come after migrations). */
async function runBackfill(client: PGlite) {
  const dir = new URL("../db/migrations", import.meta.url).pathname;
  const file = readdirSync(dir).find((f) => f.endsWith("_plans_seed_rls.sql"));
  const text = readFileSync(`${dir}/${file}`, "utf8");
  const body = text.slice(text.indexOf("-- backfill:start"), text.indexOf("-- backfill:end"));
  await client.exec(body.replaceAll("--> statement-breakpoint", ""));
}

describe("plans and subscriptions schema", () => {
  it("seeds the three plans with the spec's limits and fees", async () => {
    const rows = await t.db.select().from(plans).orderBy(plans.monthlyPrice);
    expect(rows.map((r) => [r.code, r.name, r.monthlyPrice, r.setupPrice, r.mallFeeBps])).toEqual([
      ["mulai", "Omza Mulai", 199_000, 1_500_000, 300],
      ["tumbuh", "Omza Tumbuh", 549_000, 5_000_000, 200],
      ["multichannel", "Omza Multi-channel", 2_500_000, 7_000_000, 100],
    ]);
    expect(rows[0]?.limits).toEqual({
      max_products: 100,
      max_staff: 1,
      custom_domain: false,
      vouchers: false,
      customer_export: false,
      custom_logo: false,
      themes: 1,
      analytics_advanced: false,
      seo_overrides: false,
      server_events: false,
      catalog_feed: false,
      ai_visibility: false,
      ads_report: false,
      marketplace_channels: 0,
    });
    expect(rows[1]?.limits).toEqual({
      max_products: 1000,
      max_staff: 5,
      custom_domain: true,
      vouchers: true,
      customer_export: true,
      custom_logo: false,
      themes: null,
      analytics_advanced: true,
      seo_overrides: true,
      server_events: true,
      catalog_feed: true,
      ai_visibility: true,
      ads_report: true,
      marketplace_channels: 0,
    });
    expect(rows[2]?.limits).toEqual({
      max_products: null,
      max_staff: 15,
      custom_domain: true,
      vouchers: true,
      customer_export: true,
      custom_logo: true,
      themes: null,
      analytics_advanced: true,
      seo_overrides: true,
      server_events: true,
      catalog_feed: true,
      ai_visibility: true,
      ads_report: true,
      marketplace_channels: null,
    });
  });

  it("adds the voucher and export limits without overwriting values already set", async () => {
    const [mulai] = await t.db.select().from(plans).where(eq(plans.code, "mulai"));
    const { customer_export: _, ...limits } = mulai!.limits;
    await t.db
      .update(plans)
      .set({ limits: { ...limits, vouchers: true } as PlanLimits })
      .where(eq(plans.code, "mulai"));
    const dir = new URL("../db/migrations", import.meta.url).pathname;
    const file = readdirSync(dir).find((f) => f.endsWith("_plan_feature_limits.sql"));
    await t.client.exec(readFileSync(`${dir}/${file}`, "utf8"));
    const [after] = await t.db.select().from(plans).where(eq(plans.code, "mulai"));
    expect(after?.limits).toEqual({ ...limits, vouchers: true, customer_export: false });
  });

  it("allows only one current subscription per shop", async () => {
    await t.db.insert(shopSubscriptions).values(sub("trial"));
    await expect(t.db.insert(shopSubscriptions).values(sub("active"))).rejects.toThrow();
    await t.db.insert(shopSubscriptions).values(sub("cancelled"));
  });

  it("hides another shop's subscription under RLS", async () => {
    await t.db.insert(shopSubscriptions).values(sub("trial"));
    const seen = await withShop(t.db, SHOP_B, (tx) => tx.select().from(shopSubscriptions));
    expect(seen).toHaveLength(0);
  });

  it("backfills a 1-month tumbuh trial for shops without one, copying a non-zero fee", async () => {
    await t.db.update(shops).set({ platformFeeBps: 150 }).where(eq(shops.id, SHOP_A));
    await runBackfill(t.client);
    await runBackfill(t.client);
    const rows = await t.db.select().from(shopSubscriptions);
    expect(rows).toHaveLength(2);
    const a = rows.find((r) => r.shopId === SHOP_A);
    expect([a?.planCode, a?.status, a?.mallFeeBpsOverride]).toEqual(["tumbuh", "trial", 150]);
    expect(rows.find((r) => r.shopId === SHOP_B)?.mallFeeBpsOverride).toBeNull();
  });

  it("ends the backfilled trial one calendar month later in the shop's zone", async () => {
    await t.db.update(shops).set({ timezone: "Asia/Jakarta" }).where(eq(shops.id, SHOP_A));
    await runBackfill(t.client);
    const [a] = await t.db
      .select()
      .from(shopSubscriptions)
      .where(eq(shopSubscriptions.shopId, SHOP_A));
    const start = a?.currentPeriodStart as Date;
    const end = a?.currentPeriodEnd as Date;
    const local = (d: Date) => new Date(d.getTime() + 7 * 3600_000);
    expect(local(end).getUTCHours()).toBe(local(start).getUTCHours());
    const months =
      (local(end).getUTCFullYear() - local(start).getUTCFullYear()) * 12 +
      local(end).getUTCMonth() -
      local(start).getUTCMonth();
    expect(months).toBe(1);
  });

  it("defaults a shop to WITA and rejects an unknown zone", async () => {
    const [a] = await t.db.select().from(shops).where(eq(shops.id, SHOP_A));
    expect(a?.timezone).toBe("Asia/Makassar");
    await expect(
      t.db
        .update(shops)
        .set({ timezone: "Europe/Paris" as never })
        .where(eq(shops.id, SHOP_A))
    ).rejects.toThrow();
  });

  it("accepts the prepared mall channel types", async () => {
    await t.db.insert(salesChannels).values([
      { shopId: SHOP_A, type: "mall_local", name: "Mall Terdekat" },
      { shopId: SHOP_A, type: "wholesale", name: "Pasar Grosir" },
    ]);
  });

  it("defaults an order's fee snapshot to 0", async () => {
    expect((await seedOrder(t.db, SHOP_A)).platformFeeBps).toBe(0);
  });
});
