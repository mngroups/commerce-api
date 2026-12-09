import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { ledgerEntries } from "../../../db/schema/index.js";
import { paymentEntries, postLedger } from "../ledger.js";

const order = {
  id: "o",
  shopId: "s",
  channelId: "c",
  number: "INV/261209/0001",
  subtotal: 150000,
  discountAmount: 10000,
  shippingCost: 12000,
  total: 152000,
};

describe("ledger", () => {
  it("posts sale, discount, shipping and the platform fee on payment", () => {
    const entries = paymentEntries(order, 250);
    expect(entries.map((e) => [e.type, e.amount])).toEqual([
      ["sale", 150000],
      ["discount", -10000],
      ["shipping_fee", 12000],
      ["platform_fee", -3800],
    ]);
  });

  it("skips zero lines", () => {
    const entries = paymentEntries({ ...order, discountAmount: 0, shippingCost: 0 }, 0);
    expect(entries.map((e) => e.type)).toEqual(["sale"]);
  });

  it("inserts entries", async () => {
    const t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    const o = await seedOrder(t.db, SHOP_A);
    await postLedger(t.db, [{ shopId: SHOP_A, orderId: o.id, type: "sale", amount: 1000 }]);
    await postLedger(t.db, []);
    const rows = await t.db.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, o.id));
    expect(rows).toHaveLength(1);
    await t.close();
  });
});
