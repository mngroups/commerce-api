import type { OrderRow } from "../../../db/schema/index.js";
import { snapPopup } from "../service.js";

const URL = "https://app.sandbox.midtrans.com/snap/v4/redirection/abc-123";
const order = (over: Partial<OrderRow> = {}) =>
  ({ paymentMethod: "midtrans", status: "pending_payment", paymentUrl: URL, ...over }) as OrderRow;

describe("snapPopup", () => {
  it("takes the token from the hosted page's link", () => {
    expect(snapPopup(order(), "SB-Mid-client-1")).toEqual({
      provider: "midtrans",
      token: "abc-123",
      client_key: "SB-Mid-client-1",
      sandbox: true,
    });
    expect(snapPopup(order(), "Mid-client-1")?.sandbox).toBe(false);
  });

  it.each([
    ["no client key", order(), null],
    ["another gateway", order({ paymentMethod: "xendit" }), "Mid-client-1"],
    ["a paid order", order({ status: "paid" }), "Mid-client-1"],
    ["no link yet", order({ paymentUrl: null }), "Mid-client-1"],
    ["a link of another shape", order({ paymentUrl: "https://snap.test/x" }), "Mid-client-1"],
  ])("keeps the hosted page for %s", (_why, o, key) => {
    expect(snapPopup(o, key)).toBeNull();
  });
});
