import { hashToken, newOtpCode, newToken } from "../tokens.js";

describe("tokens", () => {
  it("makes a random url-safe token whose hash is its sha256 hex", () => {
    const a = newToken();
    const b = newToken();
    expect(a.token).not.toBe(b.token);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.hash).toBe(hashToken(a.token));
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
  });
  it("makes six-digit codes", () => {
    for (let i = 0; i < 20; i += 1) expect(newOtpCode()).toMatch(/^\d{6}$/);
  });
});
