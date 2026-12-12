import { type StorefrontConfig, storefrontConfigSchema } from "@mono/commerce";
import { and, eq } from "drizzle-orm";
import type { ShopCaller } from "../src/auth-context.js";
import type { Db } from "../src/db/client.js";
import { categories, products, shops, storefrontConfigs } from "../src/db/schema/index.js";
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

/** The showcase's homepage: every section type except promo_banner (it needs an image). */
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
        {
          id: "kontak",
          type: "contact",
          model: "whatsapp_card",
          visible: true,
          content: { title: "Ada pertanyaan? Chat kami" },
        },
      ],
    },
    footer: {
      about: "Toko contoh untuk mencoba tampilan Omza.",
      socials: { instagram: "omza.id", whatsapp: "6281100000000" },
      show_payment_logos: true,
    },
  });
}

/**
 * The showcase shop for `demo.omza.mngroup.id`. Idempotent: the shop, categories, products (by
 * slug) and the published config are created only when missing; the shop is always marked demo.
 */
export async function seedShowcase(db: Db): Promise<{ created: string[] }> {
  const created: string[] = [];
  const caller: ShopCaller = {
    userId: "seed",
    userName: "seed",
    shopId: SHOWCASE_SHOP_ID,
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
        id: SHOWCASE_SHOP_ID,
        slug: "demo",
        name: "Toko Contoh Omza",
        timezone: "Asia/Makassar",
        plan_code: "multichannel",
      },
      "seed:showcase"
    );
    created.push("shop");
  }
  await db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOWCASE_SHOP_ID));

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
  for (const p of PRODUCTS) {
    const [existing] = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.shopId, SHOWCASE_SHOP_ID), eq(products.slug, slugify(p.name))));
    if (existing) {
      productIds.push(existing.id);
      continue;
    }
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
    productIds.push(made.id);
    created.push(`product:${p.name}`);
  }

  const [config] = await db
    .select({ published: storefrontConfigs.published })
    .from(storefrontConfigs)
    .where(eq(storefrontConfigs.shopId, SHOWCASE_SHOP_ID));
  if (!config?.published) {
    const storefront = createStorefrontService(db, {});
    await storefront.saveDraft(
      caller,
      showcaseConfig(productIds, [...categoryIds.values()]),
      "seed:showcase"
    );
    await storefront.publish(caller, "seed:showcase");
    created.push("storefront");
  }
  return { created };
}
