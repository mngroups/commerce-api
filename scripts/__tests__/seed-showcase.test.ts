import { existsSync } from "node:fs";
import { configMediaKeys, storefrontConfigSchema } from "@mono/commerce";
import { and, asc, eq, ne } from "drizzle-orm";
import { createTestDb } from "../../src/__tests__/db.js";
import { seedProduct, seedShop } from "../../src/__tests__/fixtures.js";
import { SHOP_A } from "../../src/__tests__/helpers.js";
import {
  categories,
  productMedia,
  products,
  shops,
  storefrontConfigs,
} from "../../src/db/schema/index.js";
import { SHOWCASE_PHOTOS, SHOWCASE_SHOP_ID, seedShowcase, uploader } from "../seed-showcase-lib.js";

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

describe("seedShowcase with refresh", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let n = 0;
  const upload = vi.fn();
  beforeEach(async () => {
    t = await createTestDb();
    upload.mockReset();
    upload.mockImplementation(
      async (file: string) =>
        `uploads/00000000-0000-4000-8000-${String(++n).padStart(12, "0")}/${file}`
    );
    await seedShowcase(t.db);
  });
  afterEach(() => t.close());

  const refresh = () => seedShowcase(t.db, { refresh: true, upload });
  const catalog = () =>
    t.db
      .select({ name: products.name, status: products.status, key: productMedia.s3Key })
      .from(products)
      .leftJoin(productMedia, eq(productMedia.productId, products.id))
      .where(eq(products.shopId, SHOWCASE_SHOP_ID))
      .orderBy(asc(products.name), asc(productMedia.position));
  const config = async () => {
    const [row] = await t.db
      .select()
      .from(storefrontConfigs)
      .where(eq(storefrontConfigs.shopId, SHOWCASE_SHOP_ID));
    return row!;
  };

  it("leaves an existing shop alone without it", async () => {
    const before = [await catalog(), await config()];
    expect((await seedShowcase(t.db, { upload })).created).toEqual([]);
    expect(upload).not.toHaveBeenCalled();
    expect([await catalog(), await config()]).toEqual(before);
  });

  it("shows only products with a photo of what they are", async () => {
    await refresh();
    const rows = await catalog();
    const active = rows.filter((r) => r.status === "active");
    expect(active.every((r) => r.key)).toBe(true);
    expect([...new Set(active.map((r) => r.name))]).toHaveLength(9);
    expect([...new Set(rows.filter((r) => r.status === "draft").map((r) => r.name))]).toEqual([
      "Bolu Pandan",
      "Kacang Bawang",
      "Keripik Tempe Pedas",
      "Kue Lumpur Kentang",
      "Teh Hijau Gunung",
    ]);
  });

  it("publishes the theme's layouts with photos, picking only visible products", async () => {
    await refresh();
    const published = storefrontConfigSchema.parse((await config()).published);
    expect(published.home.sections.every((s) => s.model === "theme")).toBe(true);
    expect(published.home.sections.filter((s) => s.type === "promo_banner")).toHaveLength(1);
    expect(configMediaKeys(published).map((k) => k.split("/").at(-1))).toEqual([
      "hero.jpg",
      "seduh.jpg",
      "about.jpg",
    ]);
    const picks = published.home.sections.flatMap((s) =>
      s.type === "featured_products" ? s.content.product_ids : []
    );
    const active = await t.db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.shopId, SHOWCASE_SHOP_ID), eq(products.status, "active")));
    const ids = active.map((p) => p.id);
    expect(picks.length).toBeGreaterThan(0);
    expect(picks.every((id) => ids.includes(id))).toBe(true);
  });

  it("uploads each photo once however often it runs", async () => {
    await refresh();
    expect(upload.mock.calls.map(([f]) => f).sort()).toEqual([...SHOWCASE_PHOTOS].sort());
    const before = await catalog();
    const { draft } = await config();
    await refresh();
    expect(upload).toHaveBeenCalledTimes(SHOWCASE_PHOTOS.length);
    expect(await catalog()).toEqual(before);
    expect((await config()).draft).toEqual(draft);
  });

  it("never touches another shop", async () => {
    await seedShop(t.db, SHOP_A);
    await seedProduct(t.db, SHOP_A);
    const others = () => t.db.select().from(products).where(ne(products.shopId, SHOWCASE_SHOP_ID));
    const before = await others();
    await refresh();
    expect(await others()).toEqual(before);
    expect((await t.db.select().from(storefrontConfigs)).map((c) => c.shopId)).toEqual([
      SHOWCASE_SHOP_ID,
    ]);
  });

  it("changes nothing when an upload fails", async () => {
    const before = [await catalog(), await config()];
    upload.mockImplementation(async (file: string) => {
      if (file === "seduh.jpg") throw new Error("storage down");
      return `uploads/00000000-0000-4000-8000-${String(++n).padStart(12, "0")}/${file}`;
    });
    await expect(refresh()).rejects.toThrow("storage down");
    expect([await catalog(), await config()]).toEqual(before);
  });

  it("refuses a refresh without a way to upload", async () => {
    await expect(seedShowcase(t.db, { refresh: true })).rejects.toThrow("upload");
  });
});

describe("uploader", () => {
  const presigned = { upload_uuid: "u", s3_key: "uploads/u/hero.jpg", presign_url: "https://s3/x" };
  const presign = vi.fn(async (_: { size: number }) => presigned);

  it("sends every photo it lists from the repo", async () => {
    const send = vi.fn(async (_u: unknown, _i?: RequestInit) => new Response());
    expect(await uploader({ presign }, send)("hero.jpg")).toBe("uploads/u/hero.jpg");
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("https://s3/x");
    expect(init).toMatchObject({ method: "PUT", headers: { "content-type": "image/jpeg" } });
    expect((init!.body as Uint8Array).byteLength).toBe(presign.mock.calls[0]![0].size);
    for (const f of SHOWCASE_PHOTOS)
      expect(existsSync(new URL(`../showcase-media/${f}`, import.meta.url)), f).toBe(true);
  });

  it("fails when storage refuses the file", async () => {
    const send = async () => new Response(null, { status: 403 });
    await expect(uploader({ presign }, send)("hero.jpg")).rejects.toThrow("hero.jpg");
  });
});
