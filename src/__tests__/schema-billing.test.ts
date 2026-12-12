import { platformInvoiceLines, platformInvoices } from "../db/schema/index.js";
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

const invoice = (number: string) => ({
  shopId: SHOP_A,
  period: "2026-12",
  number,
  status: "draft" as const,
  total: 5000,
});

async function seedInvoice() {
  const [inv] = await t.db.insert(platformInvoices).values(invoice("OMZ/2612/0001")).returning();
  await t.db.insert(platformInvoiceLines).values({
    invoiceId: inv!.id,
    shopId: SHOP_A,
    kind: "mall_fee",
    description: "Potongan mall 2026-12",
    amount: 5000,
    createdBy: "system",
  });
  return inv!;
}

describe("billing schema", () => {
  it("allows one invoice per shop and period", async () => {
    await seedInvoice();
    await expect(t.db.insert(platformInvoices).values(invoice("OMZ/2612/0002"))).rejects.toThrow();
  });

  it("rejects an unknown status or line kind", async () => {
    await expect(
      t.db.insert(platformInvoices).values({ ...invoice("X"), status: "lost" as never })
    ).rejects.toThrow();
    const inv = await seedInvoice();
    await expect(
      t.db.insert(platformInvoiceLines).values({
        invoiceId: inv.id,
        shopId: SHOP_A,
        kind: "tip" as never,
        description: "x",
        amount: 1,
        createdBy: "system",
      })
    ).rejects.toThrow();
  });

  it("hides another shop's invoices and lines under RLS", async () => {
    await seedInvoice();
    const seen = await withShop(t.db, SHOP_B, async (tx) => [
      ...(await tx.select().from(platformInvoices)),
      ...(await tx.select().from(platformInvoiceLines)),
    ]);
    expect(seen).toHaveLength(0);
  });

  it("deletes lines with their invoice", async () => {
    const inv = await seedInvoice();
    const { eq } = await import("drizzle-orm");
    await t.db.delete(platformInvoices).where(eq(platformInvoices.id, inv.id));
    expect(await t.db.select().from(platformInvoiceLines)).toHaveLength(0);
  });
});
