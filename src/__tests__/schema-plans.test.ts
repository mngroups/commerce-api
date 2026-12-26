import { readdirSync, readFileSync, rmSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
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
import { MIGRATIONS, migrationsBefore } from "./migrations.js";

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
  agreedMonthlyPrice: 549_000,
  agreedAnnualPrice: 5_490_000,
  agreedSetupPrice: 3_500_000,
  createdBy: "test",
});

/** Re-runs the backfill section of the plans migration (seeded shops come after migrations). */
async function runBackfill(client: PGlite) {
  // The backfill ran before subscriptions had agreed prices, which a later migration fills.
  await client.exec(`alter table shop_subscriptions
    alter column agreed_monthly_price drop not null, alter column agreed_setup_price drop not null`);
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
      ["mulai", "Omza Mulai", 179_000, 1_000_000, 300],
      ["tumbuh", "Omza Tumbuh", 549_000, 3_500_000, 200],
      ["multichannel", "Omza Multi-channel", 1_500_000, 5_000_000, 100],
    ]);
    expect(rows[0]?.limits).toEqual({
      max_products: 100,
      max_staff: 1,
      custom_domain: false,
      vouchers: false,
      customer_export: true,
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

describe("agreed prices", () => {
  it("a subscription cannot be stored without its prices, or with a negative one", async () => {
    const { agreedMonthlyPrice: _, ...unpriced } = sub("trial");
    await expect(t.db.insert(shopSubscriptions).values(unpriced as never)).rejects.toThrow();
    for (const key of ["agreedMonthlyPrice", "agreedAnnualPrice", "agreedSetupPrice"] as const) {
      await expect(
        t.db.insert(shopSubscriptions).values({ ...sub("trial"), [key]: -1 })
      ).rejects.toThrow();
    }
  });

  it("a plan cannot have a negative price or a second recommendation", async () => {
    for (const values of [{ monthlyPrice: -1 }, { annualPrice: -1 }, { setupPrice: -1 }]) {
      await expect(t.db.update(plans).set(values)).rejects.toThrow();
    }
    await expect(
      t.db.update(plans).set({ recommended: true }).where(eq(plans.code, "mulai"))
    ).rejects.toThrow();
  });

  it("seeds the yearly prices, the 'mulai' flags and the recommendation", async () => {
    const rows = await t.db.select().from(plans).orderBy(plans.monthlyPrice);
    expect(rows.map((r) => [r.annualPrice, r.priceFrom, r.setupFrom, r.recommended])).toEqual([
      [1_790_000, false, false, false],
      [5_490_000, false, true, true],
      [null, true, true, false],
    ]);
  });

  it("existing subscriptions, cancelled ones too, take their plan's prices of that moment", async () => {
    const client = new PGlite();
    const db = drizzle(client);
    const old = migrationsBefore(63);
    try {
      await migrate(db, { migrationsFolder: old });
      // Prices that only this database has, to see where the filled values come from.
      await client.exec(`
        update plans set monthly_price = 111, setup_price = 222 where code = 'tumbuh';
        insert into shops (id, org_id, slug, name) values
          ('${SHOP_A}', gen_random_uuid(), 'a', 'A');
        insert into shop_subscriptions
          (shop_id, plan_code, status, current_period_start, current_period_end, created_by)
        values
          ('${SHOP_A}', 'tumbuh', 'trial', now(), now(), 'x'),
          ('${SHOP_A}', 'multichannel', 'cancelled', now(), now(), 'x');
      `);
      await migrate(db, { migrationsFolder: MIGRATIONS });
      const rows = await client.query(
        `select plan_code, agreed_monthly_price::int as monthly, agreed_annual_price::int as annual,
           agreed_setup_price::int as setup, billing_cycle, prepaid_until
         from shop_subscriptions order by plan_code`
      );
      const rest = { billing_cycle: "monthly", prepaid_until: null };
      expect(rows.rows).toEqual([
        { plan_code: "multichannel", monthly: 1_500_000, annual: null, setup: 5_000_000, ...rest },
        { plan_code: "tumbuh", monthly: 111, annual: null, setup: 222, ...rest },
      ]);
    } finally {
      await client.close();
      rmSync(old, { recursive: true, force: true });
    }
  });

  it("setup status and up-front billing leave older subscriptions as they are", async () => {
    const client = new PGlite();
    const db = drizzle(client);
    const old = migrationsBefore(66);
    // What the previous API version still sends while the new schema is already there.
    const insert = (id: string, status: string) =>
      client.exec(`insert into shop_subscriptions
          (shop_id, plan_code, status, current_period_start, current_period_end,
           agreed_monthly_price, agreed_setup_price, created_by)
        values ('${id}', 'tumbuh', '${status}', '2026-12-01', '2027-01-01', 1, 2, 'x')`);
    try {
      await migrate(db, { migrationsFolder: old });
      await client.exec(`insert into shops (id, org_id, slug, name) values
        ('${SHOP_A}', gen_random_uuid(), 'a', 'A'), ('${SHOP_B}', gen_random_uuid(), 'b', 'B')`);
      await insert(SHOP_A, "trial");
      const kept = "select id, status, current_period_start, current_period_end, updated_at";
      const before = await client.query(`${kept} from shop_subscriptions`);
      await migrate(db, { migrationsFolder: MIGRATIONS });
      expect((await client.query(`${kept} from shop_subscriptions`)).rows).toEqual(before.rows);
      await insert(SHOP_B, "trial");
      const flags = await client.query(
        "select setup_billed_upfront, opened_at, opened_unpaid from shop_subscriptions"
      );
      const older = { setup_billed_upfront: false, opened_at: null, opened_unpaid: null };
      expect(flags.rows).toEqual([older, older]);
      // Setup is a current status: never next to another one.
      await expect(insert(SHOP_A, "setup")).rejects.toThrow();
    } finally {
      await client.close();
      rmSync(old, { recursive: true, force: true });
    }
  });
});
