import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import {
  addonPurchases,
  addons,
  platformInvoiceLines,
  platformInvoices,
} from "../db/schema/index.js";
import { withShop } from "../db/with-shop.js";
import { addonBodySchema } from "../features/addons/schema.js";
import { toAddonView } from "../features/addons/service.js";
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

const invoice = (number: string, kind: "monthly" | "addon") => ({
  shopId: SHOP_A,
  period: "2026-12",
  number,
  kind,
  status: "draft" as const,
  total: 5000,
});

async function addonId(code = "ads-setup-meta"): Promise<string> {
  const [row] = await t.db.select().from(addons).where(eq(addons.code, code));
  return row!.id;
}

async function seedPurchase(
  shopId = SHOP_A,
  status: "awaiting_payment" | "cancelled" = "awaiting_payment"
) {
  const [inv] = await t.db
    .insert(platformInvoices)
    .values({ ...invoice(`A-${Math.random()}`.slice(0, 20), "addon"), shopId })
    .returning();
  const [p] = await t.db
    .insert(addonPurchases)
    .values({
      shopId,
      addonId: await addonId(),
      addonName: "Setup Iklan Meta",
      price: 5000,
      invoiceId: inv!.id,
      status,
      answers: {},
      boughtBy: "user-1",
    })
    .returning();
  return p!;
}

describe("add-ons schema", () => {
  it("an addon invoice does not block a monthly one", async () => {
    await t.db.insert(platformInvoices).values(invoice("OMZ/2612/0001", "addon"));
    await t.db.insert(platformInvoices).values(invoice("OMZ/2612/0002", "addon"));
    await t.db.insert(platformInvoices).values(invoice("OMZ/2612/0003", "monthly"));
    await expect(
      t.db.insert(platformInvoices).values(invoice("OMZ/2612/0004", "monthly"))
    ).rejects.toThrow();
  });

  it("existing invoices default to monthly and an unknown kind is refused", async () => {
    const [row] = await t.db
      .insert(platformInvoices)
      .values({ shopId: SHOP_A, period: "2026-11", number: "N1", total: 1 })
      .returning();
    expect(row!.kind).toBe("monthly");
    await expect(
      t.db.insert(platformInvoices).values({ ...invoice("N2", "monthly"), kind: "gift" as never })
    ).rejects.toThrow();
  });

  it("accepts the addon line kind", async () => {
    const [inv] = await t.db.insert(platformInvoices).values(invoice("N3", "addon")).returning();
    await t.db.insert(platformInvoiceLines).values({
      invoiceId: inv!.id,
      shopId: SHOP_A,
      kind: "addon",
      description: "Setup Iklan Meta",
      amount: 5000,
      createdBy: "system",
    });
    expect(await t.db.select().from(platformInvoiceLines)).toHaveLength(1);
  });

  it("allows one awaiting_payment purchase per shop and add-on", async () => {
    const first = await seedPurchase();
    await expect(seedPurchase()).rejects.toThrow();
    await t.db
      .update(addonPurchases)
      .set({ status: "cancelled" })
      .where(eq(addonPurchases.id, first.id));
    await expect(seedPurchase()).resolves.toBeTruthy();
  });

  it("hides another shop's purchases under RLS", async () => {
    await seedPurchase(SHOP_A);
    const seen = await withShop(t.db, SHOP_B, (tx) => tx.select().from(addonPurchases));
    expect(seen).toHaveLength(0);
  });

  it("seeds the add-ons inactive", async () => {
    const rows = await t.db.select().from(addons).orderBy(addons.position);
    expect(rows.map((r) => [r.code, r.active, r.position])).toEqual([
      ["ads-setup-meta", false, 1],
      ["ads-setup-tiktok", false, 2],
      ["products-50", false, 3],
      ["seo-products-50", false, 4],
      ["revision-round", false, 5],
    ]);
    expect(rows[0]!.formFields).toEqual([
      "contact_whatsapp",
      "daily_budget",
      "product_ids",
      "attachments",
      "material_link",
      "notes",
    ]);
  });

  it("seeds the setup extras at the agreed prices, in a shape the operator form accepts", async () => {
    const rows = (await t.db.select().from(addons).orderBy(addons.position)).slice(2);
    expect(rows.map((r) => r.price)).toEqual([250_000, 150_000, 250_000]);
    for (const r of rows) {
      expect(addonBodySchema.safeParse(toAddonView(r)).error).toBeUndefined();
      expect(r.highlights).toHaveLength(4);
    }
  });
});

const MIGRATIONS = join(import.meta.dirname, "../db/migrations");
const backfillSql = () => {
  const file = readdirSync(MIGRATIONS).find((f) => f.endsWith("_addons_showcase_backfill.sql"));
  if (!file) throw new Error("no addons_showcase_backfill migration");
  return readFileSync(join(MIGRATIONS, file), "utf8")
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);
};
const row = async (code: string) =>
  (await t.db.select().from(addons).where(eq(addons.code, code)))[0]!;

describe("add-on showcase fields", () => {
  it("fills the seeded ads-setup rows with tagline, icon, colour and highlights", async () => {
    const meta = await row("ads-setup-meta");
    expect(meta).toMatchObject({
      icon: "megaphone",
      color: "blue",
      tagline: "Facebook & Instagram",
    });
    expect(meta.highlights).toHaveLength(5);
    expect(meta.highlights[0]).toBe(
      "Business Manager dan akun iklan, serta verifikasi domain toko"
    );
    expect(meta.description).toBe(
      "Sekali setup, lalu selesai. Budget iklan dibayar langsung ke Meta, tidak termasuk harga ini."
    );
    const tiktok = await row("ads-setup-tiktok");
    expect(tiktok).toMatchObject({ icon: "music", color: "rose", tagline: "TikTok Ads Manager" });
    expect(tiktok.highlights).toHaveLength(5);
    expect(tiktok.highlights[0]).toBe("Akun TikTok Ads Manager dan verifikasi domain toko");
    expect(tiktok.description).toBe(
      "Sekali setup, lalu selesai. Budget iklan dibayar langsung ke TikTok, tidak termasuk harga ini."
    );
  });

  it("the backfill leaves an operator-edited row alone", async () => {
    await t.db
      .update(addons)
      .set({ description: "Diubah operator.", highlights: [], icon: "sparkles" })
      .where(eq(addons.code, "ads-setup-meta"));
    for (const statement of backfillSql()) await t.db.execute(sql.raw(statement));
    expect(await row("ads-setup-meta")).toMatchObject({
      description: "Diubah operator.",
      highlights: [],
      icon: "sparkles",
    });
  });

  it("refuses an unknown icon or colour and a sixth highlight", async () => {
    const base = { name: "X", summary: "x", description: "x", price: 1 };
    await expect(
      t.db.insert(addons).values({ ...base, code: "a1", icon: "rocket" as never })
    ).rejects.toThrow();
    await expect(
      t.db.insert(addons).values({ ...base, code: "a2", color: "green" as never })
    ).rejects.toThrow();
    await expect(
      t.db
        .insert(addons)
        .values({ ...base, code: "a3", highlights: ["1", "2", "3", "4", "5", "6"] })
    ).rejects.toThrow();
  });

  it("a new row gets empty tagline and highlights, sparkles and teal", async () => {
    await t.db
      .insert(addons)
      .values({ code: "baru", name: "Baru", summary: "s", description: "d", price: 1 });
    expect(await row("baru")).toMatchObject({
      tagline: "",
      highlights: [],
      icon: "sparkles",
      color: "teal",
    });
  });
});
