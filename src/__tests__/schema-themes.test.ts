import { BUILTIN_THEMES } from "@mono/commerce";
import { shopThemes, themeVersions } from "../db/schema/index.js";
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

const grant = (shopId: string) => ({ shopId, themeId: "toko-ani", grantedBy: "test" });
const version = {
  themeId: "toko-ani",
  version: 1,
  manifest: { ...BUILTIN_THEMES.segar, id: "toko-ani" },
  createdBy: "test",
};

describe("theme tables", () => {
  it("hides another shop's grant under RLS", async () => {
    await t.db.insert(shopThemes).values(grant(SHOP_A));
    const seen = (shop: string) => withShop(t.db, shop, (tx) => tx.select().from(shopThemes));
    expect(await seen(SHOP_A)).toHaveLength(1);
    expect(await seen(SHOP_B)).toHaveLength(0);
  });

  const denied = { cause: { message: expect.stringContaining("permission denied") } };

  it("never lets a shop grant itself a theme or write a manifest", async () => {
    await expect(
      withShop(t.db, SHOP_A, (tx) => tx.insert(shopThemes).values(grant(SHOP_A)))
    ).rejects.toMatchObject(denied);
    await expect(
      withShop(t.db, SHOP_A, (tx) => tx.insert(themeVersions).values(version))
    ).rejects.toMatchObject(denied);
  });

  it("keeps one row per theme and version", async () => {
    await t.db.insert(themeVersions).values(version);
    await expect(t.db.insert(themeVersions).values(version)).rejects.toThrow();
  });
});
