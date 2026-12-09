import { sql } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import { seedProduct, seedShop } from "../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../__tests__/helpers.js";
import { products } from "../schema/index.js";
import { withShop, withSystem } from "../with-shop.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await withSystem(t.db, async (tx) => {
    await seedShop(tx, SHOP_A);
    await seedShop(tx, SHOP_B);
    await seedProduct(tx, SHOP_A, { slug: "a", sku: "a" });
    await seedProduct(tx, SHOP_B, { slug: "b", sku: "b" });
  });
});
afterEach(() => t.close());

describe("withShop (row-level security)", () => {
  it("sees only its own shop's rows even without a where clause", async () => {
    const rows = await withShop(t.db, SHOP_A, (tx) => tx.select().from(products));
    expect(rows.map((r) => r.slug)).toEqual(["a"]);
  });

  it("refuses to write a row for another shop", async () => {
    await expect(
      withShop(t.db, SHOP_A, (tx) =>
        tx.insert(products).values({ shopId: SHOP_B, slug: "x", name: "X" })
      )
    ).rejects.toThrow();
  });

  it("sees nothing when the shop setting is empty", async () => {
    const rows = await withShop(t.db, "", (tx) => tx.select().from(products));
    expect(rows).toEqual([]);
  });

  it("drops the role and setting when the transaction ends", async () => {
    await withShop(t.db, SHOP_A, async () => undefined);
    const res = (await t.db.execute(sql`select current_user as u`)) as unknown as {
      rows: { u: string }[];
    };
    expect(res.rows[0]?.u).not.toBe("commerce_app");
  });

  it("withSystem sees every shop", async () => {
    const rows = await withSystem(t.db, (tx) => tx.select().from(products));
    expect(rows).toHaveLength(2);
  });
});
