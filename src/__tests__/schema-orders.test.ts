import { ledgerEntries, orders, paymentEvents, vouchers } from "../db/schema/index.js";
import { createTestDb } from "./db.js";
import { seedShop } from "./fixtures.js";
import { SHOP_A } from "./helpers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let channelId: string;
beforeEach(async () => {
  t = await createTestDb();
  channelId = (await seedShop(t.db, SHOP_A)).ownStore.id;
});
afterEach(() => t.close());

const order = (number: string, externalOrderId: string | null) => ({
  shopId: SHOP_A,
  channelId,
  externalOrderId,
  buyerSnapshot: { email: "a@x.com" },
  number,
  status: "pending_payment" as const,
  statusTokenHash: number.padEnd(64, "0"),
  subtotal: 100,
  discountAmount: 0,
  shippingCost: 0,
  total: 100,
  address: {},
  courier: "Kurir Toko",
  service: "Reguler",
});

describe("order and money schema", () => {
  it("rejects a duplicate payment event", async () => {
    const e = { provider: "xendit", externalRef: "INV-1", event: "paid", payload: {} };
    await t.db.insert(paymentEvents).values(e);
    await expect(t.db.insert(paymentEvents).values(e)).rejects.toThrow();
  });

  it("rejects a voucher used beyond its quota", async () => {
    const now = new Date();
    await expect(
      t.db.insert(vouchers).values({
        shopId: SHOP_A,
        code: "HEMAT10",
        kind: "percent",
        value: 10,
        quota: 1,
        usedCount: 2,
        startsAt: now,
        endsAt: new Date(now.getTime() + 86_400_000),
      })
    ).rejects.toThrow();
  });

  it("stores the return and cash-on-delivery statuses and the courier ledger types", async () => {
    for (const status of ["awaiting_confirmation", "returning", "returned"] as const)
      await t.db.insert(orders).values({ ...order(`INV/${status}`.slice(0, 20), null), status });
    for (const type of ["courier_cost", "cod_fee"] as const)
      await t.db.insert(ledgerEntries).values({ shopId: SHOP_A, type, amount: -1000 });
  });

  it("stores cod and seller_credit payment methods", async () => {
    await t.db.insert(orders).values({ ...order("INV/5", null), paymentMethod: "cod" });
    await t.db.insert(orders).values({ ...order("INV/6", null), paymentMethod: "seller_credit" });
    await expect(
      t.db.insert(orders).values({ ...order("INV/7", null), paymentMethod: "cash" as "cod" })
    ).rejects.toThrow();
  });

  it("allows many direct orders but one row per external marketplace order", async () => {
    await t.db.insert(orders).values(order("INV/1", null));
    await t.db.insert(orders).values(order("INV/2", null));
    await t.db.insert(orders).values(order("INV/3", "SHP-9"));
    await expect(t.db.insert(orders).values(order("INV/4", "SHP-9"))).rejects.toThrow();
  });
});
