import { signPreviewToken, verifyPreviewToken } from "../preview-token.js";

const SECRET = "s".repeat(32);
const SHOP = "00000000-0000-4000-8000-00000000000a";
const now = new Date("2026-12-12T03:00:00Z");
const later = (s: number) => new Date(now.getTime() + s * 1000);

describe("preview token", () => {
  it("round-trips the shop id within its lifetime", () => {
    const token = signPreviewToken(SECRET, SHOP, now);
    expect(verifyPreviewToken(SECRET, token, later(899))).toEqual({ shopId: SHOP });
  });

  it("expires after 15 minutes by default", () => {
    const token = signPreviewToken(SECRET, SHOP, now);
    expect(verifyPreviewToken(SECRET, token, later(901))).toBeNull();
  });

  it("honours a custom lifetime", () => {
    const token = signPreviewToken(SECRET, SHOP, now, 60);
    expect(verifyPreviewToken(SECRET, token, later(61))).toBeNull();
  });

  it("refuses a tampered signature, another secret and another payload", () => {
    const token = signPreviewToken(SECRET, SHOP, now);
    const [payload, sig] = token.split(".");
    const flipped = `${payload}.${sig!.slice(0, -2)}${sig!.endsWith("AA") ? "BB" : "AA"}`;
    expect(verifyPreviewToken(SECRET, flipped, now)).toBeNull();
    expect(verifyPreviewToken("t".repeat(32), token, now)).toBeNull();
    const other = signPreviewToken(SECRET, "00000000-0000-4000-8000-00000000000b", now);
    expect(verifyPreviewToken(SECRET, `${other.split(".")[0]}.${sig}`, now)).toBeNull();
  });

  it("refuses garbage", () => {
    for (const t of [
      "",
      "abc",
      "a.b.c",
      ".",
      "x.",
      `${Buffer.from("nodot").toString("base64url")}.sig`,
    ]) {
      expect(verifyPreviewToken(SECRET, t, now)).toBeNull();
    }
  });
});
