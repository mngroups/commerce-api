import { defaultStorefrontConfig, type StorefrontConfig } from "@mono/commerce";
import { eq } from "drizzle-orm";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  categories,
  outbox,
  shopSubscriptions,
  storefrontConfigs,
} from "../../../db/schema/index.js";
import type { ThemeOption } from "../schema.js";
import { defaultFor, MESSAGES_STOREFRONT } from "../service.js";

const h = setupApp();
const SETTINGS = ["shop.settings:manage"];

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const call = async (
  method: "GET" | "PUT" | "POST",
  url: string,
  payload?: unknown,
  opts: { perms?: string[]; org?: string } = {}
) =>
  h().app.inject({
    method,
    url,
    payload: payload as object,
    headers: await h().as(opts.perms ?? SETTINGS, opts.org ? { orgId: opts.org } : undefined),
  });

const getConfig = (o?: { perms?: string[]; org?: string }) =>
  call("GET", "/v1/storefront/config", undefined, o);
const save = (c: StorefrontConfig) => call("PUT", "/v1/storefront/config", c);
const publish = () => call("POST", "/v1/storefront/config/publish");

const config = (preset: StorefrontConfig["theme"]["preset"] = "segar"): StorefrontConfig => {
  const c = defaultStorefrontConfig("Toko toko-a");
  return { ...c, theme: { ...c.theme, preset } };
};

describe("GET /v1/storefront/config", () => {
  it("answers the default config before anything is saved", async () => {
    const res = await getConfig();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      draft: defaultFor("Toko toko-a"),
      published: null,
      published_at: null,
      is_demo: false,
    });
  });

  it("needs the settings permission", async () => {
    expect((await getConfig({ perms: [] })).statusCode).toBe(403);
  });
});

describe("PUT /v1/storefront/config", () => {
  it("saves the draft and leaves the published config alone", async () => {
    const c = config();
    c.brand.tagline = "Segar setiap hari";
    const res = await save(c);
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toBe("Draf disimpan");
    const data = (await getConfig()).json().data;
    expect(data.draft.brand.tagline).toBe("Segar setiap hari");
    expect(data.published).toBeNull();
  });

  it("locks presets beyond the plan's theme count", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    const res = await save(config("elegan"));
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(MESSAGES_STOREFRONT.presetLocked("Omza Tumbuh"));
    const data = (await getConfig()).json().data;
    expect(data.allowed_presets).toEqual(["segar"]);
    expect(data.all_presets).toEqual(["segar", "elegan", "hangat", "minimal"]);
    expect(data.custom_domain_allowed).toBe(false);
  });

  it("allows every preset on an unlimited plan", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    expect((await save(config("elegan"))).statusCode).toBe(200);
    expect((await getConfig()).json().data.custom_domain_allowed).toBe(true);
  });

  it("rejects products and categories from another shop", async () => {
    const { product } = await seedProduct(h().db, SHOP_B);
    const [cat] = await h()
      .db.insert(categories)
      .values({ shopId: SHOP_B, slug: "b", name: "B" })
      .returning();
    const withProducts = config();
    withProducts.home.sections.push({
      id: "picks",
      type: "featured_products",
      model: "grid",
      visible: true,
      content: { title: "Pilihan", product_ids: [product.id] },
    });
    const r1 = await save(withProducts);
    expect(r1.statusCode).toBe(422);
    expect(r1.json().message).toBe(MESSAGES_STOREFRONT.badReference);
    const withCats = config();
    withCats.home.sections.push({
      id: "cats",
      type: "featured_categories",
      model: "grid",
      visible: true,
      content: { title: "Kategori", category_ids: [cat!.id] },
    });
    expect((await save(withCats)).statusCode).toBe(422);
  });

  it("accepts the shop's own products", async () => {
    const { product } = await seedProduct(h().db, SHOP_A);
    const c = config();
    c.home.sections.push({
      id: "picks",
      type: "featured_products",
      model: "grid",
      visible: true,
      content: { title: "Pilihan", product_ids: [product.id] },
    });
    expect((await save(c)).statusCode).toBe(200);
  });

  it("never shows one shop's draft to another", async () => {
    const c = config();
    c.brand.tagline = "Rahasia A";
    await save(c);
    const b = (await getConfig({ org: SHOP_B })).json().data;
    expect(b.draft.brand.tagline).toBeUndefined();
  });
});

describe("POST /v1/storefront/config/publish", () => {
  it("publishes the draft and tells the storefront in the same transaction", async () => {
    await save(config());
    const res = await publish();
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toBe("Tampilan toko diterbitkan");
    expect(res.json().data.published).toEqual(config());
    expect(typeof res.json().data.published_at).toBe("string");
    const events = await h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ shopId: SHOP_A, payload: { tags: ["config"] } });
  });

  it("refuses when nothing was saved", async () => {
    const res = await publish();
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_STOREFRONT.nothingToPublish);
  });

  describe("after moving to a plan without the theme", () => {
    const moveDown = () =>
      h()
        .db.update(shopSubscriptions)
        .set({ planCode: "mulai" })
        .where(eq(shopSubscriptions.shopId, SHOP_A));
    const LOCKED = MESSAGES_STOREFRONT.presetLocked("Omza Tumbuh");
    const withTagline = (preset: string, tagline: string) => {
      const c = config(preset);
      c.brand.tagline = tagline;
      return c;
    };
    /** `[id, locked, outside_plan, unlocked_by]` of the first two themes. */
    const picker = async () =>
      (await getConfig())
        .json()
        .data.themes.slice(0, 2)
        .map((t: ThemeOption) => [t.id, t.locked, t.outside_plan, t.unlocked_by]);

    beforeEach(() => seedSubscription(h().db, SHOP_A, { plan: "tumbuh" }));

    it("keeps the live theme editable and publishable, until another one is published", async () => {
      await save(config("elegan"));
      await publish();
      await moveDown();
      expect((await save(withTagline("elegan", "Baru"))).statusCode).toBe(200);
      const res = await publish();
      expect(res.statusCode).toBe(200);
      expect(res.json().data.published.brand.tagline).toBe("Baru");
      expect(await picker()).toEqual([
        ["segar", false, false, null],
        ["elegan", false, true, "Omza Tumbuh"],
      ]);

      // Trying the plan's own theme does not give the live one up yet.
      await save(config("segar"));
      expect((await save(config("elegan"))).statusCode).toBe(200);
      await save(config("segar"));
      await publish();
      const back = await save(config("elegan"));
      expect(back.statusCode).toBe(403);
      expect(back.json().message).toBe(LOCKED);
      expect((await picker())[1]).toEqual(["elegan", true, true, "Omza Tumbuh"]);
    });

    it("keeps a theme that is only in the draft, but does not publish it", async () => {
      await save(config("segar"));
      await publish();
      const [before] = await h().db.select().from(storefrontConfigs);
      await save(config("elegan"));
      await moveDown();
      expect((await save(withTagline("elegan", "Baru"))).statusCode).toBe(200);
      const res = await publish();
      expect(res.statusCode).toBe(403);
      expect(res.json().message).toBe(LOCKED);
      const [after] = await h().db.select().from(storefrontConfigs);
      expect(after?.published?.theme.preset).toBe("segar");
      expect(after?.publishedAt).toEqual(before?.publishedAt);
      expect((await picker())[1]).toEqual(["elegan", false, true, "Omza Tumbuh"]);
    });
  });
});
