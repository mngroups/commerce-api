import { and, count, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type BuyerRow,
  buyerSessions,
  buyers,
  type OTP_CHANNELS,
  otpCodes,
} from "../../db/schema/index.js";

export type OtpChannel = (typeof OTP_CHANNELS)[number];

/** Queries only. Buyers, sessions and codes are platform-wide (not RLS-scoped). */
export const buyersRepository = {
  async countRecentCodes(
    tx: Db,
    channel: OtpChannel,
    destination: string,
    since: Date
  ): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(otpCodes)
      .where(
        and(
          eq(otpCodes.channel, channel),
          eq(otpCodes.destination, destination),
          gt(otpCodes.createdAt, since)
        )
      );
    return row?.n ?? 0;
  },

  async insertCode(
    tx: Db,
    v: { channel: OtpChannel; destination: string; codeHash: string; expiresAt: Date }
  ) {
    await tx.insert(otpCodes).values(v);
  },

  async latestLiveCode(tx: Db, channel: OtpChannel, destination: string, now: Date) {
    const [row] = await tx
      .select()
      .from(otpCodes)
      .where(
        and(
          eq(otpCodes.channel, channel),
          eq(otpCodes.destination, destination),
          isNull(otpCodes.consumedAt),
          gt(otpCodes.expiresAt, now)
        )
      )
      .orderBy(desc(otpCodes.createdAt))
      .limit(1);
    return row ?? null;
  },

  /** Counts one attempt unless the code is already used up; false when it was. */
  async spendAttempt(tx: Db, id: string, max: number): Promise<boolean> {
    const rows = await tx
      .update(otpCodes)
      .set({ attempts: sql`${otpCodes.attempts} + 1` })
      .where(and(eq(otpCodes.id, id), lt(otpCodes.attempts, max)))
      .returning({ id: otpCodes.id });
    return rows.length > 0;
  },

  async consumeCode(tx: Db, id: string, now: Date): Promise<boolean> {
    const rows = await tx
      .update(otpCodes)
      .set({ consumedAt: now })
      .where(and(eq(otpCodes.id, id), isNull(otpCodes.consumedAt)))
      .returning({ id: otpCodes.id });
    return rows.length > 0;
  },

  async buyerByEmail(tx: Db, email: string): Promise<BuyerRow | null> {
    const [row] = await tx.select().from(buyers).where(eq(buyers.email, email)).limit(1);
    return row ?? null;
  },

  async buyerByPhone(tx: Db, e164: string): Promise<BuyerRow | null> {
    const [row] = await tx.select().from(buyers).where(eq(buyers.phoneE164, e164)).limit(1);
    return row ?? null;
  },

  /** A new phone-only buyer; the verified number is also their contact phone. */
  async insertBuyerByPhone(tx: Db, e164: string): Promise<BuyerRow> {
    const [row] = await tx
      .insert(buyers)
      .values({ phoneE164: e164, phone: e164, phoneVerified: true })
      .returning();
    return row as BuyerRow;
  },

  async upsertBuyerByEmail(tx: Db, email: string): Promise<BuyerRow> {
    const [row] = await tx
      .insert(buyers)
      .values({ email })
      .onConflictDoUpdate({ target: buyers.email, set: { email } })
      .returning();
    return row as BuyerRow;
  },

  async insertSession(tx: Db, v: { buyerId: string; tokenHash: string; expiresAt: Date }) {
    await tx.insert(buyerSessions).values(v);
  },

  async buyerBySession(tx: Db, tokenHash: string, now: Date): Promise<BuyerRow | null> {
    const [row] = await tx
      .select({ buyer: buyers })
      .from(buyerSessions)
      .innerJoin(buyers, eq(buyers.id, buyerSessions.buyerId))
      .where(and(eq(buyerSessions.tokenHash, tokenHash), gt(buyerSessions.expiresAt, now)))
      .limit(1);
    return row?.buyer ?? null;
  },

  async deleteSession(tx: Db, tokenHash: string) {
    await tx.delete(buyerSessions).where(eq(buyerSessions.tokenHash, tokenHash));
  },

  async updateBuyer(
    tx: Db,
    id: string,
    patch: {
      name?: string | null;
      phone?: string | null;
      phoneVerified?: boolean;
      email?: string | null;
      phoneE164?: string | null;
    }
  ): Promise<BuyerRow> {
    const [row] = await tx.update(buyers).set(patch).where(eq(buyers.id, id)).returning();
    return row as BuyerRow;
  },
};
