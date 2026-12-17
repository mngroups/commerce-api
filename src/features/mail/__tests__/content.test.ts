import { mailPayload, textOf } from "../content.js";

describe("mail content", () => {
  it("writes every part of the content as plain text", () => {
    const content = {
      title: "Tinggal bayar",
      intro: "Terima kasih!",
      code: "214817",
      rows: [{ label: "Total", value: "Rp185.000" }],
      action: { label: "Bayar sekarang", url: "https://pay.test/1" },
      note: "Berlaku 5 menit.",
    };
    expect(textOf(content)).toBe(
      "Tinggal bayar\n\nTerima kasih!\n\n214817\n\nTotal: Rp185.000\n\nBayar sekarang: https://pay.test/1\n\nBerlaku 5 menit."
    );
  });

  it("queues the content with its text", () => {
    const content = { title: "Hai", intro: "Halo" };
    expect(mailPayload("a@x.id", "Subjek", content)).toEqual({
      to: "a@x.id",
      subject: "Subjek",
      text: "Hai\n\nHalo",
      content,
    });
  });
});
