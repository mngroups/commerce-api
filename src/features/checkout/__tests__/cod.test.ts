import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv } from "../../../__tests__/couriers.js";
import { seedOrder, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { ADDRESS, storeClient } from "../../../__tests__/store.js";
import {
  ledgerEntries,
  orders,
  outbox,
  shops,
  variants,
  vouchers,
} from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway } from "../../../ports/payment.js";
import { insertAccount, sealCredentials } from "../../payments/accounts.js";
import { MESSAGE_COD_UNAVAILABLE } from "../../shipping/cod.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());

const env = courierEnv(fake);
const box = createSecretBox(env.PAYMENT_CREDENTIALS_KEY);
let gatewayCalls = 0;
const xendit: PaymentGateway = {
  method: "xendit",
  async createPayment(input) {
    gatewayCalls++;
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
};

const h = setupApp(env, { gateways: { xendit } });
const store = storeClient(h);
const couriers = courierClient(h);
let variant: string;

type Quote = { option_id: string; courier: string; cost: number; cod: boolean };

beforeEach(async () => {
  fake.reset();
  gatewayCalls = 0;
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  variant = (await seedProduct(h().db, SHOP_A, { onHand: 1, price: 50000 })).variant.id;
  await couriers.connect();
  await codSettings(true, 1_000_000);
});

const codSettings = (enabled: boolean, limit: number) =>
  couriers.call("PATCH", "", { cod: { enabled, limit } });

async function cartWithItem() {
  const cart = await store.newCart();
  await store.add(cart, variant, 1);
  return cart;
}

async function jneFor(cart: Record<string, string>, phone = ADDRESS.phone): Promise<Quote> {
  const res = await h().app.inject({
    method: "POST",
    url: "/store/v1/shipping/quote",
    payload: { shop_id: SHOP_A, cart_token: cart["x-cart-token"], address: { ...ADDRESS, phone } },
  });
  return (res.json().data as Quote[]).find((q) => q.courier === "JNE")!;
}

/** JNE costs 18.500 and takes COD; the item is 50.000. */
function checkout(
  cart: Record<string, string>,
  option: string,
  p: { total?: number; phone?: string; payment?: string; vouchers?: Record<string, string> } = {}
) {
  return store.checkout(cart, {
    shops: [SHOP_A],
    expected_total: p.total ?? 68500,
    vouchers: p.vouchers,
    extra: {
      shipping: { [SHOP_A]: { option_id: option } },
      address: { ...ADDRESS, phone: p.phone ?? ADDRESS.phone },
      ...(p.payment === undefined ? { payment: "cod" } : p.payment ? { payment: p.payment } : {}),
    },
  });
}

async function placeCod() {
  const cart = await cartWithItem();
  const jne = await jneFor(cart);
  const res = await checkout(cart, jne.option_id);
  expect(res.statusCode).toBe(201);
  return res.json().data.orders[0];
}

const ledgerOf = (id: string) =>
  h().db.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, id));
const variantRow = async () =>
  (await h().db.select().from(variants).where(eq(variants.id, variant)))[0];
const mails = async () =>
  (await h().db.select().from(outbox))
    .filter((r) => r.topic === "notification.send")
    .map((r) => r.payload as { to: string; subject: string; text: string });

/** Past COD orders of a number that came back to the shop. */
async function refusals(shopId: string, n: number) {
  for (let i = 0; i < n; i++) {
    const o = await seedOrder(h().db, shopId);
    await h()
      .db.update(orders)
      .set({
        status: i % 2 ? "returned" : "returning",
        paymentMethod: "cod",
        buyerPhoneE164: "+6281234567890",
      })
      .where(eq(orders.id, o.id));
  }
}

describe("a COD checkout", () => {
  it("places a COD order that waits for the shop", async () => {
    const order = await placeCod();
    expect(order).toMatchObject({
      status: "awaiting_confirmation",
      payment: { method: "cod", url: null, instructions: null },
    });
    expect(await ledgerOf(order.id)).toEqual([]);
    expect(await variantRow()).toMatchObject({ onHand: 1, reserved: 1 });
    const [row] = await h().db.select().from(orders);
    const hours = (row!.paymentExpiresAt!.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
  });

  it("mails the buyer the cash amount and the seller the order", async () => {
    await h().db.update(shops).set({ billingEmail: "owner@toko.test" }).where(eq(shops.id, SHOP_A));
    await placeCod();
    const sent = await mails();
    expect(sent).toHaveLength(2);
    expect(sent.find((m) => m.to === "a@x.com")?.text).toContain("Siapkan uang tunai Rp68.500");
    expect(sent.find((m) => m.to === "owner@toko.test")?.text).toContain("24 jam");
  });

  it("sends no seller mail without a billing email", async () => {
    await h().db.update(shops).set({ billingEmail: null }).where(eq(shops.id, SHOP_A));
    await placeCod();
    const sent = await mails();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("a@x.com");
  });

  it("creates no payment link even when Xendit is connected", async () => {
    await insertAccount(h().db, {
      shopId: SHOP_A,
      provider: "xendit",
      credentialsEnc: sealCredentials(box, { secretKey: "xnd", callbackToken: "tok" }),
    });
    const order = await placeCod();
    expect(order.payment).toMatchObject({ method: "cod", url: null });
    expect(gatewayCalls).toBe(0);
    const [row] = await h().db.select().from(orders);
    expect(row?.paymentAccountId).toBeNull();
  });

  it("refuses COD when the server's check fails", async () => {
    const cart = await cartWithItem();
    const jne = await jneFor(cart);
    expect(jne.cod).toBe(true);
    await codSettings(true, 10_000);
    const res = await checkout(cart, jne.option_id);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(MESSAGE_COD_UNAVAILABLE);
    expect(await h().db.select().from(orders)).toEqual([]);
  });

  it.each(["081234567890", "6281234567890", "+6281234567890"])(
    "blocks a number after two refusals, however it is typed (%s)",
    async (phone) => {
      await refusals(SHOP_A, 2);
      const cart = await cartWithItem();
      const jne = await jneFor(cart, phone);
      expect(jne.cod).toBe(false);
      const res = await checkout(cart, jne.option_id, { phone });
      expect(res.statusCode).toBe(422);
      expect(res.json().message).toBe(MESSAGE_COD_UNAVAILABLE);
    }
  );

  it("does not count refusals in another shop", async () => {
    await refusals(SHOP_B, 2);
    const cart = await cartWithItem();
    expect((await jneFor(cart)).cod).toBe(true);
    expect((await checkout(cart, (await jneFor(cart)).option_id)).statusCode).toBe(201);
  });

  it("checks the limit on the total after the voucher", async () => {
    await codSettings(true, 60_000);
    await h()
      .db.insert(vouchers)
      .values({
        shopId: SHOP_A,
        code: "HEMAT",
        kind: "fixed",
        value: 10000,
        startsAt: new Date(Date.now() - 60_000),
        endsAt: new Date(Date.now() + 3_600_000),
      });
    const cart = await cartWithItem();
    const jne = await jneFor(cart);
    // 68.500 before the voucher: the quote does not promise it.
    expect(jne.cod).toBe(false);
    const res = await checkout(cart, jne.option_id, {
      total: 58500,
      vouchers: { [SHOP_A]: "HEMAT" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.orders[0].status).toBe("awaiting_confirmation");
  });

  it("places a normal order when payment is left out", async () => {
    const cart = await cartWithItem();
    const jne = await jneFor(cart);
    const res = await checkout(cart, jne.option_id, { payment: "" });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.orders[0].status).toBe("pending_payment");
  });
});

describe("the buyer cancelling", () => {
  const cancel = (token: string) =>
    h().app.inject({ method: "POST", url: `/store/v1/orders/${token}/cancel` });

  it("lets the buyer cancel while waiting, and not after", async () => {
    const order = await placeCod();
    const res = await cancel(order.status_token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("cancelled");
    expect(await variantRow()).toMatchObject({ onHand: 1, reserved: 0 });

    await h().db.update(variants).set({ onHand: 2 }).where(eq(variants.id, variant));
    const second = await placeCod();
    const accepted = await h().app.inject({
      method: "POST",
      url: `/v1/orders/${second.id}/accept`,
      headers: await h().as(["shop.order:view", "shop.order:manage"], { orgId: SHOP_A }),
    });
    expect(accepted.statusCode).toBe(200);
    expect((await cancel(second.status_token)).statusCode).toBe(422);
  });

  it("never lets the buyer cancel a prepaid order here", async () => {
    const cart = await cartWithItem();
    const jne = await jneFor(cart);
    const res = await checkout(cart, jne.option_id, { payment: "online" });
    expect(res.statusCode).toBe(201);
    const { status_token } = res.json().data.orders[0];
    expect((await cancel(status_token)).statusCode).toBe(422);
    const [row] = await h().db.select().from(orders);
    expect(row?.status).toBe("pending_payment");
  });
});
