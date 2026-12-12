import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { ledgerEntries } from "../../../db/schema/index.js";
import { feeReversal, paymentEntries, postLedger } from "../ledger.js";

const order = {
  id: "o",
  shopId: "s",
  channelId: "c",
  number: "INV/261209/0001",
  subtotal: 150000,
  discountAmount: 10000,
  shippingCost: 12000,
  total: 152000,
  platformFeeBps: 250,
};

describe("ledger", () => {
  it("posts sale, discount, shipping and the platform fee from the order's snapshot", () => {
    const entries = paymentEntries(order);
    expect(entries.map((e) => [e.type, e.amount])).toEqual([
      ["sale", 150000],
      ["discount", -10000],
      ["shipping_fee", 12000],
      ["platform_fee", -3800],
    ]);
  });

  it("skips zero lines", () => {
    const entries = paymentEntries({
      ...order,
      discountAmount: 0,
      shippingCost: 0,
      platformFeeBps: 0,
    });
    expect(entries.map((e) => e.type)).toEqual(["sale"]);
  });

  it("reverses the fee on the refunded amount at the snapshotted rate", () => {
    expect(feeReversal({ ...order, platformFeeBps: 100 }, 380000)).toMatchObject({
      type: "platform_fee",
      amount: 3800,
      orderId: "o",
      externalRef: order.number,
    });
    expect(feeReversal({ ...order, platformFeeBps: 100 }, 50)).toBeNull();
    expect(feeReversal({ ...order, platformFeeBps: 0 }, 380000)).toBeNull();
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
