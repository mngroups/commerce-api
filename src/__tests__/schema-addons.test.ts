import { eq } from "drizzle-orm";
import {
  addonPurchases,
  addons,
  platformInvoiceLines,
  platformInvoices,
} from "../db/schema/index.js";
import { withShop } from "../db/with-shop.js";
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

  it("seeds both ads-setup add-ons inactive", async () => {
    const rows = await t.db.select().from(addons).orderBy(addons.position);
    expect(rows.map((r) => [r.code, r.active, r.position])).toEqual([
      ["ads-setup-meta", false, 1],
      ["ads-setup-tiktok", false, 2],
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
});
