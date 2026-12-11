import { createManualTransferProvider } from "../manual-transfer.js";

describe("manual transfer", () => {
  it("createPayment returns instructions and status pending, and ignores credentials", async () => {
    const p = await createManualTransferProvider().createPayment({
      credentials: null,
      shop: {
        id: "s",
        name: "Toko",
        bankTransfer: { bank: "BCA", account_number: "123", account_name: "Budi" },
      },
      payable: { kind: "order", id: "o1", number: "INV/1" },
      amount: 50000,
      buyer: { email: "a@x.com" },
      expiresAt: new Date(),
    });
    expect(p).toEqual({
      externalRef: "o1",
      status: "pending",
      instructions: "Transfer ke BCA 123 a.n. Budi sebesar Rp50.000",
    });
  });

  it("refuses a checkout payable", async () => {
    await expect(
      createManualTransferProvider().createPayment({
        credentials: null,
        shop: { id: "s", name: "Toko", bankTransfer: null },
        payable: { kind: "checkout", id: "c1", number: "C1" },
        amount: 1,
        buyer: { email: "a@x.com" },
        expiresAt: new Date(),
      })
    ).rejects.toThrow("Pembayaran gabungan belum tersedia");
  });
});
