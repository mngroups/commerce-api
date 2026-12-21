import { createHash } from "node:crypto";
import { metaPurchase, type PurchaseFacts, tiktokPurchase } from "../payload.js";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const BUYER_ID = "22222222-2222-4222-8222-222222222222";
const V1 = "33333333-3333-4333-8333-333333333333";
const V2 = "44444444-4444-4444-8444-444444444444";
const PAID = new Date("2026-12-21T05:00:00.000Z");

const facts = (over: Partial<PurchaseFacts["order"]> = {}): PurchaseFacts => ({
  order: {
    id: ORDER_ID,
    buyerId: BUYER_ID,
    buyerSnapshot: { email: "  Budi@Example.COM ", name: "Budi", phone: "0812-3456-7890" },
    buyerPhoneE164: null,
    total: 168500,
    paidAt: PAID,
    attribution: {
      fbp: "fb.1.1700000000000.123",
      fbc: "fb.1.1700000000000.abc",
      ttp: "ttp-cookie",
      ttclid: "ttclid-value",
      user_agent: "Mozilla/5.0",
    },
    ...over,
  },
  lines: [
    { variantId: V1, qty: 2, unitPrice: 75000 },
    { variantId: V2, qty: 1, unitPrice: 0 },
  ],
  url: "https://toko-a.omza.mngroup.id/",
});

describe("Meta Purchase payload", () => {
  it("matches the Conversions API shape with hashed user data", () => {
    expect(metaPurchase(facts())).toEqual({
      data: [
        {
          event_name: "Purchase",
          event_time: PAID.getTime() / 1000,
          event_id: ORDER_ID,
          action_source: "website",
          event_source_url: "https://toko-a.omza.mngroup.id/",
          user_data: {
            em: [sha("budi@example.com")],
            ph: [sha("6281234567890")],
            external_id: [sha(BUYER_ID)],
            fbp: "fb.1.1700000000000.123",
            fbc: "fb.1.1700000000000.abc",
            client_user_agent: "Mozilla/5.0",
          },
          custom_data: {
            currency: "IDR",
            value: 168500,
            content_type: "product",
            content_ids: [V1, V2],
            num_items: 3,
          },
        },
      ],
    });
  });

  it("adds test_event_code only when set, and omits null fields", () => {
    const body = metaPurchase(
      facts({
        buyerId: null,
        buyerSnapshot: { name: "Budi" },
        attribution: null,
        buyerPhoneE164: null,
      }),
      { testEventCode: "TEST123" }
    );
    expect(body.test_event_code).toBe("TEST123");
    const event = (body.data as Record<string, unknown>[])[0] as Record<string, unknown>;
    expect(event.user_data).toEqual({});
    expect(metaPurchase(facts(), { testEventCode: null })).not.toHaveProperty("test_event_code");
    const noUrl = metaPurchase({ ...facts(), url: null });
    expect((noUrl.data as Record<string, unknown>[])[0]).not.toHaveProperty("event_source_url");
  });

  it("prefers the stored E.164 phone and keeps its country code", () => {
    const body = metaPurchase(facts({ buyerPhoneE164: "+6281299998888" }));
    const event = (body.data as { user_data: { ph: string[] } }[])[0];
    expect(event?.user_data.ph).toEqual([sha("6281299998888")]);
  });
});

describe("TikTok CompletePayment payload", () => {
  it("matches the Events API shape with hashed user data", () => {
    expect(tiktokPurchase(facts(), "C1A2B3C4D5E6F7G8H9I0")).toEqual({
      event_source: "web",
      event_source_id: "C1A2B3C4D5E6F7G8H9I0",
      data: [
        {
          event: "CompletePayment",
          event_time: PAID.getTime() / 1000,
          event_id: ORDER_ID,
          user: {
            email: sha("budi@example.com"),
            phone: sha("+6281234567890"),
            external_id: sha(BUYER_ID),
            ttp: "ttp-cookie",
            ttclid: "ttclid-value",
            user_agent: "Mozilla/5.0",
          },
          page: { url: "https://toko-a.omza.mngroup.id/" },
          properties: {
            currency: "IDR",
            value: 168500,
            content_type: "product",
            contents: [
              { content_id: V1, quantity: 2, price: 75000 },
              { content_id: V2, quantity: 1, price: 0 },
            ],
          },
        },
      ],
    });
  });

  it("omits null user fields and the page without a url", () => {
    const body = tiktokPurchase(
      {
        ...facts({ buyerId: null, buyerSnapshot: {}, attribution: null }),
        url: null,
      },
      "PIXEL"
    );
    const event = (body.data as Record<string, unknown>[])[0] as Record<string, unknown>;
    expect(event.user).toEqual({});
    expect(event).not.toHaveProperty("page");
    expect(body).not.toHaveProperty("test_event_code");
  });

  it("uses the current time when the order has no paid time", () => {
    const before = Math.floor(Date.now() / 1000);
    const body = tiktokPurchase(facts({ paidAt: null }), "PIXEL");
    const event = (body.data as { event_time: number }[])[0];
    expect(event?.event_time).toBeGreaterThanOrEqual(before);
  });
});
