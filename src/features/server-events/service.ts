import { type AdsClients, AdsRefused } from "../../adapters/ads/conversions.js";
import type { Db } from "../../db/client.js";
import type { OrderRow, ShopRow } from "../../db/schema/index.js";
import { enqueue, type OutboxContext, type OutboxPayload } from "../../jobs/outbox.js";
import type { SecretBox } from "../../lib/secret-box.js";
import { storefrontHost } from "../marketing/service.js";
import { ordersRepository } from "../orders/repository.js";
import { hasFeature } from "../plans/service.js";
import { metaPurchase, type ServerEventProvider, tiktokPurchase } from "./payload.js";
import { serverEventsRepository as repo } from "./repository.js";

export const MESSAGES_SERVER_EVENTS = {
  sealed: "Token tidak bisa dibuka. Simpan ulang token di Pemasaran.",
} as const;

/** The pixel id and sealed token of a provider, when the shop has both. */
function configOf(
  shop: ShopRow,
  provider: ServerEventProvider
): { pixelId: string; sealed: string } | null {
  const pixelId =
    provider === "meta" ? shop.marketing.meta_pixel_id : shop.marketing.tiktok_pixel_id;
  const sealed =
    provider === "meta"
      ? shop.marketingSecrets.meta_capi_token
      : shop.marketingSecrets.tiktok_events_token;
  return pixelId && sealed ? { pixelId, sealed } : null;
}

const PROVIDERS: ServerEventProvider[] = ["meta", "tiktok"];

/**
 * After an order is paid (confirmPaid; a COD order when the courier hands over the cash), in
 * its transaction: one `server_event.send` job per provider the shop
 * set up (pixel id + token). Storefront orders only, never in mode uji or the demo shop, and
 * only on plans with `server_events`. Plan checks read the shop's subscription (a job context:
 * a single-shop deployment with no subscription follows the cheapest plan, like staff limits).
 * At most once per order: `orders.server_events_queued_at` is claimed before the jobs are written.
 */
export async function queueServerEvents(tx: Db, order: OrderRow): Promise<void> {
  if ((await repo.channelType(tx, order.channelId)) !== "own_store") return;
  const shop = await ordersRepository.shop(tx, order.shopId);
  if (!shop || shop.isSandbox || shop.isDemo) return;
  const ready = PROVIDERS.filter((p) => configOf(shop, p));
  if (ready.length === 0) return;
  if (!(await hasFeature(tx, shop.id, "server_events", { singleShop: false }))) return;
  if (!(await repo.claimQueued(tx, order.id, new Date()))) return;
  for (const provider of ready) {
    await enqueue(tx, {
      shopId: shop.id,
      topic: "server_event.send",
      payload: { provider, order_id: order.id },
    });
  }
}

/**
 * Delivers one Purchase event. A refusal (bad token, pixel) is recorded for the seller and not
 * retried; any other failure is recorded and thrown, so the outbox retries it.
 */
export function createServerEventSender(deps: {
  db: Db;
  box: SecretBox | null;
  clients: AdsClients;
  hostSuffix?: string;
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  return async (payload: OutboxPayload, ctx: OutboxContext): Promise<void> => {
    const tx = ctx.tx ?? deps.db;
    const provider = payload.provider as ServerEventProvider;
    if (!PROVIDERS.includes(provider) || typeof payload.order_id !== "string") return;
    const order = await repo.order(tx, payload.order_id);
    const shop = order ? await ordersRepository.shop(tx, order.shopId) : null;
    if (!order || !shop || shop.isSandbox) return;
    // The seller may have removed the token or pixel since the order was paid.
    const config = configOf(shop, provider);
    if (!config) return;
    const previous = shop.serverEvents[provider]?.last_sent_at ?? null;
    const fail = (message: string) =>
      repo.recordStatus(tx, shop.id, provider, { last_sent_at: previous, last_error: message });

    let token: string;
    try {
      if (!deps.box) throw new Error("no box");
      token = deps.box.open(config.sealed);
    } catch {
      await fail(MESSAGES_SERVER_EVENTS.sealed);
      return;
    }
    const host = storefrontHost(shop, deps.hostSuffix);
    const facts = {
      order,
      lines: await ordersRepository.linesOf(tx, [order.id]),
      url: host ? `https://${host}/` : null,
    };
    const body =
      provider === "meta"
        ? metaPurchase(facts, { testEventCode: shop.marketing.meta_test_event_code })
        : tiktokPurchase(facts, config.pixelId);
    try {
      await deps.clients[provider].send({ pixelId: config.pixelId, token, body });
    } catch (err) {
      const message = err instanceof Error ? err.message.split(token).join("***") : "Gagal";
      await fail(message.slice(0, 200));
      if (err instanceof AdsRefused) return;
      throw new Error(message);
    }
    await repo.recordStatus(tx, shop.id, provider, {
      last_sent_at: now().toISOString(),
      last_error: null,
    });
  };
}
