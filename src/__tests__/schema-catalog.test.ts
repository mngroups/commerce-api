import { eq } from "drizzle-orm";
import { channelListings, variants } from "../db/schema/index.js";
import { createTestDb } from "./db.js";
import { seedProduct, seedShop } from "./fixtures.js";
import { SHOP_A, SHOP_B } from "./helpers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

describe("catalog schema", () => {
  it("keeps product slugs unique per shop only", async () => {
    await seedProduct(t.db, SHOP_A, { slug: "kaos", sku: "a1" });
    await expect(seedProduct(t.db, SHOP_A, { slug: "kaos", sku: "a2" })).rejects.toThrow();
    await expect(seedProduct(t.db, SHOP_B, { slug: "kaos", sku: "b1" })).resolves.toBeDefined();
  });

  it("rejects a variant reserving more than it has on hand", async () => {
    const { variant } = await seedProduct(t.db, SHOP_A, { onHand: 2 });
    await expect(
      t.db.update(variants).set({ reserved: 3 }).where(eq(variants.id, variant.id))
    ).rejects.toThrow();
  });

  it("rejects a duplicate marketplace item on one channel", async () => {
    const { variant } = await seedProduct(t.db, SHOP_A);
    const [channel] = await t.db.query.salesChannels.findMany({
      where: (c, { and, eq: e }) => and(e(c.shopId, SHOP_A), e(c.type, "own_store")),
    });
    const row = {
      shopId: SHOP_A,
      // biome-ignore lint/style/noNonNullAssertion: seeded above
      channelId: channel!.id,
      variantId: variant.id,
      externalItemId: "SHP-1",
    };
    await t.db.insert(channelListings).values(row);
    await expect(t.db.insert(channelListings).values(row)).rejects.toThrow();
  });
});
