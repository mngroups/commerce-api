import { eq } from "drizzle-orm";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { buyers, orders, outbox } from "../../../db/schema/index.js";

const h = setupApp({ WHATSAPP_SENDER: "console" });
const store = storeClient(h);
const E164 = "+6281234567890";

const otp = (payload: Record<string, string>) =>
  h().app.inject({ method: "POST", url: "/store/v1/auth/otp", payload });
async function link(headers: Record<string, string>, payload: Record<string, string>) {
  await otp(payload);
  return h().app.inject({
    method: "POST",
    url: "/store/v1/me/identities/verify",
    headers,
    payload: { ...payload, code: await store.lastCode() },
  });
}
const me = async (headers: Record<string, string>) =>
  (await h().app.inject({ url: "/store/v1/me", headers })).json().data;

describe("link a second identifier", () => {
  it("a phone-only buyer adds an email", async () => {
    const headers = await store.loginPhone(E164);
    const res = await link(headers, { email: "Ani@X.id" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      profile: { email: "ani@x.id", phone_e164: E164 },
      session: null,
    });
    expect(await h().db.select().from(buyers)).toHaveLength(1);
  });

  it("an email buyer adds a phone", async () => {
    const headers = await store.login("ani@x.id");
    const res = await link(headers, { phone: "0812 3456 7890" });
    expect(res.json().data.profile).toMatchObject({
      email: "ani@x.id",
      phone_e164: E164,
      phone: E164,
      phone_verified: true,
    });
  });

  it("verifying a new email replaces the old one", async () => {
    const headers = await store.login("a@x.id");
    const { id } = await me(headers);
    await link(headers, { email: "b@x.id" });
    expect((await me(headers)).email).toBe("b@x.id");
    const again = await store.login("a@x.id");
    expect((await me(again)).id).not.toBe(id);
  });

  it("linking what the caller already owns changes nothing", async () => {
    const headers = await store.login("a@x.id");
    const res = await link(headers, { email: "a@x.id" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.session).toBeNull();
    expect(await h().db.select().from(buyers)).toHaveLength(1);
  });

  it("requires a signed-in buyer", async () => {
    expect((await link({}, { email: "a@x.id" })).statusCode).toBe(401);
  });

  it("a wrong code links nothing", async () => {
    const headers = await store.loginPhone(E164);
    await otp({ email: "a@x.id" });
    const code = await store.lastCode();
    const res = await h().app.inject({
      method: "POST",
      url: "/store/v1/me/identities/verify",
      headers,
      payload: { email: "a@x.id", code: code === "000000" ? "111111" : "000000" },
    });
    expect(res.statusCode).toBe(422);
    expect((await me(headers)).email).toBeNull();
  });

  it("typing an email at checkout never links it", async () => {
    await seedShop(h().db, SHOP_A);
    const variant = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
    const headers = await store.loginPhone(E164);
    const { id } = await me(headers);
    const cart = await store.newCart();
    await store.add(cart, variant, 1);
    const res = await store.checkout(cart, {
      expected_total: 50000,
      shops: [SHOP_A],
      email: "victim@x.id",
      headers,
    });
    expect(res.statusCode).toBe(201);
    const [order] = await h().db.select().from(orders);
    expect(order?.buyerSnapshot.email).toBe("victim@x.id");
    const mails = await h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));
    expect(mails.at(-1)?.payload).toMatchObject({ to: "victim@x.id" });
    const [row] = await h().db.select().from(buyers).where(eq(buyers.id, id));
    expect(row?.email).toBeNull();
    const victim = await store.login("victim@x.id");
    expect((await me(victim)).id).not.toBe(id);
  });
});
