import { createHash } from "node:crypto";
import {
  REFUND_CONSENT_TEXT,
  REFUND_CONSENT_VERSION,
  type RefundConsentView,
} from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { type ShopConsentRow, shops } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { SUPERSEDED_REFUND_CONSENT_VERSIONS } from "../protection/rules.js";
import { inTrial } from "../protection/trial.js";
import { consentEventPayload } from "./mail.js";
import { insertConsent, latestConsent, withdrawConsent } from "./repository.js";
import type { ConsentRecord } from "./schema.js";

export const MESSAGES_CONSENT = {
  accepted: "Persetujuan disimpan",
  withdrawn: "Persetujuan ditarik",
  staleVersion: "Teks persetujuan sudah berubah, muat ulang halaman",
  alreadyCurrent: "Persetujuan sudah berlaku",
  none: "Belum ada persetujuan yang berlaku",
  notFound: "Toko tidak ditemukan",
} as const;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
export const REFUND_CONSENT_SHA256 = sha256(REFUND_CONSENT_TEXT);

/** The latest row counts only while it is not withdrawn and its version is not superseded. */
export const currentOf = (row: ShopConsentRow | null): ShopConsentRow | null =>
  row && !row.withdrawnAt && !SUPERSEDED_REFUND_CONSENT_VERSIONS.includes(row.version) ? row : null;

/** True when the shop has a current refund consent (see `currentOf`). */
export async function hasCurrentConsent(tx: Db, shopId: string): Promise<boolean> {
  return currentOf(await latestConsent(tx, shopId)) !== null;
}

export const toConsentRecord = (r: ShopConsentRow): ConsentRecord => ({
  version: r.version,
  accepted_at: r.acceptedAt.toISOString(),
  accepted_by_name: r.acceptedByName,
  withdrawn_at: r.withdrawnAt?.toISOString() ?? null,
  withdrawn_by_name: r.withdrawnByName,
});

/** `shop.consent_changed`: what the confirmation mail says. */
type ChangeKind = "accepted" | "withdrawn";
async function notify(tx: Db, shopId: string, kind: ChangeKind, row: ShopConsentRow, at: Date) {
  await enqueue(tx, {
    shopId,
    topic: "shop.consent_changed",
    payload: consentEventPayload({
      kind,
      version: row.version,
      name: kind === "accepted" ? row.acceptedByName : (row.withdrawnByName ?? ""),
      at,
      text: REFUND_CONSENT_TEXT,
    }),
  });
}

export function createConsentService(db: Db) {
  async function viewOf(tx: Db, shopId: string): Promise<RefundConsentView> {
    const [shop] = await tx
      .select({ trialGraduatedAt: shops.trialGraduatedAt })
      .from(shops)
      .where(eq(shops.id, shopId));
    if (!shop) throw new AppError(404, MESSAGES_CONSENT.notFound);
    const consent = currentOf(await latestConsent(tx, shopId));
    return {
      required: inTrial(shop),
      version: REFUND_CONSENT_VERSION,
      consent: consent && {
        version: consent.version,
        accepted_at: consent.acceptedAt.toISOString(),
        accepted_by_name: consent.acceptedByName,
      },
      current: consent?.version === REFUND_CONSENT_VERSION,
    };
  }

  return {
    get(caller: ShopCaller): Promise<RefundConsentView> {
      return withShop(db, caller.shopId, (tx) => viewOf(tx, caller.shopId));
    },

    /** 409 for a stale text or when this very version already stands. */
    accept(caller: ShopCaller, version: string): Promise<RefundConsentView> {
      return withShop(db, caller.shopId, async (tx) => {
        if (version !== REFUND_CONSENT_VERSION)
          throw new AppError(409, MESSAGES_CONSENT.staleVersion);
        const standing = currentOf(await latestConsent(tx, caller.shopId));
        if (standing?.version === REFUND_CONSENT_VERSION)
          throw new AppError(409, MESSAGES_CONSENT.alreadyCurrent);
        const now = new Date();
        const row = await insertConsent(tx, {
          shopId: caller.shopId,
          version,
          textSha256: REFUND_CONSENT_SHA256,
          userId: caller.userId,
          userName: caller.userName,
          at: now,
        });
        await notify(tx, caller.shopId, "accepted", row, now);
        await enqueue(tx, {
          shopId: caller.shopId,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
        return viewOf(tx, caller.shopId);
      });
    },

    /** Sets the withdrawal on the current consent; 409 when none stands. */
    withdraw(caller: ShopCaller): Promise<void> {
      return withShop(db, caller.shopId, async (tx) => {
        const standing = currentOf(await latestConsent(tx, caller.shopId));
        if (!standing) throw new AppError(409, MESSAGES_CONSENT.none);
        const now = new Date();
        const row = await withdrawConsent(tx, standing.id, {
          userId: caller.userId,
          userName: caller.userName,
          at: now,
        });
        if (!row) throw new AppError(409, MESSAGES_CONSENT.none);
        await notify(tx, caller.shopId, "withdrawn", row, now);
        await enqueue(tx, {
          shopId: caller.shopId,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
      });
    },
  };
}
export type ConsentService = ReturnType<typeof createConsentService>;
