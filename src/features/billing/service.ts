import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { PlatformInvoiceLineRow, PlatformInvoiceRow } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { type SnapPopup, snapPopupOf } from "../payments/snap-popup.js";
import { type BuildResult, buildDrafts, MESSAGES_BILLING } from "./build.js";
import { type IssueDeps, issueInvoice, voidInvoice } from "./issue.js";
import { attentionOf } from "./overdue.js";
import { billingRepository as repo } from "./repository.js";
import type {
  AdjustmentBody,
  Attention,
  InvoiceView,
  PlatformInvoiceQuery,
  SetupInvoiceBody,
  SetupInvoiceResult,
} from "./schema.js";
import { createSetupDrafts, setupState } from "./upfront.js";

/** What a seller sees: a draft is not a bill yet. */
const SELLER_STATUSES = ["issued", "paid", "void"] as const;

/**
 * The Snap popup for an open invoice whose link is still alive, on MN's Client Key; null
 * otherwise (a dead token would open a failing popup).
 */
export function invoicePopup(
  inv: Pick<PlatformInvoiceRow, "status" | "paymentUrl" | "paymentExpiresAt">,
  clientKey: string | null,
  now: Date
): SnapPopup | null {
  if (inv.status !== "issued") return null;
  if (inv.paymentExpiresAt && inv.paymentExpiresAt <= now) return null;
  return snapPopupOf(inv.paymentUrl, clientKey);
}

/** `clientKey` only for seller views: operators do not pay. */
export function toInvoiceView(
  inv: PlatformInvoiceRow,
  shopName: string,
  lines: PlatformInvoiceLineRow[],
  purchaseIds: Map<string, string> = new Map(),
  clientKey: string | null = null,
  now: Date = new Date()
): InvoiceView {
  return {
    id: inv.id,
    shop_id: inv.shopId,
    shop_name: shopName,
    period: inv.period,
    kind: inv.kind,
    addon_purchase_id: purchaseIds.get(inv.id) ?? null,
    number: inv.number,
    status: inv.status,
    total: inv.total,
    due_at: inv.dueAt?.toISOString() ?? null,
    issued_at: inv.issuedAt?.toISOString() ?? null,
    paid_at: inv.paidAt?.toISOString() ?? null,
    payment_url: inv.paymentUrl,
    popup: invoicePopup(inv, clientKey, now),
    lines: lines
      .filter((l) => l.invoiceId === inv.id)
      .map((l) => ({
        id: l.id,
        kind: l.kind,
        description: l.description,
        quantity: l.quantity,
        amount: l.amount,
        created_by: l.createdBy,
      })),
  };
}

async function viewsOf(
  tx: Db,
  rows: { invoice: PlatformInvoiceRow; shopName: string }[],
  clientKey: string | null = null
) {
  const ids = rows.map((r) => r.invoice.id);
  const [lines, purchaseIds] = await Promise.all([
    repo.lines(tx, ids),
    repo.addonPurchaseIds(tx, ids),
  ]);
  return rows.map((r) => toInvoiceView(r.invoice, r.shopName, lines, purchaseIds, clientKey));
}

/** One invoice as a view (any status); throws 404 when missing. */
export async function invoiceView(
  tx: Db,
  id: string,
  clientKey: string | null = null
): Promise<InvoiceView> {
  const inv = await repo.byId(tx, id);
  if (!inv) throw new AppError(404, MESSAGES_BILLING.notFound);
  return toInvoiceView(
    inv,
    await repo.shopName(tx, inv.shopId),
    await repo.lines(tx, [inv.id]),
    await repo.addonPurchaseIds(tx, [inv.id]),
    clientKey
  );
}

async function draftOrFail(tx: Db, id: string): Promise<PlatformInvoiceRow> {
  const inv = await repo.byId(tx, id, { lock: true });
  if (!inv) throw new AppError(404, MESSAGES_BILLING.notFound);
  if (inv.status !== "draft") throw new AppError(422, MESSAGES_BILLING.notDraft);
  return inv;
}

export function createBillingService(db: Db, deps: Partial<IssueDeps> = {}) {
  const issueDeps: IssueDeps = { credentials: null, ...deps };
  const sellerKey = issueDeps.clientKey ?? null;
  const viewById = (id: string) =>
    // system: operators read any shop's invoice after acting on it.
    withSystem(db, (tx) => invoiceView(tx, id));
  return {
    /** Operator: ended trials and overdue invoices, computed on read. */
    attention(): Promise<Attention> {
      return attentionOf(db, new Date());
    },

    /** Operator: draft → issued with a payment link on MN's account (idempotent retry). */
    async issue(id: string): Promise<InvoiceView> {
      return viewById(await issueInvoice(db, id, new Date(), issueDeps));
    },

    /** Operator: draft or issued → void; expires an outstanding payment link. */
    async void(id: string): Promise<InvoiceView> {
      return viewById(await voidInvoice(db, id, new Date(), issueDeps, { refuseAddon: true }));
    },

    /** Seller: their own issued, paid and void invoices. */
    sellerList(caller: ShopCaller, q: { page: number; page_size: number }) {
      return withShop(db, caller.shopId, async (tx) => {
        const { rows, total } = await repo.list(tx, {
          shopId: caller.shopId,
          statuses: SELLER_STATUSES,
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
        });
        return { items: await viewsOf(tx, rows, sellerKey), total };
      });
    },

    sellerGet(caller: ShopCaller, id: string): Promise<InvoiceView> {
      return withShop(db, caller.shopId, async (tx) => {
        const view = await invoiceView(tx, id, sellerKey).catch(() => null);
        if (!view || view.status === "draft") throw new AppError(404, MESSAGES_BILLING.notFound);
        return view;
      });
    },

    /**
     * Seller: a live payment link for their own open invoice, renewing an expired one
     * (Midtrans caps a link at 7 days, a monthly invoice runs longer).
     */
    async sellerPay(caller: ShopCaller, id: string): Promise<InvoiceView> {
      const current = await withShop(db, caller.shopId, (tx) => repo.byId(tx, id));
      if (!current || current.shopId !== caller.shopId || current.status === "draft") {
        throw new AppError(404, MESSAGES_BILLING.notFound);
      }
      if (current.status !== "issued") throw new AppError(422, MESSAGES_BILLING.notIssued);
      const now = new Date();
      await issueInvoice(db, id, now, issueDeps);
      // A gateway failure keeps the old row: an expired link must not pass as a payable one.
      const after = await withShop(db, caller.shopId, (tx) => repo.byId(tx, id));
      const live = after?.paymentUrl && !(after.paymentExpiresAt && after.paymentExpiresAt <= now);
      if (!live) throw new AppError(502, MESSAGES_BILLING.linkFailed);
      return withShop(db, caller.shopId, (tx) => invoiceView(tx, id, sellerKey));
    },

    platformList(q: PlatformInvoiceQuery) {
      // system: operators see every shop's invoices.
      return withSystem(db, async (tx) => {
        const { rows, total } = await repo.list(tx, {
          statuses: q.status ? [q.status] : undefined,
          period: q.period,
          kind: q.kind,
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
        });
        return { items: await viewsOf(tx, rows), total };
      });
    },

    platformGet(id: string): Promise<InvoiceView> {
      // system: operators see every shop's invoices.
      return withSystem(db, (tx) => invoiceView(tx, id));
    },

    addAdjustment(id: string, body: AdjustmentBody, actor: string): Promise<InvoiceView> {
      // system: operators adjust any shop's draft; the invoice names its shop.
      return withSystem(db, async (tx) => {
        const inv = await draftOrFail(tx, id);
        await repo.insertLine(tx, {
          invoiceId: inv.id,
          shopId: inv.shopId,
          kind: "adjustment",
          description: body.description,
          amount: body.amount,
          createdBy: actor,
        });
        await repo.updateInvoice(tx, inv.id, { total: await repo.totalOf(tx, inv.id) });
        return invoiceView(tx, inv.id);
      });
    },

    removeAdjustment(id: string, lineId: string): Promise<InvoiceView> {
      // system: operators adjust any shop's draft; the invoice names its shop.
      return withSystem(db, async (tx) => {
        const inv = await draftOrFail(tx, id);
        if (!(await repo.deleteAdjustment(tx, inv.id, lineId))) {
          throw new AppError(422, MESSAGES_BILLING.notAdjustment);
        }
        await repo.updateInvoice(tx, inv.id, { total: await repo.totalOf(tx, inv.id) });
        return invoiceView(tx, inv.id);
      });
    },

    /** Operator: bills a shop's setup before the work, as one draft or two halves. */
    async billSetup(
      shopId: string,
      body: SetupInvoiceBody,
      actor: string
    ): Promise<SetupInvoiceResult> {
      const ids = await createSetupDrafts(db, { ...body, shopId, actor, now: new Date() });
      // system: the operator reads the drafts just made; every query names them or the shop.
      return withSystem(db, async (tx) => {
        const items: InvoiceView[] = [];
        for (const id of ids) items.push(await invoiceView(tx, id));
        return { items, setup_state: await setupState(tx, shopId) };
      });
    },

    runDrafts(now: Date): Promise<BuildResult> {
      return buildDrafts(db, now, deps.log);
    },
  };
}

export type BillingService = ReturnType<typeof createBillingService>;
