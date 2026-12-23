import { readFileSync } from "node:fs";
import {
  BUILTIN_THEMES,
  defaultStorefrontConfig,
  SECTION_MODELS,
  THEME_LAYOUTS,
  type ThemeManifest,
} from "@mono/commerce";
import { and, eq } from "drizzle-orm";
import { seedShop, seedSubscription } from "../../src/__tests__/fixtures.js";
import { setupApp } from "../../src/__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../src/__tests__/helpers.js";
import { outbox, shopThemes, storefrontConfigs, themeVersions } from "../../src/db/schema/index.js";
import { createStorefrontService } from "../../src/features/storefront/service.js";
import { importTheme } from "../../src/features/themes/import.js";

const EXAMPLE: ThemeManifest = JSON.parse(
  readFileSync(new URL("../fixtures/theme-example.json", import.meta.url), "utf8")
);
const ID = EXAMPLE.id;
const actor = "test";
const h = setupApp({});

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const run = (manifest: unknown, grantSlug?: string) =>
  importTheme(h().db, manifest, { actor, grantSlug });
const versions = () => h().db.select().from(themeVersions).orderBy(themeVersions.version);
const grants = () => h().db.select().from(shopThemes);
const service = () => createStorefrontService(h().db, {});
const caller = (shopId: string) => ({
  userId: "u",
  userName: "u",
  shopId,
  orgId: shopId,
  orgWide: true,
  permissions: new Set<string>(),
});
const configWith = (preset: string) => {
  const c = defaultStorefrontConfig("Toko");
  return { ...c, theme: { ...c.theme, preset } };
};
const save = (shopId: string) => service().saveDraft(caller(shopId), configWith(ID), actor);
const events = () => h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));

async function publishOn(shopId: string) {
  await save(shopId);
  await service().publish(caller(shopId), actor);
  await h().db.delete(outbox);
}

describe("importTheme", () => {
  it("adds a version each time and serves the newest", async () => {
    expect(await run(EXAMPLE, "toko-a")).toEqual({
      id: ID,
      version: 1,
      granted: true,
      refreshed: 0,
    });
    await publishOn(SHOP_A);
    expect((await service().storeView(SHOP_A)).theme).toEqual(EXAMPLE);

    const next = { ...EXAMPLE, name: "Samudra Dua" };
    expect((await run(next)).version).toBe(2);
    expect((await service().storeView(SHOP_A)).theme).toEqual(next);
    expect((await versions()).map((v) => v.manifest)).toEqual([EXAMPLE, next]);
  });

  it("gives two imports at once two versions", async () => {
    const both = await Promise.all([run(EXAMPLE), run(EXAMPLE)]);
    expect(both.map((r) => r.version).sort()).toEqual([1, 2]);
  });

  it("refuses a built-in id, a broken manifest and an unknown shop, writing nothing", async () => {
    await expect(run({ ...EXAMPLE, id: "segar" })).rejects.toThrow("bawaan");
    await expect(run({ ...EXAMPLE, css: "body{}" })).rejects.toThrow("css");
    const pale = structuredClone(EXAMPLE);
    pale.tokens.light.text = "#eeeeee";
    await expect(run(pale)).rejects.toThrow("tokens.light.text");
    await expect(run(EXAMPLE, "tidak-ada")).rejects.toThrow("tidak-ada");
    expect(await versions()).toEqual([]);
    expect(await grants()).toEqual([]);
  });

  it("grants once, to that shop only", async () => {
    await run(EXAMPLE, "toko-a");
    await run(EXAMPLE, "toko-a");
    expect(await grants()).toHaveLength(1);
    expect((await service().get(caller(SHOP_A))).themes.at(-1)).toEqual({
      id: ID,
      name: "Samudra",
      description: EXAMPLE.description,
      brand_color: EXAMPLE.brand_color,
      palette: EXAMPLE.tokens.light,
      locked: false,
      outside_plan: false,
      unlocked_by: null,
      custom: true,
    });
    expect((await service().get(caller(SHOP_B))).themes.map((t) => t.id)).not.toContain(ID);
    await expect(save(SHOP_B)).rejects.toMatchObject({ code: 403 });
  });

  it("keeps a granted theme open on the smallest plan", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    await run(EXAMPLE, "toko-a");
    expect((await save(SHOP_A)).draft.theme.preset).toBe(ID);
  });

  it("keeps the store on a theme whose grant was removed, but not the next save", async () => {
    await run(EXAMPLE, "toko-a");
    await publishOn(SHOP_A);
    await h()
      .db.delete(shopThemes)
      .where(and(eq(shopThemes.shopId, SHOP_A), eq(shopThemes.themeId, ID)));
    expect((await service().storeView(SHOP_A)).theme).toEqual(EXAMPLE);
    await expect(save(SHOP_A)).rejects.toMatchObject({ code: 403 });
  });

  it("renders Segar for a stored manifest that no longer parses, and stops offering it", async () => {
    await run(EXAMPLE, "toko-a");
    await publishOn(SHOP_A);
    await h()
      .db.update(themeVersions)
      .set({ manifest: { ...EXAMPLE, layout: {} } as unknown as ThemeManifest });
    expect((await service().storeView(SHOP_A)).theme).toEqual(BUILTIN_THEMES.segar);
    expect((await service().get(caller(SHOP_A))).themes.map((t) => t.id)).not.toContain(ID);
  });

  it("refreshes each store that published the theme, once", async () => {
    await run(EXAMPLE, "toko-a");
    await run(EXAMPLE, "toko-b");
    await publishOn(SHOP_A);
    await save(SHOP_B); // a draft only: its buyers do not see the theme yet
    await h().db.delete(outbox);
    expect((await run(EXAMPLE)).refreshed).toBe(1);
    expect(await events()).toMatchObject([{ shopId: SHOP_A, payload: { tags: ["config"] } }]);
  });

  it("ships an example that differs from every built-in", () => {
    for (const b of Object.values(BUILTIN_THEMES)) expect(EXAMPLE.layout).not.toEqual(b.layout);
    expect(THEME_LAYOUTS.hero).toContain(EXAMPLE.layout.hero);
  });
});

describe("a shop that never saved its look", () => {
  it("starts on the theme's own layouts, without a hero photo", async () => {
    const { config } = await service().storeView(SHOP_A);
    expect(config.home.sections).toHaveLength(Object.keys(SECTION_MODELS).length);
    for (const s of config.home.sections)
      expect(s.model).toBe(s.type === "contact" ? "whatsapp_card" : "theme");
    expect(config.home.sections[0]!.content).not.toHaveProperty("image_key");
    expect(await h().db.select().from(storefrontConfigs)).toEqual([]);
  });
});
