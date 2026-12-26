import { eq } from "drizzle-orm";
import {
  markSandbox,
  SUSPENDED,
  seedPlatformCategory,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import {
  ledgerEntries,
  type PlanCode,
  type PlatformInvoiceRow,
  platformInvoiceLines,
  platformInvoices,
  products,
  shopSubscriptions,
  shops,
} from "../../../db/schema/index.js";
import { withSystem } from "../../../db/with-shop.js";
import { addLocalMonths, periodOf } from "../../../lib/local-time.js";
import { isMallEligible } from "../../plans/eligibility.js";
import { createShopsRepository } from "../../shops/repository.js";
import { createShopsService } from "../../shops/service.js";
import { buildDrafts } from "../build.js";
import { applyOverdue, attentionOf } from "../overdue.js";
import { createSetupDrafts, setupState } from "../upfront.js";

const h = setupApp();
const store = storeClient(h);
const DAY = 24 * 3600_000;
const LONG_AGO = new Date("2026-01-01T00:00:00Z");
const EXTRA = { description: "50 produk tambahan", amount: 250_000 };

async function call(method: "GET" | "POST" | "PATCH", url: string, payload?: object, perms = ALL) {
  return h().app.inject({ method, url, headers: await h().as(perms), payload });
}
const ALL = ["platform:all"];
const BILLING = ["platform.billing:manage"];
const SHOPS = ["platform.shop:manage"];

/** A new shop the way an operator makes it. */
async function newShop(plan: PlanCode = "tumbuh", slug = "toko-baru") {
  const res = await call("POST", "/v1/platform/shops", {
    org_id: SHOP_A,
    slug,
    name: slug,
    plan_code: plan,
  });
  expect(res.statusCode).toBe(201);
  return res.json().data.id as string;
}
const bill = (id: string, body: object = {}, perms = ALL) =>
  call("POST", `/v1/platform/shops/${id}/setup-invoice`, body, perms);
const open = (id: string, body: object = {}, perms = ALL) =>
  call("POST", `/v1/platform/shops/${id}/open`, body, perms);
const subUrl = (id: string) => `/v1/platform/shops/${id}/subscription`;
const view = async (id: string) => (await call("GET", subUrl(id))).json().data;
const setSub = (id: string, values: Partial<typeof shopSubscriptions.$inferInsert>) =>
  h().db.update(shopSubscriptions).set(values).where(eq(shopSubscriptions.shopId, id));
const setInvoice = (id: string, status: PlatformInvoiceRow["status"]) =>
  h().db.update(platformInvoices).set({ status }).where(eq(platformInvoices.id, id));
// system: the test reads any shop's state, as an operator does.
const stateOf = (id: string) => withSystem(h().db, (tx) => setupState(tx, id));
const invoices = (id: string) =>
  h()
    .db.select()
    .from(platformInvoices)
    .where(eq(platformInvoices.shopId, id))
    .orderBy(platformInvoices.number);
type Line = { kind: string; description: string; amount: number; created_by: string };
const billed = async (id: string, body: object = {}) => {
  const res = await bill(id, body);
  expect(res.statusCode).toBe(201);
  return res.json().data.items as { id: string; total: number; lines: Line[] }[];
};
const outcome = (res: Awaited<ReturnType<typeof call>>) => [res.statusCode, res.json().message];

describe("a new shop", () => {
  it("starts in setup, off the mall, with its plan's limits", async () => {
    const id = await newShop("tumbuh");
    expect(await view(id)).toMatchObject({
      status: "setup",
      setup_state: "none",
      activated_at: null,
      opened_at: null,
      opened_unpaid: null,
    });
    const { product } = await seedProduct(h().db, id);
    await h()
      .db.update(products)
      .set({ platformCategoryId: await seedPlatformCategory(h().db) })
      .where(eq(products.id, product.id));
    // system: the test reads eligibility as the mall does.
    const onMall = () => withSystem(h().db, (tx) => isMallEligible(tx, id));
    expect(await onMall()).toBe(false);
    expect((await open(id, { accept_unpaid: true })).statusCode).toBe(200);
    expect(await onMall()).toBe(true);
  });

  it("shows the seller its plan and limits, never who opened it", async () => {
    await seedShop(h().db, SHOP_A);
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh", status: "setup" });
    const plan = async () => {
      const headers = await h().as(["shop.settings:manage"]);
      return (await h().app.inject({ url: "/v1/shop/plan", headers })).json().data;
    };
    const before = await plan();
    expect(before).toMatchObject({
      status: "setup",
      plan: { code: "tumbuh" },
      limits: { max_products: 1000, vouchers: true },
    });
    await open(SHOP_A, { accept_unpaid: true });
    const after = await plan();
    expect(after.status).toBe("trial");
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(JSON.stringify(after)).not.toContain("opened");
  });

  it("takes a test order on its own storefront", async () => {
    await seedShop(h().db, SHOP_A);
    await seedSubscription(h().db, SHOP_A, { status: "setup" });
    await h()
      .db.update(shops)
      .set({
        bankTransfer: { bank: "BCA", account_number: "1", account_name: "A" },
        flatShippingCost: 0,
      })
      .where(eq(shops.id, SHOP_A));
    const { variant } = await seedProduct(h().db, SHOP_A, { price: 50_000, onHand: 5 });
    const cart = await store.newCart();
    await store.add(cart, variant.id, 1);
    const res = await store.checkout(cart, { expected_total: 50_000, shops: [SHOP_A] });
    expect(res.statusCode).toBe(201);
  });
});

describe("POST /v1/platform/shops/:id/setup-invoice", () => {
  it("bills Mulai in one draft of the agreed setup price, in the shop's month", async () => {
    const id = await newShop("mulai");
    const res = await bill(id);
    expect(res.statusCode).toBe(201);
    const { items, setup_state } = res.json().data;
    expect(setup_state).toBe("unpaid");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      shop_id: id,
      kind: "upfront",
      status: "draft",
      total: 1_000_000,
      period: periodOf(new Date(), "Asia/Makassar"),
      lines: [{ kind: "setup", description: "Biaya setup Omza Mulai", amount: 1_000_000 }],
    });
    expect(items[0].lines[0].created_by).not.toBe("system");
  });

  it("uses the shop's local month, not the UTC one", async () => {
    const id = await newShop("mulai");
    await h().db.update(shops).set({ timezone: "Asia/Jayapura" }).where(eq(shops.id, id));
    const [draft] = await createSetupDrafts(h().db, {
      shopId: id,
      split: false,
      extras: [],
      actor: "Sari",
      // 1 January 00:30 WIT.
      now: new Date("2026-12-31T15:30:00Z"),
    });
    expect((await invoices(id)).map((i) => [i.id, i.period])).toEqual([[draft, "2027-01"]]);
  });

  it("does not split Mulai", async () => {
    const id = await newShop("mulai");
    expect((await bill(id, { split: true, extras: [EXTRA] })).statusCode).toBe(422);
    expect(await invoices(id)).toEqual([]);
  });

  it("splits Tumbuh with an extra in two halves that share a batch", async () => {
    const id = await newShop("tumbuh");
    const extras = [{ description: "Migrasi", amount: 500_000 }];
    const items = await billed(id, { split: true, extras });
    expect(items.map((i) => i.total)).toEqual([2_000_000, 2_000_000]);
    expect(items.map((i) => i.lines.map((l) => [l.kind, l.description, l.amount]))).toEqual(
      [1, 2].map((n) => [
        ["setup", `Biaya setup Omza Tumbuh (${n} dari 2)`, 1_750_000],
        ["setup", `Migrasi (${n} dari 2)`, 250_000],
      ])
    );
    const batches = new Set((await invoices(id)).map((i) => i.upfrontBatch));
    expect(batches.size).toBe(1);
    expect([...batches][0]).not.toBeNull();
  });

  it("gives the odd rupiah of odd lines to the first and second draft in turn", async () => {
    const id = await newShop("tumbuh");
    const extras = [
      { description: "A", amount: 1001 },
      { description: "B", amount: 1001 },
      { description: "C", amount: 1001 },
    ];
    const items = await billed(id, { split: true, extras });
    expect(items.map((i) => i.lines.map((l) => l.amount))).toEqual([
      [1_750_000, 501, 500, 501],
      [1_750_000, 500, 501, 500],
    ]);
    // The whole is 3.503.003.
    expect(items.map((i) => i.total)).toEqual([1_751_502, 1_751_501]);
  });

  it("bills the agreed price, not the plan's, and only extras when it is 0", async () => {
    const id = await newShop("tumbuh");
    await setSub(id, { agreedSetupPrice: 750_000 });
    const [one] = await billed(id);
    expect(one?.total).toBe(750_000);
    await setInvoice(one!.id, "void");
    await setSub(id, { agreedSetupPrice: 0 });
    const [two] = await billed(id, { extras: [EXTRA] });
    expect(two?.lines.map((l) => [l.kind, l.description])).toEqual([["setup", EXTRA.description]]);
    expect(await stateOf(id)).toBe("unpaid");
  });

  it("creates nothing for a free setup without extras", async () => {
    const id = await newShop("tumbuh");
    await setSub(id, { agreedSetupPrice: 0 });
    const res = await bill(id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ items: [], setup_state: "waived" });
    expect(await invoices(id)).toEqual([]);
  });

  it("refuses to make a second half of nothing", async () => {
    const id = await newShop("tumbuh");
    await setSub(id, { agreedSetupPrice: 1 });
    expect((await bill(id, { split: true })).statusCode).toBe(422);
    expect(await invoices(id)).toEqual([]);
  });

  it("answers 409 while a setup invoice stands, and works again once all are void", async () => {
    const id = await newShop("tumbuh");
    const [a, b] = await billed(id, { split: true });
    expect(outcome(await bill(id))).toEqual([
      409,
      "Tagihan setup toko ini sudah ada. Batalkan dulu untuk membuat yang baru.",
    ]);
    // A paid invoice cannot be voided, so the message must not ask for it.
    const partial = [
      409,
      "Sebagian setup toko ini sudah dibayar, jadi tagihannya tidak bisa dibuat ulang.",
    ];
    await setInvoice(a!.id, "paid");
    expect(outcome(await bill(id))).toEqual(partial);
    await setInvoice(b!.id, "void");
    expect(outcome(await bill(id))).toEqual(partial);
    await setInvoice(b!.id, "paid");
    expect(outcome(await bill(id))).toEqual([
      409,
      "Setup toko ini sudah dibayar. Tagih tambahannya lewat penyesuaian di tagihan bulanan.",
    ]);
    await setInvoice(b!.id, "void");
    await setInvoice(a!.id, "void");
    expect(await stateOf(id)).toBe("none");
    expect((await bill(id)).statusCode).toBe(201);
  });

  it("refuses an unknown shop and one without a subscription", async () => {
    const id = await newShop("tumbuh");
    await setSub(id, { status: "cancelled" });
    expect((await bill(id)).statusCode).toBe(404);
    expect((await bill(SHOP_B)).statusCode).toBe(404);
    expect(await invoices(id)).toEqual([]);
  });

  it("validates the extras", async () => {
    const id = await newShop("tumbuh");
    const bad: object[] = [
      { extras: [{ ...EXTRA, amount: 999 }] },
      { extras: [{ ...EXTRA, amount: 1000.5 }] },
      { extras: [{ ...EXTRA, amount: 1_000_000_001 }] },
      { extras: [{ ...EXTRA, amount: -5000 }] },
      { extras: [{ ...EXTRA, description: "  " }] },
      { extras: [{ ...EXTRA, description: "x".repeat(161) }] },
      { extras: Array.from({ length: 11 }, () => EXTRA) },
      { splitt: true },
    ];
    for (const body of bad) expect((await bill(id, body)).statusCode).toBe(422);
    expect(await invoices(id)).toEqual([]);
    const long = { description: "x".repeat(160), amount: 1000 };
    expect((await bill(id, { split: true, extras: [long] })).statusCode).toBe(201);
  });

  it("needs the billing permission, and open needs the shop one", async () => {
    const id = await newShop("tumbuh");
    expect((await bill(id, {}, SHOPS)).statusCode).toBe(403);
    expect((await open(id, { accept_unpaid: true }, BILLING)).statusCode).toBe(403);
    expect((await bill(id, {}, BILLING)).statusCode).toBe(201);
    expect((await open(id, { accept_unpaid: true }, SHOPS)).statusCode).toBe(200);
  });
});

describe("setupState", () => {
  it("follows the newest batch that is not all void", async () => {
    const id = await newShop("tumbuh");
    expect(await stateOf(id)).toBe("none");
    const [a, b] = await billed(id, { split: true });
    expect(await stateOf(id)).toBe("unpaid");
    await setInvoice(a!.id, "issued");
    expect(await stateOf(id)).toBe("unpaid");
    await setInvoice(a!.id, "paid");
    expect(await stateOf(id)).toBe("partial");
    // A void half was not paid.
    await setInvoice(b!.id, "void");
    expect(await stateOf(id)).toBe("partial");
    await setInvoice(b!.id, "paid");
    expect(await stateOf(id)).toBe("paid");
    // A newer request that was voided does not hide the paid one.
    const [newer] = await h()
      .db.insert(platformInvoices)
      .values({
        shopId: id,
        period: "2027-01",
        kind: "upfront",
        number: "OMZ/2701/9999",
        status: "void",
        total: 1,
        createdAt: new Date(Date.now() + DAY),
      })
      .returning();
    await h().db.insert(platformInvoiceLines).values({
      invoiceId: newer!.id,
      shopId: id,
      kind: "setup",
      description: "Biaya setup",
      amount: 1,
      createdBy: "Sari",
    });
    expect(await stateOf(id)).toBe("paid");
  });

  it("reads setup that was billed the old way, on a monthly invoice", async () => {
    await seedShop(h().db, SHOP_A);
    await seedSubscription(h().db, SHOP_A, { status: "active" });
    const [inv] = await h()
      .db.insert(platformInvoices)
      .values({ shopId: SHOP_A, period: "2026-11", number: "OMZ/2611/0001", total: 3_500_000 })
      .returning();
    const line = {
      invoiceId: inv!.id,
      shopId: SHOP_A,
      kind: "setup" as const,
      description: "Biaya setup",
      amount: 3_500_000,
      createdBy: "system",
    };
    await h().db.insert(platformInvoiceLines).values(line);
    expect(await stateOf(SHOP_A)).toBe("none");
    await setInvoice(inv!.id, "issued");
    expect(await stateOf(SHOP_A)).toBe("unpaid");
    await setInvoice(inv!.id, "paid");
    expect(await stateOf(SHOP_A)).toBe("paid");
    await setInvoice(inv!.id, "void");
    expect(await stateOf(SHOP_A)).toBe("none");
  });

  it("does not take an add-on or another shop's invoice for setup", async () => {
    const id = await newShop("tumbuh");
    const other = await newShop("tumbuh", "toko-lain");
    await billed(other);
    await h()
      .db.insert(platformInvoices)
      .values({ shopId: id, period: "2026-12", kind: "addon", number: "X", total: 1 });
    expect(await stateOf(id)).toBe("none");
  });
});

describe("POST /v1/platform/shops/:id/open", () => {
  const UNPAID = [409, "Setup belum lunas"];

  it("refuses an unbilled, unpaid or half-paid setup and changes nothing", async () => {
    const id = await newShop("tumbuh");
    expect(outcome(await open(id))).toEqual(UNPAID);
    const [a] = await billed(id, { split: true });
    expect(outcome(await open(id))).toEqual(UNPAID);
    await setInvoice(a!.id, "paid");
    expect(outcome(await open(id))).toEqual(UNPAID);
    expect(outcome(await open(id, { accept_unpaid: false }))[0]).toBe(422);
    expect(await view(id)).toMatchObject({ status: "setup", setup_state: "partial" });
  });

  it("opens a paid shop: the free month runs from now, in the shop's zone", async () => {
    const id = await newShop("tumbuh");
    await setSub(id, { currentPeriodStart: LONG_AGO, currentPeriodEnd: LONG_AGO });
    const [a, b] = await billed(id, { split: true });
    await setInvoice(a!.id, "paid");
    await setInvoice(b!.id, "paid");
    const before = Date.now();
    const res = await open(id);
    expect(res.statusCode).toBe(200);
    const sub = res.json().data;
    expect(sub).toMatchObject({
      status: "trial",
      setup_state: "paid",
      activated_at: null,
      opened_unpaid: false,
      opened_at: sub.current_period_start,
    });
    const start = new Date(sub.current_period_start);
    expect(start.getTime()).toBeGreaterThanOrEqual(before);
    expect(sub.current_period_end).toBe(addLocalMonths(start, 1, "Asia/Makassar").toISOString());
    expect(sub).not.toHaveProperty("opened_by");
  });

  it("opens an unpaid one when accepted, and records who did", async () => {
    const id = await newShop("tumbuh");
    await billed(id);
    const res = await open(id, { accept_unpaid: true });
    expect(res.json().data).toMatchObject({
      status: "trial",
      setup_state: "unpaid",
      opened_unpaid: true,
    });
    const [row] = await h().db.select().from(shopSubscriptions);
    expect(row?.openedBy).toBe(row?.createdBy);
    expect(row?.openedBy).toBeTruthy();
  });

  it("opens a free setup without asking, and never marks it unpaid", async () => {
    const id = await newShop("tumbuh");
    await setSub(id, { agreedSetupPrice: 0 });
    const res = await open(id, { accept_unpaid: true });
    expect(res.json().data).toMatchObject({
      status: "trial",
      setup_state: "waived",
      opened_unpaid: false,
    });
  });

  it("refuses to open twice, a closed shop, and one without a subscription", async () => {
    const id = await newShop("tumbuh");
    await h().db.update(shops).set(SUSPENDED).where(eq(shops.id, id));
    expect(outcome(await open(id, { accept_unpaid: true }))).toEqual([
      422,
      "Toko sedang ditutup. Buka kembali dulu.",
    ]);
    await h()
      .db.update(shops)
      .set({ status: "active", suspendedReason: null, suspendedAt: null })
      .where(eq(shops.id, id));
    expect((await open(id, { accept_unpaid: true })).statusCode).toBe(200);
    const first = await view(id);
    expect(outcome(await open(id, { accept_unpaid: true }))).toEqual([422, "Toko sudah dibuka"]);
    expect(await view(id)).toEqual(first);
    await call("PATCH", subUrl(id), { status: "cancelled" });
    expect((await open(id, { accept_unpaid: true })).statusCode).toBe(404);
    expect((await open(SHOP_B)).statusCode).toBe(404);
  });
});

describe("a shop in Mode uji", () => {
  const SANDBOX = [422, "Matikan Mode uji dulu"];

  it("has its setup billed like any other, and never waived", async () => {
    const id = await newShop("tumbuh");
    await markSandbox(h().db, id);
    expect(await stateOf(id)).toBe("none");
    const [inv] = await billed(id);
    expect(inv?.total).toBe(3_500_000);
    expect(await view(id)).toMatchObject({ status: "setup", setup_state: "unpaid" });
    await setInvoice(inv!.id, "paid");
    expect(await stateOf(id)).toBe("paid");
  });

  it("does not open until Mode uji is off, whatever was paid or accepted", async () => {
    const id = await newShop("tumbuh");
    await markSandbox(h().db, id);
    // Said before the unpaid setup is.
    expect(outcome(await open(id))).toEqual(SANDBOX);
    expect(outcome(await open(id, { accept_unpaid: true }))).toEqual(SANDBOX);
    const [inv] = await billed(id);
    await setInvoice(inv!.id, "paid");
    expect(outcome(await open(id))).toEqual(SANDBOX);
    expect((await view(id)).status).toBe("setup");
    await markSandbox(h().db, id, false);
    const res = await open(id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: "trial", opened_unpaid: false });
  });
});

describe("the monthly draft", () => {
  const NOW = new Date("2027-01-03T03:00:00Z");
  const IN_DECEMBER = new Date("2026-12-15T03:00:00Z");
  const linesOf = async (kind: "monthly" | "upfront") =>
    (
      await h()
        .db.select({ kind: platformInvoiceLines.kind, amount: platformInvoiceLines.amount })
        .from(platformInvoiceLines)
        .innerJoin(platformInvoices, eq(platformInvoices.id, platformInvoiceLines.invoiceId))
        .where(eq(platformInvoices.kind, kind))
    ).map((l) => [l.kind, l.amount]);
  const fee = (shopId: string) =>
    h()
      .db.insert(ledgerEntries)
      .values({ shopId, type: "platform_fee", amount: -1000, occurredAt: IN_DECEMBER });

  async function trialShop(values: Partial<typeof shopSubscriptions.$inferInsert> = {}) {
    await seedShop(h().db, SHOP_A);
    await h().db.update(shops).set({ createdAt: LONG_AGO });
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh", status: "active" });
    await setSub(SHOP_A, { activatedAt: IN_DECEMBER, ...values });
  }

  it("skips a shop in setup completely", async () => {
    const id = await newShop("tumbuh");
    await h().db.update(shops).set({ createdAt: LONG_AGO });
    await fee(id);
    expect(await buildDrafts(h().db, NOW)).toEqual({ created: 0, updated: 0, skipped: 0 });
    expect(await invoices(id)).toEqual([]);
  });

  it("has no setup line for a shop made after this release, even one never billed", async () => {
    await trialShop({ setupBilledUpfront: true });
    await fee(SHOP_A);
    await buildDrafts(h().db, NOW);
    expect(await linesOf("monthly")).toEqual([["mall_fee", 1000]]);
  });

  it("keeps the setup line for a shop from before, unless setup was billed up front", async () => {
    await trialShop();
    await buildDrafts(h().db, NOW);
    expect(await linesOf("monthly")).toEqual([["setup", 3_500_000]]);
    // Billing it up front takes the line off the monthly draft at once: never on both.
    const [draft] = await billed(SHOP_A);
    expect(await linesOf("monthly")).toEqual([]);
    expect(await linesOf("upfront")).toEqual([["setup", 3_500_000]]);
    const monthly = (await invoices(SHOP_A)).find((i) => i.kind === "monthly");
    expect(monthly?.total).toBe(0);
    await buildDrafts(h().db, NOW);
    expect(await linesOf("monthly")).toEqual([]);
    await setInvoice(draft!.id, "void");
    await buildDrafts(h().db, NOW);
    expect(await linesOf("monthly")).toEqual([["setup", 3_500_000]]);
  });

  it.each([
    ["paid", false],
    ["issued", false],
    ["draft", false],
    ["void", true],
  ] as const)(
    "a shop activated again: setup on an older %s invoice, billed again: %s",
    async (status, again) => {
      await trialShop();
      await buildDrafts(h().db, NOW);
      // Recomputing the same draft keeps its own line.
      await buildDrafts(h().db, NOW);
      expect(await linesOf("monthly")).toEqual([["setup", 3_500_000]]);
      await h().db.update(platformInvoices).set({ status });

      for (const to of ["trial", "active"]) {
        const body = { plan_code: "tumbuh", mall_fee_bps_override: null, status: to };
        expect((await call("POST", subUrl(SHOP_A), body)).statusCode).toBe(201);
      }
      const inJanuary = new Date("2027-01-10T03:00:00Z");
      await setSub(SHOP_A, { activatedAt: inJanuary });
      await h()
        .db.insert(ledgerEntries)
        .values({ shopId: SHOP_A, type: "platform_fee", amount: -2000, occurredAt: inJanuary });
      // Twice: the new period's own draft is recomputed the same way.
      for (let i = 0; i < 2; i++) await buildDrafts(h().db, new Date("2027-02-03T03:00:00Z"));
      const january = (await invoices(SHOP_A)).find((i) => i.period === "2027-01");
      expect(january).toMatchObject({ status: "draft", total: again ? 3_502_000 : 2000 });
    }
  );

  it("an issued monthly invoice with setup stops a second bill", async () => {
    await trialShop();
    await buildDrafts(h().db, NOW);
    await h().db.update(platformInvoices).set({ status: "issued" });
    expect((await bill(SHOP_A)).statusCode).toBe(409);
    expect(await linesOf("upfront")).toEqual([]);
  });

  it("never comes for a client that paid half and stopped", async () => {
    const id = await newShop("tumbuh");
    await h().db.update(shops).set({ createdAt: LONG_AGO });
    const [a] = await billed(id, { split: true });
    await setInvoice(a!.id, "paid");
    expect((await open(id)).statusCode).toBe(409);
    expect((await call("PATCH", subUrl(id), { status: "active" })).statusCode).toBe(422);
    for (const at of [NOW, new Date("2027-02-03T03:00:00Z"), new Date("2027-06-03T03:00:00Z")]) {
      await buildDrafts(h().db, at);
    }
    expect((await invoices(id)).map((i) => i.kind)).toEqual(["upfront", "upfront"]);
    expect((await view(id)).status).toBe("setup");
  });
});

describe("overdue rules and setup", () => {
  const NOW = new Date("2027-01-20T03:00:00Z");
  const overdue = (shopId: string, kind: "monthly" | "upfront", base = NOW) =>
    h()
      .db.insert(platformInvoices)
      .values({
        shopId,
        kind,
        period: "2026-12",
        number: `OMZ/2612/${kind}`,
        total: 1_000_000,
        status: "issued",
        dueAt: new Date(base.getTime() - 40 * DAY),
      });
  const shopStatus = async () =>
    (await h().db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]?.status;

  beforeEach(async () => {
    await seedShop(h().db, SHOP_A);
  });

  it("an unpaid setup invoice changes neither the plan nor the shop, but is listed", async () => {
    await seedSubscription(h().db, SHOP_A, { status: "active" });
    await overdue(SHOP_A, "upfront");
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 0, suspended: 0 });
    expect(await shopStatus()).toBe("active");
    expect((await attentionOf(h().db, NOW)).overdue).toMatchObject([
      { kind: "upfront", shop_id: SHOP_A, total: 1_000_000, days_overdue: 40 },
    ]);
  });

  it("a shop in setup is never made past due or suspended", async () => {
    await seedSubscription(h().db, SHOP_A, { status: "setup" });
    await overdue(SHOP_A, "monthly");
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 0, suspended: 0 });
    expect(await shopStatus()).toBe("active");
    expect((await attentionOf(h().db, NOW)).overdue).toMatchObject([{ kind: "monthly" }]);
    // Another shop's setup shields nobody else.
    await seedShop(h().db, SHOP_B);
    await seedSubscription(h().db, SHOP_B, { status: "active" });
    await h()
      .db.insert(platformInvoices)
      .values({
        shopId: SHOP_B,
        period: "2026-12",
        number: "OMZ/2612/0002",
        total: 1,
        status: "issued",
        dueAt: new Date(NOW.getTime() - 40 * DAY),
      });
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 1, suspended: 1 });
    expect(await shopStatus()).toBe("active");
  });

  it("the overview counts an overdue setup invoice and shops in setup", async () => {
    await seedSubscription(h().db, SHOP_A, { status: "setup" });
    await setSub(SHOP_A, { currentPeriodEnd: new Date(Date.now() + DAY) });
    await overdue(SHOP_A, "upfront", new Date());
    const { data } = (await call("GET", "/v1/platform/overview")).json();
    expect(data).toMatchObject({
      overdue_invoices: { count: 1, total: 1_000_000 },
      shops_by_plan: [{ plan_code: "tumbuh", status: "setup", count: 1 }],
      trials_ending: [],
    });
  });
});

describe("changing the plan of a shop in setup", () => {
  const NOT_OPEN = [422, "Toko masih disiapkan. Buka toko dulu."];
  const change = (id: string, body: object) =>
    call("POST", subUrl(id), { plan_code: "tumbuh", mall_fee_bps_override: null, ...body });
  const flags = async (id: string) =>
    (await h().db.select().from(shopSubscriptions).where(eq(shopSubscriptions.shopId, id))).map(
      (s) => [s.status, s.setupBilledUpfront]
    );

  it("keeps it in setup, and cannot activate it", async () => {
    const id = await newShop("mulai");
    const res = await change(id, { status: "trial", agreed_setup_price: 2_000_000 });
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({
      plan_code: "tumbuh",
      status: "setup",
      agreed_setup_price: 2_000_000,
      setup_state: "none",
    });
    expect(outcome(await change(id, { status: "active" }))).toEqual(NOT_OPEN);
    expect(outcome(await call("PATCH", subUrl(id), { status: "active" }))).toEqual(NOT_OPEN);
    expect((await flags(id)).sort()).toEqual([
      ["cancelled", true],
      ["setup", true],
    ]);
    expect((await call("PATCH", subUrl(id), { status: "cancelled" })).statusCode).toBe(200);
    expect(await view(id)).toBeNull();
  });

  it("does not let a caller ask for setup", async () => {
    const id = await newShop("mulai");
    expect((await change(id, { status: "setup" })).statusCode).toBe(422);
    expect((await call("PATCH", subUrl(id), { status: "setup" })).statusCode).toBe(422);
    expect((await call("PATCH", subUrl(id), { status: "trial" })).statusCode).toBe(422);
  });

  it("carries the opening and the billing mode over a later plan change", async () => {
    const id = await newShop("mulai");
    const opened = (await open(id, { accept_unpaid: true })).json().data;
    const res = await change(id, { status: "active" });
    expect(res.json().data).toMatchObject({
      status: "active",
      opened_at: opened.opened_at,
      opened_unpaid: true,
    });
    const rows = await h().db.select().from(shopSubscriptions);
    expect(new Set(rows.map((r) => r.openedBy)).size).toBe(1);
    expect(rows.every((r) => r.setupBilledUpfront)).toBe(true);
  });

  it("a shop from before this release keeps the old billing; a fresh start gets the new", async () => {
    await seedShop(h().db, SHOP_A);
    await seedSubscription(h().db, SHOP_A, { plan: "mulai", status: "trial" });
    expect((await change(SHOP_A, { status: "active" })).statusCode).toBe(201);
    expect((await flags(SHOP_A)).map(([, upfront]) => upfront)).toEqual([false, false]);
    await call("PATCH", subUrl(SHOP_A), { status: "cancelled" });
    expect((await change(SHOP_A, { status: "trial" })).json().data.status).toBe("trial");
    expect((await flags(SHOP_A)).filter(([, upfront]) => upfront)).toEqual([["trial", true]]);
  });
});

describe("starting again after a cancel", () => {
  const NOT_OPEN = [422, "Toko masih disiapkan. Buka toko dulu."];
  const start = (id: string, status: "trial" | "active") =>
    call("POST", subUrl(id), { plan_code: "tumbuh", mall_fee_bps_override: null, status });
  const cancel = async (id: string) =>
    expect((await call("PATCH", subUrl(id), { status: "cancelled" })).statusCode).toBe(200);
  const current = async (id: string) => {
    const rows = await h()
      .db.select()
      .from(shopSubscriptions)
      .where(eq(shopSubscriptions.shopId, id));
    const [row, ...more] = rows.filter((r) => r.status !== "cancelled");
    expect(more).toEqual([]);
    return row;
  };
  /** Starts as asked, and is recorded as opened by the operator who did it. */
  const startsAs = async (id: string, status: "trial" | "active") => {
    const before = Date.now();
    const res = await start(id, status);
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ status, opened_unpaid: false });
    const row = await current(id);
    expect(row?.openedAt?.getTime()).toBeGreaterThanOrEqual(before);
    expect(row?.openedBy).toBe(row?.createdBy);
    expect(row?.setupBilledUpfront).toBe(true);
  };

  it("a shop cancelled in setup is back in setup, and still has to be paid and opened", async () => {
    const id = await newShop();
    // Twice, so a restarted setup row is itself not taken for an opened one.
    for (let i = 0; i < 2; i++) {
      await cancel(id);
      expect(outcome(await start(id, "active"))).toEqual(NOT_OPEN);
      expect(await view(id)).toBeNull();
      const res = await start(id, "trial");
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toMatchObject({
        status: "setup",
        setup_state: "none",
        opened_at: null,
        opened_unpaid: null,
      });
    }
    expect(outcome(await open(id))).toEqual([409, "Setup belum lunas"]);
    const [draft] = await billed(id);
    await setInvoice(draft!.id, "issued");
    expect(outcome(await open(id))).toEqual([409, "Setup belum lunas"]);
    await setInvoice(draft!.id, "paid");
    expect((await open(id)).json().data).toMatchObject({ status: "trial", opened_unpaid: false });
  });

  it("does not forget an unopened shop after a plan change in setup", async () => {
    const id = await newShop("mulai");
    expect((await start(id, "trial")).json().data.status).toBe("setup");
    await cancel(id);
    expect(outcome(await start(id, "active"))).toEqual(NOT_OPEN);
    expect((await start(id, "trial")).json().data.status).toBe("setup");
  });

  it.each(["trial", "active"] as const)(
    "an opened shop restarts as %s, again and again",
    async (status) => {
      const id = await newShop();
      expect((await open(id, { accept_unpaid: true })).statusCode).toBe(200);
      await cancel(id);
      await startsAs(id, status);
      await cancel(id);
      await startsAs(id, status);
    }
  );

  it.each(["trial", "active"] as const)(
    "a shop from before this release restarts as %s",
    async (status) => {
      await seedShop(h().db, SHOP_A);
      await seedSubscription(h().db, SHOP_A, { status: "cancelled" });
      await startsAs(SHOP_A, status);
      await cancel(SHOP_A);
      await startsAs(SHOP_A, status);
    }
  );

  it.each(["trial", "active"] as const)(
    "a shop a script opened at once restarts as %s",
    async (status) => {
      const shopsService = createShopsService(h().db, createShopsRepository(), {});
      const { id } = await shopsService.create(
        {
          org_id: SHOP_A,
          slug: "toko-skrip",
          name: "Toko Skrip",
          timezone: "Asia/Jakarta",
          plan_code: "tumbuh",
        },
        { id: "script", name: "Skrip" },
        { trial: true }
      );
      const row = await current(id);
      expect(row).toMatchObject({ status: "trial", openedBy: row?.createdBy, openedUnpaid: false });
      expect(row?.openedAt).toBeInstanceOf(Date);
      await cancel(id);
      await startsAs(id, status);
    }
  );
});
