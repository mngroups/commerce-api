import type { BuyerProfile, BuyerSession, OtpRequest, OtpVerify } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { BuyerRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { normalizePhone } from "../../lib/phone.js";
import { hashToken, newOtpCode, newToken } from "../../lib/tokens.js";
import { mailPayload } from "../mail/content.js";
import { type OtpChannel, buyersRepository as repo } from "./repository.js";
import type { ProfilePatch } from "./schema.js";

export const MESSAGES_BUYERS = {
  tooMany: "Terlalu banyak permintaan, coba lagi nanti",
  badCode: "Kode salah atau kedaluwarsa",
  signIn: "Silakan masuk terlebih dahulu",
  badPhone: "Nomor WhatsApp tidak valid",
  whatsappOff: "Masuk lewat WhatsApp belum tersedia, gunakan email",
  identityConflict:
    "Akun lain dengan email atau nomor ini sudah memakai data yang berbeda. Hubungi kami untuk menggabungkannya",
} as const;

const REQUESTS_PER_WINDOW = 3;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export type BuyersOptions = {
  otpTtlSeconds: number;
  sessionDays: number;
  /** A WhatsApp sender is configured; without one, phone codes answer 503. */
  whatsapp: boolean;
};

/** Where a login code goes: a lowercased email, or an E.164 number on WhatsApp. */
export type Identifier = { channel: OtpChannel; destination: string };

export function identifierOf(body: OtpRequest): Identifier {
  if ("email" in body) return { channel: "email", destination: body.email.trim().toLowerCase() };
  const e164 = normalizePhone(body.phone);
  if (!e164) throw new AppError(422, MESSAGES_BUYERS.badPhone);
  return { channel: "whatsapp", destination: e164 };
}

export function toProfile(b: BuyerRow): BuyerProfile {
  return {
    id: b.id,
    email: b.email,
    phone_e164: b.phoneE164,
    name: b.name,
    phone: b.phone,
    phone_verified: b.phoneVerified,
  };
}

/** The buyer that owns a verified identifier, or null. Never matches the unverified `phone`. */
export function ownerOf(tx: Db, id: Identifier): Promise<BuyerRow | null> {
  return id.channel === "email"
    ? repo.buyerByEmail(tx, id.destination)
    : repo.buyerByPhone(tx, id.destination);
}

export function createBuyersService(db: Db, opts: BuyersOptions) {
  /**
   * Checks the latest live code. Each try is counted before comparing and outside any
   * rollback, so a wrong guess always costs an attempt; the 6th try fails regardless.
   */
  async function check(id: Identifier, code: string, now: Date): Promise<string> {
    const live = await repo.latestLiveCode(db, id.channel, id.destination, now);
    if (!live || !(await repo.spendAttempt(db, live.id, MAX_ATTEMPTS))) {
      throw new AppError(422, MESSAGES_BUYERS.badCode);
    }
    if (live.codeHash !== hashToken(code)) throw new AppError(422, MESSAGES_BUYERS.badCode);
    return live.id;
  }

  /** Marks a checked code used, inside the caller's transaction; a second use fails. */
  async function consume(tx: Db, codeId: string, now: Date): Promise<void> {
    if (!(await repo.consumeCode(tx, codeId, now))) {
      throw new AppError(422, MESSAGES_BUYERS.badCode);
    }
  }

  async function startSession(tx: Db, buyerId: string, now: Date): Promise<BuyerSession> {
    const { token, hash } = newToken();
    const expiresAt = new Date(now.getTime() + opts.sessionDays * DAY_MS);
    await repo.insertSession(tx, { buyerId, tokenHash: hash, expiresAt });
    return { token, expires_at: expiresAt.toISOString() };
  }

  return {
    check,
    consume,
    startSession,

    /** Sends a login code. Unknown identifiers get the same answer: a buyer is made on verify. */
    async requestOtp(
      body: OtpRequest,
      /** Where the buyer signs in: the mail wears its look. Null: Omza itself. */
      shop: { id: string; name: string } | null = null
    ): Promise<Identifier> {
      const id = identifierOf(body);
      if (id.channel === "whatsapp" && !opts.whatsapp) {
        throw new AppError(503, MESSAGES_BUYERS.whatsappOff);
      }
      const now = new Date();
      // system: buyers, sessions and login codes are platform-wide.
      await withSystem(db, async (tx) => {
        const since = new Date(now.getTime() - WINDOW_MS);
        const recent = await repo.countRecentCodes(tx, id.channel, id.destination, since);
        if (recent >= REQUESTS_PER_WINDOW) throw new AppError(429, MESSAGES_BUYERS.tooMany);
        const code = newOtpCode();
        await repo.insertCode(tx, {
          ...id,
          codeHash: hashToken(code),
          expiresAt: new Date(now.getTime() + opts.otpTtlSeconds * 1000),
        });
        const minutes = Math.max(1, Math.round(opts.otpTtlSeconds / 60));
        await enqueue(tx, {
          shopId: shop?.id ?? null,
          topic: "notification.send",
          payload:
            id.channel === "whatsapp"
              ? {
                  channel: "whatsapp",
                  to: id.destination,
                  subject: "Kode masuk Omza",
                  text: `Kode masuk Anda: ${code}\nBerlaku ${minutes} menit. Jangan bagikan kode ini kepada siapa pun.`,
                }
              : mailPayload(id.destination, `Kode masuk ${shop?.name ?? "Omza"}`, {
                  title: "Kode masuk",
                  intro: "Ketik kode ini di halaman masuk untuk melihat pesananmu.",
                  code,
                  note: `Berlaku ${minutes} menit. Jangan bagikan kode ini ke siapa pun. Kalau kamu tidak memintanya, abaikan saja email ini.`,
                }),
        });
      });
      return id;
    },

    /** Signs in by a code: the email's buyer (made if new), or the verified phone's buyer. */
    async verifyOtp(body: OtpVerify): Promise<BuyerSession> {
      const id = identifierOf(body);
      const now = new Date();
      const codeId = await check(id, body.code, now);
      // system: buyers, sessions and login codes are platform-wide.
      return withSystem(db, async (tx) => {
        await consume(tx, codeId, now);
        const buyer =
          id.channel === "email"
            ? await repo.upsertBuyerByEmail(tx, id.destination)
            : ((await repo.buyerByPhone(tx, id.destination)) ??
              (await repo.insertBuyerByPhone(tx, id.destination)));
        return startSession(tx, buyer.id, now);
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
