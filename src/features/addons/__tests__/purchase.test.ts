import { eq } from "drizzle-orm";
import {
  markSandbox,
  SUSPENDED,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  addonPurchases,
  addons,
  platformInvoiceLines,
  platformInvoices,
  shops,
} from "../../../db/schema/index.js";
import { answers, fakeGateway, PLATFORM, SELLER, seedBuyable } from "./support.js";

const g = fakeGateway();
const h = setupApp(PLATFORM, { gateways: { xendit: g.gateway } });
let productId: string;

beforeEach(async () => {
  g.reset();
  ({ productId } = await seedBuyable(h));
});

const post = async (url: string, payload?: object) =>
  h().app.inject({ method: "POST", url, payload, headers: await h().as(SELLER) });
const buy = (a: object = answers(productId)) =>
  post("/v1/shop/addons/ads-setup-meta/purchases", { answers: a });
const counts = async () => ({
  purchases: (await h().db.select().from(addonPurchases)).length,
  invoices: (await h().db.select().from(platformInvoices)).length,
});

describe("buying an add-on", () => {
  it("creates the purchase and its add-on invoice, issued with a payment link", async () => {
    const res = await buy();
    expect(res.statusCode).toBe(200);
    const p = res.json().data;
    expect(p).toMatchObject({
      addon_code: "ads-setup-meta",
      addon_name: "Setup Iklan Meta",
      price: 750_000,
      status: "awaiting_payment",
      answers: {
        contact_whatsapp: "+6281234567890",
        daily_budget: 100_000,
        product_ids: [productId],
      },
      invoice: { status: "issued", total: 750_000, payment_url: "https://pay.test/inv_1" },
    });
    const [inv] = await h().db.select().from(platformInvoices);
    expect(inv).toMatchObject({ kind: "addon", total: 750_000 });
    const lines = await h().db.select().from(platformInvoiceLines);
    expect(lines.map((l) => [l.kind, l.description, l.amount])).toEqual([
      ["addon", "Setup Iklan Meta", 750_000],
    ]);
  });

  it("a second click returns the same purchase and link", async () => {
    const first = (await buy()).json().data;
    const second = (await buy()).json().data;
    expect(second.id).toBe(first.id);
    expect(second.invoice.payment_url).toBe(first.invoice.payment_url);
    expect(await counts()).toEqual({ purchases: 1, invoices: 1 });
    expect(g.state.creates).toHaveLength(1);
  });

  it("refuses another shop's product or a foreign attachment key, creating nothing", async () => {
    await seedShop(h().db, SHOP_B);
    const { product: other } = await seedProduct(h().db, SHOP_B, { slug: "lain" });
    const foreign = await buy(answers(other.id));
    expect(foreign.statusCode).toBe(422);
    expect(foreign.json().message).toBe("Produk tidak ditemukan di toko ini");
    const badKey = await buy(answers(productId, { attachments: ["../etc/passwd"] }));
    expect(badKey.statusCode).toBe(422);
    expect(await counts()).toEqual({ purchases: 0, invoices: 0 });
  });

  it("refuses a bad WhatsApp number or a non-https material link", async () => {
    const phone = await buy(answers(productId, { contact_whatsapp: "abc" }));
    expect(phone.json().message).toBe("Nomor WhatsApp tidak valid");
    const link = await buy(answers(productId, { material_link: "http://drive.test/x" }));
    expect(link.statusCode).toBe(422);
  });

  it("sandbox and demo shops cannot buy; suspended neither; past_due can", async () => {
    await markSandbox(h().db, SHOP_A);
    expect((await buy()).json().message).toBe("Toko ini tidak bisa membeli add-on");
    await markSandbox(h().db, SHOP_A, false);
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect((await buy()).statusCode).toBe(403);
    await h()
      .db.update(shops)
      .set({ isDemo: false, ...SUSPENDED })
      .where(eq(shops.id, SHOP_A));
    const suspended = await buy();
    expect(suspended.statusCode).toBe(403);
    expect(suspended.json().message).toBe(
      "Toko sedang ditangguhkan. Hubungi MN untuk mengaktifkan kembali."
    );
    const catalog = await h().app.inject({ url: "/v1/shop/addons", headers: await h().as(SELLER) });
    expect(catalog.json().data).toMatchObject({ buyable: false });
    await h()
      .db.update(shops)
      .set({ status: "active", suspendedReason: null, suspendedAt: null })
      .where(eq(shops.id, SHOP_A));
    await seedSubscription(h().db, SHOP_A, { status: "past_due" });
    expect((await buy()).statusCode).toBe(200);
  });

  it("an inactive add-on is 404", async () => {
    await h().db.update(addons).set({ active: false }).where(eq(addons.code, "ads-setup-meta"));
    expect((await buy()).statusCode).toBe(404);
  });

  it("repricing keeps the purchase and invoice price; paying again charges the invoice total", async () => {
    const p = (await buy()).json().data;
    await h().db.update(addons).set({ price: 900_000 }).where(eq(addons.code, "ads-setup-meta"));
    await h()
      .db.update(platformInvoices)
      .set({ paymentExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(platformInvoices.id, p.invoice.id));
    const again = await post(`/v1/shop/addon-purchases/${p.id}/pay`);
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toMatchObject({ price: 750_000, invoice: { total: 750_000 } });
    expect(again.json().data.invoice.payment_url).toBe("https://pay.test/inv_2");
    expect(g.state.creates.map((c) => c.amount)).toEqual([750_000, 750_000]);
  });

  it("a failed payment link answers 502 and leaves the purchase cancelled, invoice void", async () => {
    g.state.lose = true;
    const res = await buy();
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe("Link pembayaran belum bisa dibuat. Coba lagi sebentar lagi.");
    const [p] = await h().db.select().from(addonPurchases);
    expect(p).toMatchObject({ status: "cancelled", cancelReason: "Link pembayaran gagal dibuat" });
    const [inv] = await h().db.select().from(platformInvoices);
    expect(inv!.status).toBe("void");
  });

  it("the seller cancels only while awaiting payment, voiding the invoice", async () => {
    const p = (await buy()).json().data;
    const res = await post(`/v1/shop/addon-purchases/${p.id}/cancel`);
    expect(res.json().data).toMatchObject({
      status: "cancelled",
      cancel_reason: "Dibatalkan penjual",
      invoice: { status: "void", payment_url: null },
    });
    expect(g.state.expired).toEqual(["inv_1"]);
    expect((await post(`/v1/shop/addon-purchases/${p.id}/cancel`)).statusCode).toBe(422);
  });

  it("lists only the shop's own purchases; another shop's is 404", async () => {
    const p = (await buy()).json().data;
    const list = await h().app.inject({
      url: "/v1/shop/addon-purchases",
      headers: await h().as(SELLER),
    });
    expect(list.json().data).toMatchObject({ total: 1, items: [{ id: p.id }] });
    await seedShop(h().db, SHOP_B);
    const other = await h().app.inject({
      url: `/v1/shop/addon-purchases/${p.id}`,
      headers: await h().as(SELLER, { orgId: SHOP_B }),
    });
    expect(other.statusCode).toBe(404);
  });
});

describe("buying without MN's gateway", () => {
  const bare = setupApp();
  beforeEach(() => seedBuyable(bare));

  it("answers 503 and creates nothing", async () => {
    const { productId: id } = { productId: (await bare().db.select().from(addons))[0]!.id };
    const res = await bare().app.inject({
      method: "POST",
      url: "/v1/shop/addons/ads-setup-meta/purchases",
      payload: { answers: answers(id) },
      headers: await bare().as(SELLER),
    });
    expect(res.statusCode).toBe(503);
    expect((await bare().db.select().from(addonPurchases)).length).toBe(0);
  });
});
