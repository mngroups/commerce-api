import { eq } from "drizzle-orm";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  platformInvoiceLines,
  platformInvoices,
  shops,
} from "../../../db/schema/index.js";

const h = setupApp();
const OPERATOR = ["platform:all"];
const SELLER = ["shop.billing:view"];

async function seedInvoice(shopId: string, period: string, status: "draft" | "issued" | "paid") {
  const [inv] = await h()
    .db.insert(platformInvoices)
    .values({ shopId, period, number: `OMZ/${shopId.slice(-1)}/${period}`, status, total: 5000 })
    .returning();
  await h()
    .db.insert(platformInvoiceLines)
    .values({
      invoiceId: inv!.id,
      shopId,
      kind: "mall_fee",
      description: `Potongan mall ${period}`,
      amount: 5000,
      createdBy: "system",
    });
  return inv!;
}

const as = async (perms: string[], orgId?: string) => h().as(perms, orgId ? { orgId } : undefined);
const get = async (url: string, perms = OPERATOR, orgId?: string) =>
  h().app.inject({ url, headers: await as(perms, orgId) });
const send = async (method: "POST" | "DELETE", url: string, payload?: object) =>
  h().app.inject({ method, url, headers: await as(OPERATOR), payload });

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

describe("seller invoices", () => {
  it("lists only the seller's own issued and paid invoices, never drafts", async () => {
    await seedInvoice(SHOP_A, "2026-10", "paid");
    await seedInvoice(SHOP_A, "2026-11", "issued");
    await seedInvoice(SHOP_A, "2026-12", "draft");
    await seedInvoice(SHOP_B, "2026-11", "issued");
    const res = await get("/v1/shop/billing/invoices", SELLER, SHOP_A);
    expect(res.statusCode).toBe(200);
    const items = res.json().data.items as { period: string; lines: unknown[] }[];
    expect(items.map((i) => i.period)).toEqual(["2026-11", "2026-10"]);
    expect(items[0]?.lines).toHaveLength(1);
  });

  it("answers 404 for another shop's invoice or a draft, 403 without the permission", async () => {
    const other = await seedInvoice(SHOP_B, "2026-11", "issued");
    const draft = await seedInvoice(SHOP_A, "2026-12", "draft");
    expect((await get(`/v1/shop/billing/invoices/${other.id}`, SELLER, SHOP_A)).statusCode).toBe(
      404
    );
    expect((await get(`/v1/shop/billing/invoices/${draft.id}`, SELLER, SHOP_A)).statusCode).toBe(
      404
    );
    expect((await get("/v1/shop/billing/invoices", ["shop.order:view"], SHOP_A)).statusCode).toBe(
      403
    );
  });
});

describe("operator invoices", () => {
  it("lists drafts filtered by period, with the shop's name", async () => {
    await seedInvoice(SHOP_A, "2026-12", "draft");
    await seedInvoice(SHOP_B, "2026-11", "draft");
    const res = await get("/v1/platform/billing/invoices?status=draft&period=2026-12");
    expect(res.json().data).toMatchObject({
      total: 1,
      items: [{ shop_id: SHOP_A, shop_name: "Toko toko-a", period: "2026-12" }],
    });
  });

  it("adds an adjustment to a draft and recomputes the total; refuses on issued", async () => {
    const draft = await seedInvoice(SHOP_A, "2026-12", "draft");
    const res = await send("POST", `/v1/platform/billing/invoices/${draft.id}/lines`, {
      description: "Diskon pindahan Shopify",
      amount: -2000,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.total).toBe(3000);
    expect(res.json().data.lines).toHaveLength(2);
    const issued = await seedInvoice(SHOP_B, "2026-12", "issued");
    const refused = await send("POST", `/v1/platform/billing/invoices/${issued.id}/lines`, {
      description: "x",
      amount: 1,
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().message).toBe("Hanya draf yang bisa diubah");
  });

  it("deletes an adjustment, not a system line", async () => {
    const draft = await seedInvoice(SHOP_A, "2026-12", "draft");
    const added = await send("POST", `/v1/platform/billing/invoices/${draft.id}/lines`, {
      description: "Diskon",
      amount: -1000,
    });
    const adj = (added.json().data.lines as { id: string; kind: string }[]).find(
      (l) => l.kind === "adjustment"
    );
    const sys = (added.json().data.lines as { id: string; kind: string }[]).find(
      (l) => l.kind === "mall_fee"
    );
    const bad = await send("DELETE", `/v1/platform/billing/invoices/${draft.id}/lines/${sys!.id}`);
    expect(bad.statusCode).toBe(422);
    const ok = await send("DELETE", `/v1/platform/billing/invoices/${draft.id}/lines/${adj!.id}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.total).toBe(5000);
  });

  it("runs the draft build on demand", async () => {
    await h()
      .db.update(shops)
      .set({ createdAt: new Date("2026-01-01T00:00:00Z") });
    await seedSubscription(h().db, SHOP_A, { status: "trial" });
    await h()
      .db.insert(ledgerEntries)
      .values({
        shopId: SHOP_A,
        type: "platform_fee",
        amount: -1000,
        occurredAt: new Date("2026-12-10T03:00:00Z"),
      });
    const res = await send("POST", "/v1/platform/billing/drafts", {
      now: "2027-01-03T03:00:00Z",
    });
    expect(res.json().data).toEqual({ created: 1, updated: 0, skipped: 0 });
  });

  it("is closed to sellers", async () => {
    expect((await get("/v1/platform/billing/invoices", SELLER, SHOP_A)).statusCode).toBe(403);
  });
});

describe("billing email", () => {
  it("is saved at creation and by the seller; an invalid one is 422", async () => {
    const id = "00000000-0000-4000-8000-00000000000c";
    const created = await h().app.inject({
      method: "POST",
      url: "/v1/platform/shops",
      headers: await as(OPERATOR),
      payload: { org_id: id, slug: "toko-c", name: "Toko C", billing_email: "pemilik@toko.id" },
    });
    expect(created.json().data.billing_email).toBe("pemilik@toko.id");
    const headers = await as(["shop.settings:manage"], SHOP_A);
    const patch = (billing_email: string) =>
      h().app.inject({
        method: "PATCH",
        url: "/v1/shop/settings",
        headers,
        payload: { billing_email },
      });
    expect((await patch("tagihan@toko-a.id")).json().data.billing_email).toBe("tagihan@toko-a.id");
    expect((await patch("bukan-email")).statusCode).toBe(422);
    const [a] = await h().db.select().from(shops).where(eq(shops.id, SHOP_A));
    expect(a?.billingEmail).toBe("tagihan@toko-a.id");
  });
});

describe("invoice kind in views", () => {
  it("the seller list shows kind and addon_purchase_id; operators filter by kind", async () => {
    const monthly = await seedInvoice(SHOP_A, "2026-11", "issued");
    const [addon] = await h()
      .db.insert(platformInvoices)
      .values({
        shopId: SHOP_A,
        period: "2026-12",
        number: "OMZ/A/addon",
        kind: "addon",
        status: "issued",
        total: 750_000,
      })
      .returning();
    const res = await get("/v1/shop/billing/invoices", SELLER, SHOP_A);
    const items = res.json().data.items as { number: string; kind: string }[];
    expect(items.map((i) => [i.number, i.kind])).toEqual(
      expect.arrayContaining([
        [monthly.number, "monthly"],
        ["OMZ/A/addon", "addon"],
      ])
    );
    expect(items).toHaveLength(2);
    expect(res.json().data.items[0]).toHaveProperty("addon_purchase_id", null);
    const op = await get("/v1/platform/billing/invoices?kind=addon");
    expect(op.json().data.items.map((i: { id: string }) => i.id)).toEqual([addon!.id]);
  });
});
