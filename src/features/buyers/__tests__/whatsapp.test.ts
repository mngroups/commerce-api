import { eq } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { buyers, outbox } from "../../../db/schema/index.js";

const h = setupApp({ WHATSAPP_SENDER: "console" });
const E164 = "+6281234567890";

const requestOtp = (phone: string) =>
  h().app.inject({ method: "POST", url: "/store/v1/auth/otp", payload: { phone } });
const verify = (phone: string, code: string) =>
  h().app.inject({ method: "POST", url: "/store/v1/auth/verify", payload: { phone, code } });
async function lastCode(): Promise<string> {
  const rows = await h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));
  return String(rows.at(-1)?.payload.text).match(/\d{6}/)?.[0] as string;
}
async function me(token: string) {
  return (
    await h().app.inject({ url: "/store/v1/me", headers: { authorization: `Buyer ${token}` } })
  ).json().data;
}

describe("whatsapp sign-in", () => {
  it("sends a whatsapp code and signs in a new phone-only buyer", async () => {
    const res = await requestOtp("0812 3456 7890");
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toBe("Kode masuk sudah dikirim ke WhatsApp Anda");
    const [row] = await h().db.select().from(outbox);
    expect(row?.payload).toMatchObject({ channel: "whatsapp", to: E164 });
    const ok = await verify("0812 3456 7890", await lastCode());
    expect(ok.statusCode).toBe(200);
    expect(await me(ok.json().data.token)).toMatchObject({
      email: null,
      phone_e164: E164,
      phone: E164,
      phone_verified: true,
    });
  });

  it("different spellings reach the same buyer", async () => {
    await requestOtp("0812-3456-7890");
    expect((await verify("0812-3456-7890", await lastCode())).statusCode).toBe(200);
    await requestOtp("+62 812 3456 7890");
    expect((await verify("6281234567890", await lastCode())).statusCode).toBe(200);
    expect(await h().db.select().from(buyers)).toHaveLength(1);
  });

  it("an unverified phone on another buyer never blocks verification", async () => {
    const [a] = await h()
      .db.insert(buyers)
      .values({ email: "a@x.id", phone: E164, phoneVerified: false })
      .returning();
    await requestOtp(E164);
    const ok = await verify(E164, await lastCode());
    expect(ok.statusCode).toBe(200);
    expect((await me(ok.json().data.token)).id).not.toBe(a!.id);
    const [after] = await h().db.select().from(buyers).where(eq(buyers.id, a!.id));
    expect(after).toMatchObject({ email: "a@x.id", phoneE164: null });
  });

  it("rate limit counts per destination", async () => {
    for (const p of ["0812 3456 7890", "+6281234567890", "62-812-3456-7890"]) {
      expect((await requestOtp(p)).statusCode).toBe(200);
    }
    expect((await requestOtp("081234567890")).statusCode).toBe(429);
  });

  it("a bad phone answers 422", async () => {
    const res = await requestOtp("12-34-56-78");
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Nomor WhatsApp tidak valid");
  });

  it("a code sent by email does not verify the phone", async () => {
    await h().app.inject({
      method: "POST",
      url: "/store/v1/auth/otp",
      payload: { email: "a@x.id" },
    });
    expect((await verify(E164, await lastCode())).statusCode).toBe(422);
  });
});
