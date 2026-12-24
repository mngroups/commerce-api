import { eq } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { addonPurchases, platformInvoices } from "../../../db/schema/index.js";
import { answers, fakeGateway, OPERATOR, PLATFORM, SELLER, seedBuyable } from "./support.js";

const g = fakeGateway();
const h = setupApp(PLATFORM, { gateways: { xendit: g.gateway } });
let productId: string;

beforeEach(async () => {
  g.reset();
  ({ productId } = await seedBuyable(h));
});

const call = async (
  method: "GET" | "POST" | "PUT",
  url: string,
  payload?: object,
  perms = OPERATOR
) => h().app.inject({ method, url, payload, headers: await h().as(perms) });

async function bought() {
  const res = await call(
    "POST",
    "/v1/shop/addons/ads-setup-meta/purchases",
    { answers: answers(productId) },
    SELLER
  );
  return res.json().data as { id: string; invoice: { id: string } };
}
async function paid() {
  const p = await bought();
  await h().app.inject({
    method: "POST",
    url: "/v1/platform/billing/webhook/xendit",
    headers: { "x-callback-token": PLATFORM.PLATFORM_XENDIT_CALLBACK_TOKEN },
    payload: { payableId: p.invoice.id, externalRef: "inv_1", status: "paid", amount: 750_000 },
  });
  return p;
}

describe("the operator add-on queue", () => {
  it("lists paid purchases by default, with shop and products", async () => {
    const unpaid = await bought();
    const res = await call("GET", "/v1/platform/addon-purchases");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ items: [], total: 0 });
    const all = await call("GET", "/v1/platform/addon-purchases?status=awaiting_payment");
    expect(all.json().data.items.map((i: { id: string }) => i.id)).toEqual([unpaid.id]);
  });

  it("shows one purchase with shop, products and the paid status", async () => {
    await call("POST", `/v1/shop/addon-purchases/${(await bought()).id}/cancel`, undefined, SELLER);
    const p = await paid();
    const list = await call("GET", "/v1/platform/addon-purchases");
    expect(list.json().data.items.map((i: { id: string }) => i.id)).toEqual([p.id]);
    const one = await call("GET", `/v1/platform/addon-purchases/${p.id}`);
    expect(one.json().data).toMatchObject({
      id: p.id,
      status: "queued",
      shop_name: "Toko toko-a",
      shop_billing_email: "pemilik@toko-a.id",
      products: [{ id: productId, name: "Kaos" }],
    });
  });

  it("moves queued → in_progress → done; other moves are 422", async () => {
    const p = await paid();
    expect((await call("POST", `/v1/platform/addon-purchases/${p.id}/done`)).statusCode).toBe(422);
    const started = await call("POST", `/v1/platform/addon-purchases/${p.id}/start`);
    expect(started.json().data.status).toBe("in_progress");
    const done = await call("POST", `/v1/platform/addon-purchases/${p.id}/done`);
    expect(done.json().data).toMatchObject({ status: "done" });
    expect(done.json().data.done_at).not.toBeNull();
    const again = await call("POST", `/v1/platform/addon-purchases/${p.id}/start`);
    expect(again.statusCode).toBe(422);
    expect(again.json().message).toBe("Status pembelian tidak bisa diubah ke sana");
  });

  it("cancel needs a reason; cancelling an unpaid one voids its invoice", async () => {
    const p = await bought();
    const blank = await call("POST", `/v1/platform/addon-purchases/${p.id}/cancel`, {
      reason: " ",
    });
    expect(blank.statusCode).toBe(422);
    const res = await call("POST", `/v1/platform/addon-purchases/${p.id}/cancel`, {
      reason: "Seller minta batal",
    });
    expect(res.json().data).toMatchObject({
      status: "cancelled",
      cancel_reason: "Seller minta batal",
    });
    const [inv] = await h()
      .db.select()
      .from(platformInvoices)
      .where(eq(platformInvoices.id, p.invoice.id));
    expect(inv!.status).toBe("void");
  });

  it("a paid purchase can be cancelled; its invoice stays paid", async () => {
    const p = await paid();
    const res = await call("POST", `/v1/platform/addon-purchases/${p.id}/cancel`, {
      reason: "Refund manual",
    });
    expect(res.json().data).toMatchObject({ status: "cancelled", invoice: { status: "paid" } });
  });

  it("the note shows on the seller's view", async () => {
    const p = await paid();
    const res = await call("PUT", `/v1/platform/addon-purchases/${p.id}/note`, {
      note: "Akses BM sudah kami terima.",
    });
    expect(res.json().data.operator_note).toBe("Akses BM sudah kami terima.");
    const seller = await call("GET", `/v1/shop/addon-purchases/${p.id}`, undefined, SELLER);
    expect(seller.json().data).toMatchObject({ operator_note: "Akses BM sudah kami terima." });
    expect(seller.json().data.operator_note_at).not.toBeNull();
  });

  it("is closed to sellers", async () => {
    const p = await paid();
    expect((await call("GET", "/v1/platform/addon-purchases", undefined, SELLER)).statusCode).toBe(
      403
    );
    expect(
      (await call("POST", `/v1/platform/addon-purchases/${p.id}/start`, undefined, SELLER))
        .statusCode
    ).toBe(403);
    const row = (await h().db.select().from(addonPurchases))[0]!;
    expect(row.status).toBe("queued");
  });
});
