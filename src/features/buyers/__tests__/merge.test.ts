import { eq, inArray, sql } from "drizzle-orm";
import { seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import {
  buyerAddresses,
  buyerBusinesses,
  buyerMerges,
  buyers,
  orders,
  shopCustomers,
} from "../../../db/schema/index.js";
import { BUYER_REFERENCES } from "../merge.js";

const SECRET = "m".repeat(40);
const h = setupApp({ WHATSAPP_SENDER: "console", MALL_CLIENT_SECRETS: SECRET });
const store = storeClient(h);
const P1 = "+6281234567890";
const P2 = "+6281111111111";
const LONG_AGO = new Date("2026-01-01T00:00:00Z");

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

async function link(headers: Record<string, string>, payload: Record<string, string>) {
  await h().app.inject({ method: "POST", url: "/store/v1/auth/otp", payload });
  return h().app.inject({
    method: "POST",
    url: "/store/v1/me/identities/verify",
    headers,
    payload: { ...payload, code: await store.lastCode() },
  });
}
const me = (headers: Record<string, string>) => h().app.inject({ url: "/store/v1/me", headers });
async function orderFor(buyerId: string, shopId: string) {
  const o = await seedOrder(h().db, shopId);
  await h().db.update(orders).set({ buyerId }).where(eq(orders.id, o.id));
  return o.id;
}
const address = (buyerId: string, label: string, isDefault: boolean) => ({
  buyerId,
  label,
  recipient: "Ani",
  phone: "081234567890",
  line1: "Jl. Mawar 1",
  district: "Denpasar Barat",
  city: "Denpasar",
  province: "Bali",
  postalCode: "80111",
  isDefault,
});
async function olderBuyer(values: Partial<typeof buyers.$inferInsert>) {
  const [row] = await h()
    .db.insert(buyers)
    .values({ createdAt: LONG_AGO, ...values })
    .returning();
  return row!;
}

describe("merge buyers", () => {
  it("every table referencing buyers is handled", async () => {
    const res = await h().db.execute<{ table_name: string }>(
      sql`select distinct tc.table_name
         from information_schema.table_constraints tc
         join information_schema.constraint_column_usage ccu
           on ccu.constraint_name = tc.constraint_name
        where tc.constraint_type = 'FOREIGN KEY' and ccu.table_name = 'buyers'
        order by tc.table_name`
    );
    const rows = (res as unknown as { rows: { table_name: string }[] }).rows;
    expect(rows.map((r) => r.table_name)).toEqual([...BUYER_REFERENCES].sort());
  });

  it("linking an email owned by an older buyer merges into the older one", async () => {
    const o = await olderBuyer({ email: "o@x.id" });
    const first = new Date("2026-02-01T00:00:00Z");
    const last = new Date("2026-11-01T00:00:00Z");
    await h()
      .db.insert(shopCustomers)
      .values({
        shopId: SHOP_A,
        buyerId: o.id,
        firstOrderAt: first,
        lastOrderAt: new Date("2026-03-01T00:00:00Z"),
        orderCount: 1,
        totalSpent: 100000,
        note: "pelanggan lama",
      });
    await h()
      .db.insert(buyerAddresses)
      .values(address(o.id, "Kantor", true));
    const oOrder = await orderFor(o.id, SHOP_A);

    const headers = await store.loginPhone(P1);
    const n = (await me(headers)).json().data;
    await h()
      .db.insert(shopCustomers)
      .values({
        shopId: SHOP_A,
        buyerId: n.id,
        firstOrderAt: new Date("2026-05-01T00:00:00Z"),
        lastOrderAt: last,
        orderCount: 2,
        totalSpent: 50000,
        marketingConsent: true,
      });
    await h()
      .db.insert(buyerAddresses)
      .values(address(n.id, "Rumah", true));
    const nOrders = [await orderFor(n.id, SHOP_A), await orderFor(n.id, SHOP_B)];

    const res = await link(headers, { email: "o@x.id" });
    expect(res.statusCode).toBe(200);
    const { session, profile } = res.json().data;
    expect(session).not.toBeNull();
    expect(profile).toMatchObject({ id: o.id, email: "o@x.id", phone_e164: P1 });
    expect((await me(headers)).statusCode).toBe(401);
    const fresh = { authorization: `Buyer ${session.token}` };
    expect((await me(fresh)).json().data).toMatchObject({ id: o.id, phone_e164: P1 });

    const customers = await h().db.select().from(shopCustomers);
    expect(customers).toHaveLength(1);
    expect(customers[0]).toMatchObject({
      buyerId: o.id,
      orderCount: 3,
      totalSpent: 150000,
      marketingConsent: true,
      note: "pelanggan lama",
      firstOrderAt: first,
      lastOrderAt: last,
    });

    const addrs = await h().db.select().from(buyerAddresses);
    expect(addrs).toHaveLength(2);
    expect(addrs.every((a) => a.buyerId === o.id)).toBe(true);
    expect(addrs.filter((a) => a.isDefault).map((a) => a.label)).toEqual(["Kantor"]);

    const mine = await h().app.inject({
      url: "/store/v1/mall/me/orders",
      headers: { ...fresh, "x-mall-client": SECRET },
    });
    expect(mine.statusCode).toBe(200);
    expect(
      mine
        .json()
        .data.items.map((x: { id: string }) => x.id)
        .sort()
    ).toEqual([oOrder, ...nOrders].sort());

    const merges = await h().db.select().from(buyerMerges);
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({
      survivorId: o.id,
      absorbedId: n.id,
      absorbedEmail: null,
      absorbedPhoneE164: P1,
    });
    expect(merges[0]?.moved).toMatchObject({ orders: 2, shop_customers: 1, buyer_addresses: 1 });
    expect(await h().db.select().from(buyers)).toHaveLength(1);
  });

  it("linking into a newer buyer keeps the caller", async () => {
    const headers = await store.login("a@x.id");
    const caller = (await me(headers)).json().data;
    await h().db.update(buyers).set({ createdAt: LONG_AGO }).where(eq(buyers.id, caller.id));
    const newer = await store.loginPhone(P1);
    const res = await link(headers, { phone: P1 });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      profile: { id: caller.id, email: "a@x.id", phone_e164: P1 },
      session: null,
    });
    expect((await me(headers)).statusCode).toBe(200);
    expect((await me(newer)).statusCode).toBe(401);
  });

  it("a survivor absorbed later hands over its audit rows", async () => {
    const o = await olderBuyer({ email: "o@x.id" });
    const mid = await olderBuyer({ email: "m@x.id", createdAt: new Date("2026-06-01T00:00:00Z") });
    const headers = await store.loginPhone(P1);
    const first = await link(headers, { email: "m@x.id" });
    expect(first.json().data.profile.id).toBe(mid.id);
    const midHeaders = { authorization: `Buyer ${first.json().data.session.token}` };
    await h().db.update(buyers).set({ email: null }).where(eq(buyers.id, mid.id));
    const second = await link(midHeaders, { email: "o@x.id" });
    expect(second.statusCode).toBe(200);
    expect(second.json().data.profile).toMatchObject({ id: o.id, phone_e164: P1 });
    const merges = await h().db.select().from(buyerMerges);
    expect(merges.map((m) => m.survivorId)).toEqual([o.id, o.id]);
  });

  it("conflicting identifiers answer 409 and change nothing", async () => {
    const other = await olderBuyer({ email: "b@x.id", phoneE164: P2 });
    const headers = await store.login("a@x.id");
    await link(headers, { phone: P1 });
    const before = await h().db.select().from(buyers);
    const res = await link(headers, { phone: P2 });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(
      "Akun lain dengan email atau nomor ini sudah memakai data yang berbeda. Hubungi kami untuk menggabungkannya"
    );
    const after = await h().db.select().from(buyers);
    expect(after.map(({ updatedAt: _u, ...r }) => r)).toEqual(
      before.map(({ updatedAt: _u, ...r }) => r)
    );
    expect(await h().db.select().from(buyerMerges)).toHaveLength(0);
    expect(other.id).toBeDefined();
    // The code was spent: replaying it fails.
    const replay = await h().app.inject({
      method: "POST",
      url: "/store/v1/me/identities/verify",
      headers,
      payload: { phone: P2, code: await store.lastCode() },
    });
    expect(replay.statusCode).toBe(422);
  });

  it("business details move only when the survivor has none", async () => {
    const o = await olderBuyer({ email: "o@x.id" });
    const headers = await store.loginPhone(P1);
    const n = (await me(headers)).json().data;
    await h().db.insert(buyerBusinesses).values({ buyerId: n.id, businessName: "Warung N" });
    await link(headers, { email: "o@x.id" });
    const rows = await h().db.select().from(buyerBusinesses);
    expect(rows).toEqual([expect.objectContaining({ buyerId: o.id, businessName: "Warung N" })]);

    const o2 = await olderBuyer({ email: "o2@x.id" });
    await h().db.insert(buyerBusinesses).values({ buyerId: o2.id, businessName: "Toko O2" });
    const h2 = await store.loginPhone(P2);
    const n2 = (await me(h2)).json().data;
    await h().db.insert(buyerBusinesses).values({ buyerId: n2.id, businessName: "Warung N2" });
    await link(h2, { email: "o2@x.id" });
    const kept = await h()
      .db.select()
      .from(buyerBusinesses)
      .where(inArray(buyerBusinesses.buyerId, [o2.id, n2.id]));
    expect(kept).toEqual([expect.objectContaining({ buyerId: o2.id, businessName: "Toko O2" })]);
  });
});
