import { configMediaKeys, SECTION_MODELS, storefrontConfigSchema } from "@mono/commerce";
import { and, eq, isNull } from "drizzle-orm";
import { createTestDb } from "../../src/__tests__/db.js";
import { seedProduct, seedShop } from "../../src/__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../src/__tests__/helpers.js";
import {
  ledgerEntries,
  orders,
  outbox,
  products,
  shopCustomers,
  shops,
  stockReservations,
  storefrontConfigs,
} from "../../src/db/schema/index.js";
import { createDashboardService } from "../../src/features/dashboard/service.js";
import { PRESENT_PHOTOS, seedPresent } from "../seed-present-lib.js";

const NOW = new Date("2026-12-16T05:00:00Z");
const DAY = 86_400_000;

describe("seedPresent", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  const uploaded: string[] = [];
  const upload = async (file: string) => {
    uploaded.push(file);
    return `uploads/00000000-0000-4000-8000-000000000001/${file}`;
  };
  const run = () => seedPresent(t.db, { slug: "toko-a", upload, now: NOW });
  const ofShop = () => t.db.select().from(orders).where(eq(orders.shopId, SHOP_A));

  beforeAll(async () => {
    t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    await seedShop(t.db, SHOP_B);
    await seedProduct(t.db, SHOP_A, { slug: "baju-uji" });
    await run();
  });
  afterAll(() => t.close());

  it("fills every homepage section and publishes it", async () => {
    const [row] = await t.db.select().from(storefrontConfigs);
    const c = storefrontConfigSchema.parse(row!.published);
    expect(new Set(c.home.sections.map((s) => s.type))).toEqual(
      new Set(Object.keys(SECTION_MODELS))
    );
    expect(configMediaKeys(c)).toHaveLength(3);
    // A made-up number may belong to a real person.
    expect(c.footer.socials.whatsapp).toBeUndefined();
    expect(c.footer.about).toMatch(/contoh/i);
  });

  it("shows only its own products, each with a photo, and keeps the old one as a draft", async () => {
    const all = await t.db.select().from(products).where(eq(products.shopId, SHOP_A));
    expect(all.filter((p) => p.status === "active")).toHaveLength(14);
    expect(all.find((p) => p.slug === "baju-uji")?.status).toBe("draft");
    expect(new Set(uploaded)).toEqual(new Set(PRESENT_PHOTOS));
  });

  it("spreads orders in every stage over the past month", async () => {
    const all = await ofShop();
    expect(new Set(all.map((o) => o.status))).toEqual(
      new Set(["pending_payment", "paid", "shipped", "completed"])
    );
    expect(all.length).toBeGreaterThanOrEqual(25);
    for (const o of all) {
      expect(o.createdAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
      expect(o.createdAt.getTime()).toBeGreaterThan(NOW.getTime() - 31 * DAY);
      if (o.paidAt) expect(o.paidAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
    }
    const ledger = await t.db.select().from(ledgerEntries).where(eq(ledgerEntries.shopId, SHOP_A));
    const sales = ledger.filter((l) => l.type === "sale").reduce((n, l) => n + l.amount, 0);
    const sold = all.filter((o) => o.status !== "pending_payment");
    expect(sales).toBe(sold.reduce((n, o) => n + o.subtotal, 0));
    const summary = await createDashboardService(t.db).summary(
      {
        userId: "u",
        userName: "u",
        shopId: SHOP_A,
        orgId: SHOP_A,
        orgWide: true,
        permissions: new Set(),
      },
      NOW
    );
    expect(JSON.stringify(summary)).toContain("own_store");
  });

  it("gives the shop customers with more than one order", async () => {
    const rows = await t.db.select().from(shopCustomers).where(eq(shopCustomers.shopId, SHOP_A));
    expect(rows.length).toBeGreaterThanOrEqual(8);
    expect(rows.some((c) => c.orderCount > 1)).toBe(true);
  });

  it("never mails anyone, now or when an order moves on", async () => {
    const mails = await t.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.topic, "notification.send"), isNull(outbox.doneAt)));
    expect(mails).toEqual([]);
    for (const o of await ofShop()) expect(o.buyerSnapshot.email).toBeUndefined();
  });

  it("keeps unpaid orders open for the presentation", async () => {
    const open = (await ofShop()).filter((o) => o.status === "pending_payment");
    for (const o of open)
      expect(o.paymentExpiresAt!.getTime()).toBeGreaterThan(NOW.getTime() + 20 * DAY);
    const held = await t.db
      .select()
      .from(stockReservations)
      .where(eq(stockReservations.status, "held"));
    for (const r of held) expect(r.expiresAt.getTime()).toBeGreaterThan(NOW.getTime() + 20 * DAY);
  });

  it("has transfer details nobody can pay into", async () => {
    const [shop] = await t.db.select().from(shops).where(eq(shops.id, SHOP_A));
    expect(shop!.bankTransfer).toMatchObject({ account_number: "0000000000" });
  });

  it("adds nothing the second time, and touches no other shop", async () => {
    const before = [(await ofShop()).length, uploaded.length];
    expect((await run()).created).toEqual([]);
    expect([(await ofShop()).length, uploaded.length]).toEqual(before);
    expect(await t.db.select().from(orders).where(eq(orders.shopId, SHOP_B))).toEqual([]);
    expect(await t.db.select().from(products).where(eq(products.shopId, SHOP_B))).toEqual([]);
  });

  it("refuses an unknown shop", async () => {
    await expect(seedPresent(t.db, { slug: "tidak-ada", upload })).rejects.toThrow(/tidak-ada/);
  });
});
