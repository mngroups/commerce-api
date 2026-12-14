import type { BuyerProfile, BuyerSession } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { BuyerRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { hashToken, newOtpCode, newToken } from "../../lib/tokens.js";
import { buyersRepository as repo } from "./repository.js";
import type { ProfilePatch } from "./schema.js";

export const MESSAGES_BUYERS = {
  tooMany: "Terlalu banyak permintaan, coba lagi nanti",
  badCode: "Kode salah atau kedaluwarsa",
  signIn: "Silakan masuk terlebih dahulu",
} as const;

const REQUESTS_PER_WINDOW = 3;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export type BuyersOptions = { otpTtlSeconds: number; sessionDays: number };

export function toProfile(b: BuyerRow): BuyerProfile {
  return {
    id: b.id,
    // Until @mono/commerce 0.6.0 (Task 3): no phone-only buyer can exist before then.
    email: b.email ?? "",
    name: b.name,
    phone: b.phone,
    phone_verified: b.phoneVerified,
  };
}

const normalize = (email: string) => email.trim().toLowerCase();

export function createBuyersService(db: Db, opts: BuyersOptions) {
  return {
    /** Mails a login code. Unknown emails get the same answer: a buyer is made on verify. */
    async requestOtp(rawEmail: string): Promise<void> {
      const email = normalize(rawEmail);
      const now = new Date();
      // system: buyers, sessions and login codes are platform-wide.
      await withSystem(db, async (tx) => {
        const recent = await repo.countRecentCodes(
          tx,
          "email",
          email,
          new Date(now.getTime() - WINDOW_MS)
        );
        if (recent >= REQUESTS_PER_WINDOW) throw new AppError(429, MESSAGES_BUYERS.tooMany);
        const code = newOtpCode();
        await repo.insertCode(tx, {
          channel: "email",
          destination: email,
          codeHash: hashToken(code),
          expiresAt: new Date(now.getTime() + opts.otpTtlSeconds * 1000),
        });
        const minutes = Math.max(1, Math.round(opts.otpTtlSeconds / 60));
        await enqueue(tx, {
          shopId: null,
          topic: "notification.send",
          payload: {
            to: email,
            subject: "Kode masuk Anda",
            text: `Kode masuk Anda: ${code}\nBerlaku ${minutes} menit. Jangan bagikan kode ini kepada siapa pun.`,
          },
        });
      });
    },

    /**
     * Checks the latest live code. Each try is counted before comparing and outside any
     * rollback, so a wrong guess always costs an attempt; the 6th try fails regardless.
     */
    async verifyOtp(rawEmail: string, code: string): Promise<BuyerSession> {
      const email = normalize(rawEmail);
      const now = new Date();
      const live = await repo.latestLiveCode(db, "email", email, now);
      if (!live || !(await repo.spendAttempt(db, live.id, MAX_ATTEMPTS))) {
        throw new AppError(422, MESSAGES_BUYERS.badCode);
      }
      if (live.codeHash !== hashToken(code)) throw new AppError(422, MESSAGES_BUYERS.badCode);
      // system: buyers, sessions and login codes are platform-wide.
      return withSystem(db, async (tx) => {
        if (!(await repo.consumeCode(tx, live.id, now))) {
          throw new AppError(422, MESSAGES_BUYERS.badCode);
        }
        const buyer = await repo.upsertBuyer(tx, email);
        const { token, hash } = newToken();
        const expiresAt = new Date(now.getTime() + opts.sessionDays * DAY_MS);
        await repo.insertSession(tx, { buyerId: buyer.id, tokenHash: hash, expiresAt });
        return { token, expires_at: expiresAt.toISOString() };
      });
    },

    async buyerByToken(token: string): Promise<BuyerRow | null> {
      return repo.buyerBySession(db, hashToken(token), new Date());
    },

    async logout(token: string): Promise<void> {
      await repo.deleteSession(db, hashToken(token));
    },

    async updateProfile(buyer: BuyerRow, patch: ProfilePatch): Promise<BuyerProfile> {
      const phoneChanged = patch.phone !== undefined && patch.phone !== buyer.phone;
      const row = await repo.updateBuyer(db, buyer.id, {
        name: patch.name,
        phone: patch.phone,
        ...(phoneChanged ? { phoneVerified: false } : {}),
      });
      return toProfile(row);
    },
  };
}

export type BuyersService = ReturnType<typeof createBuyersService>;
