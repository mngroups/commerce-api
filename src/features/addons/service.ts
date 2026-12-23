import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { AddonFormField, AddonRow } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import type { IssueDeps } from "../billing/issue.js";
import { blockedReason, buyAddon, payAgain, sellerCancel } from "./purchase.js";
import { type PurchaseWithInvoice, addonsRepository as repo } from "./repository.js";
import {
  type AddonBody,
  type AddonPatch,
  type AddonView,
  type Catalog,
  MESSAGES_ADDONS,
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
  };
}

export function toPurchaseView({ purchase: p, invoice: inv, addonCode }: PurchaseWithInvoice) {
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
});

export function createAddonsService(db: Db, deps: Partial<IssueDeps> = {}) {
  const issueDeps: IssueDeps = { credentials: null, ...deps };

  const sellerView = async (caller: ShopCaller, id: string): Promise<PurchaseView> =>
    withShop(db, caller.shopId, async (tx) => {
      const row = await repo.purchase(tx, id, { shopId: caller.shopId });
      if (!row) throw new AppError(404, MESSAGES_ADDONS.purchaseNotFound);
      return toPurchaseView(row);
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
        return { items: rows.map(toPurchaseView), total };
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
        })
      );
    },

    updateAddon(id: string, patch: AddonPatch): Promise<AddonView> {
      return saveAddon((tx) => repo.updateAddon(tx, id, toAddonValues(patch)));
    },
  };
}
export type AddonsService = ReturnType<typeof createAddonsService>;
