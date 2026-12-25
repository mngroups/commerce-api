import type { PurchaseWithInvoice } from "../repository.js";
import { toPurchaseView } from "../service.js";

const NOW = new Date("2026-12-25T08:00:00Z");
const SNAP = "https://app.sandbox.midtrans.com/snap/v4/redirection/tokA";

const row = (invoice: object = {}) =>
  ({
    addonCode: "ads-setup-meta",
    purchase: {
      id: "p1",
      addonName: "Setup Iklan Meta",
      price: 1_500_000,
      status: "awaiting_payment",
      answers: {},
      operatorNote: null,
      operatorNoteAt: null,
      cancelReason: null,
      createdAt: NOW,
      paidAt: null,
      startedAt: null,
      doneAt: null,
      cancelledAt: null,
    },
    invoice: {
      id: "i1",
      number: "OMZ/A/1",
      status: "issued",
      total: 1_500_000,
      dueAt: NOW,
      paymentUrl: SNAP,
      paymentExpiresAt: new Date(NOW.getTime() + 3600_000),
      ...invoice,
    },
  }) as unknown as PurchaseWithInvoice;

describe("add-on purchase popup", () => {
  it("an open invoice with a live Snap link carries the popup on MN's key", () => {
    expect(toPurchaseView(row(), "SB-Mid-client-MN", NOW).invoice.popup).toEqual({
      provider: "midtrans",
      token: "tokA",
      client_key: "SB-Mid-client-MN",
      sandbox: true,
    });
  });

  it.each([
    ["no client key", row(), null],
    ["a paid invoice", row({ status: "paid" }), "SB-Mid-client-MN"],
    ["an expired link", row({ paymentExpiresAt: new Date(NOW.getTime() - 1) }), "SB-Mid-client-MN"],
  ])("is null for %s", (_why, r, key) => {
    expect(toPurchaseView(r, key, NOW).invoice.popup).toBeNull();
  });

  it("defaults to no popup (operator views)", () => {
    expect(toPurchaseView(row()).invoice.popup).toBeNull();
  });
});
