import { BUILTIN_THEMES, defaultStorefrontConfig, type StorefrontConfig } from "@mono/commerce";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import type { ThemeOption } from "../schema.js";
import { MESSAGES_STOREFRONT } from "../service.js";

const SECRET = "p".repeat(32);
const h = setupApp({ PLATFORM_HOST_SUFFIX: ".omza.mngroup.id", STOREFRONT_PREVIEW_SECRET: SECRET });
const IMG = (n: number) => `uploads/00000000-0000-4000-8000-00000000000${n}/foto.jpg`;

beforeEach(() => seedShop(h().db, SHOP_A));

const call = async (method: "GET" | "PUT" | "POST", url: string, payload?: unknown) =>
  h().app.inject({
    method,
    url,
    payload: payload as object,
    headers: await h().as(["shop.settings:manage"]),
  });
const options = async (): Promise<ThemeOption[]> =>
  (await call("GET", "/v1/storefront/config")).json().data.themes;
const store = async (headers = {}) =>
  (
    await h().app.inject({
      method: "GET",
      url: "/store/v1/storefront",
      headers: { "x-shop-host": "toko-a.omza.mngroup.id", ...headers },
    })
  ).json().data;
const config = (preset: string): StorefrontConfig => {
  const c = defaultStorefrontConfig("Toko toko-a");
  return { ...c, theme: { ...c.theme, preset } };
};
const save = (c: StorefrontConfig) => call("PUT", "/v1/storefront/config", c);

describe("themes a seller can pick", () => {
  it("lists every theme with what a picker shows, locked beyond the plan", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    const themes = await options();
    expect(themes.map((t) => [t.id, t.locked, t.unlocked_by])).toEqual([
      ["segar", false, null],
      ["elegan", true, "Omza Tumbuh"],
      ["hangat", true, "Omza Tumbuh"],
      ["minimal", true, "Omza Tumbuh"],
    ]);
    const { name, description, brand_color, tokens } = BUILTIN_THEMES.segar;
    expect(themes[0]).toEqual({
      id: "segar",
      name,
      description,
      brand_color,
      palette: tokens.light,
      locked: false,
      outside_plan: false,
      unlocked_by: null,
      custom: false,
    });
  });

  it("unlocks every theme on an unlimited plan, and only the first without a subscription", async () => {
    expect((await options()).filter((t) => !t.locked).map((t) => t.id)).toEqual(["segar"]);
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    expect((await options()).some((t) => t.locked)).toBe(false);
  });

  it("refuses a theme that does not exist", async () => {
    const res = await save(config("toko-lain-2027"));
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(MESSAGES_STOREFRONT.themeUnavailable);
    expect(MESSAGES_STOREFRONT.themeUnavailable).toBe("Tema ini tidak tersedia untuk toko ini");
  });
});

describe("the theme a storefront renders", () => {
  it("comes with the config, the draft's in a preview", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "multichannel" });
    expect((await store()).theme).toEqual(BUILTIN_THEMES.segar);
    await save(config("elegan"));
    const { token } = (await call("POST", "/v1/storefront/preview-token")).json().data;
    expect((await store({ "x-preview-token": token })).theme).toEqual(BUILTIN_THEMES.elegan);
    expect((await store()).theme).toEqual(BUILTIN_THEMES.segar);
    await call("POST", "/v1/storefront/config/publish");
    expect((await store()).theme).toEqual(BUILTIN_THEMES.elegan);
  });

  it("keeps the promo's words and the about photo through save, publish and read", async () => {
    const c = config("segar");
    const promo = {
      image_key: IMG(1),
      href: "/p",
      title: "Paket",
      text: "Hemat",
      cta_label: "Lihat",
    };
    const about = { title: "Tentang", text: "Kami", image_key: IMG(2) };
    c.home.sections.push(
      { id: "promo", type: "promo_banner", model: "theme", visible: true, content: promo },
      { id: "about-2", type: "about", model: "theme", visible: true, content: about }
    );
    expect((await save(c)).statusCode).toBe(200);
    await call("POST", "/v1/storefront/config/publish");
    const { config: read, media } = await store();
    expect(read.home.sections.slice(-2)).toEqual(c.home.sections.slice(-2));
    expect(Object.keys(media)).toEqual([IMG(1), IMG(2)]);
  });
});
