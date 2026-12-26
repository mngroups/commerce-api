import { readFile } from "node:fs/promises";
import {
  configMediaKeys,
  type StorefrontConfig,
  type StorefrontSection,
  storefrontConfigSchema,
} from "@mono/commerce";
import { and, eq, sql } from "drizzle-orm";
import type { Presigner } from "../src/app.js";
import type { ShopCaller } from "../src/auth-context.js";
import type { Db } from "../src/db/client.js";
import {
  categories,
  productMedia,
  products,
  shops,
  storefrontConfigs,
} from "../src/db/schema/index.js";
import { createCatalogService } from "../src/features/catalog/service.js";
import { createShopsRepository } from "../src/features/shops/repository.js";
import { createShopsService } from "../src/features/shops/service.js";
import { createStorefrontService } from "../src/features/storefront/service.js";
import { slugify } from "../src/lib/slug.js";

/** The Omza showcase shop, served at `demo.omza.mngroup.id` (slug `demo` is reserved for it). */
export const SHOWCASE_SHOP_ID = "00000000-0000-4000-8000-00000000000d";

type Item = { name: string; category: string; price: number; sizes: string[]; stock: number };

const CATEGORIES = ["Kopi", "Teh", "Camilan"];
const PRODUCTS: Item[] = [
  {
    name: "Kopi Gayo Arabika",
    category: "Kopi",
    price: 85000,
    sizes: ["250 g", "500 g"],
    stock: 20,
  },
  {
    name: "Kopi Toraja Kalosi",
    category: "Kopi",
    price: 90000,
    sizes: ["250 g", "500 g"],
    stock: 15,
  },
  { name: "Kopi Robusta Lampung", category: "Kopi", price: 55000, sizes: ["250 g"], stock: 30 },
  { name: "Kopi Susu Botol", category: "Kopi", price: 22000, sizes: ["250 ml"], stock: 40 },
  { name: "Teh Melati Tubruk", category: "Teh", price: 25000, sizes: ["100 g"], stock: 35 },
  { name: "Teh Hijau Gunung", category: "Teh", price: 45000, sizes: ["100 g"], stock: 20 },
  { name: "Teh Rempah Jahe", category: "Teh", price: 38000, sizes: ["20 kantong"], stock: 25 },
  { name: "Teh Hitam Kayu Aro", category: "Teh", price: 42000, sizes: ["100 g"], stock: 0 },
  { name: "Kue Lumpur Kentang", category: "Camilan", price: 30000, sizes: ["Isi 6"], stock: 12 },
  { name: "Keripik Tempe Pedas", category: "Camilan", price: 18000, sizes: ["150 g"], stock: 50 },
  { name: "Bolu Pandan", category: "Camilan", price: 65000, sizes: ["Utuh"], stock: 8 },
  { name: "Kacang Bawang", category: "Camilan", price: 20000, sizes: ["200 g"], stock: 45 },
];

/** Added by a refresh: snacks whose photo shows the snack itself. */
const REFRESH_PRODUCTS: Item[] = [
  { name: "Kue Kering Cokelat", category: "Camilan", price: 30000, sizes: ["250 g"], stock: 18 },
  { name: "Kue Lapis Cokelat", category: "Camilan", price: 65000, sizes: ["Utuh"], stock: 8 },
];

/** Product → its photos in `showcase-media/`. A product that is not here becomes a draft. */
const PRODUCT_PHOTOS: Record<string, string[]> = {
  "Kopi Gayo Arabika": ["gayo.jpg", "biji.jpg"],
  "Kopi Toraja Kalosi": ["toraja.jpg"],
  "Kopi Robusta Lampung": ["robusta.jpg"],
  "Kopi Susu Botol": ["susu.jpg"],
  "Teh Melati Tubruk": ["teh.jpg"],
  "Teh Rempah Jahe": ["rempah.jpg"],
  "Teh Hitam Kayu Aro": ["tehes.jpg"],
  "Kue Kering Cokelat": ["kue.jpg"],
  "Kue Lapis Cokelat": ["lapis.jpg"],
};
const PAGE_PHOTOS = { hero: "hero.jpg", promo: "seduh.jpg", about: "about.jpg" };

/** Every photo a refresh uploads. */
export const SHOWCASE_PHOTOS = [
  ...Object.values(PAGE_PHOTOS),
  ...Object.values(PRODUCT_PHOTOS).flat(),
];

/** Uploads one photo file and answers its media key. */
export type Upload = (file: string) => Promise<string>;

/** Uploads the way the admin does: presign, then PUT the file to storage. */
export function uploader(
  presigner: Pick<Presigner, "presign">,
  send: typeof fetch = fetch,
  folder = "showcase-media"
): Upload {
  return async (file) => {
    const body = await readFile(new URL(`./${folder}/${file}`, import.meta.url));
    const contentType = "image/jpeg";
    const { s3_key, presign_url } = await presigner.presign({
      filename: file,
      contentType,
      size: body.byteLength,
      maxBytes: body.byteLength,
      allowedTypes: [contentType],
    });
    const res = await send(presign_url, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: new Uint8Array(body),
    });
    if (!res.ok) throw new Error(`Unggah ${file} gagal (${res.status})`);
    if (!s3_key) throw new Error(`Unggah ${file} tidak memberi kunci`);
    return s3_key;
  };
}

/**
 * The showcase's homepage: every section type except promo_banner (it needs an image) and
 * contact (no WhatsApp number: a made-up one may belong to a real person).
 */
export function showcaseConfig(productIds: string[], categoryIds: string[]): StorefrontConfig {
  return storefrontConfigSchema.parse({
    version: 1,
    theme: { preset: "hangat", brand_color: "#b45309", mode: "light" },
    brand: {
      tagline: "Kopi, teh dan camilan pilihan dari seluruh Nusantara",
      announcement: {
        text: "Ini toko contoh Omza: coba ganti tampilannya lewat tombol di kanan bawah.",
      },
    },
    home: {
      sections: [
        {
          id: "hero",
          type: "hero",
          model: "minimal",
          visible: true,
          content: {
            title: "Seduhan hangat untuk setiap pagi",
            subtitle: "Biji kopi, daun teh dan camilan rumahan, dikirim dari toko kecil kami.",
            cta_label: "Lihat produk",
            cta_href: "/produk",
          },
        },
        {
          id: "pilihan",
          type: "featured_products",
          model: "grid",
          visible: true,
          content: { title: "Pilihan minggu ini", product_ids: productIds.slice(0, 4) },
        },
        {
          id: "kategori",
          type: "featured_categories",
          model: "grid",
          visible: true,
          content: { title: "Belanja per kategori", category_ids: categoryIds },
        },
        {
          id: "terbaru",
          type: "new_arrivals",
          model: "carousel",
          visible: true,
          content: { title: "Baru datang", limit: 8 },
        },
        {
          id: "keunggulan",
          type: "usp",
          model: "icons",
          visible: true,
          content: {
            items: [
              { title: "Sangrai mingguan", text: "Biji kopi disangrai tiap Senin" },
              { title: "Kirim hari ini", text: "Pesanan sebelum jam 14.00" },
              { title: "Bayar transfer", text: "Konfirmasi cepat oleh penjual" },
              { title: "Kemasan rapat", text: "Aroma tetap terjaga" },
            ],
          },
        },
        {
          id: "testimoni",
          type: "testimonials",
          model: "cards",
          visible: true,
          content: {
            items: [
              { name: "Rina, Makassar", text: "Kopi Gayo-nya wangi sekali, langganan tiap bulan." },
              {
                name: "Dimas, Bandung",
                text: "Teh rempahnya pas buat sore hujan. Pengiriman cepat.",
              },
              { name: "Sari, Denpasar", text: "Bolu pandannya lembut, sampai dengan rapi." },
            ],
          },
        },
        {
          id: "tentang",
          type: "about",
          model: "text",
          visible: true,
          content: {
            title: "Tentang kami",
            text: "Toko Contoh Omza adalah toko fiktif untuk mencoba tampilan toko online di Omza.\nSemua produk dan harga hanya contoh: pesanan tidak diterima.",
          },
        },
      ],
    },
    footer: {
      about: "Toko contoh untuk mencoba tampilan Omza.",
      socials: { instagram: "omza.id" },
      show_payment_logos: true,
    },
  });
}

/** The same homepage on the theme's own layouts, with its photos and one promo. */
function photoConfig(
  productIds: string[],
  categoryIds: string[],
  photo: Record<keyof typeof PAGE_PHOTOS, string>
): StorefrontConfig {
  const base = showcaseConfig(productIds, categoryIds);
  const sections = base.home.sections.flatMap((s): StorefrontSection[] => {
    const themed = { ...s, model: "theme" } as StorefrontSection;
    if (themed.type === "hero") themed.content.image_key = photo.hero;
    if (themed.type === "about") themed.content.image_key = photo.about;
    if (themed.type === "testimonials")
      themed.content.items[2] = {
        name: "Sari, Denpasar",
        text: "Kue keringnya renyah, sampai dengan rapi.",
      };
    if (themed.type !== "usp") return [themed];
    const promo: StorefrontSection = {
      id: "promo",
      type: "promo_banner",
      model: "theme",
      visible: true,
      content: {
        image_key: photo.promo,
        href: "/kategori/kopi",
        title: "Baru disangrai, baru dikirim",
        text: "Gayo, Toraja, dan Lampung disangrai tiap Senin.",
        cta_label: "Lihat kopi",
      },
    };
    return [promo, themed];
  });
  return storefrontConfigSchema.parse({ ...base, home: { sections } });
}

/**
 * The showcase shop for `demo.omza.mngroup.id`. Idempotent: the shop, categories, products (by
 * slug) and the published config are created only when missing; the shop is always marked demo.
 * `refresh` then brings an existing showcase up to date, and needs `upload` for its photos.
 */
export async function seedShowcase(
  db: Db,
  opts: { refresh?: boolean; upload?: Upload } = {}
): Promise<{ created: string[] }> {
  if (opts.refresh && !opts.upload) throw new Error("refresh butuh upload");
  const created: string[] = [];
  const caller: ShopCaller = {
    userId: "seed",
    userName: "seed",
    shopId: SHOWCASE_SHOP_ID,
    orgId: SHOWCASE_SHOP_ID,
    orgWide: true,
    permissions: new Set<string>(),
  };

  const [shop] = await db
    .select({ id: shops.id })
    .from(shops)
    .where(eq(shops.id, SHOWCASE_SHOP_ID));
  if (!shop) {
    // Every preset is allowed on multichannel; the demo shop never takes orders (is_demo).
    await createShopsService(db, createShopsRepository(), {}).create(
      {
        org_id: SHOWCASE_SHOP_ID,
        slug: "demo",
        name: "Toko Contoh Omza",
        timezone: "Asia/Makassar",
        plan_code: "multichannel",
      },
      { id: "seed", name: "seed:showcase" },
      { shopId: SHOWCASE_SHOP_ID, trial: true }
    );
    created.push("shop");
  }
  await db
    .update(shops)
    .set({ isDemo: true, trialGraduatedAt: sql`coalesce(${shops.trialGraduatedAt}, now())` })
    .where(eq(shops.id, SHOWCASE_SHOP_ID));

  const catalog = createCatalogService(db);
  const categoryIds = new Map<string, string>();
  for (const [position, name] of CATEGORIES.entries()) {
    const [existing] = await db
      .select({ id: categories.id })
      .from(categories)
      .where(and(eq(categories.shopId, SHOWCASE_SHOP_ID), eq(categories.slug, slugify(name))));
    categoryIds.set(
      name,
      existing?.id ?? (await catalog.createCategory(caller, { name, position })).id
    );
    if (!existing) created.push(`category:${name}`);
  }

  const productIds: string[] = [];
  const ensureProduct = async (p: Item): Promise<string> => {
    const [existing] = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.shopId, SHOWCASE_SHOP_ID), eq(products.slug, slugify(p.name))));
    if (existing) return existing.id;
    const made = await catalog.createProduct(caller, {
      name: p.name,
      description: `${p.name}. Produk contoh di toko demo Omza.`,
      category_id: categoryIds.get(p.category) ?? null,
      status: "active",
      variants: p.sizes.map((size, i) => ({
        sku: `demo-${slugify(p.name)}-${slugify(size)}`.slice(0, 64),
        options: { Ukuran: size },
        price: p.price + i * Math.round(p.price * 0.8),
        weight_grams: 300,
        track_stock: true,
        initial_stock: p.stock,
      })),
    });
    created.push(`product:${p.name}`);
    return made.id;
  };
  for (const p of PRODUCTS) productIds.push(await ensureProduct(p));

  const [config] = await db
    .select({ published: storefrontConfigs.published })
    .from(storefrontConfigs)
    .where(eq(storefrontConfigs.shopId, SHOWCASE_SHOP_ID));
  const storefront = createStorefrontService(db, {});
  if (!config?.published) {
    await storefront.saveDraft(
      caller,
      showcaseConfig(productIds, [...categoryIds.values()]),
      "seed:showcase"
    );
    await storefront.publish(caller, "seed:showcase");
    created.push("storefront");
  }
  if (!opts.refresh || !opts.upload) return { created };

  // Every upload comes first: one that fails leaves the shop as it was.
  const keys = new Map<string, string>();
  const stored = await db
    .select({ key: productMedia.s3Key })
    .from(productMedia)
    .where(eq(productMedia.shopId, SHOWCASE_SHOP_ID));
  const used = config?.published ? configMediaKeys(config.published) : [];
  for (const key of [...stored.map((m) => m.key), ...used]) keys.set(key.split("/").at(-1)!, key);
  for (const file of SHOWCASE_PHOTOS) {
    if (keys.has(file)) continue;
    keys.set(file, await opts.upload(file));
    created.push(`photo:${file}`);
  }

  const visible: string[] = [];
  for (const p of [...PRODUCTS, ...REFRESH_PRODUCTS]) {
    const id = await ensureProduct(p);
    const photos = PRODUCT_PHOTOS[p.name];
    const detail = await catalog.updateProduct(caller, id, { status: photos ? "active" : "draft" });
    if (!photos) continue;
    visible.push(id);
    const has = new Set(detail.media.map((m) => m.s3_key));
    for (const file of photos) {
      const s3_key = keys.get(file)!;
      if (!has.has(s3_key)) await catalog.addMedia(caller, id, { s3_key, alt: p.name });
    }
  }
  const photo = {
    hero: keys.get(PAGE_PHOTOS.hero)!,
    promo: keys.get(PAGE_PHOTOS.promo)!,
    about: keys.get(PAGE_PHOTOS.about)!,
  };
  const next = photoConfig(visible, [...categoryIds.values()], photo);
  await storefront.saveDraft(caller, next, "seed:showcase");
  await storefront.publish(caller, "seed:showcase");
  return { created };
}
