import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { MESSAGES_SHOPS } from "../shops/service.js";
import { freezeShop, unfreezeShop } from "./freeze.js";
import { protectionOf, recentEvents, recordEvent, setGraduated } from "./repository.js";
import type { ProtectionActionBody, ProtectionView } from "./schema.js";
import { deliveredCount, inTrial } from "./trial.js";

export const MESSAGES_PROTECTION = {
  graduate: "Toko lulus masa awal",
  trial: "Toko kembali ke masa awal",
  freeze: "Toko dibekukan",
  unfreeze: "Toko dibuka lagi",
} as const;

const EVENTS_SHOWN = 20;

async function viewOf(tx: Db, shopId: string): Promise<ProtectionView> {
  const shop = await protectionOf(tx, shopId);
  if (!shop) throw new AppError(404, MESSAGES_SHOPS.notFound);
  const events = await recentEvents(tx, shopId, EVENTS_SHOWN);
  return {
    in_trial: inTrial(shop),
    trial_graduated_at: shop.trialGraduatedAt?.toISOString() ?? null,
    delivered_count: await deliveredCount(tx, shopId),
    frozen:
      shop.ordersFrozenAt && shop.ordersFrozenReason
        ? { at: shop.ordersFrozenAt.toISOString(), reason: shop.ordersFrozenReason }
        : null,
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

export function createProtectionService(db: Db) {
  return {
    view(shopId: string): Promise<ProtectionView> {
      // system: operators read any shop's protection; every query names the shop.
      return withSystem(db, (tx) => viewOf(tx, shopId));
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
