import { midtransChannel, xenditChannel } from "../channels.js";

describe("midtransChannel", () => {
  it.each([
    ["credit_card", "card"],
    ["gopay", "gopay"],
    ["shopeepay", "shopeepay"],
    ["qris", "qris"],
    ["bank_transfer", "va"],
    ["echannel", "va"],
    ["permata", "va"],
    ["cstore", "other"],
    [undefined, "other"],
  ])("midtrans %s → %s", (payment_type, want) =>
    expect(midtransChannel({ payment_type })).toBe(want)
  );

  it("maps by payment_type alone, whatever the issuer or acquirer", () => {
    expect(
      midtransChannel({ payment_type: "qris", issuer: "gopay", acquirer: "airpay shopee" })
    ).toBe("qris");
  });
});

describe("xenditChannel", () => {
  it.each([
    [{ payment_method: "CREDIT_CARD" }, "card"],
    [{ payment_method: "EWALLET", payment_channel: "SHOPEEPAY" }, "shopeepay"],
    [{ payment_method: "EWALLET", payment_channel: "OVO" }, "ewallet"],
    [{ payment_method: "QR_CODE", payment_channel: "QRIS" }, "qris"],
    [{ payment_method: "BANK_TRANSFER", payment_channel: "BCA" }, "va"],
    [{ payment_method: "RETAIL_OUTLET" }, "other"],
    [{}, "other"],
  ])("xendit %o → %s", (inv, want) => expect(xenditChannel(inv)).toBe(want));
});
