import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { channelListings, stockMovements, variants } from "../../../db/schema/index.js";
import { createCatalogService } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let channelId: string;
const caller = {
  userId: "u",
  userName: "Sari",
  shopId: SHOP_A,
  orgId: SHOP_A,
  orgWide: true,
  permissions: new Set<string>(),
};
beforeEach(async () => {
  t = await createTestDb();
  channelId = (await seedShop(t.db, SHOP_A)).ownStore.id;
  await seedProduct(t.db, SHOP_A, { sku: "OLD-1", slug: "lama", price: 10000 });
});
afterEach(() => t.close());

describe("importProducts", () => {
  it("creates new SKUs, updates existing ones and reports bad rows", async () => {
    const service = createCatalogService(t.db);
    const res = await service.importProducts(
      caller,
      [
        { sku: "N-1", name: "Kaos", price: 50000, stock: 3, options: { Ukuran: "S" } },
        { sku: "N-2", name: "Kaos", price: 50000, stock: 2, options: { Ukuran: "M" } },
        { sku: "N-3", name: "Topi", price: 30000, external_item_id: "SHP-77" },
        { sku: "OLD-1", name: "Lama", price: 12000 },
        { sku: "", name: "Rusak", price: -1 },
      ],
      "csv_shopee",
      channelId
    );
    expect(res).toEqual({
      created: 3,
      updated: 1,
      errors: [{ row: 5, message: expect.any(String) }],
    });
    const [old] = await t.db.select().from(variants).where(eq(variants.sku, "OLD-1"));
    expect(old?.price).toBe(12000);
    const kaos = await t.db.select().from(variants).where(eq(variants.price, 50000));
    expect(new Set(kaos.map((v) => v.productId)).size).toBe(1); // grouped by name
    const moves = await t.db.select().from(stockMovements);
    expect(moves.map((m) => [m.refType, m.qty]).sort()).toEqual([
      ["import", 2],
      ["import", 3],
    ]);
    expect(await t.db.select().from(channelListings)).toMatchObject([{ externalItemId: "SHP-77" }]);
  });
});
