import { AppError } from "@mono/server-kit";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { buyerBusinesses, type ShopRow, shops } from "../../db/schema/index.js";
import { MESSAGE_BUSY, withSystem } from "../../db/with-shop.js";
import { askAuth, MESSAGES_AUTH } from "../../integrations/auth-errors.js";
import type { AuthService } from "../../integrations/auth-service.js";
import { queueStaffLimit } from "../plans/service.js";
import { forgetMember, memberAccessIn } from "../shop-access/grants.js";
import { orgShops } from "../shop-access/repository.js";
import type { ShopsRepository } from "./repository.js";
import type { DeletedShop } from "./schema.js";

export const MESSAGES_SHOP_DELETE = {
  hasTransactions: "Toko ini sudah punya transaksi, jadi tidak bisa dihapus. Nonaktifkan saja.",
  isDemo: "Toko etalase tidak bisa dihapus",
  confirmMismatch: "Ketik slug toko dengan benar untuk menghapus",
  memberRefused: (name: string, why: string) =>
    `${name} tidak bisa dikeluarkan dari toko: ${why}. Toko belum dihapus.`,
} as const;

/**
 * Tables whose rows go with the shop (by `shop_id`), children before the rows they point at.
 * A new table with a `shop_id` belongs here or in `SHOP_MUST_BE_EMPTY`; a test insists.
 */
export const SHOP_DELETE_ORDER: readonly string[] = [
  // Carts are the buyer's and may hold other shops' items: only this shop's lines go.
  "cart_items",
  "shipping_quotes",
  "channel_listings",
  "channel_connections",
  "variant_prices",
  "variant_units",
  "price_lists",
  "stock_movements",
  "product_media",
  "variants",
  "products",
  "categories",
  "vouchers",
  "sales_channels",
  "shop_payment_accounts",
  "shop_shipping_accounts",
  "shop_api_keys",
  "shop_consents",
  "shop_protection_events",
  "shop_status_events",
  "shop_subscriptions",
  "shop_themes",
  "storefront_configs",
  "analytics_events",
  "ai_crawl_daily",
  "ad_spend_daily",
  "meta_ad_connections",
  "shop_access",
  "outbox",
];

/**
 * Transactions and what only exists because of one. Never deleted: one row for the shop, even
 * without its order or invoice, and the shop stays.
 */
export const SHOP_MUST_BE_EMPTY: readonly string[] = [
  "orders",
  "order_lines",
  "order_status_history",
  "order_refunds",
  "stock_reservations",
  "voucher_redemptions",
  // Written by the first paid order.
  "shop_customers",
  "ledger_entries",
  "shipments",
  "shipment_orders",
  "platform_invoices",
  "platform_invoice_lines",
  "addon_purchases",
];

/** A shipment names the shop that sends it; every other table has a `shop_id`. */
const shopColumn = (table: string) => (table === "shipments" ? "operator_shop_id" : "shop_id");

const rowsOf = (table: string, shopId: string) =>
  sql`from ${sql.identifier(table)} where ${sql.identifier(shopColumn(table))} = ${shopId}`;

async function hasLeftovers(tx: Db, shopId: string): Promise<boolean> {
  const any = SHOP_MUST_BE_EMPTY.map((table) => sql`exists (select 1 ${rowsOf(table, shopId)})`);
  const rows = await tx
    .select({ id: shops.id })
    .from(shops)
    .where(sql`${shops.id} = ${shopId} and (${sql.join(any, sql` or `)})`);
  return rows.length > 0;
}

/** Waiting for a lock took longer than `lock_timeout`. */
const isLockTimeout = (err: unknown) =>
  [err, (err as { cause?: unknown })?.cause].some(
    (e) => (e as { code?: unknown } | undefined)?.code === "55P03"
  );

export type ShopDeleteDeps = {
  db: Db;
  repo: ShopsRepository;
  auth?: AuthService;
  /** Per-shop staff limits are on (`AUTH_STAFF_LIMITS`). */
  limitStaff: boolean;
  /** The shop, or 404. */
  shop: (id: string) => Promise<ShopRow>;
  /** What that 404 says. */
  notFound: string;
};

export function createShopDeleteService(deps: ShopDeleteDeps) {
  const { db, repo } = deps;

  async function assertDeletable(tx: Db, shop: ShopRow): Promise<void> {
    if (shop.isDemo) throw new AppError(409, MESSAGES_SHOP_DELETE.isDemo);
    if ((await repo.hasTransactions(tx, shop.id)) || (await hasLeftovers(tx, shop.id))) {
      throw new AppError(409, MESSAGES_SHOP_DELETE.hasTransactions);
    }
  }

  /**
   * People who hold only this shop leave the org, as with "Cabut". Someone auth no longer knows
   * was removed by an earlier try that stopped halfway. Returns how many auth removed now.
   */
  async function removeMembers(shop: ShopRow, actor: { id: string }): Promise<number> {
    const only = [...(await memberAccessIn(db, shop.orgId))]
      .filter(([, a]) => !a.orgWide && a.shopIds.length === 1 && a.shopIds[0] === shop.id)
      .map(([userId]) => userId);
    if (only.length === 0) return 0;
    if (!deps.auth) throw new AppError(503, MESSAGES_AUTH.unavailable);
    const members = await askAuth(deps.auth.listMembers(shop.orgId));
    let removed = 0;
    for (const userId of only) {
      const member = members.find((m) => m.user_id === userId);
      if (member) {
        await askAuth(deps.auth.removeMember(shop.orgId, actor.id, userId)).catch((err) => {
          if (!(err instanceof AppError) || err.code === 503) throw err;
          const name = member.name || member.email || userId;
          throw new AppError(409, MESSAGES_SHOP_DELETE.memberRefused(name, err.message), {
            cause: err,
          });
        });
        removed += 1;
      }
      await forgetMember(db, shop.orgId, userId);
    }
    return removed;
  }

  /** The deleted shop, or null when it went away meanwhile. */
  async function deleteRows(id: string): Promise<ShopRow | null> {
    // system: deleting a whole shop; every statement names it.
    return withSystem(db, async (tx) => {
      // The outbox drain holds this shop's events while a handler may wait for the shop's row on
      // another connection. Postgres cannot see that deadlock, so do not wait forever.
      await tx.execute(sql`set local lock_timeout = '5s'`);
      // From here a new order or invoice waits (its foreign key), then fails, or Postgres stops
      // this delete as the deadlock's victim. One made while auth was asked is seen below.
      const [shop] = await tx.select().from(shops).where(eq(shops.id, id)).for("update");
      if (!shop) return null;
      await assertDeletable(tx, shop);
      for (const table of SHOP_DELETE_ORDER) {
        await tx.execute(sql`delete ${rowsOf(table, id)}`);
      }
      // The buyer's own row; only its link to the shop goes.
      await tx
        .update(buyerBusinesses)
        .set({ linkedShopId: null })
        .where(eq(buyerBusinesses.linkedShopId, id));
      await tx.delete(shops).where(eq(shops.id, id));
      if (deps.limitStaff) {
        // One shop fewer changes the org's limit. The event needs a shop that still exists.
        const [remaining] = await orgShops(tx, shop.orgId);
        if (remaining) await queueStaffLimit(tx, remaining.id);
      }
      return shop;
    });
  }

  return {
    /**
     * Deletes a shop that never had a transaction, for good. People go first (auth is never
     * called inside a transaction), so a refusal there leaves the shop; asking again continues.
     */
    async deleteShop(id: string, actor: { id: string }, confirmSlug: string): Promise<DeletedShop> {
      const shop = await deps.shop(id);
      if (confirmSlug !== shop.slug) {
        throw new AppError(422, MESSAGES_SHOP_DELETE.confirmMismatch);
      }
      // system: an operator checks any shop; every query names it.
      await withSystem(db, (tx) => assertDeletable(tx, shop));
      const removed = await removeMembers(shop, actor);
      const deleted = await deleteRows(id).catch((err) => {
        throw isLockTimeout(err) ? new AppError(503, MESSAGE_BUSY, { cause: err }) : err;
      });
      if (!deleted) throw new AppError(404, deps.notFound);
      return { deleted: true, removed_members: removed, domain: deleted.domain };
    },
  };
}
