import {
  type Address,
  configMediaKeys,
  type StorefrontConfig,
  storefrontConfigSchema,
} from "@mono/commerce";
import { and, eq, gt, inArray, like, max, notInArray, sql } from "drizzle-orm";
import { createManualTransferProvider } from "../src/adapters/payment/manual-transfer.js";
import { createBiteship } from "../src/adapters/shipping/biteship.js";
import { createFlatRateProvider } from "../src/adapters/shipping/flat-rate.js";
import type { ShopCaller } from "../src/auth-context.js";
import type { Db } from "../src/db/client.js";
import {
  buyers,
  categories,
  checkouts,
  orderStatusHistory,
  orders,
  outbox,
  productMedia,
  products,
  shops,
  stockMovements,
  stockReservations,
  storefrontConfigs,
  variants,
} from "../src/db/schema/index.js";
import { withSystem } from "../src/db/with-shop.js";
import { createCartService } from "../src/features/cart/service.js";
import { createCatalogService } from "../src/features/catalog/service.js";
import { createCheckoutService } from "../src/features/checkout/service.js";
import { confirmPaid } from "../src/features/orders/confirm.js";
import { transitionOrder } from "../src/features/orders/service.js";
import { createPaymentService } from "../src/features/payments/ensure.js";
import { shipmentsRepository } from "../src/features/shipments/repository.js";
import { createShippingQuotes } from "../src/features/shipping/quotes.js";
import { createStorefrontService } from "../src/features/storefront/service.js";
import { slugify } from "../src/lib/slug.js";
import type { Upload } from "./seed-showcase-lib.js";

const ACTOR = "seed:present";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** `example.com` is reserved: no such mailbox can exist. */
const MAIL = "@example.com";

const CATEGORIES = ["Buah", "Jus & Smoothie", "Salad & Sarapan", "Paket"];
type Item = [
  name: string,
  category: string,
  photos: string[],
  sizes: [label: string, price: number][],
  stock: number,
  description: string,
];
/** Newest last: the storefront lists the newest first. */
const PRODUCTS: Item[] = [
  [
    "Sitrus Campur 1 kg",
    "Buah",
    ["sitrus.jpg"],
    [["1 kg", 47000]],
    60,
    "Jeruk, lemon, dan jeruk bali dalam satu kantong. Cocok untuk infused water.",
  ],
  [
    "Lemon Lokal",
    "Buah",
    ["lemon.jpg"],
    [
      ["500 g", 24000],
      ["1 kg", 44000],
    ],
    70,
    "Lemon lokal berair banyak, kulitnya tipis dan harum.",
  ],
  [
    "Apel Merah",
    "Buah",
    ["apel.jpg"],
    [["1 kg", 42000]],
    80,
    "Apel merah renyah dan manis, disortir satu per satu.",
  ],
  [
    "Jeruk Mandarin",
    "Buah",
    ["jeruk.jpg"],
    [["1 kg", 38000]],
    90,
    "Mudah dikupas, manis, dan hampir tanpa biji.",
  ],
  [
    "Nanas Madu",
    "Buah",
    ["nanas.jpg"],
    [["1 buah", 22000]],
    60,
    "Nanas madu matang pohon, manis tanpa rasa gatal.",
  ],
  [
    "Alpukat Mentega",
    "Buah",
    ["alpukat.jpg"],
    [["1 kg", 45000]],
    5,
    "Daging tebal dan lembut. Matang dalam satu sampai dua hari.",
  ],
  [
    "Jus Jeruk Segar",
    "Jus & Smoothie",
    ["jus.jpg"],
    [
      ["350 ml", 18000],
      ["1 liter", 46000],
    ],
    70,
    "Diperas setelah dipesan, tanpa gula tambahan.",
  ],
  [
    "Smoothie Beri",
    "Jus & Smoothie",
    ["smoothie.jpg"],
    [["350 ml", 26000]],
    60,
    "Stroberi, pisang, dan yoghurt.",
  ],
  [
    "Salad Kebun",
    "Salad & Sarapan",
    ["salad.jpg"],
    [["1 porsi", 35000]],
    50,
    "Sayuran segar, alpukat, dan saus wijen terpisah.",
  ],
  [
    "Sarapan Granola",
    "Salad & Sarapan",
    ["sarapan.jpg"],
    [["1 porsi", 31000]],
    4,
    "Granola panggang, yoghurt, dan buah potong.",
  ],
  [
    "Mangkuk Buah",
    "Salad & Sarapan",
    ["mangkuk.jpg"],
    [["1 porsi", 32000]],
    60,
    "Enam jenis buah potong, siap makan.",
  ],
  [
    "Paket Buah Sekeluarga",
    "Paket",
    ["paket.jpg"],
    [["5 kg", 165000]],
    40,
    "Lima jenis buah musim ini, cukup untuk seminggu.",
  ],
  [
    "Stroberi Segar",
    "Buah",
    ["stroberi.jpg"],
    [
      ["250 g", 28000],
      ["500 g", 52000],
      ["1 kg", 98000],
    ],
    80,
    "Dipetik pagi hari dan dikirim hari itu juga.",
  ],
  [
    "Paket Stroberi Pesta",
    "Paket",
    ["stroberi2.jpg"],
    [["1,5 kg", 139000]],
    40,
    "Satu setengah kilo stroberi pilihan untuk acara di rumah.",
  ],
];
const PAGE = { hero: "hero.jpg", promo: "paket.jpg", about: "toko.jpg" };
const FEATURED = ["Stroberi Segar", "Alpukat Mentega", "Smoothie Beri", "Paket Buah Sekeluarga"];

/** Every photo the script uploads, from `present-media/`. */
export const PRESENT_PHOTOS = [
  ...new Set([...Object.values(PAGE), ...PRODUCTS.flatMap((p) => p[2])]),
];

/** Made-up buyers. The 0800 phone numbers are not mobile numbers, so they reach nobody. */
const BUYERS: [name: string, city: string, province: string, district: string][] = [
  ["Rina Wulandari", "Kota Bandung", "Jawa Barat", "Coblong"],
  ["Dimas Prasetyo", "Kota Cimahi", "Jawa Barat", "Cimahi Tengah"],
  ["Sari Lestari", "Kota Bandung", "Jawa Barat", "Lengkong"],
  ["Bayu Saputra", "Kota Jakarta Selatan", "DKI Jakarta", "Tebet"],
  ["Nita Anggraini", "Kota Depok", "Jawa Barat", "Beji"],
  ["Agus Hidayat", "Kota Bogor", "Jawa Barat", "Tanah Sareal"],
  ["Maya Puspita", "Kota Jakarta Barat", "DKI Jakarta", "Kebon Jeruk"],
  ["Fajar Nugroho", "Kota Bandung", "Jawa Barat", "Sukajadi"],
  ["Dewi Kartika", "Kota Tangerang", "Banten", "Cipondoh"],
  ["Yoga Permana", "Kota Bekasi", "Jawa Barat", "Jatiasih"],
];

type Stage = "pending_payment" | "paid" | "shipped" | "completed";
/** Oldest first: [hours ago, buyer, stage, [product, qty][]]. More orders towards today. */
const ORDERS: [number, number, Stage, [number, number][]][] = [
  [
    29 * 24,
    0,
    "completed",
    [
      [12, 1],
      [3, 1],
    ],
  ],
  [27 * 24 + 5, 1, "completed", [[11, 1]]],
  [
    26 * 24 + 2,
    2,
    "completed",
    [
      [6, 2],
      [8, 1],
    ],
  ],
  [
    24 * 24 + 7,
    3,
    "completed",
    [
      [0, 1],
      [1, 1],
    ],
  ],
  [22 * 24 + 1, 0, "completed", [[12, 2]]],
  [21 * 24 + 4, 4, "completed", [[13, 1]]],
  [
    19 * 24 + 3,
    5,
    "completed",
    [
      [2, 2],
      [4, 1],
    ],
  ],
  [
    18 * 24 + 6,
    6,
    "completed",
    [
      [11, 1],
      [7, 2],
    ],
  ],
  [16 * 24 + 2, 1, "completed", [[10, 3]]],
  [15 * 24 + 5, 7, "completed", [[3, 2]]],
  [
    13 * 24 + 1,
    2,
    "completed",
    [
      [12, 1],
      [6, 2],
    ],
  ],
  [12 * 24 + 8, 8, "completed", [[11, 2]]],
  [
    11 * 24 + 3,
    0,
    "completed",
    [
      [4, 2],
      [8, 1],
    ],
  ],
  [10 * 24 + 4, 9, "completed", [[13, 2]]],
  [
    9 * 24 + 2,
    3,
    "completed",
    [
      [7, 2],
      [10, 1],
    ],
  ],
  [8 * 24 + 6, 4, "completed", [[0, 2]]],
  [
    7 * 24 + 1,
    5,
    "completed",
    [
      [12, 2],
      [2, 1],
    ],
  ],
  [6 * 24 + 5, 6, "completed", [[11, 1]]],
  [
    5 * 24 + 3,
    7,
    "completed",
    [
      [8, 2],
      [6, 2],
    ],
  ],
  [
    4 * 24 + 6,
    1,
    "completed",
    [
      [1, 2],
      [3, 1],
    ],
  ],
  [
    3 * 24 + 2,
    8,
    "shipped",
    [
      [11, 1],
      [12, 1],
    ],
  ],
  [2 * 24 + 7, 2, "shipped", [[13, 1]]],
  [
    2 * 24 + 1,
    9,
    "shipped",
    [
      [2, 1],
      [4, 2],
    ],
  ],
  [
    30,
    0,
    "shipped",
    [
      [12, 1],
      [7, 1],
    ],
  ],
  [
    26,
    3,
    "paid",
    [
      [10, 2],
      [6, 1],
    ],
  ],
  [5, 4, "paid", [[11, 1]]],
  [3, 5, "paid", [[12, 2]]],
  [
    2,
    6,
    "pending_payment",
    [
      [3, 1],
      [0, 1],
    ],
  ],
  [1, 7, "pending_payment", [[13, 1]]],
];

function look(p: {
  shopName: string;
  productIds: string[];
  categoryIds: string[];
  photo: Record<keyof typeof PAGE, string>;
}): StorefrontConfig {
  const on = { visible: true, model: "theme" } as const;
  return storefrontConfigSchema.parse({
    version: 1,
    theme: { preset: "segar", brand_color: "#15803d", mode: "light" },
    brand: {
      tagline: "Buah, jus, dan salad segar setiap hari",
      announcement: { text: "Pesan sebelum jam 9, sampai hari ini juga" },
    },
    home: {
      sections: [
        {
          ...on,
          id: "hero",
          type: "hero",
          content: {
            title: "Buah segar tiap pagi, langsung ke rumah",
            subtitle: "Dipetik matang, disortir satu per satu, lalu dikirim hari itu juga.",
            image_key: p.photo.hero,
            cta_label: "Belanja sekarang",
            cta_href: "/produk",
          },
        },
        {
          ...on,
          id: "usp",
          type: "usp",
          content: {
            items: [
              { title: "Dipetik matang", text: "Tanpa diperam" },
              { title: "Sampai hari ini", text: "Pesan sebelum jam 9" },
              { title: "Ganti kalau rusak", text: "Cukup kirim foto" },
              { title: "Bayar mudah", text: "Transfer bank" },
            ],
          },
        },
        {
          ...on,
          id: "featured-categories",
          type: "featured_categories",
          content: { title: "Belanja per kategori", category_ids: p.categoryIds },
        },
        {
          ...on,
          id: "featured-products",
          type: "featured_products",
          content: { title: "Pilihan minggu ini", product_ids: p.productIds },
        },
        {
          ...on,
          id: "promo-banner",
          type: "promo_banner",
          content: {
            image_key: p.photo.promo,
            title: "Paket buah sekeluarga",
            text: "Lima jenis buah musim ini dalam satu keranjang, cukup untuk seminggu.",
            cta_label: "Lihat paket",
            href: "/produk/paket-buah-sekeluarga",
          },
        },
        {
          ...on,
          id: "new-arrivals",
          type: "new_arrivals",
          content: { title: "Produk terbaru", limit: 8 },
        },
        {
          ...on,
          id: "testimonials",
          type: "testimonials",
          content: {
            items: [
              {
                name: "Rina, Bandung",
                text: "Stroberinya manis dan besar-besar. Anak saya minta lagi.",
              },
              { name: "Dimas, Cimahi", text: "Pesan jam 8, jam 11 sudah sampai." },
              { name: "Sari, Bandung", text: "Pernah dapat satu alpukat busuk, langsung diganti." },
            ],
          },
        },
        {
          ...on,
          id: "about",
          type: "about",
          content: {
            title: "Tentang kami",
            text: `${p.shopName} mengambil buah langsung dari petani setiap subuh. Yang tidak lolos sortir tidak kami kirim.`,
            image_key: p.photo.about,
          },
        },
        {
          ...on,
          id: "contact",
          type: "contact",
          model: "whatsapp_card",
          content: { title: "Ada pertanyaan soal pesanan?" },
        },
      ],
    },
    footer: {
      about:
        "Toko contoh untuk presentasi Omza. Produk, harga, dan ulasan di sini bukan data sebenarnya.",
      socials: {},
      show_payment_logos: true,
    },
  });
}

/**
 * Makes an existing shop presentable: a catalog with photos, a full homepage, a month of orders
 * and customers. Safe to run again. The shop's other active products become drafts and its look is
 * replaced. Orders go through the real checkout, then get their dates; no mail is ever sent.
 */
export async function seedPresent(
  db: Db,
  opts: { slug: string; upload: Upload; now?: Date }
): Promise<{ created: string[]; hidden: string[] }> {
  const now = opts.now ?? new Date();
  const created: string[] = [];
  const [shop] = await db.select().from(shops).where(eq(shops.slug, opts.slug));
  if (!shop) throw new Error(`Toko ${opts.slug} tidak ditemukan`);
  const shopId = shop.id;
  const caller: ShopCaller = {
    userId: ACTOR,
    userName: ACTOR,
    shopId,
    orgId: shop.orgId,
    orgWide: true,
    permissions: new Set<string>(),
  };

  // Uploads first: one that fails leaves the shop as it was.
  const [config] = await db
    .select()
    .from(storefrontConfigs)
    .where(eq(storefrontConfigs.shopId, shopId));
  const stored = await db
    .select({ key: productMedia.s3Key })
    .from(productMedia)
    .where(eq(productMedia.shopId, shopId));
  const keys = new Map<string, string>();
  const used = config ? configMediaKeys(config.draft) : [];
  for (const key of [...stored.map((m) => m.key), ...used]) keys.set(key.split("/").at(-1)!, key);
  for (const file of PRESENT_PHOTOS) {
    if (keys.has(file)) continue;
    keys.set(file, await opts.upload(file));
    created.push(`photo:${file}`);
  }

  if (!shop.bankTransfer) {
    // Not a real account: someone who finds the shop must not be able to pay into one.
    const bankTransfer = {
      bank: "BCA",
      account_number: "0000000000",
      account_name: "Contoh, jangan ditransfer",
    };
    await db.update(shops).set({ bankTransfer }).where(eq(shops.id, shopId));
    created.push("bank");
  }

  const catalog = createCatalogService(db);
  const categoryIds = new Map<string, string>();
  for (const [position, name] of CATEGORIES.entries()) {
    const [found] = await db
      .select({ id: categories.id })
      .from(categories)
      .where(and(eq(categories.shopId, shopId), eq(categories.slug, slugify(name))));
    categoryIds.set(
      name,
      found?.id ?? (await catalog.createCategory(caller, { name, position })).id
    );
    if (!found) created.push(`category:${name}`);
  }

  const productIds = new Map<string, string>();
  for (const [name, category, photos, sizes, stock, description] of PRODUCTS) {
    const [found] = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.shopId, shopId), eq(products.slug, slugify(name))));
    if (found) {
      productIds.set(name, found.id);
      continue;
    }
    const made = await catalog.createProduct(caller, {
      name,
      description,
      category_id: categoryIds.get(category)!,
      status: "active",
      variants: sizes.map(([size, price]) => ({
        sku: `${slugify(name)}-${slugify(size)}`.slice(0, 64),
        options: { Ukuran: size },
        price,
        weight_grams: 500,
        track_stock: true,
        initial_stock: stock,
      })),
    });
    for (const file of photos)
      await catalog.addMedia(caller, made.id, { s3_key: keys.get(file)!, alt: name });
    productIds.set(name, made.id);
    created.push(`product:${name}`);
  }

  const [seeded] = await db
    .select({ id: orders.id })
    .from(orders)
    .innerJoin(buyers, eq(buyers.id, orders.buyerId))
    .where(and(eq(orders.shopId, shopId), like(buyers.email, `%.contoh${MAIL}`)))
    .limit(1);
  const hidden: string[] = [];
  if (!seeded) {
    await withSystem(db, async (tx) => {
      const [last] = await tx.select({ id: max(outbox.id) }).from(outbox);
      for (const o of ORDERS) await placeOrder(tx, shopId, productIds, o, now);
      // In the same transaction, so no worker ever sees the buyers' mails.
      await tx
        .delete(outbox)
        .where(and(eq(outbox.shopId, shopId), gt(outbox.id, last?.id ?? (0 as never))));
    });
    created.push(`orders:${ORDERS.length}`);

    const others = await db
      .select({ id: products.id, name: products.name })
      .from(products)
      .where(
        and(
          eq(products.shopId, shopId),
          eq(products.status, "active"),
          notInArray(products.id, [...productIds.values()])
        )
      );
    for (const p of others) {
      await catalog.updateProduct(caller, p.id, { status: "draft" });
      hidden.push(p.name);
    }

    const storefront = createStorefrontService(db, {});
    const next = look({
      shopName: shop.name,
      productIds: FEATURED.map((n) => productIds.get(n)!),
      categoryIds: [...categoryIds.values()],
      photo: {
        hero: keys.get(PAGE.hero)!,
        promo: keys.get(PAGE.promo)!,
        about: keys.get(PAGE.about)!,
      },
    });
    await storefront.saveDraft(caller, next, ACTOR);
    await storefront.publish(caller, ACTOR);
    created.push("storefront");
  }
  return { created, hidden };
}

/** One order through the real checkout, moved to its stage, then dated. */
async function placeOrder(
  tx: Db,
  shopId: string,
  productIds: Map<string, string>,
  [hoursAgo, who, stage, items]: (typeof ORDERS)[number],
  now: Date
) {
  const at = (hours: number) => new Date(now.getTime() - (hoursAgo - hours) * HOUR);
  const [name, city, province, district] = BUYERS[who]!;
  const address: Address = {
    recipient: name,
    phone: `0800000000${String(who + 1).padStart(2, "0")}`,
    line1: `Jl. Contoh No. ${who + 1}`,
    district,
    city,
    province,
    postal_code: "40000",
    note: "",
  };
  const carts = createCartService(tx);
  const { token: cart_token } = await carts.create();
  if (!cart_token) throw new Error("keranjang tanpa token");
  for (const [index, qty] of items) {
    const [variant] = await tx
      .select({ id: variants.id })
      .from(variants)
      .where(eq(variants.productId, productIds.get(PRODUCTS[index]![0])!))
      .orderBy(variants.price)
      .limit(1);
    await carts.add(cart_token, { variant_id: variant!.id, qty });
  }
  const gateways = { manual_transfer: createManualTransferProvider() };
  const checkout = createCheckoutService(tx, {
    gateways,
    box: null,
    payments: createPaymentService(tx, { gateways, box: null }),
    // Without a box no shop has couriers, so nothing is asked of Biteship.
    shipping: createShippingQuotes(tx, {
      aggregator: createBiteship(),
      flat: createFlatRateProvider(),
      box: null,
      sandboxCheckout: false,
    }),
    carts,
  });
  const [quote] = await checkout.quote({ shop_id: shopId, cart_token, address });
  const cart = await carts.get(cart_token);
  const subtotal = cart.shops.reduce((n, s) => n + s.subtotal, 0);
  const placed = await checkout.place(
    {
      cart_token,
      shop_id: shopId,
      email: `${slugify(name)}.contoh${MAIL}`,
      address,
      shipping: { [shopId]: { option_id: quote!.option_id } },
      vouchers: {},
      expected_total: subtotal + quote!.cost,
      payment: "online",
      attribution: null,
      ad_click: null,
    },
    { buyer: null, now: at(0), channel: "own_store" }
  );
  const id = placed.orders[0]!.id;
  // Without an address to write to, a later step in a presentation mails nobody either.
  await tx
    .update(orders)
    .set({ buyerSnapshot: { name, phone: address.phone } })
    .where(eq(orders.id, id));

  const current = async () => (await tx.select().from(orders).where(eq(orders.id, id)))[0]!;
  const dates: Partial<Record<Stage, Date>> = { pending_payment: at(0) };
  if (stage !== "pending_payment") {
    dates.paid = at(0.5);
    await confirmPaid(tx, id, { source: "seller", actor: ACTOR, now: dates.paid });
  }
  if (stage === "shipped" || stage === "completed") {
    dates.shipped = at(4);
    const trackingNumber = `CONTOH${String(hoursAgo).padStart(6, "0")}`;
    const order = await transitionOrder(tx, {
      order: await current(),
      to: "shipped",
      source: "seller",
      actor: ACTOR,
      patch: { trackingNumber },
    });
    await shipmentsRepository.createForOrder(tx, {
      order,
      providerKind: "seller_own",
      provider: order.courier,
      service: order.service,
      trackingNumber,
      cost: order.shippingCost,
    });
  }
  if (stage === "completed") {
    dates.completed = at(52);
    await transitionOrder(tx, {
      order: await current(),
      to: "completed",
      source: "seller",
      actor: ACTOR,
    });
  }

  const open = new Date(now.getTime() + 30 * DAY);
  const placedAt = dates.pending_payment!;
  for (const [to, createdAt] of Object.entries(dates) as [Stage, Date][])
    await tx
      .update(orderStatusHistory)
      .set({ createdAt, ...(to === "pending_payment" ? { actor: name } : {}) })
      .where(and(eq(orderStatusHistory.orderId, id), eq(orderStatusHistory.toStatus, to)));
  await tx
    .update(orders)
    .set({
      createdAt: placedAt,
      updatedAt: dates[stage]!,
      paidAt: dates.paid ?? null,
      ...(stage === "pending_payment" ? { paymentExpiresAt: open } : {}),
    })
    .where(eq(orders.id, id));
  await tx
    .update(checkouts)
    .set({ createdAt: placedAt })
    .where(eq(checkouts.id, placed.checkout_id));
  await tx.update(stockMovements).set({ createdAt: placedAt }).where(eq(stockMovements.refId, id));
  await tx
    .update(stockReservations)
    .set({ expiresAt: open })
    .where(and(eq(stockReservations.orderId, id), inArray(stockReservations.status, ["held"])));
  await tx
    .update(buyers)
    .set({ name: sql`coalesce(${buyers.name}, ${name})` })
    .where(eq(buyers.email, `${slugify(name)}.contoh${MAIL}`));
}
