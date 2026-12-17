import { courierClient } from "./couriers.js";
import type { Harness } from "./harness.js";
import { SHOP_A } from "./helpers.js";
import { ADDRESS, storeClient } from "./store.js";

/** The fake Biteship's JNE price; JNE takes COD, SiCepat does not. */
export const JNE_COST = 18500;

/** Shop A with a live courier key and COD on. */
export async function enableCod(h: () => Harness, limit = 1_000_000) {
  const couriers = courierClient(h);
  await couriers.connect();
  await couriers.call("PATCH", "", { cod: { enabled: true, limit } });
}

/** Places a COD order of `qty` units of `variantId` at `price` each, by JNE. */
export async function placeCod(
  h: () => Harness,
  p: {
    variantId: string;
    price: number;
    qty?: number;
    vouchers?: Record<string, string>;
    discount?: number;
  }
): Promise<{ id: string; token: string; status: string }> {
  const store = storeClient(h);
  const qty = p.qty ?? 1;
  const cart = await store.newCart();
  await store.add(cart, p.variantId, qty);
  const quote = await h().app.inject({
    method: "POST",
    url: "/store/v1/shipping/quote",
    payload: { shop_id: SHOP_A, cart_token: cart["x-cart-token"], address: ADDRESS },
  });
  const jne = (quote.json().data as { option_id: string; courier: string }[]).find(
    (q) => q.courier === "JNE"
  )!;
  const res = await store.checkout(cart, {
    shops: [SHOP_A],
    expected_total: p.price * qty + JNE_COST - (p.discount ?? 0),
    vouchers: p.vouchers,
    extra: { shipping: { [SHOP_A]: { option_id: jne.option_id } }, payment: "cod" },
  });
  if (res.statusCode !== 201)
    throw new Error(`COD checkout answered ${res.statusCode}: ${res.body}`);
  const order = res.json().data.orders[0];
  return { id: order.id, token: order.status_token, status: order.status };
}
