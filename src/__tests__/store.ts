import { eq } from "drizzle-orm";
import { outbox } from "../db/schema/index.js";
import type { Harness } from "./harness.js";

export const ADDRESS = {
  recipient: "Budi Santoso",
  phone: "081234567890",
  line1: "Jl. Mawar 1",
  district: "Tebet",
  city: "Jakarta Selatan",
  province: "DKI Jakarta",
  postal_code: "12810",
};

/** Store API calls the way the storefront server makes them. */
export function storeClient(h: () => Harness) {
  return {
    async newCart(): Promise<Record<string, string>> {
      const res = await h().app.inject({ method: "POST", url: "/store/v1/cart" });
      return { "x-cart-token": res.json().data.token };
    },
    add(cart: Record<string, string>, variant_id: string, qty: number) {
      return h().app.inject({
        method: "POST",
        url: "/store/v1/cart/items",
        headers: cart,
        payload: { variant_id, qty },
      });
    },
    /** Signs in with a WhatsApp code (needs `WHATSAPP_SENDER=console`). */
    async loginPhone(phone: string): Promise<Record<string, string>> {
      await h().app.inject({ method: "POST", url: "/store/v1/auth/otp", payload: { phone } });
      const res = await h().app.inject({
        method: "POST",
        url: "/store/v1/auth/verify",
        payload: { phone, code: await this.lastCode() },
      });
      return { authorization: `Buyer ${res.json().data.token}` };
    },
    /** The code the last login message carried (messages go through the outbox). */
    async lastCode(): Promise<string> {
      const rows = await h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));
      return String(rows.at(-1)?.payload.text).match(/\d{6}/)?.[0] as string;
    },
    async login(email: string): Promise<Record<string, string>> {
      await h().app.inject({ method: "POST", url: "/store/v1/auth/otp", payload: { email } });
      const rows = await h().db.select().from(outbox).where(eq(outbox.topic, "notification.send"));
      const code = String(rows.at(-1)?.payload.text).match(/\d{6}/)?.[0];
      const res = await h().app.inject({
        method: "POST",
        url: "/store/v1/auth/verify",
        payload: { email, code },
      });
      return { authorization: `Buyer ${res.json().data.token}` };
    },
    checkout(
      cart: Record<string, string>,
      p: {
        expected_total: number;
        /** Shipping options are sent for each; `shop_id` is `shop`, else the first. */
        shops: string[];
        shop?: string;
        email?: string;
        vouchers?: Record<string, string>;
        headers?: Record<string, string>;
        /** Mall checkout (`/store/v1/mall/checkout`) instead of the storefront's. */
        url?: string;
        /** Extra body keys, e.g. a stray `via` the server must ignore. */
        extra?: Record<string, unknown>;
      }
    ) {
      return h().app.inject({
        method: "POST",
        url: p.url ?? "/store/v1/checkout",
        headers: p.headers,
        payload: {
          cart_token: cart["x-cart-token"],
          shop_id: p.shop ?? p.shops[0],
          email: p.email ?? "a@x.com",
          address: ADDRESS,
          shipping: Object.fromEntries(p.shops.map((s) => [s, { option_id: "flat" }])),
          vouchers: p.vouchers ?? {},
          expected_total: p.expected_total,
          ...p.extra,
        },
      });
    },
  };
}
