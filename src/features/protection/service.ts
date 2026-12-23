import { REFUND_CONSENT_VERSION } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import type { GatewayRegistry } from "../../ports/payment.js";
import { refundsRepository } from "../refunds/repository.js";
import { retryRefund, settleOutsideOmza } from "../refunds/service.js";
import { activeShippingAccount } from "../shipping/accounts.js";
import { consentHistory } from "../shop-consents/repository.js";
import { currentOf, toConsentRecord } from "../shop-consents/service.js";
import { MESSAGES_SHOPS } from "../shops/service.js";
import { freezeShop, unfreezeShop } from "./freeze.js";
import {
  allMissedDeadlines,
  protectionOf,
  recentEvents,
  recordEvent,
  setGraduated,
} from "./repository.js";
import { PROTECTION_WINDOW_MS } from "./rules.js";
import type { OperatorRefund, ProtectionActionBody, ProtectionView } from "./schema.js";
import { deliveredCount, inTrial } from "./trial.js";

export const MESSAGES_PROTECTION = {
  graduate: "Toko lulus masa awal",
  trial: "Toko kembali ke masa awal",
  freeze: "Toko dibekukan",
  unfreeze: "Toko dibuka lagi",
  retry: "Pengembalian dana dikirim ulang",
  settle: "Pengembalian dana ditandai selesai",
} as const;

const EVENTS_SHOWN = 20;

function toOperatorRefund(
  r: Awaited<ReturnType<typeof refundsRepository.listForShop>>["rows"][number]
): OperatorRefund {
  return {
    id: r.refund.id,
    order_number: r.orderNumber,
    amount: r.refund.amount,
    status: r.refund.status,
    provider: r.refund.provider,
    failure: r.refund.failure,
    created_at: r.refund.createdAt.toISOString(),
    settled_at: r.refund.settledAt?.toISOString() ?? null,
    settle_note: r.refund.settleNote,
  };
}

async function viewOf(tx: Db, shopId: string): Promise<ProtectionView> {
  const shop = await protectionOf(tx, shopId);
  if (!shop) throw new AppError(404, MESSAGES_SHOPS.notFound);
  const events = await recentEvents(tx, shopId, EVENTS_SHOWN);
  const refunds: ProtectionView["refunds"] = { requested: 0, succeeded: 0, failed: 0, manual: 0 };
  for (const c of await refundsRepository.countByStatus(tx, shopId))
    refunds[c.status as keyof typeof refunds] = c.n;
  const quotaProblem = (await activeShippingAccount(tx, shopId))?.quotaProblem ?? null;
  const consents = await consentHistory(tx, shopId, EVENTS_SHOWN);
  return {
    in_trial: inTrial(shop),
    trial_graduated_at: shop.trialGraduatedAt?.toISOString() ?? null,
    delivered_count: await deliveredCount(tx, shopId),
    missed_deadlines_30d: await allMissedDeadlines(
      tx,
      shopId,
      new Date(Date.now() - PROTECTION_WINDOW_MS)
    ),
    refunds,
    quota_problem: quotaProblem && { since: quotaProblem.since },
    frozen:
      shop.ordersFrozenAt && shop.ordersFrozenReason
        ? { at: shop.ordersFrozenAt.toISOString(), reason: shop.ordersFrozenReason }
        : null,
    consent: {
      current: currentOf(consents[0] ?? null) !== null,
      latest_version: REFUND_CONSENT_VERSION,
      history: consents.map(toConsentRecord),
    },
    events: events.map((e) => ({
      action: e.action,
      reason: e.reason,
      note: e.note,
      actor: e.actor,
      created_at: e.createdAt.toISOString(),
    })),
  };
}

async function setTrial(tx: Db, shopId: string, graduate: boolean, note: string, actor: string) {
  if (!(await setGraduated(tx, shopId, graduate ? new Date() : null))) return;
  await recordEvent(tx, { shopId, action: graduate ? "graduate" : "trial", note, actor });
  await enqueue(tx, {
    shopId,
    topic: "storefront.changed",
    payload: { tags: ["config"] },
  });
}

export function createProtectionService(db: Db, deps: { gateways?: GatewayRegistry } = {}) {
  return {
    view(shopId: string): Promise<ProtectionView> {
      // system: operators read any shop's protection; every query names the shop.
      return withSystem(db, (tx) => viewOf(tx, shopId));
    },

    async refunds(
      shopId: string,
      q: { page: number; page_size: number }
    ): Promise<{ items: OperatorRefund[]; total: number }> {
      // system: operators read any shop's refunds; every query names the shop.
      return withSystem(db, async (tx) => {
        if (!(await protectionOf(tx, shopId))) throw new AppError(404, MESSAGES_SHOPS.notFound);
        const { rows, total } = await refundsRepository.listForShop(tx, shopId, {
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
        });
        return { items: rows.map(toOperatorRefund), total };
      });
    },

    /** A `failed`/`manual` refund goes out again under the same refund id. 409 otherwise. */
    async retryRefund(refundId: string): Promise<void> {
      // system: operators act on any shop's refund; the refund row names its shop.
      await withSystem(db, (tx) => retryRefund(tx, refundId, deps.gateways ?? {}));
    },

    /** The seller refunded outside Omza: ledger posted once, no buyer mail. 409 otherwise. */
    async settleRefund(refundId: string, actor: string, note: string): Promise<void> {
      // system: operators act on any shop's refund; the refund row names its shop.
      await withSystem(db, (tx) =>
        settleOutsideOmza(tx, refundId, { actor, note, now: new Date() })
      );
    },

    /** A no-op (already in that state) writes nothing and returns the current view. */
    act(shopId: string, body: ProtectionActionBody, actor: string): Promise<ProtectionView> {
      // system: operators act on any shop; every query names the shop.
      return withSystem(db, async (tx) => {
        if (!(await protectionOf(tx, shopId))) throw new AppError(404, MESSAGES_SHOPS.notFound);
        if (body.action === "graduate") await setTrial(tx, shopId, true, body.note, actor);
        else if (body.action === "trial") await setTrial(tx, shopId, false, body.note, actor);
        else if (body.action === "freeze")
          await freezeShop(tx, {
            shopId,
            reason: "operator",
            actor,
            note: body.note,
            now: new Date(),
          });
        else await unfreezeShop(tx, { shopId, actor, note: body.note });
        return viewOf(tx, shopId);
      });
    },
  };
}
export type ProtectionService = ReturnType<typeof createProtectionService>;
