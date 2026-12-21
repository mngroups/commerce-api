import { type FakeBiteship, startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import type { CourierAggregator } from "../../../ports/courier.js";
import { createBiteship, MESSAGES_BITESHIP } from "../biteship.js";

const KEY = "biteship_live.SECRET";
const RATE = {
  origin: "90231",
  destination: "12810",
  couriers: ["jne", "sicepat"],
  items: [{ name: "Kaos", value: 75000, qty: 2, weightGrams: 200 }],
};
const PARTY = { name: "Budi", phone: "081234567890", address: "Jl. Mawar 1", postalCode: "12810" };
const BOOK = {
  referenceId: "ship-1",
  origin: { ...PARTY, postalCode: "90231" },
  destination: PARTY,
  courierCode: "jne",
  serviceCode: "reg",
  items: RATE.items,
};

let fake: FakeBiteship;
let api: CourierAggregator;
beforeAll(async () => {
  fake = await startFakeBiteship();
  api = createBiteship({ baseUrl: fake.url });
});
afterAll(() => fake.close());
beforeEach(() => fake.reset());

const last = () => fake.requests.at(-1)?.body as Record<string, unknown>;

describe("rates", () => {
  it("prices each service after discount and surcharge, without the COD fee", async () => {
    expect(await api.rates(KEY, RATE)).toEqual([
      {
        courierCode: "jne",
        courierName: "JNE",
        serviceCode: "reg",
        serviceName: "Reguler",
        cost: 18500,
        etdDays: "1-2",
        cod: true,
        codFee: 4000,
      },
      expect.objectContaining({ courierCode: "sicepat", cost: 15000, cod: false, codFee: 0 }),
    ]);
    expect(fake.requests[0]).toMatchObject({
      method: "POST",
      path: "/v1/rates/couriers",
      key: KEY,
    });
    expect(last()).toEqual({
      origin_postal_code: 90231,
      destination_postal_code: 12810,
      couriers: "jne,sicepat",
      items: [{ name: "Kaos", value: 75000, quantity: 2, weight: 200 }],
    });
  });
  it("leaves out services without pickup, and those measured in hours", async () => {
    fake.setRates([
      { available_collection_method: ["drop_off"] },
      { courier_service_code: "instant", shipment_duration_unit: "hours" },
      { courier_service_code: "yes", shipment_duration_range: "1 - 1" },
    ]);
    const rates = await api.rates(KEY, RATE);
    expect(rates.map((r) => [r.serviceCode, r.etdDays])).toEqual([["yes", "1"]]);
  });
  it("sends a weightless item as 1 gram", async () => {
    await api.rates(KEY, { ...RATE, items: [{ ...RATE.items[0]!, weightGrams: 0 }] });
    expect(last()).toMatchObject({ items: [{ weight: 1 }] });
  });
  it("passes a COD amount with the 7 day payout", async () => {
    await api.rates(KEY, { ...RATE, codAmount: 150000 });
    expect(last()).toMatchObject({
      destination_cash_on_delivery: 150000,
      destination_cash_on_delivery_type: "7_days",
    });
  });
  it("answers no rates when no courier serves the route", async () => {
    expect(await api.rates(KEY, { ...RATE, couriers: ["tiki"] })).toEqual([]);
  });
  it.each(["timeout", "garbage", "server"] as const)("fails as a 502 on %s", async (how) => {
    fake.failNext(how);
    await expect(api.rates(KEY, RATE)).rejects.toMatchObject({ code: 502 });
  });
  it.each([
    ["balance", 40200000, "Saldo Biteship tidak cukup"],
    ["limit", 42200000, "Batas cek ongkir"],
    ["courierOff", 40002070, "belum aktif di Biteship"],
    ["refused", 40001234, "kode 40001234"],
  ] as const)("says why it is refused on %s", async (how, providerCode, copy) => {
    fake.failNext(how);
    const reason = how === "courierOff" ? "courier" : how;
    await expect(api.rates(KEY, RATE)).rejects.toMatchObject({
      code: 422,
      reason,
      providerCode,
      message: expect.stringContaining(copy),
    });
  });
  it("blames the key when it is refused, and nobody when it is throttled", async () => {
    await expect(api.rates("biteship_live.bad", RATE)).rejects.toMatchObject({ reason: "key" });
    const fetch = async () => Response.json({ code: 42900001 }, { status: 429 });
    await expect(createBiteship({ fetch }).rates(KEY, RATE)).rejects.toMatchObject({
      code: 502,
      providerStatus: 429,
      providerCode: 42900001,
    });
  });
  it("gives up on rates after 5 seconds and on other calls after 15", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    await api.rates(KEY, RATE);
    await api.book(KEY, BOOK);
    expect(spy.mock.calls.map((c) => c[0])).toEqual([5000, 15000]);
    spy.mockRestore();
  });
});

describe("booking", () => {
  it("books a pickup and answers the tracking number, link and price", async () => {
    const result = await api.book(KEY, { ...BOOK, codAmount: 168500 });
    expect(result).toEqual({
      ok: true,
      order: {
        id: expect.any(String),
        referenceId: "ship-1",
        status: "confirmed",
        trackingNumber: "WYB-1",
        trackingUrl: expect.stringMatching(/^https:/),
        price: 22500, // a COD parcel's price includes the fee, as the sandbox answers
        codFee: 4000,
      },
    });
    expect(last()).toEqual({
      reference_id: "ship-1",
      origin_contact_name: "Budi",
      origin_contact_phone: "081234567890",
      origin_address: "Jl. Mawar 1",
      origin_postal_code: 90231,
      destination_contact_name: "Budi",
      destination_contact_phone: "081234567890",
      destination_address: "Jl. Mawar 1",
      destination_postal_code: 12810,
      courier_company: "jne",
      courier_type: "reg",
      delivery_type: "now",
      items: [{ name: "Kaos", value: 75000, quantity: 2, weight: 200 }],
      destination_cash_on_delivery: 168500,
      destination_cash_on_delivery_type: "7_days",
    });
  });
  it("calls a used reference unknown: a courier exists, but Biteship does not name it", async () => {
    await api.book(KEY, BOOK);
    expect(await api.book(KEY, BOOK)).toEqual({ ok: false, reason: "unknown" });
    expect(fake.parcels.size).toBe(1);
  });
  it.each(["balance", "limit", "unavailable"] as const)("tells %s apart", async (reason) => {
    fake.failNext(reason);
    expect(await api.book(KEY, BOOK)).toEqual({ ok: false, reason });
  });
  it.each([
    [42200002, "plan"],
    [40009003, "balance"],
    [40002009, "unavailable"],
  ])("maps code %i to %s", async (code, reason) => {
    const fetch = async () => Response.json({ success: false, code }, { status: 400 });
    expect(await createBiteship({ fetch }).book(KEY, BOOK)).toEqual({ ok: false, reason });
  });
  it.each(["timeout", "garbage", "server"] as const)(
    "never calls %s a failure: the courier may be booked",
    async (how) => {
      fake.failNext(how);
      expect(await api.book(KEY, BOOK)).toEqual({ ok: false, reason: "unknown" });
    }
  );
  it("says when the key is refused", async () => {
    expect(await api.book("biteship_live.bad", BOOK)).toEqual({ ok: false, reason: "key" });
  });
  it("does not read a throttled call as booked or failed", async () => {
    const fetch = async () => Response.json({ success: false, code: 42900001 }, { status: 429 });
    expect(await createBiteship({ fetch }).book(KEY, BOOK)).toEqual({
      ok: false,
      reason: "unknown",
    });
  });
});

describe("after booking", () => {
  const booked = async () => {
    const result = await api.book(KEY, BOOK);
    if (!result.ok) throw new Error("not booked");
    return result.order.id;
  };
  it("reads the order as it is now", async () => {
    const id = await booked();
    fake.setStatus(id, "in_transit");
    fake.setPrice(id, 21000);
    expect(await api.get(KEY, id)).toMatchObject({ id, status: "in_transit", price: 21000 });
  });
  it("drops a tracking link that is not https", async () => {
    const fetch = async () =>
      Response.json({ id: "x", status: "confirmed", courier: { link: "javascript:alert(1)" } });
    expect((await createBiteship({ fetch }).get(KEY, "x")).trackingUrl).toBeNull();
  });
  it("cancels until pickup, then answers 409", async () => {
    const id = await booked();
    await api.cancel(KEY, id);
    expect(fake.parcels.get(id)?.status).toBe("cancelled");
    fake.setStatus(id, "picked");
    await expect(api.cancel(KEY, id)).rejects.toMatchObject({
      code: 409,
      message: MESSAGES_BITESHIP.tooLate,
    });
  });
  it("fetches the label PDF, or null when the plan has no label API", async () => {
    const id = await booked();
    expect(await api.label(KEY, id)).toBe(`https://label.test/${id}.pdf`);
    expect(fake.requests.at(-1)?.path).toBe(`/v1/orders/${id}/shipping_labels`);
    fake.failNext("noLabelPlan");
    expect(await api.label(KEY, id)).toBeNull();
    fake.failNext("labelBusy");
    await expect(api.label(KEY, id)).rejects.toMatchObject({ code: 503 });
    await expect(api.label(KEY, "nope")).rejects.toMatchObject({ code: 404 });
    const empty = async () => Response.json({ success: true, shipping_label: {} });
    await expect(createBiteship({ fetch: empty }).label(KEY, id)).rejects.toMatchObject({
      code: 502,
    });
  });
  it("tells an order it does not know (404) from no answer (502)", async () => {
    await expect(api.get(KEY, "nope")).rejects.toMatchObject({ code: 404 });
    fake.failNext("server");
    await expect(api.get(KEY, "nope")).rejects.toMatchObject({ code: 502 });
  });
});

describe("the key", () => {
  it("is tested with the free courier list", async () => {
    await api.testKey(KEY);
    expect(fake.requests).toEqual([
      expect.objectContaining({ method: "GET", path: "/v1/couriers" }),
    ]);
  });
  it("is refused with 422, and an outage is not blamed on it", async () => {
    await expect(api.testKey("biteship_live.bad")).rejects.toMatchObject({ code: 422 });
    fake.failNext("server");
    await expect(api.testKey(KEY)).rejects.toMatchObject({ code: 502 });
  });
  it("never shows up in an error", async () => {
    fake.failNext("timeout");
    const err = await api.testKey(KEY).catch((e: Error) => e);
    expect(JSON.stringify([String(err), (err as Error).stack, (err as Error).cause])).not.toContain(
      "SECRET"
    );
  });
});
