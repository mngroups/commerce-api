import { eq } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { addonPurchases, platformInvoices } from "../../../db/schema/index.js";
import { expireAddonPurchases } from "../expire.js";
import { answers, fakeGateway, PLATFORM, SELLER, seedBuyable } from "./support.js";

const g = fakeGateway();
const h = setupApp(PLATFORM, { gateways: { xendit: g.gateway } });
const DAY = 24 * 3600_000;
let productId: string;

beforeEach(async () => {
  g.reset();
  ({ productId } = await seedBuyable(h));
});

async function boughtDaysAgo(days: number, invoiceStatus?: "paid") {
  const res = await h().app.inject({
    method: "POST",
    url: "/v1/shop/addons/ads-setup-meta/purchases",
    payload: { answers: answers(productId) },
    headers: await h().as(SELLER),
  });
  const p = res.json().data as { id: string; invoice: { id: string } };
  await h()
    .db.update(addonPurchases)
    .set({ createdAt: new Date(Date.now() - days * DAY) })
    .where(eq(addonPurchases.id, p.id));
  if (invoiceStatus) {
    await h()
      .db.update(platformInvoices)
      .set({ status: invoiceStatus })
      .where(eq(platformInvoices.id, p.invoice.id));
  }
  return p;
}
const statuses = async (p: { id: string; invoice: { id: string } }) => [
  (await h().db.select().from(addonPurchases).where(eq(addonPurchases.id, p.id)))[0]!.status,
  (await h().db.select().from(platformInvoices).where(eq(platformInvoices.id, p.invoice.id)))[0]!
    .status,
];

describe("expireAddonPurchases", () => {
  it("cancels an unpaid purchase older than 14 days and voids its invoice", async () => {
    const p = await boughtDaysAgo(15);
    expect(await expireAddonPurchases(h().db, new Date())).toBe(1);
    expect(await statuses(p)).toEqual(["cancelled", "void"]);
    const [row] = await h().db.select().from(addonPurchases);
    expect(row!.cancelReason).toBe("Tidak dibayar dalam 14 hari");
  });

  it("cancels one whose invoice was already voided", async () => {
    const p = await boughtDaysAgo(15);
    await h()
      .db.update(platformInvoices)
      .set({ status: "void", voidedAt: new Date() })
      .where(eq(platformInvoices.id, p.invoice.id));
    expect(await expireAddonPurchases(h().db, new Date())).toBe(1);
    expect(await statuses(p)).toEqual(["cancelled", "void"]);
  });

  it("leaves a 13-day-old one", async () => {
    const p = await boughtDaysAgo(13);
    expect(await expireAddonPurchases(h().db, new Date())).toBe(0);
    expect(await statuses(p)).toEqual(["awaiting_payment", "issued"]);
  });

  it("leaves one whose invoice was paid meanwhile", async () => {
    const p = await boughtDaysAgo(20, "paid");
    expect(await expireAddonPurchases(h().db, new Date())).toBe(0);
    expect(await statuses(p)).toEqual(["awaiting_payment", "paid"]);
  });
});
