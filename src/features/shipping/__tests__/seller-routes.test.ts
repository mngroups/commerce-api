import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv, PICKUP, TEST_KEY } from "../../../__tests__/couriers.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { shipments, shopShippingAccounts, shops } from "../../../db/schema/index.js";
import { purgeDisconnectedShippingKeys } from "../accounts.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());

const rows = (db: ReturnType<ReturnType<typeof setupApp>>["db"]) =>
  db.select().from(shopShippingAccounts).orderBy(shopShippingAccounts.createdAt);

describe("shipping account", () => {
  const h = setupApp(courierEnv(fake));
  const couriers = courierClient(h);
  beforeEach(async () => {
    fake.reset();
    await seedShop(h().db, SHOP_A);
    await seedShop(h().db, SHOP_B);
  });

  it("starts empty, with a pickup address suggested from the shop's own", async () => {
    await h()
      .db.update(shops)
      .set({
        address: {
          line1: "Jl. Toko 1",
          district: "Panakkukang",
          city: "Makassar",
          province: "Sulawesi Selatan",
          postal_code: "90231",
          note: "",
        },
      });
    const { data } = (await couriers.get()).json();
    expect(data.account).toBeNull();
    expect(data.suggested_pickup).toEqual({
      name: "Toko toko-a",
      phone: "",
      address: "Jl. Toko 1, Panakkukang, Makassar, Sulawesi Selatan",
      postal_code: "90231",
    });
    expect(data.available_couriers).toContainEqual({ code: "jne", name: "JNE" });
  });

  it("tests the key, then never shows or stores it in plain text", async () => {
    const res = await couriers.connect();
    expect(res.statusCode).toBe(200);
    expect(fake.requests.map((r) => r.path)).toEqual(["/v1/couriers", "/v1/rates/couriers"]);
    const [row] = await rows(h().db);
    expect(res.json().data.account).toEqual({
      mode: "live",
      couriers: ["jne", "sicepat"],
      pickup: PICKUP,
      connected_at: expect.any(String),
      last_webhook_at: null,
      problem: null,
      webhook: {
        url: `https://api.toko.test/store/v1/shipping/webhook/biteship/${row!.id}`,
        header: "x-omza-webhook-secret",
        secret: expect.stringMatching(/^.{40,}$/),
      },
    });
    const again = await couriers.get();
    expect(again.json().data.account.webhook.secret).toBe(res.json().data.account.webhook.secret);
    for (const text of [res.body, again.body, JSON.stringify(row)])
      expect(text).not.toContain("biteship_live.abc");
  });

  it("saves nothing when Biteship refuses the key or cannot be reached", async () => {
    expect((await couriers.connect({ api_key: "biteship_live.bad" })).statusCode).toBe(422);
    fake.failNext("timeout");
    expect((await couriers.connect()).statusCode).toBe(502);
    expect(await rows(h().db)).toEqual([]);
  });

  it.each([
    ["biteship_live.x", "live"],
    ["biteship_test.x", "sandbox"],
    ["something-else", "sandbox"],
  ])("takes %s as a %s key", async (api_key, mode) => {
    expect((await couriers.connect({ api_key })).json().data.account.mode).toBe(mode);
  });

  it.each([
    ["no courier", { couriers: [] }],
    ["an unknown courier", { couriers: ["gosend"] }],
    ["no pickup phone", { pickup: { ...PICKUP, phone: "" } }],
    ["a bad postal code", { pickup: { ...PICKUP, postal_code: "9023" } }],
  ])("refuses %s", async (_what, over) => {
    expect((await couriers.connect(over)).statusCode).toBe(422);
    expect(fake.requests).toEqual([]);
    expect(await rows(h().db)).toEqual([]);
  });

  it("changes couriers and pickup without asking for the key again", async () => {
    await couriers.connect();
    const pickup = { ...PICKUP, name: "Gudang Baru" };
    const res = await couriers.call("PATCH", "", { couriers: ["jnt"], pickup });
    expect(res.json().data.account).toMatchObject({ couriers: ["jnt"], pickup });
    expect(await rows(h().db)).toHaveLength(1);
  });

  it("has nothing to change or try before connecting", async () => {
    expect((await couriers.call("PATCH", "", { couriers: ["jne"] })).statusCode).toBe(409);
    expect((await couriers.call("POST", "/try", { postal_code: "12810" })).statusCode).toBe(409);
  });

  it("keeps the old account for parcels on their way when the key is replaced", async () => {
    await couriers.connect();
    await couriers.connect({ api_key: "biteship_live.two" });
    expect((await rows(h().db)).map((r) => r.status)).toEqual(["disconnected", "active"]);
    await couriers.call("DELETE", "");
    expect((await couriers.get()).json().data.account).toBeNull();
  });

  it("refuses a live key that cannot get a price, and keeps the account in use", async () => {
    await couriers.connect();
    const live = { api_key: "biteship_live.two" };
    for (const how of ["balance", "courierOff", "server"] as const) {
      // The free key test passes; only the price check fails.
      let calls = 0;
      fake.whileAnswering(async () => {
        if (++calls === 2) fake.failNext(how);
      });
      const res = await couriers.connect(live);
      expect(res.statusCode).toBe(how === "server" ? 502 : 422);
      if (how === "balance") expect(res.json().message).toContain("Saldo Biteship tidak cukup");
      if (how === "courierOff") expect(res.json().message).toContain("belum aktif di Biteship");
    }
    fake.whileAnswering(null);
    expect((await rows(h().db)).map((r) => r.status)).toEqual(["active"]);
  });

  it("does not price-check a test key", async () => {
    await couriers.connect({ api_key: TEST_KEY });
    expect(fake.requests.map((r) => r.path)).toEqual(["/v1/couriers"]);
    await couriers.call("POST", "/check");
    expect(fake.requests).toHaveLength(1);
  });

  it("saves edits although prices are refused, says why, and clears it once they work", async () => {
    await couriers.connect();
    fake.failNext("courierOff");
    const saved = (await couriers.call("PATCH", "", { couriers: ["jnt"] })).json().data.account;
    expect(saved).toMatchObject({
      couriers: ["jnt"],
      problem: { message: expect.stringContaining("belum aktif"), since: expect.any(String) },
    });
    // Silence is no verdict: what was known stays.
    fake.failNext("timeout");
    expect((await couriers.call("POST", "/check")).statusCode).toBe(502);
    fake.failNext("courierOff");
    const same = (await couriers.call("POST", "/check")).json().data.account.problem;
    expect(same).toEqual(saved.problem);
    expect((await couriers.call("POST", "/check")).json().data.account.problem).toBeNull();
    fake.failNext("timeout");
    expect((await couriers.call("PATCH", "", { couriers: ["jne"] })).statusCode).toBe(200);
  });

  it("belongs to one shop and needs the settings permission", async () => {
    await couriers.connect();
    expect((await couriers.get(SHOP_B)).json().data.account).toBeNull();
    const res = await couriers.call("GET", "", undefined, SHOP_A, ["shop.order:manage"]);
    expect(res.statusCode).toBe(403);
  });

  it("tries prices and a booking in sandbox, touching no shipment", async () => {
    await couriers.connect({ api_key: TEST_KEY });
    const priced = await couriers.call("POST", "/try", { postal_code: "12810" });
    expect(priced.json().data).toEqual({
      rates: [
        expect.objectContaining({ courier_code: "jne", service_code: "reg", cost: 18500 }),
        expect.objectContaining({ courier_code: "sicepat", cost: 15000 }),
      ],
      booking: null,
    });
    const booked = await couriers.call("POST", "/try", {
      postal_code: "12810",
      book: { courier_code: "jne", service_code: "reg" },
    });
    expect(booked.json().data.booking).toEqual({ tracking_number: "WYB-1", status: "confirmed" });
    expect(await h().db.select().from(shipments)).toEqual([]);
  });

  it("says why a trial booking failed", async () => {
    await couriers.connect({ api_key: TEST_KEY });
    fake.failNext("balance");
    const res = await couriers.call("POST", "/try", {
      postal_code: "12810",
      book: { courier_code: "jne", service_code: "reg" },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toContain("Saldo Biteship tidak cukup");
  });

  it("refuses the trial on a live account: it would cost real money", async () => {
    await couriers.connect();
    fake.reset();
    const res = await couriers.call("POST", "/try", { postal_code: "12810" });
    expect(res.statusCode).toBe(409);
    expect(fake.requests).toEqual([]);
  });

  it("wipes a disconnected key only once none of its parcels is on the way", async () => {
    await couriers.connect();
    await couriers.call("DELETE", "");
    const [account] = await rows(h().db);
    const parcel = (status: "returning" | "delivered") => ({
      operatorShopId: SHOP_A,
      providerKind: "aggregator" as const,
      provider: "jne",
      service: "reg",
      shippingAccountId: account!.id,
      status,
    });
    await h()
      .db.insert(shipments)
      .values([parcel("returning"), parcel("delivered")]);
    expect(await purgeDisconnectedShippingKeys(h().db)).toBe(0);
    await h().db.update(shipments).set({ status: "returned" });
    expect(await purgeDisconnectedShippingKeys(h().db)).toBe(1);
    expect((await rows(h().db))[0]?.credentialsEnc).toBe("");
    expect(await purgeDisconnectedShippingKeys(h().db)).toBe(0);
  });
});

describe("without PAYMENT_CREDENTIALS_KEY", () => {
  const h = setupApp();
  it("is unavailable", async () => {
    await seedShop(h().db, SHOP_A);
    expect((await courierClient(h).get()).statusCode).toBe(503);
  });
});
