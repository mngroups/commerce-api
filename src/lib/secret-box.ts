import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const FAILED = "secret-box: cannot open";

export type SecretBox = { seal(plain: string): string; open(sealed: string): string };

/** True when `value` is base64 for exactly 32 bytes (an AES-256 key). */
export function isKey32(value: string): boolean {
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, "base64").length === 32;
}

/**
 * AES-256-GCM for secrets at rest (gateway credentials). Output is
 * `v1:<iv>:<tag>:<ciphertext>` (base64 parts); the version allows a key rotation later.
 */
export function createSecretBox(keyBase64: string): SecretBox {
  if (!isKey32(keyBase64)) throw new Error("secret-box: key must be 32 bytes, base64");
  const key = Buffer.from(keyBase64, "base64");
  return {
    seal(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [VERSION, iv, tag, ct]
        .map((p) => (typeof p === "string" ? p : p.toString("base64")))
        .join(":");
    },
    open(sealed) {
      const parts = sealed.split(":");
      if (parts.length !== 4 || parts[0] !== VERSION) throw new Error(FAILED);
      const [, iv, tag, ct] = parts.map((p) => Buffer.from(p, "base64")) as Buffer[];
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv as Buffer);
        decipher.setAuthTag(tag as Buffer);
        return Buffer.concat([decipher.update(ct as Buffer), decipher.final()]).toString("utf8");
      } catch {
        throw new Error(FAILED);
      }
    },
  };
}
