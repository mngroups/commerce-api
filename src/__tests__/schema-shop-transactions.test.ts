import { eq } from "drizzle-orm";
import { orders, platformInvoices, shops } from "../db/schema/index.js";
import { createTestDb } from "./db.js";
import { seedOrder, seedShop } from "./fixtures.js";
import { SHOP_A } from "./helpers.js";

const FK_VIOLATION = { cause: { code: "23503" } };
let t: Awaited<ReturnType<typeof createTestDb>>;

beforeEach(async () => {
  t = await createTestDb();
});
afterEach(() => t.close());

const invoice = () =>
  t.db
    .insert(platformInvoices)
    .values({ shopId: SHOP_A, period: "2026-11", number: "OMZ/2611/0001", total: 1 });
const removeShop = () => t.db.delete(shops).where(eq(shops.id, SHOP_A));

describe("shops with transactions", () => {
  it("the database refuses to delete a shop with an order", async () => {
    await seedShop(t.db, SHOP_A);
    await seedOrder(t.db, SHOP_A);
    await expect(removeShop()).rejects.toMatchObject(FK_VIOLATION);
    expect(await t.db.select().from(orders)).toHaveLength(1);
  });

  it("the database refuses to delete a shop with a platform invoice", async () => {
    await seedShop(t.db, SHOP_A);
    await invoice();
    await expect(removeShop()).rejects.toMatchObject(FK_VIOLATION);
    expect(await t.db.select().from(platformInvoices)).toHaveLength(1);
  });

  it("an order or invoice cannot name a shop that is gone", async () => {
    await expect(invoice()).rejects.toMatchObject(FK_VIOLATION);
    const { ownStore } = await seedShop(t.db, SHOP_A);
    await removeShop();
    await expect(
      t.db.insert(orders).values({
        shopId: SHOP_A,
        channelId: ownStore.id,
        buyerSnapshot: {},
        number: "X-1",
        status: "pending_payment",
        statusTokenHash: "0".repeat(64),
        subtotal: 0,
        total: 0,
        address: {},
        courier: "flat",
        service: "reguler",
      })
    ).rejects.toMatchObject(FK_VIOLATION);
  });
});
