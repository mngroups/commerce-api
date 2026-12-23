import { randomBytes } from "node:crypto";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { type FakeFailure, startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { enableCod, placeCod } from "../../../__tests__/cod.js";
import { courierClient, courierEnv, PICKUP, TEST_KEY } from "../../../__tests__/couriers.js";
import { markTrial, seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { ADDRESS, storeClient } from "../../../__tests__/store.js";
import { createBiteship } from "../../../adapters/shipping/biteship.js";
import {
  orderRefunds,
  orders,
  salesChannels,
  shipments,
  shops,
  variants,
} from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import { insertAccount } from "../../payments/accounts.js";
import { cancelLateOrders } from "../../protection/deadline.js";
import { createBookingService } from "../booking.js";
import { MESSAGES_COD } from "../cod.js";
import { BOOK_MESSAGES, MESSAGES_SHIPPING } from "../messages.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());
const MANAGE = ["shop.order:view", "shop.order:manage"];
const JNE = { courier_code: "jne", service_code: "reg" };

function setup(env: Record<string, string> = {}) {
  const h = setupApp({ ...courierEnv(fake), ...env });
  const store = storeClient(h);
  const couriers = courierClient(h);
  let variantId = "";
  beforeEach(async () => {
    fake.reset();
    await seedShop(h().db, SHOP_A);
    await seedShop(h().db, SHOP_B);
    await seedSubscription(h().db, SHOP_A);
    variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
  });
  const call = async (
    method: "GET" | "POST" | "DELETE",
    id: string,
    path = "",
    payload?: object,
    as: { perms?: string[]; orgId?: string } = {}
  ) =>
    h().app.inject({
      method,
      url: `/v1/orders/${id}${path}`,
      headers: await h().as(as.perms ?? MANAGE, { orgId: as.orgId ?? SHOP_A }),
      payload,
    });
  /** A paid order placed before the shop's couriers were connected (flat rate). */
  const placed = async (pay = true) => {
    const cart = await store.newCart();
    await store.add(cart, variantId, 2);
    const res = await store.checkout(cart, { expected_total: 100000, shops: [SHOP_A] });
    const { id } = res.json().data.orders[0] as { id: string };
    if (pay) await call("POST", id, "/confirm-payment");
    return id;
  };
  const book = (id: string, body: object = JNE) => call("POST", id, "/courier", body);
  const detail = async (id: string) => (await call("GET", id)).json().data;
  const bookings = () =>
    fake.requests.filter((r) => r.path === "/v1/orders" && r.method === "POST");
  const rows = () => h().db.select().from(shipments);
  /** As if the courier was asked for a quarter of an hour ago. */
  const old = () =>
    h()
      .db.update(shipments)
      .set({ createdAt: new Date(Date.now() - 900_000) });
  const onHand = async () =>
    (await h().db.select().from(variants).where(eq(variants.id, variantId)))[0]!.onHand;
  const variant = () => variantId;
  return { h, couriers, call, placed, book, detail, bookings, rows, old, onHand, variant };
}

describe("booking a courier", () => {
  const s = setup();

  it("books the courier and shows it on the order", async () => {
    const id = await s.placed();
    expect(await s.detail(id)).toMatchObject({ courier: null, can_book: false });
    await s.couriers.connect();
    expect(await s.detail(id)).toMatchObject({ courier: null, can_book: true });
    const res = await s.book(id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      status: "processing",
      can_book: false,
      shipment: { courier: "JNE", service: "REG", tracking_number: "WYB-1" },
      courier: {
        status: "pending",
        courier_code: "jne",
        service_code: "reg",
        cost: 18500,
        tracking_url: expect.stringContaining("https://track.biteship.test/"),
        failure: null,
        mode: "live",
      },
    });
  });

  it("sends the shipment id as reference, with both addresses and the goods", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    const [row] = await s.rows();
    expect(s.bookings()[0]?.body).toMatchObject({
      reference_id: row?.id,
      origin_contact_name: PICKUP.name,
      origin_postal_code: 90231,
      destination_contact_name: ADDRESS.recipient,
      destination_contact_phone: ADDRESS.phone,
      destination_address: "Jl. Mawar 1, Tebet, Jakarta Selatan, DKI Jakarta",
      destination_postal_code: 12810,
      courier_company: "jne",
      courier_type: "reg",
      items: [{ name: "Kaos", value: 50000, quantity: 2, weight: 200 }],
    });
    expect(s.bookings()[0]?.body).not.toHaveProperty("destination_cash_on_delivery");
  });

  it("books once when pressed twice at the same time", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    const answers = await Promise.all([s.book(id), s.book(id)]);
    expect(answers.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(s.bookings()).toHaveLength(1);
    expect(await s.rows()).toHaveLength(1);
  });

  it("asks Biteship outside any transaction", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    // PGlite has one connection: an open transaction would block this query for good.
    fake.whileAnswering(() => s.h().db.select().from(orders));
    expect((await s.book(id)).statusCode).toBe(200);
  });

  it("keeps an unknown result as booking and refuses another try", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    fake.failNext("timeout");
    const first = await s.book(id);
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({ status: "paid", courier: { status: "booking" } });
    const second = await s.book(id);
    expect(second.statusCode).toBe(409);
    expect(second.json().message).toBe(MESSAGES_SHIPPING.checking);
    expect(await s.rows()).toHaveLength(1);
    expect((await s.call("DELETE", id, "/courier")).statusCode).toBe(409);
    expect((await s.call("POST", id, "/cancel", { reason: "x" })).statusCode).toBe(409);
  });

  it("never sends an unanswered booking again, even once Biteship would take it", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    fake.failNext("timeout");
    await s.book(id);
    await s.old();
    // Cancelled in Biteship's dashboard: the same reference would now book a second, paid courier.
    fake.setStatus([...fake.parcels.keys()][0]!, "cancelled");
    const res = await s.call("POST", id, "/courier/check");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.courier.status).toBe("booking");
    expect(s.bookings()).toHaveLength(1);
    expect((await s.book(id)).statusCode).toBe(409);
    expect(fake.parcels.size).toBe(1);
  });

  it("lets the seller give up on a booking Biteship never answers", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    fake.failNext("garbage");
    await s.book(id);
    const early = await s.call("DELETE", id, "/courier");
    expect(early.statusCode).toBe(409);
    expect(early.json().message).toBe(MESSAGES_SHIPPING.tooSoon);
    await s.old();
    const res = await s.call("DELETE", id, "/courier");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      status: "paid",
      can_book: true,
      courier: { status: "failed", failure: "unanswered" },
    });
    expect((await s.book(id)).json().data.courier.status).toBe("pending");
  });

  it("does not cancel an order over an unanswered booking, however old", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    fake.failNext("timeout");
    await s.book(id);
    await s.old();
    expect((await s.call("POST", id, "/cancel", { reason: "x" })).statusCode).toBe(409);
    expect((await s.detail(id)).status).toBe("paid");
  });

  describe("naming the courier of an unanswered booking", () => {
    const unanswered = async () => {
      const id = await s.placed();
      await s.couriers.connect();
      fake.failNext("timeout");
      await s.book(id);
      return { id, parcel: [...fake.parcels.values()][0]! };
    };
    const link = (id: string, external_id: string, as = {}) =>
      s.call("POST", id, "/courier/link", { external_id }, as);

    it("follows the courier once the seller names its Biteship order", async () => {
      const { id, parcel } = await unanswered();
      const res = await link(id, ` ${parcel.id} `);
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({
        status: "processing",
        courier: { status: "pending", failure: null },
        shipment: { tracking_number: "WYB-1" },
      });
      expect((await s.rows())[0]?.externalId).toBe(parcel.id);
      expect(s.bookings()).toHaveLength(1);
      expect((await link(id, parcel.id)).statusCode).toBe(409);
    });

    it("frees the order when the named courier was already cancelled", async () => {
      const { id, parcel } = await unanswered();
      fake.setStatus(parcel.id, "cancelled");
      const res = await link(id, parcel.id);
      expect(res.json().data).toMatchObject({
        can_book: true,
        courier: { status: "failed", failure: "cancelled" },
      });
    });

    it("refuses the number of another order's courier, or one Biteship does not know", async () => {
      const other = await s.placed();
      const { id } = await unanswered();
      await s.book(other);
      const theirs = [...fake.parcels.values()].at(-1)!;
      const wrong = await link(id, theirs.id);
      expect(wrong.statusCode).toBe(422);
      expect(wrong.json().message).toBe(MESSAGES_SHIPPING.otherCourier);
      expect((await link(id, "nope")).statusCode).toBe(404);
      expect((await s.detail(id)).courier.status).toBe("booking");
    });

    it("needs the manage permission, the shop's own order and a courier", async () => {
      const without = await s.placed();
      const { id, parcel } = await unanswered();
      expect((await link(id, parcel.id, { perms: ["shop.order:view"] })).statusCode).toBe(403);
      expect((await link(id, parcel.id, { orgId: SHOP_B })).statusCode).toBe(404);
      expect((await link(without, parcel.id)).statusCode).toBe(409);
    });
  });

  it.each(["balance", "limit", "unavailable"] as const)(
    "frees the order after %s",
    async (reason: FakeFailure & keyof typeof BOOK_MESSAGES) => {
      const id = await s.placed();
      await s.couriers.connect();
      fake.failNext(reason);
      const res = await s.book(id);
      expect(res.statusCode).toBe(422);
      expect(res.json().message).toBe(BOOK_MESSAGES[reason]);
      expect(await s.detail(id)).toMatchObject({
        status: "paid",
        can_book: true,
        courier: { status: "failed", failure: reason },
      });
      expect((await s.book(id)).statusCode).toBe(200);
    }
  );

  it("refuses to book an unpaid or shipped order", async () => {
    const unpaid = await s.placed(false);
    const shipped = await s.placed();
    await s.call("POST", shipped, "/ship", { courier: "JNE", tracking_number: "X1" });
    await s.couriers.connect();
    for (const id of [unpaid, shipped]) {
      const res = await s.book(id);
      expect(res.statusCode).toBe(422);
      expect(res.json().message).toBe(MESSAGES_SHIPPING.notBookable);
      expect((await s.call("GET", id, "/courier/rates")).statusCode).toBe(422);
      expect((await s.detail(id)).can_book).toBe(false);
    }
    expect((await s.detail(shipped)).courier).toBeNull();
    expect(s.bookings()).toHaveLength(0);
  });

  it("refuses to book a marketplace order, which ships with the marketplace's courier", async () => {
    const [shopee] = await s
      .h()
      .db.insert(salesChannels)
      .values({ shopId: SHOP_A, type: "shopee", name: "Shopee" })
      .returning();
    const external = await s.placed();
    await s.couriers.connect();
    await s.h().db.update(orders).set({ channelId: shopee!.id }).where(eq(orders.id, external));
    expect((await s.book(external)).statusCode).toBe(422);
    expect(s.bookings()).toHaveLength(0);
  });

  it("refuses to book without an account or with a sandbox one", async () => {
    const id = await s.placed();
    expect((await s.book(id)).statusCode).toBe(409);
    await s.couriers.connect({ api_key: TEST_KEY });
    const res = await s.book(id);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_SHIPPING.notConnected);
    expect((await s.detail(id)).can_book).toBe(false);
  });

  it("shows prices for the order's own route and goods", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    const res = await s.call("GET", id, "/courier/rates");
    expect(res.statusCode).toBe(200);
    const { rates, chosen, pickup } = res.json().data;
    // Placed at the flat rate: the buyer picked no courier.
    expect(chosen).toBeNull();
    expect(pickup).toEqual(PICKUP);
    expect(rates).toEqual([
      expect.objectContaining({ courier_code: "sicepat", cost: 15000 }),
      {
        courier_code: "jne",
        courier: "JNE",
        service_code: "reg",
        service: "Reguler",
        cost: 18500,
        etd_days: "1-2",
        cod: true,
      },
    ]);
    expect(fake.requests.at(-1)?.body).toMatchObject({
      destination_postal_code: 12810,
      items: [{ quantity: 2 }],
    });
    await s.h().db.update(orders).set({ courierCode: "jne", serviceCode: "reg" });
    expect((await s.call("GET", id, "/courier/rates")).json().data.chosen).toEqual(JNE);
  });

  it("still prices the courier the buyer picked after the shop stopped offering it", async () => {
    const id = await s.placed();
    await s.couriers.connect({ couriers: ["sicepat"] });
    await s.h().db.update(orders).set({ courierCode: "jne", serviceCode: "reg" });
    const { rates } = (await s.call("GET", id, "/courier/rates")).json().data;
    expect(rates.map((r: { courier_code: string }) => r.courier_code)).toEqual(["sicepat", "jne"]);
  });

  it("cancels the courier, then allows a new one", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    const res = await s.call("DELETE", id, "/courier");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      status: "processing",
      can_book: true,
      courier: { status: "failed", failure: "cancelled" },
      shipment: { tracking_number: null },
    });
    expect([...fake.parcels.values()][0]?.status).toBe("cancelled");
    expect((await s.call("DELETE", id, "/courier")).statusCode).toBe(409);
    const again = await s.book(id, { courier_code: "sicepat", service_code: "reg" });
    expect(again.json().data.shipment).toMatchObject({
      courier: "SiCepat",
      tracking_number: "WYB-2",
    });
  });

  it("notices a courier that was cancelled although Biteship's answer got lost", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    fake.setStatus([...fake.parcels.keys()][0]!, "cancelled");
    const res = await s.call("DELETE", id, "/courier");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.courier.status).toBe("failed");
  });

  it("cancels the courier together with the order", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    const res = await s.call("POST", id, "/cancel", { reason: "Stok rusak", refunded: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: "cancelled", courier: { status: "failed" } });
    expect([...fake.parcels.values()][0]?.status).toBe("cancelled");
    expect(await s.onHand()).toBe(5);
  });

  it("does not cancel an order when the courier cannot be cancelled", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    fake.failNext("timeout", "timeout");
    expect((await s.call("POST", id, "/cancel", { reason: "x" })).statusCode).toBe(502);
    expect(await s.detail(id)).toMatchObject({
      status: "processing",
      courier: { status: "pending" },
    });

    fake.setStatus([...fake.parcels.keys()][0]!, "picked");
    const res = await s.call("POST", id, "/cancel", { reason: "x" });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_SHIPPING.tooLate);
    // It told us the parcel is moving, so the order says so too.
    expect((await s.detail(id)).status).toBe("shipped");
    expect(await s.onHand()).toBe(3);
  });

  it("refuses a manual tracking number while a courier is booked", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    const res = await s.call("POST", id, "/ship", { tracking_number: "X1" });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_SHIPPING.courierBooked);
    await s.call("DELETE", id, "/courier");
    expect((await s.call("POST", id, "/ship", { tracking_number: "X1" })).statusCode).toBe(200);
  });

  it("keeps using the account that booked the parcel after a new key", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    await s.couriers.connect({ api_key: "biteship_live.new" });
    await s.call("POST", id, "/courier/check");
    expect(fake.requests.at(-1)?.key).toBe("biteship_live.abc");
  });

  it("says so when there is no courier to check", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    const res = await s.call("POST", id, "/courier/check");
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_SHIPPING.noCourier);
  });

  it("needs the manage permission and the shop's own order", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.couriers.connect({}, SHOP_B);
    const routes = [
      ["GET", "/courier/rates", undefined],
      ["POST", "/courier", JNE],
      ["DELETE", "/courier", undefined],
      ["POST", "/courier/check", undefined],
    ] as const;
    for (const [method, path, body] of routes) {
      expect(
        (await s.call(method, id, path, body, { perms: ["shop.order:view"] })).statusCode
      ).toBe(403);
      expect((await s.call(method, id, path, body, { orgId: SHOP_B })).statusCode).toBe(404);
    }
    expect(s.bookings()).toHaveLength(0);
  });
});

describe("shipping label", () => {
  const s = setup();
  const label = (id: string, perms = ["shop.order:view"]) =>
    s.call("GET", id, "/courier/label", undefined, { perms });

  it("hands over Biteship's own label for a booked parcel", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    const res = await label(id);
    expect(res.statusCode).toBe(200);
    const [booked] = await s.rows();
    expect(res.json().data).toEqual({
      source: "biteship",
      url: `https://label.test/${booked?.externalId}.pdf`,
    });
  });

  it("prints its own label when the shop's Biteship plan has no label API", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    fake.failNext("noLabelPlan");
    const { data } = (await label(id)).json();
    expect(data.source).toBe("omza");
    expect(data.label).toMatchObject({
      shop_name: "Toko toko-a",
      tracking_number: "WYB-1",
      courier: "jne",
      service: "reg",
      sender: { name: PICKUP.name, phone: PICKUP.phone, postal_code: PICKUP.postal_code },
      receiver: {
        name: ADDRESS.recipient,
        phone: ADDRESS.phone,
        address: "Jl. Mawar 1, Tebet, Jakarta Selatan, DKI Jakarta",
        postal_code: "12810",
      },
      items: [{ name: expect.stringContaining("Kaos"), qty: 2 }],
      cod_amount: 0,
    });
    expect(data.label.weight_grams).toBeGreaterThan(0);
  });

  it("falls back to its own label when Biteship cannot be reached", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    fake.failNext("server");
    expect((await label(id)).json().data.source).toBe("omza");
  });

  it("says when Biteship is still making the label", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    fake.failNext("labelBusy");
    const res = await label(id);
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toContain("Label sedang dibuat");
  });

  it("prints a label for a parcel sent by hand, from the shop's own name", async () => {
    const id = await s.placed();
    await s.call("POST", id, "/ship", { tracking_number: "JNT-9" });
    const { data } = (await label(id)).json();
    expect(data.source).toBe("omza");
    expect(data.label).toMatchObject({ tracking_number: "JNT-9", sender: { name: "Toko toko-a" } });
  });

  it("needs a waybill first, and the order to be the shop's own", async () => {
    const id = await s.placed();
    const res = await label(id);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_SHIPPING.noLabel);
    const other = await s.call("GET", id, "/courier/label", undefined, {
      perms: ["shop.order:view"],
      orgId: SHOP_B,
    });
    expect(other.statusCode).toBe(404);
    expect((await label(id, ["shop.settings:manage"])).statusCode).toBe(403);
  });
});

describe("booking with a test key on a development server", () => {
  const s = setup({ SHIPPING_SANDBOX_CHECKOUT: "true" });

  it("books, and says it is a trial", async () => {
    const id = await s.placed();
    await s.couriers.connect({ api_key: TEST_KEY });
    expect((await s.book(id)).json().data.courier.mode).toBe("sandbox");
  });
});

describe("booking a COD parcel", () => {
  const s = setup();
  /** 2 × 50.000 by JNE (18.500): the courier collects 118.500. */
  const placed = async () => {
    await enableCod(s.h);
    return (await placeCod(s.h, { variantId: s.variant(), price: 50000, qty: 2 })).id;
  };
  const accepted = async () => {
    const id = await placed();
    expect((await s.call("POST", id, "/accept")).statusCode).toBe(200);
    return id;
  };

  it("asks the courier to collect the order total", async () => {
    const id = await accepted();
    expect((await s.book(id)).statusCode).toBe(200);
    expect(s.bookings()[0]?.body).toMatchObject({
      destination_cash_on_delivery: 118500,
      destination_cash_on_delivery_type: "7_days",
    });
    const [row] = await s.rows();
    expect(row?.codAmount).toBe(118500);
  });

  it("offers only COD services for a COD order", async () => {
    const id = await accepted();
    const { rates } = (await s.call("GET", id, "/courier/rates")).json().data;
    expect(rates.map((r: { courier_code: string }) => r.courier_code)).toEqual(["jne"]);
    const res = await s.book(id, { courier_code: "sicepat", service_code: "reg" });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(MESSAGES_COD.serviceNoCod);
    expect(s.bookings()).toHaveLength(0);
  });

  it("does not book before the seller accepts", async () => {
    const id = await placed();
    const res = await s.book(id);
    expect(res.statusCode).toBe(422);
    expect(s.bookings()).toHaveLength(0);
  });

  it("collects nothing on a prepaid order", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    expect(s.bookings()[0]?.body).not.toHaveProperty("destination_cash_on_delivery");
    const [row] = await s.rows();
    expect(row?.codAmount).toBe(0);
  });
});

describe("cancelling a coming courier for the system", () => {
  const KEY = randomBytes(32).toString("base64");
  const s = setup({ PAYMENT_CREDENTIALS_KEY: KEY });
  const service = () =>
    createBookingService(s.h().db, {
      aggregator: createBiteship({ baseUrl: fake.url }),
      box: createSecretBox(KEY),
      sandboxCheckout: false,
    });
  const booked = async () => {
    const id = await s.placed();
    await s.couriers.connect();
    await s.book(id);
    return id;
  };

  it("cancels a pending courier", async () => {
    const id = await booked();
    expect(await service().cancelComing(SHOP_A, id)).toBe("cancelled");
    expect(fake.requests.at(-1)?.path).toMatch(/cancel$/);
    expect([...fake.parcels.values()][0]?.status).toBe("cancelled");
    expect((await s.detail(id)).courier).toMatchObject({ status: "failed" });
  });

  it("answers picked when the parcel already moved, and records it", async () => {
    const id = await booked();
    fake.setStatus([...fake.parcels.keys()][0]!, "picked");
    expect(await service().cancelComing(SHOP_A, id)).toBe("picked");
    expect((await s.detail(id)).status).toBe("shipped");
  });

  it("throws when Biteship does not answer, so the caller retries", async () => {
    const id = await booked();
    fake.failNext("timeout", "timeout");
    await expect(service().cancelComing(SHOP_A, id)).rejects.toThrow();
    expect((await s.detail(id)).courier).toMatchObject({ status: "pending" });
  });

  it("rejects, never answers picked, for a booking Biteship has not named yet", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    fake.failNext("timeout");
    await s.book(id);
    await expect(service().cancelComing(SHOP_A, id)).rejects.toMatchObject({
      code: 409,
      message: MESSAGES_SHIPPING.checking,
    });
  });

  it("gives up a booking Biteship never named once it is old enough, answering cancelled", async () => {
    const id = await s.placed();
    await s.couriers.connect();
    fake.failNext("timeout");
    await s.book(id);
    await s
      .h()
      .db.update(shipments)
      .set({ createdAt: new Date(Date.now() - 11 * 60_000) });
    expect(await service().cancelComing(SHOP_A, id)).toBe("cancelled");
    expect(await service().cancelComing(SHOP_A, id)).toBe("none");
    expect((await s.detail(id)).courier).toMatchObject({ status: "failed" });
  });

  it("rejects on a 409 that is not the already-moving refusal", async () => {
    const id = await booked();
    const real = createBiteship({ baseUrl: fake.url });
    const other = createBookingService(s.h().db, {
      aggregator: {
        ...real,
        cancel: async () => {
          throw new AppError(409, "lain");
        },
      },
      box: createSecretBox(KEY),
      sandboxCheckout: false,
    });
    await expect(other.cancelComing(SHOP_A, id)).rejects.toMatchObject({ code: 409 });
  });

  it("answers cancelled when the refusal comes with a parcel that sync shows as failed", async () => {
    const id = await booked();
    fake.setStatus([...fake.parcels.keys()][0]!, "rejected");
    expect(await service().cancelComing(SHOP_A, id)).toBe("cancelled");
    expect((await s.detail(id)).courier).toMatchObject({ status: "failed" });
  });

  it("answers none without a courier", async () => {
    const id = await s.placed();
    expect(await service().cancelComing(SHOP_A, id)).toBe("none");
  });

  it("answers none once the courier is no longer coming", async () => {
    const id = await booked();
    await s.call("DELETE", id, "/courier");
    expect(await service().cancelComing(SHOP_A, id)).toBe("none");
  });
});

describe("a ship deadline missed after a courier refusal", () => {
  const KEY = randomBytes(32).toString("base64");
  const s = setup({ PAYMENT_CREDENTIALS_KEY: KEY });
  const lateDeps = { couriers: { cancelComing: async () => "none" as const } };
  let payAccount = "";
  beforeEach(async () => {
    payAccount = (
      await insertAccount(s.h().db, {
        shopId: SHOP_A,
        provider: "midtrans",
        credentialsEnc: "sealed",
      })
    ).id;
  });
  /** Paid online through Midtrans, so the automatic refund goes through the API. */
  const protect = async (id: string) => {
    await s
      .h()
      .db.update(orders)
      .set({
        paymentMethod: "midtrans",
        paymentChannel: "gopay",
        paymentAccountId: payAccount,
        buyerProtected: true,
        shipDeadlineAt: new Date(Date.now() - 3_600_000),
      })
      .where(eq(orders.id, id));
  };
  const miss = async () =>
    (await s.h().db.select().from(orders).orderBy(orders.createdAt)).map((o) => o.deadlineMiss);

  it("a quota refusal refunds the buyer but does not count toward a freeze", async () => {
    const ids = [await s.placed(), await s.placed()];
    await markTrial(s.h().db, SHOP_A);
    await s.couriers.connect();
    for (const id of ids) {
      fake.failNext("limit");
      expect((await s.book(id)).statusCode).toBe(422);
      await protect(id);
    }
    expect((await cancelLateOrders(s.h().db, lateDeps, new Date())).cancelled).toBe(2);
    expect(await miss()).toEqual(["quota", "quota"]);
    expect((await s.h().db.select().from(orderRefunds)).map((r) => r.status)).toEqual([
      "requested",
      "requested",
    ]);
    expect((await s.h().db.select().from(orders)).map((o) => o.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    const [shop] = await s.h().db.select().from(shops).where(eq(shops.id, SHOP_A));
    expect(shop?.ordersFrozenAt).toBeNull();
  });

  it("a late order with no quota refusal counts, and the second one freezes a trial shop", async () => {
    const ids = [await s.placed(), await s.placed()];
    await markTrial(s.h().db, SHOP_A);
    await s.couriers.connect();
    fake.failNext("balance");
    await s.book(ids[0] as string);
    for (const id of ids) await protect(id);
    expect((await cancelLateOrders(s.h().db, lateDeps, new Date())).cancelled).toBe(2);
    expect(await miss()).toEqual(["missed", "missed"]);
    const [shop] = await s.h().db.select().from(shops).where(eq(shops.id, SHOP_A));
    expect(shop?.ordersFrozenReason).toBe("missed_deadlines");
  });

  it("a quota refusal followed by a booking that was then cancelled is a plain miss", async () => {
    const id = await s.placed();
    await markTrial(s.h().db, SHOP_A);
    await s.couriers.connect();
    fake.failNext("limit");
    expect((await s.book(id)).statusCode).toBe(422);
    expect((await s.book(id)).statusCode).toBe(200);
    await s
      .h()
      .db.update(shipments)
      .set({ createdAt: new Date(Date.now() + 1000) })
      .where(eq(shipments.status, "pending"));
    const service = createBookingService(s.h().db, {
      aggregator: createBiteship({ baseUrl: fake.url }),
      box: createSecretBox(KEY),
      sandboxCheckout: false,
    });
    expect(await service.cancelComing(SHOP_A, id)).toBe("cancelled");
    await protect(id);
    expect((await cancelLateOrders(s.h().db, lateDeps, new Date())).cancelled).toBe(1);
    expect(await miss()).toEqual(["missed"]);
  });
});
