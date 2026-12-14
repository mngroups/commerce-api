import type { StockMovementType } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { StockReservationRow, VariantRow } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { isCheckViolation } from "../../lib/db-errors.js";
import { stockRepository as repo } from "./repository.js";
import type { AdjustBody, LevelQuery, MovementQuery, VariantStock } from "./schema.js";

/** A tracked variant with this many or fewer available units is "low" (dashboard and Stok page). */
export const LOW_STOCK_AT = 5;

/** An order line's quantity in base units: a carton of 40 sold twice moves 80. */
export function baseQty(line: { qty: number; unitFactor: number }): number {
  return line.qty * line.unitFactor;
}

export const MESSAGES_STOCK = {
  short: "Stok tidak cukup",
  notFound: "Data tidak ditemukan",
} as const;

export type Movement = {
  shopId: string;
  variantId: string;
  type: StockMovementType;
  /** Units moved; positive, except `adjust`, which is signed. */
  qty: number;
  channelId?: string | null;
  refType?: "order" | "reservation" | "manual" | "import";
  refId?: string;
  actor: string;
  note?: string;
  /** `sale` only: whether it consumes a reservation (default) or sells straight from stock. */
  fromReservation?: boolean;
};

/** `[on_hand delta, reserved delta, signed ledger qty]` for one movement. */
function effect(m: Movement): [number, number, number] {
  const q = m.qty;
  switch (m.type) {
    case "receive":
    case "return":
      return [q, 0, q];
    case "adjust":
      return [q, 0, q];
    case "reserve":
      return [0, q, -q];
    case "release":
      return [0, -q, q];
    case "sale":
      return [-q, m.fromReservation === false ? 0 : -q, -q];
  }
}

/**
 * The only way stock changes: updates the cached totals and appends the movement in the
 * caller's transaction, and enqueues `stock.changed`. A total that would go negative → 409.
 */
export async function recordMovement(tx: Db, m: Movement): Promise<VariantRow> {
  const [onHand, reserved, signed] = effect(m);
  let row: VariantRow;
  try {
    row = await repo.bump(tx, m.variantId, onHand, reserved);
  } catch (err) {
    if (isCheckViolation(err)) throw new AppError(409, MESSAGES_STOCK.short);
    throw err;
  }
  if (!row) throw new AppError(404, MESSAGES_STOCK.notFound);
  await repo.insertMovement(tx, {
    shopId: m.shopId,
    variantId: m.variantId,
    type: m.type,
    qty: signed,
    channelId: m.channelId ?? null,
    refType: m.refType,
    refId: m.refId,
    actor: m.actor,
    note: m.note ?? "",
  });
  await enqueue(tx, {
    shopId: m.shopId,
    topic: "stock.changed",
    payload: { variant_ids: [m.variantId] },
  });
  return row;
}

async function release(tx: Db, r: StockReservationRow, actor: string): Promise<void> {
  if (!(await repo.setReservationStatus(tx, r.id, "released"))) return;
  await recordMovement(tx, {
    shopId: r.shopId,
    variantId: r.variantId,
    type: "release",
    qty: r.qty,
    refType: "order",
    refId: r.orderId,
    actor,
  });
}

/**
 * Holds stock for an order, all lines or none. Variants are locked in id order; reservations
 * already past `expires_at` are released first, so an unswept expiry never blocks a sale.
 */
export async function reserve(
  tx: Db,
  p: {
    shopId: string;
    orderId: string;
    lines: { variantId: string; qty: number }[];
    channelId: string;
    expiresAt: Date;
    actor: string;
  }
): Promise<void> {
  const ids = [...new Set(p.lines.map((l) => l.variantId))];
  const locked = await repo.lockVariants(tx, ids);
  if (locked.length !== ids.length) throw new AppError(404, MESSAGES_STOCK.notFound);
  for (const r of await repo.heldExpired(tx, ids)) await release(tx, r, "system");
  const buffer = await repo.channelBuffer(tx, p.channelId);
  const fresh = new Map((await repo.lockVariants(tx, ids)).map((v) => [v.id, v]));
  const tracked = p.lines.filter((l) => fresh.get(l.variantId)?.trackStock);
  for (const line of tracked) {
    const v = fresh.get(line.variantId) as VariantRow;
    if (v.onHand - v.reserved - buffer < line.qty) throw new AppError(409, MESSAGES_STOCK.short);
  }
  for (const line of tracked) {
    await repo.insertReservation(tx, {
      shopId: p.shopId,
      variantId: line.variantId,
      orderId: p.orderId,
      qty: line.qty,
      expiresAt: p.expiresAt,
    });
    await recordMovement(tx, {
      shopId: p.shopId,
      variantId: line.variantId,
      type: "reserve",
      qty: line.qty,
      channelId: p.channelId,
      refType: "order",
      refId: p.orderId,
      actor: p.actor,
    });
  }
}

/** Turns an order's held reservations into sales. Returns how many were converted. */
export async function convertReservation(tx: Db, orderId: string, actor: string): Promise<number> {
  const held = await repo.heldForOrder(tx, orderId);
  for (const r of held) {
    if (!(await repo.setReservationStatus(tx, r.id, "converted"))) continue;
    await recordMovement(tx, {
      shopId: r.shopId,
      variantId: r.variantId,
      type: "sale",
      qty: r.qty,
      refType: "order",
      refId: r.orderId,
      actor,
    });
  }
  return held.length;
}

/** Releases an order's held reservations; a no-op when none are held. Returns the count. */
export async function releaseReservation(tx: Db, orderId: string, actor: string): Promise<number> {
  const held = await repo.heldForOrder(tx, orderId);
  for (const r of held) await release(tx, r, actor);
  return held.length;
}

const toStock = (v: VariantRow): VariantStock => ({
  variant_id: v.id,
  on_hand: v.onHand,
  reserved: v.reserved,
  available: Math.max(0, v.onHand - v.reserved),
});

/** Seller-facing stock operations. */
export function createStockService(db: Db) {
  return {
    adjust(caller: ShopCaller, body: AdjustBody): Promise<VariantStock> {
      return withShop(db, caller.shopId, async (tx) => {
        if (!(await repo.findVariant(tx, body.variant_id))) {
          throw new AppError(404, MESSAGES_STOCK.notFound);
        }
        const row = await recordMovement(tx, {
          shopId: caller.shopId,
          variantId: body.variant_id,
          type: body.type,
          qty: body.qty,
          refType: "manual",
          actor: caller.userName,
          note: body.note,
        });
        return toStock(row);
      });
    },

    async levels(caller: ShopCaller, q: LevelQuery) {
      const { rows, total } = await withShop(db, caller.shopId, (tx) =>
        repo.listLevels(tx, {
          search: q.search || undefined,
          filter: q.filter,
          threshold: LOW_STOCK_AT,
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
        })
      );
      return {
        items: rows.map((r) => ({
          variant_id: r.variant.id,
          product_id: r.variant.productId,
          product_name: r.productName,
          // Archived products are filtered out in the query.
          product_status: r.productStatus as "draft" | "active",
          sku: r.variant.sku,
          options: r.variant.options,
          track_stock: r.variant.trackStock,
          on_hand: r.variant.onHand,
          reserved: r.variant.reserved,
          available: r.available,
          cover_s3_key: r.coverS3Key,
        })),
        total,
      };
    },

    async movements(caller: ShopCaller, q: MovementQuery) {
      const { rows, total } = await withShop(db, caller.shopId, (tx) =>
        repo.listMovements(tx, {
          variantId: q.variant_id,
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
        })
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          variant_id: r.variantId,
          type: r.type,
          qty: r.qty,
          channel_id: r.channelId,
          ref_type: r.refType,
          ref_id: r.refId,
          actor: r.actor,
          note: r.note,
          created_at: r.createdAt.toISOString(),
        })),
        total,
      };
    },
  };
}

export type StockService = ReturnType<typeof createStockService>;
