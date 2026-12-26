import { eq } from "drizzle-orm";
import { createTestDb } from "../../src/__tests__/db.js";
import {
  categories,
  products,
  shopSubscriptions,
  shops,
  stockMovements,
  variants,
  vouchers,
} from "../../src/db/schema/index.js";
import { DEMO_SHOP_ID, seedDemo } from "../seed-demo-lib.js";

describe("seedDemo", () => {
  it("creates the demo shop once", async () => {
    const t = await createTestDb();
    const first = await seedDemo(t.db);
    expect(first.created).toContain("shop");
    expect((await seedDemo(t.db)).created).toEqual([]);

    const [shop] = await t.db.select().from(shops).where(eq(shops.id, DEMO_SHOP_ID));
    expect(shop).toMatchObject({ slug: "contoh", name: "Toko Contoh", flatShippingCost: 15000 });
    expect(shop?.bankTransfer?.bank).toBe("BCA");
    // A seeded shop works at once: no setup to wait for.
    const [sub] = await t.db.select().from(shopSubscriptions);
    expect(sub?.status).toBe("trial");
    expect(await t.db.select().from(categories)).toHaveLength(2);
    expect(await t.db.select().from(products)).toHaveLength(6);
    const vs = await t.db.select().from(variants);
    expect(vs.length).toBeGreaterThan(6);
    expect(vs.every((v) => v.onHand > 0)).toBe(true);
    expect(await t.db.select().from(stockMovements)).toHaveLength(vs.length);
    expect(await t.db.select().from(vouchers)).toHaveLength(1);
    await t.close();
  });
});
