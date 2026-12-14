import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import {
  seedPlatformCategory,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { products, shops } from "../../../db/schema/index.js";
import { withSystem } from "../../../db/with-shop.js";
import { isMallEligible } from "../eligibility.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

// system: the test reads across shops like the mall does.
const eligible = () => withSystem(t.db, (tx) => isMallEligible(tx, SHOP_A));
async function categorised(status: "active" | "draft" = "active") {
  const { product } = await seedProduct(t.db, SHOP_A);
  await t.db
    .update(products)
    .set({ platformCategoryId: await seedPlatformCategory(t.db), status })
    .where(eq(products.id, product.id));
}

describe("mall eligibility", () => {
  it("is false without a subscription", async () => {
    await categorised();
    expect(await eligible()).toBe(false);
  });

  it("is true on trial with an active categorised product", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "trial" });
    await categorised();
    expect(await eligible()).toBe(true);
  });

  it("is false for the demo shop", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "trial" });
    await categorised();
    await t.db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect(await eligible()).toBe(false);
  });

  it("is false when past due", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "past_due" });
    await categorised();
    expect(await eligible()).toBe(false);
  });

  it("is false with only a draft categorised product", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "active" });
    await categorised("draft");
    expect(await eligible()).toBe(false);
  });

  it("is false when no product has a platform category", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "active" });
    await seedProduct(t.db, SHOP_A);
    expect(await eligible()).toBe(false);
  });

  it("is false for a suspended shop", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "active" });
    await categorised();
    await t.db.update(shops).set({ status: "suspended" }).where(eq(shops.id, SHOP_A));
    expect(await eligible()).toBe(false);
  });
});
