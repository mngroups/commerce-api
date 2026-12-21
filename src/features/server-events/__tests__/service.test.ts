import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { markSandbox, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { type AdsClients, AdsRefused } from "../../../adapters/ads/conversions.js";
import type { Db } from "../../../db/client.js";
import { orderLines, orders, outbox, shops } from "../../../db/schema/index.js";
import { drainOutbox } from "../../../jobs/outbox.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import { confirmPaid } from "../../orders/confirm.js";
import { createServerEventSender, MESSAGES_SERVER_EVENTS, queueServerEvents } from "../service.js";

const box = createSecretBox(Buffer.alloc(32, 3).toString("base64"));
const META_TOKEN = `EAAB${"m".repeat(40)}`;
const TIKTOK_TOKEN = "t".repeat(40);
const NOW = new Date("2026-12-21T06:00:00.000Z");

let t: Awaited<ReturnType<typeof createTestDb>>;
let channels: Awaited<ReturnType<typeof seedShop>>;
beforeEach(async () => {
  t = await createTestDb();
  channels = await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

async function configure(
  opts: { meta?: boolean; tiktok?: boolean; metaPixel?: boolean; testCode?: string } = {}
) {
  const { meta = true, tiktok = true, metaPixel = true } = opts;
  await t.db
    .update(shops)
    .set({
      marketing: {
        meta_pixel_id: metaPixel ? "1234567890" : null,
        tiktok_pixel_id: "C1A2B3C4D5E6F7G8H9I0",
        meta_test_event_code: opts.testCode ?? null,
      },
      marketingSecrets: {
        ...(meta ? { meta_capi_token: box.seal(META_TOKEN) } : {}),
        ...(tiktok ? { tiktok_events_token: box.seal(TIKTOK_TOKEN) } : {}),
      },
    })
    .where(eq(shops.id, SHOP_A));
}

/** A pending order with one line on `channel`, then paid through confirmPaid. */
async function paidOrder(channel: "own_store" | "mall" = "own_store") {
  const [order] = await t.db
    .insert(orders)
    .values({
      shopId: SHOP_A,
      channelId: channel === "mall" ? channels.mall.id : channels.ownStore.id,
      buyerSnapshot: { email: "a@x.com", name: "A", phone: "08123456789" },
      number: `N-${Math.random().toString(36).slice(2, 8)}`,
      status: "pending_payment",
      statusTokenHash: crypto.randomUUID().replaceAll("-", "").padEnd(64, "0"),
      subtotal: 0,
      total: 0,
      address: {},
      courier: "flat",
      service: "reguler",
      attribution: { fbp: "fb.1.1.1", fbc: null, ttp: null, ttclid: null, user_agent: "UA" },
    })
    .returning();
  await t.db.transaction((tx) =>
    confirmPaid(tx as unknown as Db, order!.id, { source: "seller", actor: "Sari", now: NOW })
  );
  return order!;
}

const jobs = async () =>
  (await t.db.select().from(outbox).where(eq(outbox.topic, "server_event.send"))).map(
    (r) => r.payload
  );

describe("queueing server events on payment", () => {
  it("queues Meta and TikTok for a paid storefront order on tumbuh", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await configure();
    const order = await paidOrder();
    expect(await jobs()).toEqual([
      { provider: "meta", order_id: order.id },
      { provider: "tiktok", order_id: order.id },
    ]);
  });

  it("queues an order's events once, however often it is asked", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await configure();
    const order = await paidOrder();
    const [paid] = await t.db.select().from(orders).where(eq(orders.id, order.id));
    expect(paid?.serverEventsQueuedAt).toEqual(expect.any(Date));
    await queueServerEvents(t.db, paid!);
    expect(await jobs()).toHaveLength(2);
  });

  it("queues only the providers with both a pixel id and a token", async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await configure({ tiktok: false });
    await paidOrder();
    expect((await jobs()).map((j) => j.provider)).toEqual(["meta"]);
    await t.db.delete(outbox);
    await configure({ metaPixel: false });
    await paidOrder();
    expect((await jobs()).map((j) => j.provider)).toEqual(["tiktok"]);
  });

  it("queues nothing on mulai, for a mall order, in mode uji, or without tokens", async () => {
    await configure();
    await paidOrder();
    expect(await jobs()).toEqual([]);
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await paidOrder("mall");
    expect(await jobs()).toEqual([]);
    await configure({ meta: false, tiktok: false });
    await paidOrder();
    expect(await jobs()).toEqual([]);
    await configure();
    await markSandbox(t.db);
    await paidOrder();
    expect(await jobs()).toEqual([]);
  });
});

function fakeAds(outcome: { meta?: Error | null; tiktok?: Error | null } = {}) {
  const sent: { provider: string; pixelId: string; token: string; body: unknown }[] = [];
  const client = (provider: "meta" | "tiktok") => ({
    async send(p: { pixelId: string; token: string; body: Record<string, unknown> }) {
      sent.push({ provider, ...p });
      const err = outcome[provider];
      if (err) throw err;
    },
  });
  const clients: AdsClients = { meta: client("meta"), tiktok: client("tiktok") };
  return { clients, sent };
}

describe("delivering server events", () => {
  beforeEach(async () => {
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
  });

  const status = async () =>
    (await t.db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]?.serverEvents;
  const sender = (clients: AdsClients, b = box) =>
    createServerEventSender({
      db: t.db,
      box: b,
      clients,
      hostSuffix: ".omza.mngroup.id",
      now: () => NOW,
    });

  it("sends with the opened token and records last_sent_at", async () => {
    await configure({ testCode: "TEST999" });
    const order = await paidOrder();
    await t.db.insert(orderLines).values({
      orderId: order.id,
      shopId: SHOP_A,
      variantId: crypto.randomUUID(),
      productName: "Kaos",
      variantLabel: "M",
      sku: "K-M",
      unitPrice: 50000,
      qty: 2,
      weightGrams: 100,
      lineTotal: 100000,
    });
    const ads = fakeAds();
    const res = await drainOutbox(t.db, { "server_event.send": sender(ads.clients) });
    expect(res.failed).toBe(0);
    expect(ads.sent.map((s) => [s.provider, s.pixelId, s.token])).toEqual([
      ["meta", "1234567890", META_TOKEN],
      ["tiktok", "C1A2B3C4D5E6F7G8H9I0", TIKTOK_TOKEN],
    ]);
    const meta = ads.sent[0]?.body as { test_event_code: string; data: Record<string, unknown>[] };
    expect(meta.test_event_code).toBe("TEST999");
    expect(meta.data[0]?.event_source_url).toBe("https://toko-a.omza.mngroup.id/");
    expect(meta.data[0]?.user_data).toMatchObject({ fbp: "fb.1.1.1", client_user_agent: "UA" });
    expect(meta.data[0]?.custom_data).toMatchObject({ num_items: 2 });
    const tiktok = ads.sent[1]?.body as Record<string, unknown>;
    expect(tiktok).not.toHaveProperty("test_event_code");
    expect(await status()).toEqual({
      meta: { last_sent_at: NOW.toISOString(), last_error: null },
      tiktok: { last_sent_at: NOW.toISOString(), last_error: null },
    });
  });

  it("records a refusal without retrying it", async () => {
    await configure({ tiktok: false });
    await paidOrder();
    const ads = fakeAds({ meta: new AdsRefused("Meta 400: Invalid OAuth access token") });
    expect((await drainOutbox(t.db, { "server_event.send": sender(ads.clients) })).failed).toBe(0);
    const [row] = await t.db.select().from(outbox).where(eq(outbox.topic, "server_event.send"));
    expect(row?.doneAt).not.toBeNull();
    expect(row?.attempts).toBe(0);
    expect(await status()).toEqual({
      meta: { last_sent_at: null, last_error: "Meta 400: Invalid OAuth access token" },
    });
  });

  it("records a server fault and leaves the job to retry, keeping the last success", async () => {
    await configure({ tiktok: false });
    await t.db
      .update(shops)
      .set({
        serverEvents: { meta: { last_sent_at: "2026-12-20T00:00:00.000Z", last_error: null } },
      })
      .where(eq(shops.id, SHOP_A));
    await paidOrder();
    const ads = fakeAds({ meta: new Error(`Meta 500: down ${META_TOKEN}`) });
    expect((await drainOutbox(t.db, { "server_event.send": sender(ads.clients) })).failed).toBe(1);
    const [row] = await t.db.select().from(outbox).where(eq(outbox.topic, "server_event.send"));
    expect(row?.doneAt).toBeNull();
    expect(row?.attempts).toBe(1);
    expect(row?.lastError).toBe("Meta 500: down ***");
    expect(await status()).toEqual({
      meta: { last_sent_at: "2026-12-20T00:00:00.000Z", last_error: "Meta 500: down ***" },
    });
  });

  it("records an error when the token cannot be opened, without retrying", async () => {
    await configure({ tiktok: false });
    await paidOrder();
    const ads = fakeAds();
    const other = createSecretBox(Buffer.alloc(32, 9).toString("base64"));
    const drained = await drainOutbox(t.db, { "server_event.send": sender(ads.clients, other) });
    expect(drained.failed).toBe(0);
    expect(ads.sent).toEqual([]);
    expect((await status())?.meta?.last_error).toBe(MESSAGES_SERVER_EVENTS.sealed);
  });

  it("skips quietly when the token was removed, the shop went to mode uji, or the job is odd", async () => {
    await configure();
    const order = await paidOrder();
    await configure({ meta: false });
    await markSandbox(t.db);
    const ads = fakeAds();
    const send = sender(ads.clients);
    await send({ provider: "tiktok", order_id: order.id }, { shopId: SHOP_A });
    await markSandbox(t.db, SHOP_A, false);
    await send({ provider: "meta", order_id: order.id }, { shopId: SHOP_A });
    await send({ provider: "x", order_id: order.id }, { shopId: SHOP_A });
    await send({ provider: "meta", order_id: crypto.randomUUID() }, { shopId: SHOP_A });
    expect(ads.sent).toEqual([]);
    expect(await status()).toEqual({});
  });
});
