import { eq } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { addonPurchases, outbox, platformInvoices } from "../../../db/schema/index.js";
import { answers, fakeGateway, PLATFORM, SELLER, seedBuyable } from "./support.js";

const g = fakeGateway();
const TEAM = "tim@mn.test,ops@mn.test";

function suite(env: Record<string, string>) {
  const h = setupApp({ ...PLATFORM, ...env }, { gateways: { xendit: g.gateway } });
  let productId: string;
  beforeEach(async () => {
    g.reset();
    ({ productId } = await seedBuyable(h));
  });
  const buy = async () =>
    (
      await h().app.inject({
        method: "POST",
        url: "/v1/shop/addons/ads-setup-meta/purchases",
        payload: { answers: answers(productId) },
        headers: await h().as(SELLER),
      })
    ).json().data as { id: string; invoice: { id: string } };
  const pay = (invoiceId: string, ref = "inv_1") =>
    h().app.inject({
      method: "POST",
      url: "/v1/platform/billing/webhook/xendit",
      headers: { "x-callback-token": PLATFORM.PLATFORM_XENDIT_CALLBACK_TOKEN },
      payload: { payableId: invoiceId, externalRef: ref, status: "paid", amount: 750_000 },
    });
  const mails = async () =>
    (await h().db.select().from(outbox).where(eq(outbox.topic, "notification.send")))
      .map((m) => m.payload as { to: string; subject: string; text: string })
      // The bill mailed at purchase is not what these tests look at.
      .filter((m) => !m.subject.startsWith("Tagihan add-on"));
  const purchaseOf = async (id: string) =>
    (await h().db.select().from(addonPurchases).where(eq(addonPurchases.id, id)))[0]!;
  return { h, buy, pay, mails, purchaseOf };
}

describe("a paid add-on invoice", () => {
  const s = suite({ ADDONS_NOTIFY_EMAIL: TEAM });

  it("queues the purchase and emails the team and the seller", async () => {
    const p = await s.buy();
    expect((await s.pay(p.invoice.id)).statusCode).toBe(200);
    const row = await s.purchaseOf(p.id);
    expect(row.status).toBe("queued");
    expect(row.paidAt).toBeInstanceOf(Date);
    const sent = await s.mails();
    expect(sent.map((m) => [m.to, m.subject]).sort()).toEqual([
      ["ops@mn.test", "Add-on dibayar: Setup Iklan Meta — Toko toko-a"],
      ["pemilik@toko-a.id", "Pembayaran diterima: Setup Iklan Meta"],
      ["tim@mn.test", "Add-on dibayar: Setup Iklan Meta — Toko toko-a"],
    ]);
    expect(sent.find((m) => m.to === "pemilik@toko-a.id")?.text).toContain(
      "Terima kasih. Tim kami akan menghubungi Anda lewat WhatsApp untuk memulai Setup Iklan Meta."
    );
  });

  it("the same paid event twice emails once", async () => {
    const p = await s.buy();
    await s.pay(p.invoice.id);
    await s.pay(p.invoice.id);
    expect(await s.mails()).toHaveLength(3);
  });

  it("a payment after the purchase was cancelled asks the team for a refund", async () => {
    const p = await s.buy();
    await s.h().app.inject({
      method: "POST",
      url: `/v1/shop/addon-purchases/${p.id}/cancel`,
      headers: await s.h().as(SELLER),
    });
    await s.pay(p.invoice.id);
    expect((await s.purchaseOf(p.id)).status).toBe("cancelled");
    const [inv] = await s
      .h()
      .db.select()
      .from(platformInvoices)
      .where(eq(platformInvoices.id, p.invoice.id));
    expect(inv!.status).toBe("void");
    const sent = await s.mails();
    expect(sent.map((m) => m.to).sort()).toEqual(["ops@mn.test", "tim@mn.test"]);
    expect(sent[0]!.subject).toBe(
      "Pembayaran masuk untuk add-on yang sudah dibatalkan — perlu refund"
    );
  });
});

describe("a paid add-on invoice without ADDONS_NOTIFY_EMAIL", () => {
  const s = suite({});

  it("still queues the purchase and sends only the seller's receipt", async () => {
    const p = await s.buy();
    await s.pay(p.invoice.id);
    expect((await s.purchaseOf(p.id)).status).toBe("queued");
    expect((await s.mails()).map((m) => m.to)).toEqual(["pemilik@toko-a.id"]);
  });
});
