import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { analyticsEvents, orders, shops } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { createAnalyticsService, purgeOldEvents } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

const caller = {
  userId: "u",
  userName: "U",
  shopId: SHOP_A,
  permissions: new Set<string>(),
};
const at = (iso: string, extra: Partial<typeof analyticsEvents.$inferInsert> = {}) =>
  t.db.insert(analyticsEvents).values({
    shopId: SHOP_A,
    type: "page_view",
    visitorId: randomUUID(),
    sessionId: randomUUID(),
    path: "/",
    source: "direct",
    device: "mobile",
    occurredAt: new Date(iso),
    ...extra,
  });
const paidAt = async (iso: string, total: number) => {
  const o = await seedOrder(t.db, SHOP_A);
  await t.db
    .update(orders)
    .set({ status: "paid", paidAt: new Date(iso), total })
    .where(eq(orders.id, o.id));
};

describe("analytics summary", () => {
  it("buckets days in the shop's zone, zero-filled, oldest first", async () => {
    await t.db.update(shops).set({ timezone: "Asia/Jayapura" }).where(eq(shops.id, SHOP_A));
    // 21 Dec 10:00 WIT is "now"; 20 Dec 15:30 UTC is already 21 Dec 00:30 WIT.
    const now = new Date("2026-12-21T01:00:00Z");
    await at("2026-12-20T15:30:00Z");
    await at("2026-12-20T14:30:00Z"); // 20 Dec 23:30 WIT
    await paidAt("2026-12-20T16:00:00Z", 50000);
    const d = await createAnalyticsService(t.db).summary(caller, 7, now);
    expect(d.timezone).toBe("Asia/Jayapura");
    expect(d.daily.map((x) => x.date)).toEqual([
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
      "2026-12-21",
    ]);
    expect(d.daily.at(-1)).toEqual({
      date: "2026-12-21",
      visitors: 1,
      page_views: 1,
      orders: 1,
      revenue: 50000,
    });
    expect(d.daily.at(-2)).toMatchObject({ date: "2026-12-20", visitors: 1 });
    expect(d.daily[0]).toEqual({
      date: "2026-12-15",
      visitors: 0,
      page_views: 0,
      orders: 0,
      revenue: 0,
    });
  });

  it("compares with the same-length period just before", async () => {
    // WITA (default). Current 7 days: 15–21 Dec local; previous: 8–14 Dec.
    const now = new Date("2026-12-21T04:00:00Z");
    const s = randomUUID();
    await at("2026-12-20T02:00:00Z", { sessionId: s });
    await at("2026-12-20T03:00:00Z", { sessionId: s });
    await at("2026-12-10T02:00:00Z");
    await at("2026-12-10T03:00:00Z");
    await at("2026-12-10T04:00:00Z");
    await at("2026-12-07T02:00:00Z"); // before both periods
    await paidAt("2026-12-19T02:00:00Z", 100000);
    await paidAt("2026-12-11T02:00:00Z", 40000);
    await paidAt("2026-12-12T02:00:00Z", 60000);
    const d = await createAnalyticsService(t.db).summary(caller, 7, now);
    expect(d.totals).toEqual({
      visitors: { value: 2, previous: 3 },
      sessions: { value: 1, previous: 3 },
      page_views: { value: 2, previous: 3 },
      orders: { value: 1, previous: 2 },
      revenue: { value: 100000, previous: 100000 },
      conversion_rate: { value: 1, previous: 2 / 3 },
    });
  });

  it("is always advanced in a single-shop deployment", async () => {
    const d = await createAnalyticsService(t.db, { singleShopId: SHOP_A }).summary(caller, 90);
    expect(d.advanced).toBe(true);
    expect(d.sources).toEqual([]);
    expect(d.products).toEqual([]);
  });

  it("is hidden from another shop under RLS", async () => {
    await at(new Date().toISOString());
    const seen = await withShop(t.db, SHOP_B, (tx) => tx.select().from(analyticsEvents));
    expect(seen).toHaveLength(0);
  });
});

describe("purgeOldEvents", () => {
  it("drops events older than 90 days, every shop", async () => {
    const now = new Date("2026-12-21T00:00:00Z");
    await at("2026-09-21T23:00:00Z"); // 90 days, 1 hour ago: gone
    await at("2026-09-22T01:00:00Z"); // under 90 days: kept
    await at("2026-08-01T00:00:00Z", { shopId: SHOP_B });
    expect(await purgeOldEvents(t.db, now)).toBe(2);
    const left = await t.db.select().from(analyticsEvents);
    expect(left.map((r) => r.occurredAt.toISOString())).toEqual(["2026-09-22T01:00:00.000Z"]);
  });
});
