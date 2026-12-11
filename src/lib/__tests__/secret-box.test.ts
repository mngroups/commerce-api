import { randomBytes } from "node:crypto";
import { createSecretBox } from "../secret-box.js";

const key = () => randomBytes(32).toString("base64");

describe("createSecretBox", () => {
  it("round-trips a secret", () => {
    const box = createSecretBox(key());
    const sealed = box.seal("xnd_secret_123");
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(sealed).not.toContain("xnd_secret_123");
    expect(box.open(sealed)).toBe("xnd_secret_123");
  });

  it("seals the same text differently each time", () => {
    const box = createSecretBox(key());
    expect(box.seal("same")).not.toBe(box.seal("same"));
  });

  it("refuses a tampered ciphertext", () => {
    const box = createSecretBox(key());
    const [v, iv, tag, ct] = box.seal("hello world").split(":") as [string, string, string, string];
    const bytes = Buffer.from(ct, "base64");
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    expect(() => box.open([v, iv, tag, bytes.toString("base64")].join(":"))).toThrow(
      "secret-box: cannot open"
    );
  });

  it("refuses the wrong key", () => {
    const sealed = createSecretBox(key()).seal("hello");
    expect(() => createSecretBox(key()).open(sealed)).toThrow("secret-box: cannot open");
  });

  it("refuses an unknown version prefix", () => {
    const box = createSecretBox(key());
    const sealed = box.seal("hello").replace(/^v1:/, "v9:");
    expect(() => box.open(sealed)).toThrow("secret-box: cannot open");
    expect(() => box.open("")).toThrow("secret-box: cannot open");
  });

  it("refuses a key that is not 32 bytes", () => {
    expect(() => createSecretBox(randomBytes(16).toString("base64"))).toThrow();
  });
});
