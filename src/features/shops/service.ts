import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { SalesChannelRow, ShopRow } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { type RevalidateNow, revalidateAfterCommit } from "../../jobs/revalidate.js";
import { isPublicHttpsUrl } from "../../lib/public-url.js";
import { assertCanUseDomain, startSubscription } from "../plans/service.js";
import { inTrial } from "../protection/trial.js";
import type { ShopsRepository } from "./repository.js";
import type { Channel, CreateShopBody, SettingsPatch, ShopSettings } from "./schema.js";

export const MESSAGES_SHOPS = {
  revalidateUrl: "URL revalidasi harus https dan bukan alamat internal",
  duplicate: "Toko sudah terdaftar",
  notFound: "Toko tidak ditemukan",
  singleShop: "Tidak tersedia pada mode satu toko",
} as const;

export const toSettings = (row: ShopRow): ShopSettings => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  domain: row.domain,
  status: row.status,
  order_expiry_hours: row.orderExpiryHours,
  bank_transfer: row.bankTransfer ?? null,
  flat_shipping_cost: row.flatShippingCost,
  storefront_revalidate_url: row.storefrontRevalidateUrl,
  has_revalidate_secret: Boolean(row.storefrontRevalidateSecret),
  timezone: row.timezone,
  billing_email: row.billingEmail,
  is_sandbox: row.isSandbox,
  in_trial: inTrial(row),
  orders_frozen:
    row.ordersFrozenAt && row.ordersFrozenReason
      ? { at: row.ordersFrozenAt.toISOString(), reason: row.ordersFrozenReason }
      : null,
  created_at: row.createdAt.toISOString(),
});

const toChannel = (row: SalesChannelRow): Channel => ({
  id: row.id,
  type: row.type,
  name: row.name,
  status: row.status,
  stock_buffer: row.stockBuffer,
});

export function createShopsService(
  db: Db,
  repo: ShopsRepository,
  opts: {
    singleShopId?: string;
    allowPrivateRevalidate?: boolean;
    syncStaff?: boolean;
    revalidateNow?: RevalidateNow;
    log?: { warn(obj: object, msg: string): void };
  }
) {
  async function ownShop(caller: ShopCaller): Promise<ShopRow> {
    // system: `shops` is the tenant table itself; filtered by the caller's own id.
    const row = await withSystem(db, (tx) => repo.findShop(tx, caller.shopId));
    if (!row) throw new AppError(404, MESSAGES_SHOPS.notFound);
    return row;
  }

  return {
    async create(body: CreateShopBody, actor: string): Promise<ShopSettings> {
      if (opts.singleShopId) throw new AppError(403, MESSAGES_SHOPS.singleShop);
      // system: platform operator creates a tenant and its default channels.
      const row = await withSystem(db, async (tx) => {
        if (await repo.findClash(tx, body.id, body.slug)) {
          throw new AppError(409, MESSAGES_SHOPS.duplicate);
        }
        const shop = await repo.insertShop(tx, {
          id: body.id,
          orgId: body.id,
          slug: body.slug,
          name: body.name,
          domain: body.domain,
          timezone: body.timezone,
          billingEmail: body.billing_email,
        });
        await repo.insertDefaultChannels(tx, shop.id);
        await startSubscription(tx, {
          shopId: shop.id,
          planCode: body.plan_code,
          status: "trial",
          override: null,
          actor,
          now: new Date(),
          syncStaff: Boolean(opts.syncStaff),
        });
        return shop;
      });
      return toSettings(row);
    },

    async list(q: { page: number; page_size: number }) {
      // system: platform operators list every tenant.
      const { rows, total } = await withSystem(db, (tx) =>
        repo.list(tx, { offset: (q.page - 1) * q.page_size, limit: q.page_size })
      );
      return { items: rows.map(toSettings), total };
    },

    async getPlatform(id: string): Promise<ShopSettings> {
      // system: an operator reads any shop; the query names it.
      const row = await withSystem(db, (tx) => repo.findShop(tx, id));
      if (!row) throw new AppError(404, MESSAGES_SHOPS.notFound);
      return toSettings(row);
    },

    /**
     * Mode uji on or off. Only the flag changes: a payment or shipping account whose key no
     * longer fits simply stops serving checkout until the seller connects one that does.
     */
    async setSandbox(id: string, sandbox: boolean): Promise<ShopSettings> {
      // system: an operator changes any shop; the query names it.
      const row = await withSystem(db, async (tx) => {
        if (!(await repo.findShop(tx, id))) throw new AppError(404, MESSAGES_SHOPS.notFound);
        const updated = await repo.updateShop(tx, id, { isSandbox: sandbox });
        // The storefront caches the shop view; its banner and payment methods follow the flag.
        await enqueue(tx, {
          shopId: id,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
        return updated;
      });
      await revalidateAfterCommit(id, opts);
      return toSettings(row);
    },

    async getSettings(caller: ShopCaller): Promise<ShopSettings> {
      return toSettings(await ownShop(caller));
    },

    async updateSettings(caller: ShopCaller, patch: SettingsPatch): Promise<ShopSettings> {
      const url = patch.storefront_revalidate_url;
      if (url && !opts.allowPrivateRevalidate && !isPublicHttpsUrl(url)) {
        throw new AppError(422, MESSAGES_SHOPS.revalidateUrl);
      }
      const current = await ownShop(caller);
      if (patch.domain && patch.domain !== current.domain) {
        await withShop(db, caller.shopId, (tx) =>
          assertCanUseDomain(tx, caller.shopId, { singleShop: Boolean(opts.singleShopId) })
        );
      }
      // system: `shops` is the tenant table itself; filtered by the caller's own id.
      const row = await withSystem(db, (tx) =>
        repo.updateShop(tx, caller.shopId, {
          name: patch.name,
          billingEmail: patch.billing_email,
          timezone: patch.timezone,
          domain: patch.domain,
          bankTransfer: patch.bank_transfer,
          orderExpiryHours: patch.order_expiry_hours,
          flatShippingCost: patch.flat_shipping_cost,
          storefrontRevalidateUrl: patch.storefront_revalidate_url,
          storefrontRevalidateSecret: patch.storefront_revalidate_secret,
        })
      );
      return toSettings(row);
    },

    async channels(caller: ShopCaller): Promise<{ items: Channel[] }> {
      const rows = await withShop(db, caller.shopId, (tx) => repo.listChannels(tx));
      return { items: rows.map(toChannel) };
    },
  };
}

export type ShopsService = ReturnType<typeof createShopsService>;
