import { randomBytes } from "node:crypto";
import type { FakeBiteship } from "../../scripts/fake-biteship-lib.js";
import type { Harness } from "./harness.js";
import { SHOP_A } from "./helpers.js";

export const LIVE_KEY = "biteship_live.abc";
export const TEST_KEY = "biteship_test.abc";
export const PICKUP = {
  name: "Gudang Toko A",
  phone: "081111111111",
  address: "Jl. Gudang 5, Makassar",
  postal_code: "90231",
};

/** Env for an app that talks to the fake Biteship. */
export const courierEnv = (fake: FakeBiteship) => ({
  PAYMENT_CREDENTIALS_KEY: randomBytes(32).toString("base64"),
  PUBLIC_API_URL: "https://api.toko.test",
  BITESHIP_BASE_URL: fake.url,
});

/** Calls the seller makes on their shipping account (shop A unless told otherwise). */
export function courierClient(h: () => Harness) {
  const call = async (
    method: "GET" | "PUT" | "PATCH" | "DELETE" | "POST",
    path: string,
    payload?: object,
    orgId = SHOP_A,
    perms = ["shop.settings:manage"]
  ) =>
    h().app.inject({
      method,
      url: `/v1/shop/shipping-account${path}`,
      headers: await h().as(perms, { orgId }),
      payload,
    });
  return {
    call,
    get: (orgId?: string) => call("GET", "", undefined, orgId),
    connect: (over: object = {}, orgId?: string) =>
      call(
        "PUT",
        "",
        { api_key: LIVE_KEY, couriers: ["jne", "sicepat"], pickup: PICKUP, ...over },
        orgId
      ),
  };
}
