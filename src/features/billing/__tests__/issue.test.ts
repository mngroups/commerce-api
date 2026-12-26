import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { markSandbox, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { outbox, platformInvoiceLines, platformInvoices, shops } from "../../../db/schema/index.js";
import type { GatewayPayment, PaymentGateway } from "../../../ports/payment.js";
import { applyBillingEvent } from "../paid.js";

const PLATFORM = {
  PLATFORM_XENDIT_SECRET_KEY: "xnd_platform",
  PLATFORM_XENDIT_CALLBACK_TOKEN: "platform-cb-token",
};

/** In-memory Xendit for MN's own account. */
function fakeXendit() {
  const invoices = new Map<string, GatewayPayment>();
  const state = {
    creates: [] as { id: string; amount: number; description?: string; email: string }[],
    finds: 0,
    lose: false,
    expired: [] as string[],
    /** Runs while the gateway call is in flight (another operator acting meanwhile). */
    during: null as null | ((payableId: string) => Promise<void>),
  };
  const gateway: PaymentGateway = {
    method: "xendit",
    async createPayment({ payable, amount, credentials, description, buyer }) {
      expect(credentials?.secretKey).toBe("xnd_platform");
      expect(payable.kind).toBe("platform_invoice");
      state.creates.push({ id: payable.id, amount, description, email: buyer.email });
      const inv = {
        externalRef: `inv_${state.creates.length}`,
        redirectUrl: `https://pay.test/inv_${state.creates.length}`,
        status: "pending" as const,
      };
      invoices.set(payable.id, inv);
      await state.during?.(payable.id);
      if (state.lose) throw new AppError(502, "Gagal menghubungi Xendit, coba lagi");
      return inv;
    },
    async findPayment(_c, payable) {
      state.finds += 1;
      return invoices.get(payable.id) ?? null;
    },
    async expirePayment(_c, ref) {
      state.expired.push(ref);
    },
  };
  return { gateway, state };
}

const x = fakeXendit();
const h = setupApp(PLATFORM, { gateways: { xendit: x.gateway } });
const OPERATOR = ["platform:all"];

beforeEach(async () => {
  x.state.creates = [];
  x.state.finds = 0;
  x.state.lose = false;
  x.state.expired = [];
  x.state.during = null;
  await seedShop(h().db, SHOP_A);
  await h().db.update(shops).set({ billingEmail: "pemilik@toko-a.id" }).where(eq(shops.id, SHOP_A));
});

async function draft(total = 549_000) {
  const [inv] = await h()
    .db.insert(platformInvoices)
    .values({ shopId: SHOP_A, period: "2026-12", number: "OMZ/2612/0001", total })
    .returning();
  await h().db.insert(platformInvoiceLines).values({
    invoiceId: inv!.id,
    shopId: SHOP_A,
    kind: "subscription",
    description: "Langganan",
    amount: total,
    createdBy: "system",
  });
  return inv!;
}
const post = async (url: string, app = h) =>
  app().app.inject({ method: "POST", url, headers: await app().as(OPERATOR) });

describe("issuing an invoice", () => {
  it("pays as billing@mngroup.id when the shop has no billing email", async () => {
    await h().db.update(shops).set({ billingEmail: null }).where(eq(shops.id, SHOP_A));
    const inv = await draft();
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(res.statusCode).toBe(200);
    expect(x.state.creates.map((c) => c.email)).toEqual(["billing@mngroup.id"]);
  });

  it("issues a positive draft on MN's account, due in 14 days, and mails the link", async () => {
    const inv = await draft();
    const before = Date.now();
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data).toMatchObject({ status: "issued", payment_url: "https://pay.test/inv_1" });
    const due = new Date(data.due_at).getTime() - new Date(data.issued_at).getTime();
    expect(due).toBe(14 * 24 * 3600_000);
    expect(new Date(data.issued_at).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(x.state.creates).toEqual([
      {
        id: inv.id,
        amount: 549_000,
        description: "Tagihan Omza OMZ/2612/0001 — Toko toko-a",
        email: "pemilik@toko-a.id",
      },
    ]);
    const mails = await h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));
    expect(mails).toHaveLength(1);
    expect(mails[0]?.payload).toMatchObject({
      to: "pemilik@toko-a.id",
      subject: "Tagihan Omza OMZ/2612/0001",
    });
    expect(String(mails[0]?.payload.text)).toContain("https://pay.test/inv_1");
    expect(mails[0]?.payload.content).toMatchObject({
      from: "omza",
      intro: "Halo Toko toko-a, ini tagihan Omza untuk Desember 2026.",
      action: { url: "https://pay.test/inv_1" },
    });
  });

  it("refuses a zero or negative total", async () => {
    const inv = await draft(0);
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Total tagihan harus lebih dari nol");
  });

  it("retries a lost Xendit response without creating a second payment", async () => {
    const inv = await draft();
    x.state.lose = true;
    const first = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({ status: "issued", payment_url: null });
    x.state.lose = false;
    const again = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(again.json().data.payment_url).toBe("https://pay.test/inv_1");
    expect(x.state.creates).toHaveLength(1);
    expect(x.state.finds).toBe(2);
  });

  it("voids an issued invoice and expires its payment; a paid one cannot be voided", async () => {
    const inv = await draft();
    await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/void`);
    expect(res.json().data.status).toBe("void");
    expect(x.state.expired).toEqual(["inv_1"]);
    await h().db.update(platformInvoices).set({ status: "paid" });
    expect((await post(`/v1/platform/billing/invoices/${inv.id}/void`)).statusCode).toBe(422);
  });
});

describe("issuing races", () => {
  const mails = () => h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));

  it("a void during the gateway call expires the new link and mails nothing", async () => {
    const inv = await draft();
    x.state.during = async (id) => {
      await h()
        .db.update(platformInvoices)
        .set({ status: "void" })
        .where(eq(platformInvoices.id, id));
    };
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(res.json().data).toMatchObject({ status: "void", payment_url: null });
    expect(x.state.expired).toEqual(["inv_1"]);
    expect(await mails()).toHaveLength(0);
  });

  it("a concurrent issue that stored its link first wins; ours is expired, no second mail", async () => {
    const inv = await draft();
    x.state.during = async (id) => {
      await h()
        .db.update(platformInvoices)
        .set({ paymentRef: "inv_winner", paymentUrl: "https://pay.test/winner" })
        .where(eq(platformInvoices.id, id));
    };
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(res.json().data.payment_url).toBe("https://pay.test/winner");
    expect(x.state.expired).toEqual(["inv_1"]);
    expect(await mails()).toHaveLength(0);
  });

  it("re-issuing after the link expired creates a fresh link and mails it", async () => {
    const inv = await draft();
    await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    await h()
      .db.update(platformInvoices)
      .set({ paymentExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(platformInvoices.id, inv.id));
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(res.json().data.payment_url).toBe("https://pay.test/inv_2");
    expect(x.state.creates).toHaveLength(2);
    expect(await mails()).toHaveLength(2);
    const [row] = await h()
      .db.select()
      .from(platformInvoices)
      .where(eq(platformInvoices.id, inv.id));
    expect(row!.paymentExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("without MN's Xendit keys", () => {
  const bare = setupApp({}, { gateways: { xendit: x.gateway } });
  it("answers 503 and leaves the draft as it is", async () => {
    await seedShop(bare().db, SHOP_A);
    const [inv] = await bare()
      .db.insert(platformInvoices)
      .values({ shopId: SHOP_A, period: "2026-12", number: "OMZ/2612/0001", total: 1000 })
      .returning();
    const res = await post(`/v1/platform/billing/invoices/${inv!.id}/issue`, bare);
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe("Pembayaran MN belum dikonfigurasi");
    const [after] = await bare().db.select().from(platformInvoices);
    expect(after?.status).toBe("draft");
  });
});

describe("issuing an add-on invoice", () => {
  async function addonDraft() {
    const [inv] = await h()
      .db.insert(platformInvoices)
      .values({
        shopId: SHOP_A,
        period: "2026-12",
        number: "OMZ/2612/0002",
        kind: "addon",
        total: 750_000,
      })
      .returning();
    await h().db.insert(platformInvoiceLines).values({
      invoiceId: inv!.id,
      shopId: SHOP_A,
      kind: "addon",
      description: "Setup Iklan Meta",
      amount: 750_000,
      createdBy: "system",
    });
    return inv!;
  }

  it("is due in 7 days and its link expires then", async () => {
    const inv = await addonDraft();
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    const due = new Date(data.due_at).getTime() - new Date(data.issued_at).getTime();
    expect(due).toBe(7 * 24 * 3600_000);
    const [row] = await h()
      .db.select()
      .from(platformInvoices)
      .where(eq(platformInvoices.id, inv.id));
    expect(row!.paymentExpiresAt?.getTime()).toBe(row!.dueAt?.getTime());
  });

  it("a fresh link never outlives the 14-day pay window", async () => {
    const DAY = 24 * 3600_000;
    const created = Date.now() - 10 * DAY;
    const inv = await addonDraft();
    // Re-pay on day 10: the old link lapsed on day 7.
    await h()
      .db.update(platformInvoices)
      .set({
        status: "issued",
        createdAt: new Date(created),
        issuedAt: new Date(created),
        dueAt: new Date(created + 7 * DAY),
        paymentUrl: "https://pay.test/old",
        paymentRef: "old",
        paymentExpiresAt: new Date(created + 7 * DAY),
      })
      .where(eq(platformInvoices.id, inv.id));
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(res.statusCode).toBe(200);
    const [row] = await h()
      .db.select()
      .from(platformInvoices)
      .where(eq(platformInvoices.id, inv.id));
    expect(row!.paymentUrl).not.toBe("https://pay.test/old");
    expect(row!.paymentExpiresAt?.getTime()).toBe(created + 14 * DAY);

    // Past the window, no new link at all: the purchase is about to be cancelled.
    await h()
      .db.update(platformInvoices)
      .set({ createdAt: new Date(created - 5 * DAY), paymentExpiresAt: new Date(created) })
      .where(eq(platformInvoices.id, inv.id));
    const late = await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    expect(late.statusCode).toBe(422);
    expect(late.json().message).toBe("Batas pembayaran add-on ini sudah lewat");
  });

  it("is not voided from Tagihan toko", async () => {
    const inv = await addonDraft();
    await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    const res = await post(`/v1/platform/billing/invoices/${inv.id}/void`);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Tagihan add-on dibatalkan dari halaman Add-ons toko");
    const [row] = await h()
      .db.select()
      .from(platformInvoices)
      .where(eq(platformInvoices.id, inv.id));
    expect(row!.status).toBe("issued");
  });

  it("mails the seller a bill naming the add-on", async () => {
    const inv = await addonDraft();
    await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
    const mails = await h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));
    expect(mails).toHaveLength(1);
    expect(mails[0]?.payload).toMatchObject({
      to: "pemilik@toko-a.id",
      subject: "Tagihan add-on Omza OMZ/2612/0002",
    });
    expect(mails[0]?.payload.content).toMatchObject({
      title: "Tagihan add-on Omza",
      intro:
        "Halo Toko toko-a, ini tagihan untuk Setup Iklan Meta. Tim kami mulai mengerjakan setelah pembayaran diterima.",
      action: { label: "Bayar sekarang", url: "https://pay.test/inv_1" },
    });
  });
});

describe("issuing a setup invoice", () => {
  const mails = () => h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));

  async function setupDrafts() {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh", status: "setup" });
    const res = await h().app.inject({
      method: "POST",
      url: `/v1/platform/shops/${SHOP_A}/setup-invoice`,
      headers: await h().as(OPERATOR),
      payload: { split: true },
    });
    expect(res.statusCode).toBe(201);
    return res.json().data.items as { id: string; number: string; total: number }[];
  }

  it("is due in 14 days and mails a setup bill that names no month", async () => {
    const [first] = await setupDrafts();
    expect(await mails()).toHaveLength(0);
    const res = await post(`/v1/platform/billing/invoices/${first!.id}/issue`);
    expect(res.statusCode).toBe(200);
    const { due_at, issued_at } = res.json().data;
    expect(new Date(due_at).getTime() - new Date(issued_at).getTime()).toBe(14 * 24 * 3600_000);
    const [mail] = await mails();
    expect(mail?.payload).toMatchObject({
      to: "pemilik@toko-a.id",
      subject: `Tagihan setup Omza ${first!.number}`,
      content: {
        title: "Tagihan setup Omza",
        intro: "Halo Toko toko-a, ini tagihan setup toko Anda di Omza.",
        action: { label: "Bayar tagihan", url: "https://pay.test/inv_1" },
      },
    });
  });

  it("works for a shop in Mode uji: setup money is real", async () => {
    await markSandbox(h().db);
    const [first] = await setupDrafts();
    const res = await post(`/v1/platform/billing/invoices/${first!.id}/issue`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      kind: "upfront",
      status: "issued",
      payment_url: "https://pay.test/inv_1",
    });
    expect(await mails()).toHaveLength(1);
  });

  const paidEvent = (inv: { id: string; total: number }, amount = inv.total) => ({
    payableId: inv.id,
    externalRef: "inv_1",
    status: "paid" as const,
    amount,
  });
  const invoiceRow = async (id: string) =>
    (await h().db.select().from(platformInvoices).where(eq(platformInvoices.id, id)))[0]!;

  it("one half can be voided, its link expires, and a late payment asks for a refund", async () => {
    const [first, second] = await setupDrafts();
    await post(`/v1/platform/billing/invoices/${first!.id}/issue`);
    const res = await post(`/v1/platform/billing/invoices/${first!.id}/void`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ kind: "upfront", status: "void" });
    expect(x.state.expired).toEqual(["inv_1"]);
    expect((await invoiceRow(second!.id)).status).toBe("draft");

    await h().db.delete(outbox);
    const opts = { provider: "xendit", notify: ["tim@mn.test", "ops@mn.test"] };
    const pay = () => applyBillingEvent(h().db, paidEvent(first!), {}, new Date(), opts);
    expect(await pay()).toEqual({ duplicate: false, ignored: true });
    expect((await pay()).duplicate).toBe(true);
    expect((await invoiceRow(first!.id)).status).toBe("void");
    const sent = (await mails()).map((m) => m.payload);
    expect(sent.map((m) => m.to).sort()).toEqual(["ops@mn.test", "tim@mn.test"]);
    expect(sent[0]).toMatchObject({
      subject: "Pembayaran masuk untuk tagihan setup yang sudah dibatalkan — perlu refund",
      content: {
        title: "Perlu refund",
        intro:
          "Toko toko-a membayar tagihan setup yang sudah dibatalkan. Kembalikan dananya lewat Midtrans.",
        rows: [
          { label: "Toko", value: "Toko toko-a" },
          { label: "Nomor tagihan", value: first!.number },
          { label: "Dibayar", value: "Rp1.750.000" },
        ],
      },
    });
  });

  it("a payment of another amount leaves it unpaid", async () => {
    const [first] = await setupDrafts();
    await post(`/v1/platform/billing/invoices/${first!.id}/issue`);
    const event = paidEvent(first!, first!.total - 1);
    const outcome = await applyBillingEvent(h().db, event, {}, new Date(), { provider: "xendit" });
    expect(outcome).toEqual({ duplicate: false, ignored: true });
    expect(await invoiceRow(first!.id)).toMatchObject({ status: "issued", paidAt: null });
  });

  it("an adjustment on the draft changes what is billed, on that half only", async () => {
    const [first, second] = await setupDrafts();
    const res = await h().app.inject({
      method: "POST",
      url: `/v1/platform/billing/invoices/${first!.id}/lines`,
      headers: await h().as(OPERATOR),
      payload: { description: "Potongan", amount: -250_000 },
    });
    expect(res.statusCode).toBeLessThan(300);
    expect(res.json().data).toMatchObject({ kind: "upfront", total: 1_500_000 });
    await post(`/v1/platform/billing/invoices/${first!.id}/issue`);
    expect(x.state.creates.map((c) => c.amount)).toEqual([1_500_000]);
    expect((await invoiceRow(second!.id)).total).toBe(1_750_000);
  });

  it("opens the shop only when the gateway has confirmed both halves", async () => {
    const open = () =>
      h()
        .as(OPERATOR)
        .then((headers) =>
          h().app.inject({
            method: "POST",
            url: `/v1/platform/shops/${SHOP_A}/open`,
            headers,
            payload: {},
          })
        );
    const drafts = await setupDrafts();
    for (const [i, inv] of drafts.entries()) {
      expect((await open()).statusCode).toBe(409);
      await post(`/v1/platform/billing/invoices/${inv.id}/issue`);
      const event = {
        payableId: inv.id,
        externalRef: `inv_${i + 1}`,
        status: "paid" as const,
        amount: inv.total,
      };
      const outcome = await applyBillingEvent(h().db, event, {}, new Date(), {
        provider: "xendit",
      });
      expect(outcome).toEqual({ duplicate: false, ignored: false });
      const again = await applyBillingEvent(h().db, event, {}, new Date(), { provider: "xendit" });
      expect(again.duplicate).toBe(true);
    }
    const res = await open();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: "trial", setup_state: "paid" });
  });
});
