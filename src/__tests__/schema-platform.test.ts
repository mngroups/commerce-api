import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { platformCategories, products } from "../db/schema/index.js";
import { createTestDb } from "./db.js";
import { seedPlatformCategory, seedProduct, seedShop } from "./fixtures.js";
import { SHOP_A } from "./helpers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

describe("platform categories", () => {
  it("seeds two roots with four children each", async () => {
    const rows = await t.db.select().from(platformCategories);
    const slug = new Map(rows.map((r) => [r.id, r.slug]));
    const tree = Object.fromEntries(
      rows
        .filter((r) => r.parentId === null)
        .map((root) => [
          root.slug,
          rows
            .filter((c) => c.parentId === root.id)
            .sort((a, b) => a.position - b.position)
            .map((c) => slug.get(c.id)),
        ])
    );
    expect(tree).toEqual({
      fashion: ["pakaian-wanita", "pakaian-pria", "muslim", "tas-aksesoris"],
      "makanan-minuman": ["makanan-ringan", "kue-roti", "minuman", "bumbu-bahan"],
    });
    expect(rows).toHaveLength(10);
  });

  it("a product's platform category must exist", async () => {
    const { product } = await seedProduct(t.db, SHOP_A);
    await expect(
      t.db
        .update(products)
        .set({ platformCategoryId: randomUUID() })
        .where(eq(products.id, product.id))
    ).rejects.toThrow();
    const id = await seedPlatformCategory(t.db);
    await t.db.update(products).set({ platformCategoryId: id }).where(eq(products.id, product.id));
  });

  it("deleting a category clears it from products", async () => {
    const { product } = await seedProduct(t.db, SHOP_A);
    const id = await seedPlatformCategory(t.db);
    await t.db.update(products).set({ platformCategoryId: id }).where(eq(products.id, product.id));
    await t.db.delete(platformCategories).where(eq(platformCategories.id, id));
    const [row] = await t.db.select().from(products).where(eq(products.id, product.id));
    expect(row?.platformCategoryId).toBeNull();
  });

  it("the search index exists", async () => {
    const res = (await t.db.execute(
      sql`select indexdef from pg_indexes where indexname = 'products_search_idx'`
    )) as unknown as { rows: { indexdef: string }[] };
    expect(res.rows[0]?.indexdef).toMatch(/gin/i);
    expect(res.rows[0]?.indexdef).toContain("to_tsvector('simple'");
  });
});
