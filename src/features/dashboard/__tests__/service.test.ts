import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { orders } from "../../../db/schema/index.js";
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

const caller = { userId: "u", userName: "owner", shopId: SHOP_A, permissions: new Set<string>() };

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
});
