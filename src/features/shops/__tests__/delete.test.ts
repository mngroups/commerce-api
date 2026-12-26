import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { seedOrder, seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { type Harness, setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  buyerBusinesses,
  buyers,
  carts,
  ledgerEntries,
  orders,
  orgWideMembers,
  outbox,
  platformInvoices,
  shipments,
  shopAccess,
  shops,
  stockReservations,
} from "../../../db/schema/index.js";
import { MESSAGE_BUSY } from "../../../db/with-shop.js";
import { MESSAGES_AUTH } from "../../../integrations/auth-errors.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";
import { revokeShop } from "../../shop-access/grants.js";
import { MESSAGES_SHOP_DELETE, SHOP_DELETE_ORDER, SHOP_MUST_BE_EMPTY } from "../delete.js";
import { MESSAGES_SHOPS } from "../service.js";

const auth = {
  listMembers: vi.fn<AuthService["listMembers"]>(),
  removeMember: vi.fn<AuthService["removeMember"]>(),
};
const authService = auth as unknown as AuthService;
const ORG = "00000000-0000-4000-8000-0000000000a0";
const OPERATOR = "00000000-0000-4000-8000-0000000000aa";
const SHOP_C = "00000000-0000-4000-8000-00000000000c";
const OTHER_ORG = "00000000-0000-4000-8000-0000000000c0";

const person = (user_id: string, name = "Budi") => ({
  user_id,
  name,
  email: `${user_id}@x.com`,
  roles: [],
  active: true,
  can_reset_password: true,
});
const COPY = {
  hasTransactions: "Toko ini sudah punya transaksi, jadi tidak bisa dihapus. Nonaktifkan saja.",
  isDemo: "Toko etalase tidak bisa dihapus",
  confirmMismatch: "Ketik slug toko dengan benar untuk menghapus",
  accessChanged: "Akses toko ini baru saja berubah. Coba hapus lagi.",
  self: "Anda tidak bisa dikeluarkan dari toko: minta operator lain menghapusnya. Toko belum dihapus.",
};

async function remove(
  h: Harness,
  opts: { slug?: string; id?: string; permissions?: string[] } = {}
) {
  return h.app.inject({
    method: "DELETE",
    url: `/v1/platform/shops/${opts.id ?? SHOP_A}`,
    payload: { confirm_slug: opts.slug ?? "toko-a" },
    headers: await h.as(opts.permissions ?? ["platform.shop:manage"], { sub: OPERATOR }),
  });
}

/** Shops A and B share an org; C belongs to another one. */
async function seedShops(h: Harness) {
  for (const [id, slug, orgId] of [
    [SHOP_A, "toko-a", ORG],
    [SHOP_B, "toko-b", ORG],
    [SHOP_C, "toko-c", OTHER_ORG],
  ] as const) {
    await seedShop(h.db, id, slug);
    await h.db.update(shops).set({ orgId }).where(eq(shops.id, id));
  }
}

const shopExists = async (h: Harness, id = SHOP_A) =>
  (await h.db.select().from(shops).where(eq(shops.id, id))).length === 1;
const invoiceFor = (h: Harness, shopId = SHOP_A) =>
  h.db
    .insert(platformInvoices)
    .values({ shopId, period: "2026-11", number: "OMZ/2611/0001", total: 1 });
const grant = (h: Harness, userId: string, ...shopIds: string[]) =>
  h.db.insert(shopAccess).values(shopIds.map((shopId) => ({ orgId: ORG, userId, shopId })));
const held = async (h: Harness, userId: string) =>
  (await h.db.select().from(shopAccess).where(eq(shopAccess.userId, userId)))
    .map((a) => a.shopId)
    .sort();

/** One row for the shop in every table a delete clears. The cart and buyer are shared. */
async function fillShop(h: Harness, shopId: string, cartId: string) {
  const { db } = h;
  const { product, variant } = await seedProduct(db, shopId, { onHand: 5 });
  const [channel] = (
    (await db.execute(
      sql`select id from sales_channels where shop_id = ${shopId} limit 1`
    )) as unknown as { rows: { id: string }[] }
  ).rows;
  const channelId = channel!.id;
  const list = randomUUID();
  const category = randomUUID();
  await seedSubscription(db, shopId);
  await grant(h, `staff-of-${shopId}`, shopId);
  for (const statement of [
    sql`insert into categories (id, shop_id, slug, name) values (${category}, ${shopId}, 'baju', 'Baju')`,
    sql`update products set category_id = ${category} where id = ${product.id}`,
    sql`insert into product_media (shop_id, product_id, s3_key) values (${shopId}, ${product.id}, ${`k/${shopId}`})`,
    sql`insert into variant_units (shop_id, variant_id, unit, factor) values (${shopId}, ${variant.id}, 'dus', 40)`,
    sql`insert into price_lists (id, shop_id, code, audience) values (${list}, ${shopId}, 'grosir', 'all')`,
    sql`insert into variant_prices (shop_id, variant_id, price_list_id, unit, price) values (${shopId}, ${variant.id}, ${list}, 'pcs', 1)`,
    sql`insert into stock_movements (shop_id, variant_id, type, qty, actor) values (${shopId}, ${variant.id}, 'adjust', 5, 'test')`,
    sql`insert into cart_items (cart_id, shop_id, variant_id, qty, seen_unit_price) values (${cartId}, ${shopId}, ${variant.id}, 1, 1)`,
    sql`insert into shipping_quotes (shop_id, cart_id, fingerprint, courier_code, courier_name, service_code, service_name, cost, etd_days, expires_at)
        values (${shopId}, ${cartId}, 'f', 'jne', 'JNE', 'reg', 'REG', 1, '2', now())`,
    sql`insert into channel_connections (shop_id, channel_id, external_shop_id, credentials_enc) values (${shopId}, ${channelId}, 'x', 'v1:x')`,
    sql`insert into channel_listings (shop_id, channel_id, variant_id, external_item_id) values (${shopId}, ${channelId}, ${variant.id}, 'x')`,
    sql`insert into vouchers (shop_id, code, kind, value, starts_at, ends_at) values (${shopId}, 'HEMAT', 'fixed', 1, now(), now())`,
    sql`insert into shop_payment_accounts (shop_id, provider, credentials_enc) values (${shopId}, 'xendit', 'v1:x')`,
    sql`insert into shop_shipping_accounts (shop_id, credentials_enc, webhook_secret_enc, mode, couriers, pickup) values (${shopId}, 'v1:x', 'v1:x', 'live', '{jne}', '{}')`,
    sql`insert into shop_api_keys (shop_id, name, key_prefix, key_hash, scopes, created_by) values (${shopId}, 'POS', 'omza', ${shopId}, '{orders:create}', 'test')`,
    sql`insert into shop_consents (shop_id, kind, version, text_sha256, accepted_by_user_id, accepted_by_name) values (${shopId}, 'auto_refund', '1', 'x', 'u', 'Ani')`,
    sql`insert into shop_protection_events (shop_id, action, actor) values (${shopId}, 'trial', 'system')`,
    sql`insert into shop_status_events (shop_id, status, reason) values (${shopId}, 'active', null)`,
    sql`insert into shop_themes (shop_id, theme_id, granted_by) values (${shopId}, 'tema', 'test')`,
    sql`insert into storefront_configs (shop_id, draft, updated_by) values (${shopId}, '{}', 'test')`,
    sql`insert into analytics_events (shop_id, type, visitor_id, session_id, path, source, device) values (${shopId}, 'page_view', ${shopId}, ${shopId}, '/', 'direct', 'mobile')`,
    sql`insert into ai_crawl_daily (shop_id, day, operator, page_kind) values (${shopId}, '2026-12-01', 'openai', 'home')`,
    sql`insert into meta_ad_connections (shop_id, status, token_sealed, connected_by) values (${shopId}, 'active', 'v1:x', 'test')`,
    sql`insert into ad_spend_daily (shop_id, ad_account_id, date, ad_id, campaign_id, spend, currency) values (${shopId}, '1', '2026-12-01', '1', '1', 1, 'IDR')`,
    sql`insert into outbox (shop_id, topic, payload) values (${shopId}, 'product.changed', '{}')`,
  ]) {
    await db.execute(statement);
  }
}

/** Every row of every table as text, except those of `shopId`. */
async function snapshot(h: Harness, shopId: string): Promise<Record<string, string[]>> {
  const rowsOf = async (q: ReturnType<typeof sql>) =>
    ((await h.db.execute(q)) as unknown as { rows: { v: string }[] }).rows.map((r) => r.v);
  const tables = await rowsOf(
    sql`select table_name as v from information_schema.tables
         where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`
  );
  const out: Record<string, string[]> = {};
  for (const table of tables) {
    out[table] = await rowsOf(
      sql`select t::text as v from ${sql.identifier(table)} t
           where coalesce(to_jsonb(t)->>'shop_id', to_jsonb(t)->>'operator_shop_id',
             ${table === "shops" ? sql`to_jsonb(t)->>'id'` : sql`null`}) is distinct from ${shopId}
           order by 1`
    );
  }
  return out;
}

const countOf = async (h: Harness, table: string, shopId: string) => {
  const key = table === "shipments" ? "operator_shop_id" : "shop_id";
  const res = (await h.db.execute(
    sql`select count(*)::int as n from ${sql.identifier(table)} where ${sql.identifier(key)} = ${shopId}`
  )) as unknown as { rows: { n: number }[] };
  return res.rows[0]!.n;
};

beforeEach(() => {
  for (const fn of Object.values(auth)) fn.mockReset();
  auth.listMembers.mockResolvedValue([]);
  auth.removeMember.mockResolvedValue(undefined);
});

describe("DELETE /v1/platform/shops/:id", () => {
  const h = setupApp({}, { authService });
  beforeEach(() => seedShops(h()));

  it("deletes the shop's rows everywhere and leaves every other row as it was", async () => {
    const [buyer] = await h().db.insert(buyers).values({ email: "a@x.id" }).returning();
    const [cart] = await h()
      .db.insert(carts)
      .values({ tokenHash: "c".repeat(64), buyerId: buyer!.id })
      .returning();
    for (const id of [SHOP_A, SHOP_B, SHOP_C]) await fillShop(h(), id, cart!.id);
    await seedOrder(h().db, SHOP_B);
    await invoiceFor(h(), SHOP_B);
    await h().db.update(shops).set({ domain: "toko-a.com" }).where(eq(shops.id, SHOP_A));
    for (const table of SHOP_DELETE_ORDER) {
      expect(await countOf(h(), table, SHOP_A), table).toBeGreaterThan(0);
    }
    const others = await snapshot(h(), SHOP_A);

    const res = await remove(h());

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      message: "Toko dihapus",
      data: { deleted: true, removed_members: 0, domain: "toko-a.com" },
    });
    expect(await shopExists(h())).toBe(false);
    for (const table of [...SHOP_DELETE_ORDER, ...SHOP_MUST_BE_EMPTY]) {
      expect(await countOf(h(), table, SHOP_A), table).toBe(0);
    }
    expect(await snapshot(h(), SHOP_A)).toEqual(others);
  });

  it("keeps a business buyer linked to the shop, without the link", async () => {
    const [mine, other] = await h()
      .db.insert(buyers)
      .values([{ email: "a@x.id" }, { email: "b@x.id" }])
      .returning();
    await h()
      .db.insert(buyerBusinesses)
      .values([
        { buyerId: mine!.id, businessName: "Warung A", linkedShopId: SHOP_A },
        { buyerId: other!.id, businessName: "Warung B", linkedShopId: SHOP_B },
      ]);
    expect((await remove(h())).statusCode).toBe(200);
    const rows = await h().db.select().from(buyerBusinesses).orderBy(buyerBusinesses.businessName);
    expect(rows).toMatchObject([
      { businessName: "Warung A", linkedShopId: null },
      { businessName: "Warung B", linkedShopId: SHOP_B },
    ]);
  });

  it("refuses a shop with only a cancelled order", async () => {
    const order = await seedOrder(h().db, SHOP_A);
    await h().db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, order.id));
    await seedProduct(h().db, SHOP_A);
    await grant(h(), "o1", SHOP_A);
    const res = await remove(h());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(COPY.hasTransactions);
    expect(await shopExists(h())).toBe(true);
    expect(await countOf(h(), "products", SHOP_A)).toBe(1);
    expect(await held(h(), "o1")).toEqual([SHOP_A]);
    expect(auth.listMembers).not.toHaveBeenCalled();
  });

  it("refuses a shop with only a platform invoice", async () => {
    await invoiceFor(h());
    const res = await remove(h());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(COPY.hasTransactions);
    expect(await shopExists(h())).toBe(true);
  });

  it.each([
    [
      "a ledger entry",
      () => h().db.insert(ledgerEntries).values({ shopId: SHOP_A, type: "payout", amount: 1 }),
    ],
    [
      "a shipment it operates",
      () =>
        h().db.insert(shipments).values({
          operatorShopId: SHOP_A,
          providerKind: "pickup",
          provider: "seller",
          service: "pickup",
        }),
    ],
    [
      "a stock reservation",
      async () => {
        const { variant } = await seedProduct(h().db, SHOP_A);
        await h().db.insert(stockReservations).values({
          shopId: SHOP_A,
          variantId: variant.id,
          orderId: randomUUID(),
          qty: 1,
          expiresAt: new Date(),
        });
      },
    ],
  ])("refuses a shop with %s but no order, removing nobody", async (_name, seed) => {
    await seed();
    await grant(h(), "o1", SHOP_A);
    auth.listMembers.mockResolvedValue([person("o1")]);
    const res = await remove(h());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(COPY.hasTransactions);
    expect(await shopExists(h())).toBe(true);
    expect(auth.removeMember).not.toHaveBeenCalled();
  });

  it.each([
    ["an order", async () => void (await seedOrder(h().db, SHOP_A)), "orders"],
    ["an invoice", async () => void (await invoiceFor(h())), "platform_invoices"],
  ])("keeps the shop and %s made while auth was asked", async (_name, make, table) => {
    await seedProduct(h().db, SHOP_A);
    await grant(h(), "o1", SHOP_A);
    auth.listMembers.mockResolvedValue([person("o1")]);
    auth.removeMember.mockImplementation(() => make());
    const res = await remove(h());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(COPY.hasTransactions);
    expect(await shopExists(h())).toBe(true);
    expect(await countOf(h(), table, SHOP_A)).toBe(1);
    expect(await countOf(h(), "products", SHOP_A)).toBe(1);
  });

  it("is 404 when the shop went away while auth was asked", async () => {
    await grant(h(), "o1", SHOP_A);
    auth.listMembers.mockResolvedValue([person("o1")]);
    auth.removeMember.mockImplementation(async () => {
      await h().db.execute(sql`delete from sales_channels where shop_id = ${SHOP_A}`);
      await h().db.delete(shops).where(eq(shops.id, SHOP_A));
    });
    expect((await remove(h())).statusCode).toBe(404);
  });

  it.each([
    ["a lock it waited too long for", "55P03", 503, MESSAGE_BUSY],
    ["any other database error", "XX000", 500, undefined],
  ])("undoes everything after %s", async (_name, code, status, message) => {
    await seedProduct(h().db, SHOP_A);
    // The shop's own row goes last, so by then every other row was deleted.
    await h().db.execute(
      sql.raw(`create function fail() returns trigger language plpgsql as
        $$ begin raise exception 'no' using errcode = '${code}'; end $$`)
    );
    await h().db.execute(
      sql`create trigger fail before delete on shops for each row execute function fail()`
    );
    const before = await snapshot(h(), randomUUID());
    const res = await remove(h());
    expect(res.statusCode).toBe(status);
    if (message) expect(res.json().message).toBe(message);
    expect(await snapshot(h(), randomUUID())).toEqual(before);
  });

  it("refuses the showcase shop", async () => {
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    const res = await remove(h());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(COPY.isDemo);
    expect(await shopExists(h())).toBe(true);
  });

  it("refuses a slug typed wrong", async () => {
    const res = await remove(h(), { slug: "toko-b" });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(COPY.confirmMismatch);
    expect(await shopExists(h())).toBe(true);
  });

  it("removes the restricted owner from the org", async () => {
    await grant(h(), "o1", SHOP_A);
    auth.listMembers.mockResolvedValue([person("o1")]);
    const res = await remove(h());
    expect(res.statusCode).toBe(200);
    expect(res.json().data.removed_members).toBe(1);
    expect(auth.removeMember.mock.calls).toEqual([[ORG, OPERATOR, "o1"]]);
    expect(await held(h(), "o1")).toEqual([]);
  });

  it("leaves org-wide and multi-shop members alone", async () => {
    await grant(h(), "multi", SHOP_A, SHOP_B);
    await grant(h(), "wide", SHOP_A);
    await grant(h(), "b-only", SHOP_B);
    await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "wide" });
    auth.listMembers.mockResolvedValue(["multi", "wide", "b-only"].map((id) => person(id)));
    const res = await remove(h());
    expect(res.statusCode).toBe(200);
    expect(res.json().data.removed_members).toBe(0);
    expect(auth.removeMember).not.toHaveBeenCalled();
    expect(await held(h(), "multi")).toEqual([SHOP_B]);
    expect(await held(h(), "wide")).toEqual([]);
    expect(await held(h(), "b-only")).toEqual([SHOP_B]);
    expect(
      await h().db.select().from(orgWideMembers).where(eq(orgWideMembers.userId, "wide"))
    ).toHaveLength(1);
  });

  it("retries after a half-finished delete", async () => {
    await grant(h(), "o1", SHOP_A);
    auth.listMembers.mockResolvedValue([person("someone-else")]);
    const res = await remove(h());
    expect(res.statusCode).toBe(200);
    expect(res.json().data.removed_members).toBe(0);
    expect(auth.removeMember).not.toHaveBeenCalled();
    expect(await held(h(), "o1")).toEqual([]);
  });

  describe("when access changes while auth is asked", () => {
    /** o1 holds only A. `change` runs while auth removes them; auth forgets who it removed. */
    async function during(change: () => Promise<unknown>, ...others: string[]) {
      let members = ["o1", ...others].map((id) => person(id));
      let changed = false;
      await grant(h(), "o1", SHOP_A);
      auth.listMembers.mockImplementation(async () => members);
      auth.removeMember.mockImplementation(async (_org, _actor, userId) => {
        members = members.filter((m) => m.user_id !== userId);
        if (!changed) {
          changed = true;
          await change();
        }
      });
    }
    const removedIds = () => auth.removeMember.mock.calls.map((c) => c[2]);

    async function refusedThenRetried(who: string) {
      const first = await remove(h());
      expect(first.statusCode).toBe(409);
      expect(first.json().message).toBe(COPY.accessChanged);
      expect(await shopExists(h())).toBe(true);
      expect(await countOf(h(), "sales_channels", SHOP_A)).toBe(2);
      expect(await held(h(), who)).toEqual([SHOP_A]);
      expect(removedIds()).toEqual(["o1"]);

      const retry = await remove(h());
      expect(retry.statusCode).toBe(200);
      expect(retry.json().data.removed_members).toBe(1);
      expect(removedIds()).toEqual(["o1", who]);
      expect(await shopExists(h())).toBe(false);
      expect(await held(h(), who)).toEqual([]);
    }

    it("a new grant of the shop refuses; the retry removes that person too", async () => {
      await during(() => grant(h(), "new", SHOP_A), "new");
      await refusedThenRetried("new");
    });

    it("a member who lost their other shop refuses; the retry removes them", async () => {
      await grant(h(), "both", SHOP_A, SHOP_B);
      await during(() => revokeShop(h().db, { shopId: SHOP_B, userId: "both" }), "both");
      await refusedThenRetried("both");
    });

    it("a member who stopped being org-wide refuses; the retry removes them", async () => {
      await grant(h(), "wide", SHOP_A);
      await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "wide" });
      await during(
        async () => h().db.delete(orgWideMembers).where(eq(orgWideMembers.userId, "wide")),
        "wide"
      );
      await refusedThenRetried("wide");
    });

    it("deleting a sibling shop meanwhile strands nobody who held both", async () => {
      await grant(h(), "both", SHOP_A, SHOP_B);
      await during(async () => {
        expect((await remove(h(), { id: SHOP_B, slug: "toko-b" })).statusCode).toBe(200);
      }, "both");
      await refusedThenRetried("both");
    });

    it("a member who gained another shop is left alone", async () => {
      await grant(h(), "o2", SHOP_A);
      await during(() => grant(h(), "o2", SHOP_B), "o2");
      const res = await remove(h());
      expect(res.statusCode).toBe(200);
      expect(res.json().data.removed_members).toBe(1);
      expect(removedIds()).toEqual(["o1"]);
      expect(await held(h(), "o2")).toEqual([SHOP_B]);
    });
  });

  it("refuses when the operator would be removed, before anyone is", async () => {
    await grant(h(), "o1", SHOP_A);
    await grant(h(), OPERATOR, SHOP_A);
    auth.listMembers.mockResolvedValue([person("o1"), person(OPERATOR)]);
    const res = await remove(h());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(COPY.self);
    expect(auth.removeMember).not.toHaveBeenCalled();
    expect(await shopExists(h())).toBe(true);
    expect(await held(h(), "o1")).toEqual([SHOP_A]);
  });

  it("names the person auth refuses to remove and keeps the shop", async () => {
    await grant(h(), "o1", SHOP_A);
    auth.listMembers.mockResolvedValue([person("o1", "Budi")]);
    auth.removeMember.mockRejectedValue(
      new AuthServiceError("refused", { status: 403, publicMessage: "Tidak diizinkan" })
    );
    const res = await remove(h());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(
      "Budi tidak bisa dikeluarkan dari toko: Tidak diizinkan. Toko belum dihapus."
    );
    expect(await shopExists(h())).toBe(true);
    expect(await held(h(), "o1")).toEqual([SHOP_A]);
  });

  it("falls back to the email and the general reason", async () => {
    await grant(h(), "o1", SHOP_A);
    auth.listMembers.mockResolvedValue([person("o1", "")]);
    auth.removeMember.mockRejectedValue(new AuthServiceError("refused", { status: 409 }));
    const res = await remove(h());
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(
      MESSAGES_SHOP_DELETE.memberRefused("o1@x.com", MESSAGES_AUTH.refused)
    );
  });

  it.each(["listMembers", "removeMember"] as const)(
    "answers 503 when auth is down at %s, keeping the shop",
    async (method) => {
      await grant(h(), "o1", SHOP_A);
      auth.listMembers.mockResolvedValue([person("o1")]);
      auth[method].mockRejectedValue(new AuthServiceError("auth service unreachable"));
      const res = await remove(h());
      expect(res.statusCode).toBe(503);
      expect(res.json().message).toBe(MESSAGES_AUTH.unavailable);
      expect(await shopExists(h())).toBe(true);
      expect(await held(h(), "o1")).toEqual([SHOP_A]);
    }
  );

  it("needs platform.shop:manage", async () => {
    const res = await remove(h(), { permissions: ["shop.settings:manage"] });
    expect(res.statusCode).toBe(403);
    expect(await shopExists(h())).toBe(true);
  });

  it("is 404 for an unknown shop", async () => {
    const res = await remove(h(), { id: "00000000-0000-4000-8000-0000000000ff" });
    expect(res.statusCode).toBe(404);
  });

  it("queues no staff limit when auth does not enforce them", async () => {
    expect((await remove(h())).statusCode).toBe(200);
    expect(await h().db.select().from(outbox)).toHaveLength(0);
  });
});

describe("with staff limits on", () => {
  const h = setupApp({ AUTH_STAFF_LIMITS: "on" }, { authService });
  beforeEach(() => seedShops(h()));
  const queued = () => h().db.select().from(outbox);

  it("queues the org's new limit through a shop that remains", async () => {
    expect((await remove(h())).statusCode).toBe(200);
    expect(await queued()).toMatchObject([
      { shopId: SHOP_B, topic: "staff_limit.changed", payload: { org_id: ORG } },
    ]);
  });

  it("queues nothing with the org's last shop", async () => {
    expect((await remove(h(), { id: SHOP_C, slug: "toko-c" })).statusCode).toBe(200);
    expect(await queued()).toHaveLength(0);
  });
});

describe("the storefront's cached pages", () => {
  const state = { status: 200, calls: [] as { url: string; auth: unknown; body: unknown }[] };
  const fakeFetch = (async (url: string | URL, init: RequestInit = {}) => {
    state.calls.push({
      url: String(url),
      auth: (init.headers as Record<string, string>).authorization,
      body: JSON.parse(String(init.body)),
    });
    return new Response("{}", { status: state.status });
  }) as typeof fetch;
  const h = setupApp(
    {
      STOREFRONT_REVALIDATE_URL: "https://store.test/api/revalidate",
      STOREFRONT_REVALIDATE_SECRET: "s".repeat(32),
    },
    { authService, fetch: fakeFetch }
  );
  beforeEach(async () => {
    Object.assign(state, { status: 200, calls: [] });
    await seedShops(h());
  });
  const body = { shop_id: SHOP_A, tags: ["config"] };

  it("are refreshed once the shop is gone", async () => {
    expect((await remove(h())).statusCode).toBe(200);
    expect(state.calls).toEqual([
      { url: "https://store.test/api/revalidate", auth: `Bearer ${"s".repeat(32)}`, body },
    ]);
  });

  it("are refreshed at the shop's own url", async () => {
    await h()
      .db.update(shops)
      .set({
        storefrontRevalidateUrl: "https://own.test/hook",
        storefrontRevalidateSecret: "rahasia",
      })
      .where(eq(shops.id, SHOP_A));
    expect((await remove(h())).statusCode).toBe(200);
    expect(state.calls).toEqual([{ url: "https://own.test/hook", auth: "Bearer rahasia", body }]);
  });

  it("do not fail the delete when the storefront refuses", async () => {
    state.status = 500;
    expect((await remove(h())).statusCode).toBe(200);
    expect(state.calls).toHaveLength(1);
    expect(await shopExists(h())).toBe(false);
  });

  it("are left alone when the delete is refused", async () => {
    await seedOrder(h().db, SHOP_A);
    expect((await remove(h())).statusCode).toBe(409);
    expect(state.calls).toEqual([]);
  });
});

describe("in single-shop mode", () => {
  const h = setupApp({ SINGLE_SHOP_ID: SHOP_A }, { authService });
  beforeEach(() => seedShops(h()));

  it("refuses with 403", async () => {
    const res = await remove(h());
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(MESSAGES_SHOPS.singleShop);
    expect(await shopExists(h())).toBe(true);
  });
});
