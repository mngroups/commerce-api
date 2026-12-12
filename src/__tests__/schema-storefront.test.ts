import { defaultStorefrontConfig } from "@mono/commerce";
import { eq } from "drizzle-orm";
import { shops, storefrontConfigs } from "../db/schema/index.js";
import { withShop } from "../db/with-shop.js";
import { createTestDb } from "./db.js";
import { seedShop } from "./fixtures.js";
import { SHOP_A, SHOP_B } from "./helpers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

const row = (shopId: string) => ({
  shopId,
  draft: defaultStorefrontConfig("Toko"),
  updatedBy: "test",
});

describe("storefront_configs schema", () => {
  it("hides another shop's config under RLS", async () => {
    await t.db.insert(storefrontConfigs).values(row(SHOP_A));
    const seen = await withShop(t.db, SHOP_B, (tx) => tx.select().from(storefrontConfigs));
    expect(seen).toHaveLength(0);
  });

  it("refuses writing another shop's config under RLS", async () => {
    await expect(
      withShop(t.db, SHOP_B, (tx) => tx.insert(storefrontConfigs).values(row(SHOP_A)))
    ).rejects.toThrow();
  });

  it("keeps one config per shop", async () => {
    await t.db.insert(storefrontConfigs).values(row(SHOP_A));
    await expect(t.db.insert(storefrontConfigs).values(row(SHOP_A))).rejects.toThrow();
  });

  it("creates shops as non-demo", async () => {
    const [a] = await t.db.select().from(shops).where(eq(shops.id, SHOP_A));
    expect(a?.isDemo).toBe(false);
  });
});
