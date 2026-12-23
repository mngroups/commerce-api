import { markTrial, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { outbox, shopShippingAccounts } from "../../../db/schema/index.js";

const h = setupApp();
const url = (id = SHOP_A) => `/v1/platform/shops/${id}/protection`;

async function get(id = SHOP_A, perms = ["platform:all"]) {
  return h().app.inject({ method: "GET", url: url(id), headers: await h().as(perms) });
}
async function post(payload: object, id = SHOP_A) {
  return h().app.inject({
    method: "POST",
    url: url(id),
    headers: await h().as(["platform:all"]),
    payload,
  });
}
const act = (action: string, note = "alasan") => post({ action, note });

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await markTrial(h().db, SHOP_A);
});

describe("operator protection", () => {
  it("needs platform.shop:manage", async () => {
    expect((await get(SHOP_A, ["shop.settings:manage"])).statusCode).toBe(403);
    const res = await h().app.inject({
      method: "POST",
      url: url(),
      headers: await h().as(["shop.settings:manage"]),
      payload: { action: "freeze", note: "x" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("shows trial, delivered count and freeze state", async () => {
    const view = (await get()).json().data;
    expect(view).toMatchObject({
      in_trial: true,
      trial_graduated_at: null,
      delivered_count: 0,
      frozen: null,
      quota_problem: null,
      events: [],
    });
  });

  it("shows when Biteship refused a booking for the quota", async () => {
    await h()
      .db.insert(shopShippingAccounts)
      .values({
        shopId: SHOP_A,
        credentialsEnc: "x",
        webhookSecretEnc: "x",
        mode: "live",
        couriers: ["jne"],
        pickup: { name: "a", phone: "1", address: "b", postal_code: "90231" },
        quotaProblem: { code: 1, since: "2026-12-01T00:00:00.000Z" },
      });
    expect((await get()).json().data.quota_problem).toEqual({ since: "2026-12-01T00:00:00.000Z" });
  });

  it("graduate, back to trial, freeze and unfreeze each write an event with the note", async () => {
    const messages: string[] = [];
    type Ev = { action: string; note: string; actor: string; reason: string | null };
    let events: Ev[] = [];
    for (const action of ["graduate", "trial", "freeze", "unfreeze"]) {
      const res = await act(action, `catatan ${action}`);
      expect(res.statusCode).toBe(200);
      messages.push(res.json().message);
      events = res.json().data.events;
    }
    expect(messages).toEqual([
      "Toko lulus masa awal",
      "Toko kembali ke masa awal",
      "Toko dibekukan",
      "Toko dibuka lagi",
    ]);
    expect(events.map((e) => e.action)).toEqual(["unfreeze", "freeze", "trial", "graduate"]);
    expect(events[1]).toMatchObject({ reason: "operator", note: "catatan freeze" });
    expect(events[0]?.actor).toBeTruthy();
    const topics = (await h().db.select().from(outbox)).map((r) => r.topic);
    expect(topics.filter((t) => t === "storefront.changed")).toHaveLength(4);
  });

  it("freeze shows the reason and time; graduate sets the time", async () => {
    let view = (await act("freeze")).json().data;
    expect(view.frozen).toMatchObject({ reason: "operator" });
    expect(view.frozen.at).toEqual(expect.any(String));
    view = (await act("graduate")).json().data;
    expect(view).toMatchObject({ in_trial: false, trial_graduated_at: expect.any(String) });
  });

  it("repeating an action is a no-op: current view, no duplicate event", async () => {
    await act("freeze");
    await act("graduate");
    const again = await act("freeze");
    expect(again.statusCode).toBe(200);
    expect(again.json().message).toBe("Toko dibekukan");
    await act("graduate");
    await act("unfreeze");
    await act("unfreeze");
    const back = await act("trial");
    await act("trial");
    expect(back.statusCode).toBe(200);
    const events = (await get()).json().data.events.map((e: { action: string }) => e.action);
    expect(events).toEqual(["trial", "unfreeze", "graduate", "freeze"]);
  });

  it("keeps the latest 20 events, newest first", async () => {
    for (let i = 0; i < 12; i++) {
      await act("freeze");
      await act("unfreeze");
    }
    const events = (await get()).json().data.events;
    expect(events).toHaveLength(20);
    expect(events[0].action).toBe("unfreeze");
  });

  it("refuses an empty note and an unknown action", async () => {
    expect((await act("freeze", "")).statusCode).toBe(422);
    expect((await act("freeze", "x".repeat(501))).statusCode).toBe(422);
    expect((await act("explode")).statusCode).toBe(422);
  });

  it("404 for an unknown shop", async () => {
    expect((await get(SHOP_B)).statusCode).toBe(404);
    expect((await post({ action: "freeze", note: "x" }, SHOP_B)).statusCode).toBe(404);
  });
});
