import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { markTrial, seedConsent, seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { orderRefunds, orders, salesChannels } from "../../../db/schema/index.js";
import { SHIP_DEADLINE_MS } from "../../protection/rules.js";
import { confirmPaid } from "../confirm.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
});
afterEach(() => t.close());

const pay = (id: string, source: "seller" | "channel" = "seller") =>
  confirmPaid(t.db, id, { source, actor: "u1", now: new Date("2026-12-01T03:00:00Z") });

describe("confirmPaid stamps the ship deadline", () => {
  it("gives a paid trial order a 72-hour deadline and protects it", async () => {
    await seedShop(t.db, SHOP_A);
    await markTrial(t.db, SHOP_A);
    await seedConsent(t.db, SHOP_A);
    const o = await pay((await seedOrder(t.db, SHOP_A)).id);
    expect(o.shipDeadlineAt!.getTime() - o.paidAt!.getTime()).toBe(72 * 3_600_000);
    expect(SHIP_DEADLINE_MS).toBe(72 * 3_600_000);
    expect(o.buyerProtected).toBe(true);
  });

  it("gives a graduated shop's order a deadline but no protection", async () => {
    await seedShop(t.db, SHOP_A);
    const o = await pay((await seedOrder(t.db, SHOP_A)).id);
    expect(o.buyerProtected).toBe(false);
    expect(o.shipDeadlineAt).not.toBeNull();
  });

  it("leaves an external channel's order without a deadline or protection", async () => {
    await seedShop(t.db, SHOP_A);
    await markTrial(t.db, SHOP_A);
    const seeded = await seedOrder(t.db, SHOP_A);
    const [shopee] = await t.db
      .insert(salesChannels)
      .values({ shopId: SHOP_A, type: "shopee", name: "Shopee" })
      .returning();
    await t.db.update(orders).set({ channelId: shopee!.id }).where(eq(orders.id, seeded.id));
    const o = await pay(seeded.id, "channel");
    expect(o.shipDeadlineAt).toBeNull();
    expect(o.buyerProtected).toBe(false);
  });
});

describe("order_refunds", () => {
  it("holds one refund row per order", async () => {
    await seedShop(t.db, SHOP_A);
    const o = await seedOrder(t.db, SHOP_A);
    const row = {
      shopId: SHOP_A,
      orderId: o.id,
      amount: 1000,
      provider: "xendit",
      status: "requested" as const,
    };
    await t.db.insert(orderRefunds).values(row);
    await expect(t.db.insert(orderRefunds).values(row)).rejects.toThrow();
  });
});
