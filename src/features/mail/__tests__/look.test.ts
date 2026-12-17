import { BUILTIN_THEMES, contrastRatio, defaultStorefrontConfig } from "@mono/commerce";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { shops, storefrontConfigs } from "../../../db/schema/index.js";
import { loadLook, lookOf, OMZA_LOOK } from "../look.js";

const KEY = "shops/a/logo.png";
const config = (brand = "#b45309", mode: "light" | "dark" | "system" = "light") => {
  const c = defaultStorefrontConfig("Toko Kopi");
  return { ...c, theme: { preset: "hangat" as const, brand_color: brand, mode } };
};
const shop = { name: "Toko Kopi", isDemo: false };
const look = (c = config(), s = shop) =>
  lookOf({ shop: s, config: c, theme: BUILTIN_THEMES.hangat });

describe("lookOf", () => {
  it("takes page, heading font, corners and brand from the shop's theme", () => {
    expect(look()).toMatchObject({
      name: "Toko Kopi",
      mode: "light",
      page: "#fff8f1",
      text: "#2b1708",
      line: "#ecd8c3",
      button: "#b45309",
      onButton: "#ffffff",
      buttonRadius: 999,
      heading: { family: "Nunito", weight: 900 },
      logo: null,
      credit: true,
    });
  });

  it("uses the dark palette only for a shop that is always dark", () => {
    expect(look(config("#b45309", "dark"))).toMatchObject({
      mode: "dark",
      page: BUILTIN_THEMES.hangat.tokens.dark.background,
    });
    expect(look(config("#b45309", "system")).mode).toBe("light");
  });

  it("keeps button and footer text readable on any brand colour", () => {
    for (const brand of ["#ffff00", "#ffffff", "#000000", "#16a34a", "#f97316"]) {
      for (const mode of ["light", "dark"] as const) {
        const l = look(config(brand, mode));
        expect(contrastRatio(l.onButton, l.button), brand).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(l.onFooter, l.footer), brand).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("shows the shop's logo only when it has a web address", () => {
    const c = { ...config(), brand: { logo_key: KEY } };
    const input = { shop, config: c, theme: BUILTIN_THEMES.hangat };
    expect(lookOf({ ...input, mediaBaseUrl: "https://cdn.x/" }).logo).toBe(`https://cdn.x/${KEY}`);
    expect(lookOf(input).logo).toBeNull();
  });

  it("dresses the demo shop in Omza's logo", () => {
    expect(look(config(), { ...shop, isDemo: true }).logo).toBe("omza");
  });

  it("prefers the tagline over the about text in the footer", () => {
    const c = { ...config(), footer: { ...config().footer, about: "Tentang" } };
    expect(look(c).line2).toBe("Tentang");
    expect(look({ ...c, brand: { tagline: "Kopi pagi" } }).line2).toBe("Kopi pagi");
  });
});

describe("loadLook", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  beforeEach(async () => {
    t = await createTestDb();
    await seedShop(t.db, SHOP_A);
  });
  afterEach(() => t.close());

  it("reads the published config, never the draft", async () => {
    await t.db
      .insert(storefrontConfigs)
      .values({ shopId: SHOP_A, draft: config("#ff0000"), published: config(), updatedBy: "x" });
    expect((await loadLook(t.db, SHOP_A)).button).toBe("#b45309");
  });

  it("falls back to the default theme for a shop with none or a broken one", async () => {
    expect(await loadLook(t.db, SHOP_A)).toMatchObject({ name: "Toko toko-a", button: "#16a34a" });
    await t.db
      .insert(storefrontConfigs)
      .values({ shopId: SHOP_A, draft: config(), published: {} as never, updatedBy: "x" });
    expect((await loadLook(t.db, SHOP_A)).button).toBe("#16a34a");
  });

  it("is Omza's own look without a shop", async () => {
    expect(await loadLook(t.db, null)).toEqual(OMZA_LOOK);
    expect(await loadLook(t.db, SHOP_B)).toEqual(OMZA_LOOK);
    await t.db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect((await loadLook(t.db, SHOP_A)).logo).toBe("omza");
  });
});
