import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  plans,
  platformInvoiceLines,
  platformInvoices,
  shopSubscriptions,
  shops,
} from "../../../db/schema/index.js";
import { withSystem } from "../../../db/with-shop.js";
import { setShopStatus } from "../../shops/status.js";
import { buildDrafts } from "../build.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
const NOW = new Date("2027-01-03T03:00:00Z");
const LONG_AGO = new Date("2026-01-01T00:00:00Z");

beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
  await t.db.update(shops).set({ createdAt: LONG_AGO });
});
afterEach(() => t.close());

const fee = (shopId: string, amount: number, at: string) =>
  t.db.insert(ledgerEntries).values({
    shopId,
    type: "platform_fee",
    amount,
    occurredAt: new Date(at),
  });
const invoiceOf = async (shopId = SHOP_A) => {
  const [inv] = await t.db
    .select()
    .from(platformInvoices)
    .where(eq(platformInvoices.shopId, shopId));
  if (!inv) return null;
  const lines = await t.db
    .select()
    .from(platformInvoiceLines)
    .where(eq(platformInvoiceLines.invoiceId, inv.id));
  return { ...inv, lines: lines.map((l) => [l.kind, l.amount]).sort() };
};
async function activate(at: string) {
  await t.db
    .update(shopSubscriptions)
    .set({ status: "active", activatedAt: new Date(at) })
    .where(eq(shopSubscriptions.shopId, SHOP_A));
}

describe("buildDrafts", () => {
  it("a trial shop is billed its mall fees only", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh", status: "trial" });
    await fee(SHOP_A, -3000, "2026-12-10T03:00:00Z");
    await fee(SHOP_A, -2000, "2026-12-20T03:00:00Z");
    await fee(SHOP_A, -9999, "2027-01-02T03:00:00Z"); // January: next invoice
    await buildDrafts(t.db, NOW);
    const inv = await invoiceOf();
    expect(inv).toMatchObject({ period: "2026-12", status: "draft", total: 5000 });
    expect(inv?.lines).toEqual([["mall_fee", 5000]]);
  });

  it("an active shop pays the subscription; activation month bills setup, not subscription", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await activate("2026-12-15T03:00:00Z");
    await fee(SHOP_A, -1000, "2026-12-16T03:00:00Z");
    await buildDrafts(t.db, NOW);
    expect((await invoiceOf())?.lines).toEqual([
      ["mall_fee", 1000],
      ["setup", 3_500_000],
    ]);
    await t.db.delete(platformInvoices);
    await activate("2026-11-15T03:00:00Z");
    await buildDrafts(t.db, NOW);
    const inv = await invoiceOf();
    expect(inv?.lines).toEqual([
      ["mall_fee", 1000],
      ["subscription", 549_000],
    ]);
    expect(inv?.total).toBe(550_000);
  });

  it("fees at a month boundary follow the shop's zone", async () => {
    await t.db.update(shops).set({ timezone: "Asia/Jakarta" }).where(eq(shops.id, SHOP_A));
    await seedSubscription(t.db, SHOP_A, { status: "trial" });
    await seedSubscription(t.db, SHOP_B, { status: "trial" });
    // 2026-12-31 23:30 WIB = 2027-01-01 00:30 WITA: December for A, January for B.
    await fee(SHOP_A, -100, "2026-12-31T16:30:00Z");
    await fee(SHOP_B, -100, "2026-12-31T16:30:00Z");
    // 2027-01-01 00:30 WIB: January for both.
    await fee(SHOP_A, -7, "2026-12-31T17:30:00Z");
    await fee(SHOP_B, -7, "2026-12-31T17:30:00Z");
    // 2026-11-30 16:30 UTC = 1 Dec 00:30 WITA: December for B.
    await fee(SHOP_B, -50, "2026-11-30T16:30:00Z");
    await buildDrafts(t.db, NOW);
    expect((await invoiceOf(SHOP_A))?.total).toBe(100);
    expect((await invoiceOf(SHOP_B))?.total).toBe(50);
  });

  it("re-running updates the draft and keeps adjustments; issued invoices are untouched", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "trial" });
    await fee(SHOP_A, -1000, "2026-12-10T03:00:00Z");
    await buildDrafts(t.db, NOW);
    const first = (await invoiceOf()) as NonNullable<Awaited<ReturnType<typeof invoiceOf>>>;
    await t.db.insert(platformInvoiceLines).values({
      invoiceId: first.id,
      shopId: SHOP_A,
      kind: "adjustment",
      description: "Diskon",
      amount: -500,
      createdBy: "Sari",
    });
    await fee(SHOP_A, -2000, "2026-12-11T03:00:00Z");
    expect(await buildDrafts(t.db, NOW)).toMatchObject({ updated: 1, created: 0 });
    const second = await invoiceOf();
    expect(second?.id).toBe(first.id);
    expect(second?.lines).toEqual([
      ["adjustment", -500],
      ["mall_fee", 3000],
    ]);
    expect(second?.total).toBe(2500);

    await t.db.update(platformInvoices).set({ status: "issued" });
    await fee(SHOP_A, -4000, "2026-12-12T03:00:00Z");
    expect(await buildDrafts(t.db, NOW)).toMatchObject({ skipped: 1, updated: 0 });
    expect((await invoiceOf())?.total).toBe(2500);
  });

  it("never bills a sandbox shop (mode uji)", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh", status: "trial" });
    await fee(SHOP_A, -3000, "2026-12-10T03:00:00Z");
    await t.db.update(shops).set({ isSandbox: true }).where(eq(shops.id, SHOP_A));
    await buildDrafts(t.db, NOW);
    expect(await invoiceOf()).toBeNull();
  });

  it("a zero total creates nothing; a negative total is kept as a draft", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "trial" });
    expect(await buildDrafts(t.db, NOW)).toMatchObject({ created: 0, skipped: 1 });
    expect(await invoiceOf()).toBeNull();
    await fee(SHOP_A, -1000, "2026-12-10T03:00:00Z");
    await buildDrafts(t.db, NOW);
    await fee(SHOP_A, 2000, "2026-12-11T03:00:00Z"); // reversals outweigh fees
    await buildDrafts(t.db, NOW);
    expect(await invoiceOf()).toMatchObject({ status: "draft", total: -1000 });
  });

  it("skips shops created after the period, and cancelled subscriptions", async () => {
    await t.db
      .update(shops)
      .set({ createdAt: new Date("2027-01-02T00:00:00Z") })
      .where(eq(shops.id, SHOP_A));
    await seedSubscription(t.db, SHOP_A, { status: "trial" });
    await seedSubscription(t.db, SHOP_B, { status: "cancelled" });
    await fee(SHOP_A, -1000, "2026-12-10T03:00:00Z");
    await fee(SHOP_B, -1000, "2026-12-10T03:00:00Z");
    expect(await buildDrafts(t.db, NOW)).toMatchObject({ created: 0 });
    expect(await t.db.select().from(platformInvoices)).toHaveLength(0);
  });

  it("a void invoice is replaced by a fresh draft for the same period", async () => {
    await seedSubscription(t.db, SHOP_A);
    await fee(SHOP_A, -5000, "2026-12-10T05:00:00Z");
    await buildDrafts(t.db, NOW);
    await t.db
      .update(platformInvoices)
      .set({ status: "void" })
      .where(eq(platformInvoices.shopId, SHOP_A));
    expect(await buildDrafts(t.db, NOW)).toMatchObject({ created: 1 });
    const rows = await t.db
      .select()
      .from(platformInvoices)
      .where(eq(platformInvoices.shopId, SHOP_A));
    expect(rows.map((r) => r.status).sort()).toEqual(["draft", "void"]);
    expect(new Set(rows.map((r) => r.number)).size).toBe(2);
  });

  it("numbers invoices per period in sequence", async () => {
    await seedSubscription(t.db, SHOP_A, { status: "trial" });
    await seedSubscription(t.db, SHOP_B, { status: "trial" });
    await fee(SHOP_A, -1000, "2026-12-10T03:00:00Z");
    await fee(SHOP_B, -1000, "2026-12-10T03:00:00Z");
    expect(await buildDrafts(t.db, NOW)).toMatchObject({ created: 2 });
    const numbers = (await t.db.select().from(platformInvoices)).map((i) => i.number).sort();
    expect(numbers).toEqual(["OMZ/2612/0001", "OMZ/2612/0002"]);
  });
});

describe("buildDrafts and add-on invoices", () => {
  it("drafts the monthly invoice even when an add-on invoice exists for that period", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh", status: "trial" });
    await fee(SHOP_A, -3000, "2026-12-10T03:00:00Z");
    await t.db.insert(platformInvoices).values({
      shopId: SHOP_A,
      period: "2026-12",
      number: "OMZ/2612/0009",
      kind: "addon",
      status: "issued",
      total: 750_000,
    });
    await buildDrafts(t.db, NOW);
    const rows = await t.db
      .select()
      .from(platformInvoices)
      .where(eq(platformInvoices.shopId, SHOP_A));
    expect(rows.map((r) => [r.kind, r.status, r.total]).sort()).toEqual([
      ["addon", "issued", 750_000],
      ["monthly", "draft", 3000],
    ]);
  });
});

describe("agreed prices", () => {
  const november = new Date("2026-12-03T03:00:00Z");

  it("a plan price change leaves an existing draft and subscription unchanged", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await activate("2026-10-15T03:00:00Z");
    await buildDrafts(t.db, november);
    await t.db.update(plans).set({ monthlyPrice: 999_000, setupPrice: 999_000 });
    await buildDrafts(t.db, november);
    expect((await invoiceOf())?.lines).toEqual([["subscription", 549_000]]);
    const [sub] = await t.db.select().from(shopSubscriptions);
    expect([sub?.agreedMonthlyPrice, sub?.agreedSetupPrice]).toEqual([549_000, 3_500_000]);
  });

  it("bills the shop's own setup and monthly price, and no line for a free one", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await t.db.update(shopSubscriptions).set({ agreedSetupPrice: 750_000 });
    await activate("2026-12-15T03:00:00Z");
    await buildDrafts(t.db, NOW);
    expect((await invoiceOf())?.lines).toEqual([["setup", 750_000]]);
    await t.db.delete(platformInvoices);
    await t.db.update(shopSubscriptions).set({ agreedSetupPrice: 0 });
    await fee(SHOP_A, -1000, "2026-12-16T03:00:00Z");
    await buildDrafts(t.db, NOW);
    expect((await invoiceOf())?.lines).toEqual([["mall_fee", 1000]]);
  });
});

describe("a shop an operator closed", () => {
  beforeEach(async () => {
    await t.db.update(shops).set({ timezone: "Asia/Jakarta" }).where(eq(shops.id, SHOP_A));
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await activate("2026-08-15T03:00:00Z");
    await t.db.update(shopSubscriptions).set({ agreedMonthlyPrice: 300_000 });
  });

  const close = (at: string, reason: "operator" | "overdue" = "operator") =>
    // system: test closes the shop.
    withSystem(t.db, (tx) =>
      setShopStatus(tx, {
        shopId: SHOP_A,
        status: "suspended",
        reason,
        actorUserId: null,
        now: new Date(at),
      })
    );
  const november = new Date("2026-12-03T03:00:00Z");
  const descriptions = async () =>
    (await t.db.select().from(platformInvoiceLines)).map((l) => l.description);

  it("is billed up to the closure date in its own zone", async () => {
    // 16 November 00:00 WIB.
    await close("2026-11-15T17:00:00Z");
    await buildDrafts(t.db, november);
    expect((await invoiceOf())?.lines).toEqual([["subscription", 150_000]]);
    expect(await descriptions()).toEqual([expect.stringMatching(/2026-11 \(15 hari\)$/)]);
  });

  it("closed all month with no mall fee gets no invoice", async () => {
    await close("2026-10-20T00:00:00Z");
    expect(await buildDrafts(t.db, november)).toMatchObject({ created: 0 });
    expect(await invoiceOf()).toBeNull();
  });

  it("closed all month is still billed its mall fees", async () => {
    await close("2026-10-20T00:00:00Z");
    await fee(SHOP_A, -1000, "2026-11-05T03:00:00Z");
    await buildDrafts(t.db, november);
    expect((await invoiceOf())?.lines).toEqual([["mall_fee", 1000]]);
  });

  it("an overdue suspension is still billed in full", async () => {
    await close("2026-10-20T00:00:00Z", "overdue");
    await buildDrafts(t.db, november);
    expect((await invoiceOf())?.lines).toEqual([["subscription", 300_000]]);
    expect(await descriptions()).toEqual([expect.not.stringContaining("hari")]);
  });
});
