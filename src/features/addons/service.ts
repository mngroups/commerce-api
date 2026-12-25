import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { AddonFormField, AddonPurchaseStatus, AddonRow } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import type { IssueDeps } from "../billing/issue.js";
import { invoicePopup } from "../billing/service.js";
import { blockedReason, buyAddon, cancelAwaiting, payAgain, sellerCancel } from "./purchase.js";
import { type PurchaseWithInvoice, addonsRepository as repo } from "./repository.js";
import {
  type AddonBody,
  type AddonPatch,
  type AddonView,
  type Catalog,
  MESSAGES_ADDONS,
  type OperatorPurchaseView,
  type PurchaseView,
} from "./schema.js";

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function toAddonView(a: AddonRow): AddonView {
  return {
    id: a.id,
    code: a.code,
    name: a.name,
    summary: a.summary,
    description: a.description,
    price: a.price,
    form_fields: a.formFields as AddonFormField[],
    active: a.active,
    position: a.position,
    tagline: a.tagline,
    highlights: a.highlights,
    icon: a.icon,
    color: a.color,
  };
}

/** `clientKey` (MN's Midtrans Client Key) only for seller views: operators do not pay. */
export function toPurchaseView(
  { purchase: p, invoice: inv, addonCode }: PurchaseWithInvoice,
  clientKey: string | null = null,
  now: Date = new Date()
) {
  return {
    id: p.id,
    addon_code: addonCode,
    addon_name: p.addonName,
    price: p.price,
    status: p.status,
    answers: p.answers as Record<string, unknown>,
    operator_note: p.operatorNote,
    operator_note_at: iso(p.operatorNoteAt),
    cancel_reason: p.cancelReason,
    invoice: {
      id: inv.id,
      number: inv.number,
      status: inv.status,
      total: inv.total,
      due_at: iso(inv.dueAt),
      payment_url: inv.status === "issued" ? inv.paymentUrl : null,
      popup: invoicePopup(inv, clientKey, now),
    },
    created_at: p.createdAt.toISOString(),
    paid_at: iso(p.paidAt),
    started_at: iso(p.startedAt),
    done_at: iso(p.doneAt),
    cancelled_at: iso(p.cancelledAt),
  } satisfies PurchaseView;
}

const toAddonValues = (b: AddonPatch) => ({
  ...(b.code !== undefined && { code: b.code }),
  ...(b.name !== undefined && { name: b.name }),
  ...(b.summary !== undefined && { summary: b.summary }),
  ...(b.description !== undefined && { description: b.description }),
  ...(b.price !== undefined && { price: b.price }),
  ...(b.form_fields !== undefined && { formFields: b.form_fields }),
  ...(b.active !== undefined && { active: b.active }),
  ...(b.position !== undefined && { position: b.position }),
  ...(b.tagline !== undefined && { tagline: b.tagline }),
  ...(b.highlights !== undefined && { highlights: b.highlights }),
  ...(b.icon !== undefined && { icon: b.icon }),
  ...(b.color !== undefined && { color: b.color }),
});

export function createAddonsService(db: Db, deps: Partial<IssueDeps> = {}) {
  const issueDeps: IssueDeps = { credentials: null, ...deps };
  const sellerKey = issueDeps.clientKey ?? null;

  const sellerView = async (caller: ShopCaller, id: string): Promise<PurchaseView> =>
    withShop(db, caller.shopId, async (tx) => {
      const row = await repo.purchase(tx, id, { shopId: caller.shopId });
      if (!row) throw new AppError(404, MESSAGES_ADDONS.purchaseNotFound);
      return toPurchaseView(row, sellerKey);
    });

  async function saveAddon(write: (tx: Db) => Promise<AddonRow | null>): Promise<AddonView> {
    try {
      // system: the catalog is not shop data.
      const row = await withSystem(db, write);
      if (!row) throw new AppError(404, MESSAGES_ADDONS.notFound);
      return toAddonView(row);
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppError(409, MESSAGES_ADDONS.duplicateCode);
      throw err;
    }
  }

  async function operatorPurchase(id: string): Promise<OperatorPurchaseView> {
    // system: operators see every shop.
    return withSystem(db, async (tx) => {
      const row = await repo.purchase(tx, id);
      if (!row) throw new AppError(404, MESSAGES_ADDONS.purchaseNotFound);
      const shop = await repo.shop(tx, row.purchase.shopId);
      const ids = (row.purchase.answers as { product_ids?: string[] }).product_ids ?? [];
      return {
        ...toPurchaseView(row),
        shop_id: row.purchase.shopId,
        shop_name: shop?.name ?? "",
        shop_billing_email: shop?.billingEmail ?? null,
        products: await repo.productNames(tx, row.purchase.shopId, ids),
      };
    });
  }

  async function move(
    id: string,
    from: AddonPurchaseStatus,
    to: { status: AddonPurchaseStatus; startedAt?: Date; doneAt?: Date }
  ): Promise<OperatorPurchaseView> {
    // system: operators act on any shop's purchase.
    await withSystem(db, async (tx) => {
      const row = await repo.purchase(tx, id, { lock: true });
      if (!row) throw new AppError(404, MESSAGES_ADDONS.purchaseNotFound);
      if (row.purchase.status !== from) throw new AppError(422, MESSAGES_ADDONS.badTransition);
      await repo.updatePurchase(tx, id, to);
    });
    return operatorPurchase(id);
  }

  return {
    /** Seller: the active catalog and whether this shop may buy. */
    catalog(caller: ShopCaller): Promise<Catalog> {
      // system: `addons` is MN's catalog and `shops` the tenant table, read by own id.
      return withSystem(db, async (tx) => {
        const shop = await repo.shop(tx, caller.shopId);
        const reason = shop ? blockedReason(shop) : MESSAGES_ADDONS.notBuyable;
        const items = (await repo.catalog(tx, { activeOnly: true })).map(toAddonView);
        return { items, buyable: reason === null, blocked_reason: reason };
      });
    },

    /** Seller: one active add-on; an inactive one is not for sale. */
    addon(code: string): Promise<AddonView> {
      // system: MN's catalog.
      return withSystem(db, async (tx) => {
        const row = await repo.byCode(tx, code);
        if (!row?.active) throw new AppError(404, MESSAGES_ADDONS.notFound);
        return toAddonView(row);
      });
    },

    async buy(caller: ShopCaller, code: string, answers: unknown): Promise<PurchaseView> {
      const id = await buyAddon(db, caller, code, answers, new Date(), issueDeps);
      return sellerView(caller, id);
    },

    purchases(caller: ShopCaller, q: { page: number; page_size: number }) {
      return withShop(db, caller.shopId, async (tx) => {
        const { rows, total } = await repo.purchases(tx, {
          shopId: caller.shopId,
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
        });
        return { items: rows.map((r) => toPurchaseView(r, sellerKey)), total };
      });
    },

    purchase: sellerView,

    async pay(caller: ShopCaller, id: string): Promise<PurchaseView> {
      await payAgain(db, caller, id, new Date(), issueDeps);
      return sellerView(caller, id);
    },

    async cancel(caller: ShopCaller, id: string): Promise<PurchaseView> {
      await sellerCancel(db, caller, id, new Date(), issueDeps);
      return sellerView(caller, id);
    },

    /** Operator: purchases in the given statuses, oldest paid first. */
    queue(q: { page: number; page_size: number; status: AddonPurchaseStatus[] }) {
      // system: operators see every shop.
      return withSystem(db, async (tx) => {
        const { rows, total } = await repo.purchases(tx, {
          statuses: q.status,
          oldestPaidFirst: true,
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
        });
        return {
          items: rows.map((r) => ({
            ...toPurchaseView(r),
            shop_id: r.purchase.shopId,
            shop_name: r.shopName,
          })),
          total,
        };
      });
    },

    operatorPurchase,

    /** queued → in_progress. */
    start(id: string): Promise<OperatorPurchaseView> {
      return move(id, "queued", { status: "in_progress", startedAt: new Date() });
    },

    /** in_progress → done. */
    done(id: string): Promise<OperatorPurchaseView> {
      return move(id, "in_progress", { status: "done", doneAt: new Date() });
    },

    /** Any open purchase → cancelled; an unpaid one also voids its invoice. */
    async cancelByOperator(id: string, reason: string): Promise<OperatorPurchaseView> {
      const now = new Date();
      // system: operators act on any shop's purchase.
      const row = await withSystem(db, (tx) => repo.purchase(tx, id));
      if (!row) throw new AppError(404, MESSAGES_ADDONS.purchaseNotFound);
      const { status } = row.purchase;
      if (status === "awaiting_payment") {
        await cancelAwaiting(db, id, row.invoice.id, reason, now, issueDeps);
      } else if (status === "queued" || status === "in_progress") {
        // system: as above.
        await withSystem(db, (tx) =>
          repo.updatePurchase(tx, id, {
            status: "cancelled",
            cancelledAt: now,
            cancelReason: reason,
          })
        );
      } else {
        throw new AppError(422, MESSAGES_ADDONS.badTransition);
      }
      return operatorPurchase(id);
    },

    /** The note the seller reads; null clears it. */
    async setNote(id: string, note: string | null): Promise<OperatorPurchaseView> {
      // system: operators act on any shop's purchase.
      await withSystem(db, async (tx) => {
        if (!(await repo.purchase(tx, id))) {
          throw new AppError(404, MESSAGES_ADDONS.purchaseNotFound);
        }
        await repo.updatePurchase(tx, id, {
          operatorNote: note || null,
          operatorNoteAt: note ? new Date() : null,
        });
      });
      return operatorPurchase(id);
    },

    /** Operator: the whole catalog, inactive included. */
    async allAddons(): Promise<{ items: AddonView[] }> {
      // system: MN's catalog.
      const rows = await withSystem(db, (tx) => repo.catalog(tx, { activeOnly: false }));
      return { items: rows.map(toAddonView) };
    },

    createAddon(body: AddonBody): Promise<AddonView> {
      return saveAddon((tx) =>
        repo.insertAddon(tx, {
          code: body.code,
          name: body.name,
          summary: body.summary,
          description: body.description,
          price: body.price,
          formFields: body.form_fields,
          active: body.active,
          position: body.position,
          tagline: body.tagline,
          highlights: body.highlights,
          icon: body.icon,
          color: body.color,
        })
      );
    },

    updateAddon(id: string, patch: AddonPatch): Promise<AddonView> {
      return saveAddon((tx) => repo.updateAddon(tx, id, toAddonValues(patch)));
    },
  };
}
export type AddonsService = ReturnType<typeof createAddonsService>;
