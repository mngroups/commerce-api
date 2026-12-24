import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  orgWideMembers,
  platformCategories,
  products,
  shopAccess,
  shops,
} from "../db/schema/index.js";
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

describe("org ownership of shops", () => {
  const ORG = "00000000-0000-4000-8000-0000000000aa";

  it("a shop row has org_id", async () => {
    const res = (await t.db.execute(
      sql`select org_id from shops where id = ${SHOP_A}`
    )) as unknown as { rows: { org_id: string }[] };
    expect(res.rows[0]?.org_id).toBe(SHOP_A);
  });

  it("deleting a shop drops its shop_access rows", async () => {
    await t.db.insert(shopAccess).values({ orgId: ORG, userId: "u1", shopId: SHOP_A });
    await t.db.delete(shops).where(eq(shops.id, SHOP_A));
    expect(await t.db.select().from(shopAccess)).toHaveLength(0);
  });

  it("shop_access rejects a duplicate (user, shop)", async () => {
    await t.db.insert(shopAccess).values({ orgId: ORG, userId: "u1", shopId: SHOP_A });
    await expect(
      t.db.insert(shopAccess).values({ orgId: ORG, userId: "u1", shopId: SHOP_A })
    ).rejects.toThrow();
  });

  it("org_wide_members rejects a duplicate (org, user)", async () => {
    await t.db.insert(orgWideMembers).values({ orgId: ORG, userId: "u1" });
    await expect(
      t.db.insert(orgWideMembers).values({ orgId: ORG, userId: "u1" })
    ).rejects.toThrow();
  });
});
