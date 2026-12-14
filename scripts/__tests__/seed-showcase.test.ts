import { storefrontConfigSchema } from "@mono/commerce";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../src/__tests__/db.js";
import { categories, products, shops, storefrontConfigs } from "../../src/db/schema/index.js";
import { SHOWCASE_SHOP_ID, seedShowcase } from "../seed-showcase-lib.js";

describe("seedShowcase", () => {
  it("creates the demo shop, its catalog and a published config once", async () => {
    const t = await createTestDb();
    expect((await seedShowcase(t.db)).created).toContain("shop");
    expect((await seedShowcase(t.db)).created).toEqual([]);

    const all = await t.db.select().from(shops);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      id: SHOWCASE_SHOP_ID,
      slug: "demo",
      name: "Toko Contoh Omza",
      isDemo: true,
    });
    const where = eq(categories.shopId, SHOWCASE_SHOP_ID);
    expect(await t.db.select().from(categories).where(where)).toHaveLength(3);
    expect(
      await t.db.select().from(products).where(eq(products.shopId, SHOWCASE_SHOP_ID))
    ).toHaveLength(12);

    const configs = await t.db.select().from(storefrontConfigs);
    expect(configs).toHaveLength(1);
    const published = storefrontConfigSchema.parse(configs[0].published);
    const types = published.home.sections.map((s) => s.type);
    expect(types).toEqual([
      "hero",
      "featured_products",
      "featured_categories",
      "new_arrivals",
      "usp",
      "testimonials",
      "about",
    ]);
    expect(published.home.sections[0]).toMatchObject({ type: "hero", model: "minimal" });
    // No WhatsApp: a made-up number may belong to a real person.
    expect(published.footer.socials.whatsapp).toBeUndefined();
    await t.close();
  });
});
