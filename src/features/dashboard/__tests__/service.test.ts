import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedOrder, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { orders, products, shops, variants } from "../../../db/schema/index.js";
import { postLedger } from "../../orders/ledger.js";
import { createDashboardService } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let channels: Awaited<ReturnType<typeof seedShop>>;
beforeEach(async () => {
  t = await createTestDb();
  channels = await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

const caller = {
  userId: "u",
  userName: "owner",
  shopId: SHOP_A,
  orgId: SHOP_A,
  orgWide: true,
  permissions: new Set<string>(),
};

async function orderAt(
  iso: string,
  status: "pending_payment" | "paid" | "processing" = "pending_payment",
  shopId = SHOP_A
) {
  const o = await seedOrder(t.db, shopId);
  await t.db
    .update(orders)
    .set({ createdAt: new Date(iso), status })
    .where(eq(orders.id, o.id));
  return o;
}

describe("dashboard", () => {
  it("counts orders waiting for confirmation", async () => {
    await orderAt("2026-12-10T00:30:00+08:00");
    const cod = await seedOrder(t.db, SHOP_A);
    await t.db
      .update(orders)
      .set({ status: "awaiting_confirmation", paymentMethod: "cod" })
      .where(eq(orders.id, cod.id));
    const summary = await createDashboardService(t.db).summary(caller);
    expect(summary).toMatchObject({
      awaiting_confirmation: 1,
      awaiting_payment: 1,
      ready_to_ship: 0,
    });
  });

  it("counts today on the WITA calendar", async () => {
    await orderAt("2026-12-09T23:30:00+08:00");
    await orderAt("2026-12-10T00:30:00+08:00", "paid");
    await orderAt("2026-12-10T00:40:00+08:00", "processing", SHOP_B);
    const service = createDashboardService(t.db);
    const late = await service.summary(caller, new Date("2026-12-09T23:45:00+08:00"));
    expect(late.orders_today).toBe(1);
    const next = await service.summary(caller, new Date("2026-12-10T01:00:00+08:00"));
    expect(next).toMatchObject({ orders_today: 1, awaiting_payment: 1, ready_to_ship: 1 });
  });

  it("counts today and the daily chart on the shop's own zone", async () => {
    await t.db.update(shops).set({ timezone: "Asia/Jakarta" }).where(eq(shops.id, SHOP_A));
    await orderAt("2026-12-09T23:30:00+07:00");
    const s = await createDashboardService(t.db).summary(
      caller,
      new Date("2026-12-09T23:45:00+07:00")
    );
    expect(s.orders_today).toBe(1);
    expect(s.revenue_daily.at(-1)?.date).toBe("2026-12-09");
  });

  it("sums this month's sales net of discounts, by channel", async () => {
    const o = await orderAt("2026-12-05T10:00:00+08:00", "paid");
    const at = (iso: string) => new Date(iso);
    await postLedger(t.db, [
      {
        shopId: SHOP_A,
        orderId: o.id,
        channelId: channels.ownStore.id,
        type: "sale",
        amount: 100000,
        occurredAt: at("2026-12-05T10:00:00+08:00"),
      },
      {
        shopId: SHOP_A,
        orderId: o.id,
        channelId: channels.ownStore.id,
        type: "discount",
        amount: -10000,
        occurredAt: at("2026-12-05T10:00:00+08:00"),
      },
      {
        shopId: SHOP_A,
        orderId: o.id,
        channelId: channels.ownStore.id,
        type: "platform_fee",
        amount: -900,
        occurredAt: at("2026-12-05T10:00:00+08:00"),
      },
      {
        shopId: SHOP_A,
        channelId: channels.mall.id,
        type: "sale",
        amount: 30000,
        occurredAt: at("2026-12-01T00:10:00+08:00"),
      },
      {
        shopId: SHOP_A,
        channelId: channels.mall.id,
        type: "sale",
        amount: 99999,
        occurredAt: at("2026-11-30T23:50:00+08:00"),
      },
    ]);
    const summary = await createDashboardService(t.db).summary(
      caller,
      new Date("2026-12-09T12:00:00+08:00")
    );
    expect(summary.revenue_month).toBe(120000);
    expect(summary.revenue_by_channel).toEqual([
      { channel_type: "own_store", amount: 90000 },
      { channel_type: "mall", amount: 30000 },
    ]);
  });

  const sale = (amount: number, iso: string, shopId = SHOP_A) =>
    postLedger(t.db, [
      {
        shopId,
        channelId: shopId === SHOP_A ? channels.ownStore.id : undefined,
        type: "sale",
        amount,
        occurredAt: new Date(iso),
      },
    ]);

  it("compares this month with the same days of last month", async () => {
    await sale(100000, "2026-12-03T10:00:00+08:00");
    await sale(40000, "2026-11-05T10:00:00+08:00");
    await sale(70000, "2026-11-20T10:00:00+08:00"); // past day 11 of November: not compared
    await orderAt("2026-12-02T09:00:00+08:00");
    await orderAt("2026-12-10T09:00:00+08:00");
    await orderAt("2026-11-10T09:00:00+08:00");
    await orderAt("2026-11-25T09:00:00+08:00");
    const s = await createDashboardService(t.db).summary(
      caller,
      new Date("2026-12-11T10:00:00+08:00")
    );
    expect(s).toMatchObject({
      revenue_month: 100000,
      revenue_prev_month: 40000,
      orders_month: 2,
      orders_prev_month: 1,
    });
  });

  it("caps last month's range at its end when this month is longer", async () => {
    await sale(5000, "2026-02-28T20:00:00+08:00");
    await sale(9000, "2026-03-01T01:00:00+08:00"); // this month, never last month's
    const s = await createDashboardService(t.db).summary(
      caller,
      new Date("2026-03-31T12:00:00+08:00")
    );
    expect(s.revenue_prev_month).toBe(5000);
  });

  it("gives 30 WITA days of revenue, oldest first, zero-filled", async () => {
    await sale(100000, "2026-12-11T00:30:00+08:00");
    await sale(25000, "2026-12-10T23:30:00+08:00");
    await sale(8000, "2026-11-12T08:00:00+08:00");
    await sale(999, "2026-11-11T08:00:00+08:00"); // 31 days ago: outside
    const s = await createDashboardService(t.db).summary(
      caller,
      new Date("2026-12-11T10:00:00+08:00")
    );
    expect(s.revenue_daily).toHaveLength(30);
    expect(s.revenue_daily[0]).toEqual({ date: "2026-11-12", amount: 8000 });
    expect(s.revenue_daily.at(-2)).toEqual({ date: "2026-12-10", amount: 25000 });
    expect(s.revenue_daily.at(-1)).toEqual({ date: "2026-12-11", amount: 100000 });
    expect(s.revenue_daily[5]).toEqual({ date: "2026-11-17", amount: 0 });
  });

  it("lists up to 5 tracked variants of active products at 5 or fewer available, lowest first", async () => {
    const low = await seedProduct(t.db, SHOP_A, { onHand: 3, sku: "LOW", slug: "low" });
    await t.db.update(variants).set({ reserved: 1 }).where(eq(variants.id, low.variant.id));
    await seedProduct(t.db, SHOP_A, { onHand: 0, sku: "ZERO", slug: "zero" });
    await seedProduct(t.db, SHOP_A, { onHand: 50, sku: "PLENTY", slug: "plenty" });
    const untracked = await seedProduct(t.db, SHOP_A, { onHand: 0, sku: "FREE", slug: "free" });
    await t.db
      .update(variants)
      .set({ trackStock: false })
      .where(eq(variants.id, untracked.variant.id));
    const archived = await seedProduct(t.db, SHOP_A, { onHand: 1, sku: "OLD", slug: "old" });
    await t.db
      .update(products)
      .set({ status: "archived" })
      .where(eq(products.id, archived.product.id));
    await seedProduct(t.db, SHOP_B, { onHand: 1, sku: "OTHER", slug: "other" });
    const s = await createDashboardService(t.db).summary(caller);
    expect(s.low_stock).toEqual([
      { product_id: expect.any(String), product_name: "Kaos", sku: "ZERO", available: 0 },
      { product_id: low.product.id, product_name: "Kaos", sku: "LOW", available: 2 },
    ]);
  });

  it("lists the 5 newest orders", async () => {
    for (let day = 1; day <= 6; day++) await orderAt(`2026-12-0${day}T09:00:00+08:00`);
    await orderAt("2026-12-09T09:00:00+08:00", "paid", SHOP_B);
    const s = await createDashboardService(t.db).summary(caller);
    expect(s.recent_orders).toHaveLength(5);
    expect(s.recent_orders[0]).toMatchObject({
      status: "pending_payment",
      total: 0,
      buyer_name: "A",
      created_at: new Date("2026-12-06T09:00:00+08:00").toISOString(),
    });
    expect(s.recent_orders[0]).toEqual(
      expect.objectContaining({ id: expect.any(String), number: expect.any(String) })
    );
  });
});
