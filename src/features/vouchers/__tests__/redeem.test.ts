import { createTestDb } from "../../../__tests__/db.js";
import { seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { voucherRedemptions, vouchers } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { redeem } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

const now = new Date();
async function voucher(patch: Partial<typeof vouchers.$inferInsert> = {}) {
  await t.db.insert(vouchers).values({
    shopId: SHOP_A,
    code: "HEMAT",
    kind: "fixed",
    value: 10000,
    startsAt: new Date(now.getTime() - 60_000),
    endsAt: new Date(now.getTime() + 60_000),
    ...patch,
  });
}
const order = async () => (await seedOrder(t.db, SHOP_A)).id;
const run = (orderId: string, buyerEmail = "a@x.com") =>
  withShop(t.db, SHOP_A, (tx) =>
    redeem(tx, { shopId: SHOP_A, code: "hemat", orderId, buyerEmail, subtotal: 50000, now })
  );

describe("redeem", () => {
  it("counts the use and enforces the per-buyer limit", async () => {
    await voucher();
    expect(await run(await order(), "A@x.com")).toMatchObject({ amount: 10000 });
    await expect(run(await order())).rejects.toMatchObject({
      code: 422,
      message: "Voucher ini sudah kamu pakai",
    });
    expect(await t.db.select().from(voucherRedemptions)).toHaveLength(1);
    expect((await t.db.select().from(vouchers))[0]?.usedCount).toBe(1);
  });

  it("enforces the quota", async () => {
    await voucher({ quota: 1, perBuyerLimit: 5 });
    await run(await order(), "a@x.com");
    await expect(run(await order(), "b@x.com")).rejects.toMatchObject({
      code: 422,
      message: "Kuota voucher sudah habis",
    });
  });

  it("says when a voucher has ended", async () => {
    await voucher({ endsAt: new Date(now.getTime() - 1000) });
    await expect(run(await order())).rejects.toMatchObject({
      code: 422,
      message: "Voucher sudah berakhir",
    });
  });

  it("refuses an unknown code", async () => {
    await expect(run(await order())).rejects.toMatchObject({
      code: 422,
      message: "Voucher tidak berlaku",
    });
  });
});
