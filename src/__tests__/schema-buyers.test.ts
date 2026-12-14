import { readdirSync, readFileSync } from "node:fs";
import { buyerAddresses, buyers, otpCodes } from "../db/schema/index.js";
import { createTestDb } from "./db.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
});
afterEach(() => t.close());

const PHONE = "+6281234567890";
const address = (buyerId: string, isDefault: boolean) => ({
  buyerId,
  label: "Rumah",
  recipient: "Ani",
  phone: "081234567890",
  line1: "Jl. Mawar 1",
  district: "Denpasar Barat",
  city: "Denpasar",
  province: "Bali",
  postalCode: "80111",
  isDefault,
});

describe("buyer schema", () => {
  it("a buyer needs an email or a verified phone", async () => {
    await expect(t.db.insert(buyers).values({ email: null, phoneE164: null })).rejects.toThrow();
    const [b] = await t.db.insert(buyers).values({ phoneE164: PHONE }).returning();
    expect(b).toMatchObject({ email: null, phoneE164: PHONE, kind: "person" });
  });

  it("a verified phone belongs to one buyer", async () => {
    await t.db.insert(buyers).values({ phoneE164: PHONE });
    await expect(t.db.insert(buyers).values({ phoneE164: PHONE })).rejects.toThrow();
  });

  it("one default address per buyer", async () => {
    const [a] = await t.db.insert(buyers).values({ email: "a@x.id" }).returning();
    const [b] = await t.db.insert(buyers).values({ email: "b@x.id" }).returning();
    await t.db.insert(buyerAddresses).values(address(a!.id, true));
    await expect(t.db.insert(buyerAddresses).values(address(a!.id, true))).rejects.toThrow();
    await t.db.insert(buyerAddresses).values(address(a!.id, false));
    await t.db.insert(buyerAddresses).values(address(b!.id, true));
  });

  it("otp codes are keyed by channel and destination", async () => {
    const code = {
      channel: "whatsapp" as const,
      destination: PHONE,
      codeHash: "x".repeat(64),
      expiresAt: new Date(Date.now() + 60_000),
    };
    const [row] = await t.db.insert(otpCodes).values(code).returning();
    expect(row).toMatchObject({ channel: "whatsapp", destination: PHONE });
    await expect(
      t.db.insert(otpCodes).values({ ...code, channel: "sms" as never })
    ).rejects.toThrow();
  });

  it("the backfill copies email codes", () => {
    const dir = new URL("../db/migrations/", import.meta.url);
    const file = readdirSync(dir).find((f) => f.endsWith("_otp_destination_backfill.sql"));
    expect(file).toBeDefined();
    const text = readFileSync(new URL(file as string, dir), "utf8");
    const body = text
      .slice(
        text.indexOf("-- backfill:start") + "-- backfill:start".length,
        text.indexOf("-- backfill:end")
      )
      .replace(/\s+/g, " ")
      .trim();
    expect(body).toBe(
      `UPDATE "otp_codes" SET "channel" = 'email', "destination" = "email" WHERE "destination" IS NULL;`
    );
  });
});
