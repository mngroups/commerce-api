import { and, eq } from "drizzle-orm";
import type { ShopCaller } from "../src/auth-context.js";
import type { Db } from "../src/db/client.js";
import { categories, orgWideMembers, products, shops, vouchers } from "../src/db/schema/index.js";
import { createCatalogService } from "../src/features/catalog/service.js";
import { createShopsRepository } from "../src/features/shops/repository.js";
import { createShopsService } from "../src/features/shops/service.js";
import { createVouchersService } from "../src/features/vouchers/service.js";
import { slugify } from "../src/lib/slug.js";

/** The dev issuer's org (`dev/issuer.json`): log in as owner/owner123 to manage it. */
export const DEMO_SHOP_ID = "00000000-0000-4000-8000-00000000000a";

type DemoProduct = {
  name: string;
  category: string;
  price: number;
  sizes: string[];
  colours: string[];
  stock: number;
};

const CATEGORIES = ["Atasan", "Aksesoris"];
const PRODUCTS: DemoProduct[] = [
  {
    name: "Kaos Polos",
    category: "Atasan",
    price: 75000,
    sizes: ["S", "M", "L"],
    colours: ["Hitam", "Putih"],
    stock: 10,
  },
  {
    name: "Kemeja Batik",
    category: "Atasan",
    price: 185000,
    sizes: ["M", "L", "XL"],
    colours: ["Cokelat"],
    stock: 5,
  },
  {
    name: "Hoodie Basic",
    category: "Atasan",
    price: 210000,
    sizes: ["M", "L"],
    colours: ["Abu", "Navy"],
    stock: 4,
  },
  {
    name: "Topi Rajut",
    category: "Aksesoris",
    price: 45000,
    sizes: ["All Size"],
    colours: ["Hitam", "Krem"],
    stock: 12,
  },
  {
    name: "Tas Kanvas",
    category: "Aksesoris",
    price: 95000,
    sizes: ["All Size"],
    colours: ["Natural"],
    stock: 8,
  },
  {
    name: "Kaus Kaki",
    category: "Aksesoris",
    price: 25000,
    sizes: ["All Size"],
    colours: ["Hitam", "Putih"],
    stock: 30,
  },
];

/**
 * Demo data for local runs and sales demos. Idempotent: anything already there (by shop id,
 * category or product slug, voucher code) is left alone. Writes go through the services, so
 * stock enters as `receive` movements and every row is shop-scoped.
 */
export async function seedDemo(db: Db): Promise<{ created: string[] }> {
  const created: string[] = [];
  const caller: ShopCaller = {
    userId: "seed",
    userName: "seed",
    shopId: DEMO_SHOP_ID,
    orgId: DEMO_SHOP_ID,
    orgWide: true,
    permissions: new Set<string>(),
  };
  const shopsService = createShopsService(db, createShopsRepository(), {});
  // The dev issuer's users (dev/issuer.json) work in every shop of the demo org.
  await db
    .insert(orgWideMembers)
    .values(
      ["dev-owner", "dev-staff", "dev-operator"].map((userId) => ({ orgId: DEMO_SHOP_ID, userId }))
    )
    .onConflictDoNothing();
  const [shop] = await db.select().from(shops).where(eq(shops.id, DEMO_SHOP_ID));
  if (!shop) {
    await shopsService.create(
      {
        org_id: DEMO_SHOP_ID,
        slug: "contoh",
        name: "Toko Contoh",
        timezone: "Asia/Makassar",
        plan_code: "tumbuh",
      },
      { id: "seed", name: "seed:demo" },
      { shopId: DEMO_SHOP_ID, trial: true }
    );
    await db.update(shops).set({ trialGraduatedAt: new Date() }).where(eq(shops.id, DEMO_SHOP_ID));
    await shopsService.updateSettings(caller, {
      bank_transfer: { bank: "BCA", account_number: "1234567890", account_name: "Toko Contoh" },
      flat_shipping_cost: 15000,
    });
    created.push("shop");
  }

  const catalog = createCatalogService(db);
  const categoryIds = new Map<string, string>();
  for (const [position, name] of CATEGORIES.entries()) {
    const [existing] = await db
      .select()
      .from(categories)
      .where(and(eq(categories.shopId, DEMO_SHOP_ID), eq(categories.slug, slugify(name))));
    const id = existing?.id ?? (await catalog.createCategory(caller, { name, position })).id;
    if (!existing) created.push(`category:${name}`);
    categoryIds.set(name, id);
  }

  for (const p of PRODUCTS) {
    const [existing] = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.shopId, DEMO_SHOP_ID), eq(products.slug, slugify(p.name))));
    if (existing) continue;
    await catalog.createProduct(caller, {
      name: p.name,
      description: `${p.name} untuk demo Toko Contoh.`,
      category_id: categoryIds.get(p.category) ?? null,
      status: "active",
      variants: p.sizes.flatMap((size) =>
        p.colours.map((colour) => ({
          sku: `${slugify(p.name)}-${slugify(size)}-${slugify(colour)}`.slice(0, 64),
          options: { Ukuran: size, Warna: colour },
          price: p.price,
          weight_grams: 250,
          track_stock: true,
          initial_stock: p.stock,
        }))
      ),
    });
    created.push(`product:${p.name}`);
  }

  const [voucher] = await db
    .select({ id: vouchers.id })
    .from(vouchers)
    .where(and(eq(vouchers.shopId, DEMO_SHOP_ID), eq(vouchers.code, "HEMAT10")));
  if (!voucher) {
    const now = Date.now();
    // Seeding is not the seller acting: no plan limits it.
    await createVouchersService(db, { singleShopId: DEMO_SHOP_ID }).create(caller, {
      code: "HEMAT10",
      kind: "percent",
      value: 10,
      max_discount: 25000,
      min_spend: 100000,
      quota: 100,
      per_buyer_limit: 1,
      starts_at: new Date(now - 60_000).toISOString(),
      ends_at: new Date(now + 365 * 24 * 3_600_000).toISOString(),
      active: true,
    });
    created.push("voucher:HEMAT10");
  }
  return { created };
}
