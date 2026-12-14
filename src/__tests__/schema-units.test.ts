import { eq } from "drizzle-orm";
import {
  orderLines,
  priceLists,
  variantPrices,
  variants,
  variantUnits,
} from "../db/schema/index.js";
import { withShop } from "../db/with-shop.js";
import { createTestDb } from "./db.js";
import { seedOrder, seedProduct, seedShop } from "./fixtures.js";
import { SHOP_A, SHOP_B } from "./helpers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let variantA: string;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
  variantA = (await seedProduct(t.db, SHOP_A)).variant.id;
});
afterEach(() => t.close());

const barcode = (id: string, code: string | null) =>
  t.db.update(variants).set({ barcode: code }).where(eq(variants.id, id));

describe("units, barcodes and price lists", () => {
  it("barcodes are unique per shop", async () => {
    const a2 = (await seedProduct(t.db, SHOP_A, { slug: "celana" })).variant.id;
    const b1 = (await seedProduct(t.db, SHOP_B)).variant.id;
    await barcode(variantA, "8991234567890");
    await barcode(b1, "8991234567890");
    await expect(barcode(a2, "8991234567890")).rejects.toThrow();
    await barcode(a2, null);
    const rows = await t.db.select().from(variants);
    expect(rows.filter((r) => r.barcode === null)).toHaveLength(1);
    expect(rows.every((r) => r.baseUnit === "pcs")).toBe(true);
  });

  it("a unit's factor must be above 1 and its barcode unique per shop", async () => {
    const unit = (u: string, factor: number, code: string | null = null) =>
      t.db
        .insert(variantUnits)
        .values({ shopId: SHOP_A, variantId: variantA, unit: u, factor, barcode: code });
    await expect(unit("pcs", 1)).rejects.toThrow();
    await unit("dus", 40, "1111");
    await expect(unit("dus", 24)).rejects.toThrow();
    await expect(unit("pak", 10, "1111")).rejects.toThrow();
  });

  it("price lists refuse the implicit retail code", async () => {
    await expect(
      t.db.insert(priceLists).values({ shopId: SHOP_A, code: "retail", audience: "all" })
    ).rejects.toThrow();
    await expect(
      t.db
        .insert(priceLists)
        .values({ shopId: SHOP_A, code: "grosir", audience: "everyone" as "all" })
    ).rejects.toThrow();
  });

  it("variant prices are unique per list, unit and minimum quantity", async () => {
    const [list] = await t.db
      .insert(priceLists)
      .values({ shopId: SHOP_A, code: "wholesale", audience: "business" })
      .returning();
    const price = (minQty: number, p = 70000) =>
      t.db.insert(variantPrices).values({
        shopId: SHOP_A,
        variantId: variantA,
        priceListId: list!.id,
        unit: "pcs",
        minQty,
        price: p,
      });
    await price(10);
    await price(50, 65000);
    await expect(price(10, 60000)).rejects.toThrow();
    await expect(price(0)).rejects.toThrow();
    await expect(price(100, -1)).rejects.toThrow();
  });

  it("order lines default to the base unit", async () => {
    const order = await seedOrder(t.db, SHOP_A);
    const [line] = await t.db
      .insert(orderLines)
      .values({
        orderId: order.id,
        shopId: SHOP_A,
        variantId: variantA,
        productName: "Kaos",
        variantLabel: "M",
        sku: "kaos-m",
        unitPrice: 75000,
        qty: 1,
        weightGrams: 200,
        lineTotal: 75000,
      })
      .returning();
    expect(line).toMatchObject({ unit: "pcs", unitFactor: 1, priceList: "retail" });
  });

  it("hides another shop's units, lists and prices under RLS", async () => {
    const [list] = await t.db
      .insert(priceLists)
      .values({ shopId: SHOP_A, code: "wholesale", audience: "business" })
      .returning();
    await t.db
      .insert(variantUnits)
      .values({ shopId: SHOP_A, variantId: variantA, unit: "dus", factor: 40 });
    await t.db.insert(variantPrices).values({
      shopId: SHOP_A,
      variantId: variantA,
      priceListId: list!.id,
      unit: "dus",
      minQty: 1,
      price: 2800000,
    });
    const seen = await withShop(t.db, SHOP_B, async (tx) => [
      ...(await tx.select().from(variantUnits)),
      ...(await tx.select().from(priceLists)),
      ...(await tx.select().from(variantPrices)),
    ]);
    expect(seen).toHaveLength(0);
    const own = await withShop(t.db, SHOP_A, (tx) => tx.select().from(variantPrices));
    expect(own).toHaveLength(1);
  });
});
