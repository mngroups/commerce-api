import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv } from "../../../__tests__/couriers.js";
import { markTrial, seedConsent, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { ADDRESS, storeClient } from "../../../__tests__/store.js";
import { shopPaymentAccounts, shops } from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway } from "../../../ports/payment.js";
import { sealCredentials } from "../../payments/accounts.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());

const env = { ...courierEnv(fake), PLATFORM_HOST_SUFFIX: ".omza.mngroup.id" };
const box = createSecretBox(env.PAYMENT_CREDENTIALS_KEY);
const gateway = (method: "xendit" | "midtrans"): PaymentGateway => ({
  method,
  async createPayment(input) {
    return {
      externalRef: `inv_${input.payable.id}`,
      redirectUrl: `https://pay.test/${input.payable.id}`,
      status: "pending",
    };
  },
  async findPayment() {
    return null;
  },
  verifyWebhook: () => true,
  parseWebhook: () => null,
});

const h = setupApp(env, { gateways: { xendit: gateway("xendit"), midtrans: gateway("midtrans") } });
const store = storeClient(h);
const couriers = courierClient(h);
let variant: string;

beforeEach(async () => {
  fake.reset();
  await seedShop(h().db, SHOP_A);
  await markTrial(h().db);
  variant = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
});

async function cartWithItem() {
  const cart = await store.newCart();
  await store.add(cart, variant, 1);
  return cart;
}

const quote = (cart: Record<string, string>) =>
  h().app.inject({
    method: "POST",
    url: "/store/v1/shipping/quote",
    payload: { shop_id: SHOP_A, cart_token: cart["x-cart-token"], address: ADDRESS },
  });

const view = () =>
  h().app.inject({
    method: "GET",
    url: "/store/v1/storefront",
    headers: { "x-shop-host": "toko-a.omza.mngroup.id" },
  });

const withGateway = (provider: "xendit" | "midtrans") =>
  h()
    .db.insert(shopPaymentAccounts)
    .values({
      shopId: SHOP_A,
      provider,
      credentialsEnc: sealCredentials(
        box,
        provider === "xendit"
          ? { secretKey: "xnd_production_a", callbackToken: "cb" }
          : { secretKey: "Mid-server-a", callbackToken: "cb" }
      ),
      clientKey: provider === "midtrans" ? "Mid-client-a" : null,
      status: "active",
    });

describe("checkout rules in the trial", () => {
  it("a trial shop without Biteship takes no orders", async () => {
    const res = await quote(await cartWithItem());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe("Toko ini belum bisa menerima pesanan");
  });

  it("a trial shop never falls back to the flat rate", async () => {
    await couriers.connect();
    await h().db.update(shops).set({ flatShippingCost: 15000 }).where(eq(shops.id, SHOP_A));
    fake.setRates([]);
    const res = await quote(await cartWithItem());
    expect(res.statusCode).toBe(503);
  });

  it("a trial shop with Biteship and no gateway offers COD only", async () => {
    await couriers.connect();
    await couriers.call("PATCH", "", { cod: { enabled: true, limit: 1_000_000 } });
    await h()
      .db.update(shops)
      .set({ bankTransfer: { bank: "BCA", account_number: "1", account_name: "Ani" } })
      .where(eq(shops.id, SHOP_A));
    expect((await view()).json().data.payment_methods).toEqual([]);
    const cart = await cartWithItem();
    const options = (await quote(cart)).json().data as { option_id: string; courier: string }[];
    const jne = options.find((q) => q.courier === "JNE")!;
    const place = (payment: string) =>
      store.checkout(cart, {
        shops: [SHOP_A],
        expected_total: 68500,
        extra: {
          shipping: { [SHOP_A]: { option_id: jne.option_id } },
          address: ADDRESS,
          payment,
        },
      });
    const online = await place("online");
    expect(online.statusCode).toBe(422);
    expect(online.json().message).toBe("Toko ini hanya menerima bayar di tempat (COD)");
    expect((await place("cod")).statusCode).toBe(201);
  });

  it("a trial shop with a gateway but no refund consent is COD only, until it consents", async () => {
    await couriers.connect();
    await withGateway("midtrans");
    expect((await view()).json().data.payment_methods).toEqual([]);
    const cart = await cartWithItem();
    const options = (await quote(cart)).json().data as { option_id: string; courier: string }[];
    const jne = options.find((q) => q.courier === "JNE")!;
    const place = () =>
      store.checkout(cart, {
        shops: [SHOP_A],
        expected_total: 68500,
        extra: {
          shipping: { [SHOP_A]: { option_id: jne.option_id } },
          address: ADDRESS,
          payment: "online",
        },
      });
    const refused = await place();
    expect(refused.statusCode).toBe(422);
    expect(refused.json().message).toBe("Toko ini hanya menerima bayar di tempat (COD)");
    await seedConsent(h().db);
    expect((await view()).json().data.payment_methods).toEqual(["midtrans"]);
    expect((await place()).statusCode).toBe(201);
  });

  it("trial checkout never offers manual transfer or VA, in both gateways", async () => {
    await seedConsent(h().db);
    await h()
      .db.update(shops)
      .set({ bankTransfer: { bank: "BCA", account_number: "1", account_name: "Ani" } })
      .where(eq(shops.id, SHOP_A));
    for (const provider of ["midtrans", "xendit"] as const) {
      await h().db.delete(shopPaymentAccounts);
      await withGateway(provider);
      const v = (await view()).json().data;
      expect(v.payment_methods).toEqual([provider]);
      expect(v.payment_channels).not.toContain("va");
      expect(v.payment_channels).toContain("qris");
    }
  });

  it("a graduated shop keeps manual transfer and the flat rate", async () => {
    await markTrial(h().db, SHOP_A, false);
    await h()
      .db.update(shops)
      .set({
        flatShippingCost: 15000,
        bankTransfer: { bank: "BCA", account_number: "1", account_name: "Ani" },
      })
      .where(eq(shops.id, SHOP_A));
    await withGateway("xendit");
    const v = (await view()).json().data;
    expect(v.payment_methods).toEqual(["manual_transfer", "xendit"]);
    expect(v.payment_channels).toBeNull();
    const res = await quote(await cartWithItem());
    expect(res.statusCode).toBe(200);
    expect(res.json().data[0].cost).toBe(15000);
  });
});
