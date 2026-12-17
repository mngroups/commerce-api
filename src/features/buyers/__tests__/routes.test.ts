import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { buyers, otpCodes, outbox, shops } from "../../../db/schema/index.js";

const h = setupApp();

async function requestOtp(email: string) {
  return h().app.inject({ method: "POST", url: "/store/v1/auth/otp", payload: { email } });
}
/** The code the last OTP mail carried (mail goes through the outbox). */
async function lastCode(): Promise<string> {
  const rows = await h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));
  const text = String(rows.at(-1)?.payload.text);
  return text.match(/\d{6}/)?.[0] as string;
}
async function verify(email: string, code: string) {
  return h().app.inject({ method: "POST", url: "/store/v1/auth/verify", payload: { email, code } });
}

describe("buyer otp login", () => {
  it("mails a code and logs the buyer in, reusing the buyer next time", async () => {
    expect((await requestOtp("Budi@Mail.com")).statusCode).toBe(200);
    const rows = await h().db.select().from(outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ to: "budi@mail.com", subject: "Kode masuk Omza" });
    const res = await verify("budi@mail.com", await lastCode());
    expect(res.statusCode).toBe(200);
    const { token } = res.json().data;
    const me = await h().app.inject({
      url: "/store/v1/me",
      headers: { authorization: `Buyer ${token}` },
    });
    expect(me.json().data).toMatchObject({ email: "budi@mail.com", phone_verified: false });
    await requestOtp("budi@mail.com");
    expect((await verify("BUDI@mail.com", await lastCode())).statusCode).toBe(200);
    expect(await h().db.select().from(buyers)).toHaveLength(1);
  });

  it("sends the code in the look of the shop it was asked from", async () => {
    await seedShop(h().db, SHOP_A);
    const ask = (email: string, host: string) =>
      h().app.inject({
        method: "POST",
        url: "/store/v1/auth/otp",
        headers: { "x-shop-host": host },
        payload: { email },
      });
    await h().db.update(shops).set({ domain: "toko-a.id" }).where(eq(shops.id, SHOP_A));
    expect((await ask("a@x.com", "toko-a.id")).statusCode).toBe(200);
    expect((await ask("b@x.com", "asing.id")).statusCode).toBe(200);
    const rows = await h().db.select().from(outbox).orderBy(outbox.id);
    expect(rows[0]).toMatchObject({
      shopId: SHOP_A,
      payload: { subject: "Kode masuk Toko toko-a" },
    });
    expect(rows[1]).toMatchObject({ shopId: null, payload: { subject: "Kode masuk Omza" } });
    const { code } = rows[0]!.payload.content as { code: string };
    expect(code).toMatch(/^\d{6}$/);
    expect(String(rows[0]?.payload.subject)).not.toContain(code);
  });

  it("limits requests to 3 per email per 10 minutes", async () => {
    for (let i = 0; i < 3; i += 1) expect((await requestOtp("a@x.com")).statusCode).toBe(200);
    const fourth = await requestOtp("a@x.com");
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json().message).toBe("Terlalu banyak permintaan, coba lagi nanti");
  });

  it("locks a code after 5 wrong attempts", async () => {
    await requestOtp("a@x.com");
    const code = await lastCode();
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
      const res = await verify("a@x.com", wrong);
      expect(res.statusCode).toBe(422);
      expect(res.json().message).toBe("Kode salah atau kedaluwarsa");
    }
    expect((await verify("a@x.com", code)).statusCode).toBe(422);
  });

  it("refuses an expired code", async () => {
    await requestOtp("a@x.com");
    await h()
      .db.update(otpCodes)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await verify("a@x.com", await lastCode())).statusCode).toBe(422);
  });

  it("refuses a code used twice", async () => {
    await requestOtp("a@x.com");
    const code = await lastCode();
    expect((await verify("a@x.com", code)).statusCode).toBe(200);
    expect((await verify("a@x.com", code)).statusCode).toBe(422);
  });
});

describe("whatsapp sign-in without a sender", () => {
  it("phone sign-in is off without a whatsapp sender", async () => {
    const res = await h().app.inject({
      method: "POST",
      url: "/store/v1/auth/otp",
      payload: { phone: "081234567890" },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe("Masuk lewat WhatsApp belum tersedia, gunakan email");
    expect(await h().db.select().from(otpCodes)).toHaveLength(0);
    expect(await h().db.select().from(outbox)).toHaveLength(0);
  });
});

describe("buyer profile and session", () => {
  async function login() {
    await requestOtp("a@x.com");
    const { token } = (await verify("a@x.com", await lastCode())).json().data;
    return { authorization: `Buyer ${token}` };
  }

  it("needs a session", async () => {
    const res = await h().app.inject({ url: "/store/v1/me" });
    expect(res.statusCode).toBe(401);
    expect(res.json().message).toBe("Silakan masuk terlebih dahulu");
    expect(
      (await h().app.inject({ url: "/store/v1/me", headers: { authorization: "Buyer nope" } }))
        .statusCode
    ).toBe(401);
  });

  it("updates name and phone; a new phone is unverified", async () => {
    const headers = await login();
    const res = await h().app.inject({
      method: "PATCH",
      url: "/store/v1/me",
      headers,
      payload: { name: "Budi", phone: "081234567890" },
    });
    expect(res.json().data).toMatchObject({
      name: "Budi",
      phone: "081234567890",
      phone_verified: false,
    });
  });

  it("logs out by deleting the session", async () => {
    const headers = await login();
    expect(
      (await h().app.inject({ method: "POST", url: "/store/v1/auth/logout", headers })).statusCode
    ).toBe(200);
    expect((await h().app.inject({ url: "/store/v1/me", headers })).statusCode).toBe(401);
  });
});
