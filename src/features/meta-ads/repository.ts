import { and, between, eq, ne, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type AdSpendDailyRow,
  adSpendDaily,
  type MetaAdConnectionRow,
  type MetaAdConnectionStatus,
  metaAdConnections,
} from "../../db/schema/index.js";

export type SpendRow = Omit<AdSpendDailyRow, "shopId" | "adAccountId" | "fetchedAt">;

export type ConnectionInput = {
  shopId: string;
  status: MetaAdConnectionStatus;
  tokenSealed: string;
  tokenExpiresAt: Date | null;
  connectedBy: string;
};

export type AccountInput = {
  id: string;
  name: string;
  currency: string;
  timezoneName: string;
};

/** Queries only. Callers wrap them in `withShop` (or `withSystem` for `dueConnections`). */
export const metaAdsRepository = {
  async get(tx: Db, shopId: string): Promise<MetaAdConnectionRow | null> {
    const [row] = await tx
      .select()
      .from(metaAdConnections)
      .where(eq(metaAdConnections.shopId, shopId));
    return row ?? null;
  },

  /** New login or reconnect: replaces the token, keeps an account already picked. */
  async upsertConnection(tx: Db, row: ConnectionInput): Promise<void> {
    const login = {
      status: row.status,
      tokenSealed: row.tokenSealed,
      tokenExpiresAt: row.tokenExpiresAt,
      connectedBy: row.connectedBy,
      connectedAt: new Date(),
      lastError: null,
    };
    await tx
      .insert(metaAdConnections)
      .values({ shopId: row.shopId, ...login })
      .onConflictDoUpdate({ target: metaAdConnections.shopId, set: login });
  },

  /** The same account picked again: back to active, spend window untouched. */
  async activate(tx: Db, shopId: string): Promise<void> {
    await tx
      .update(metaAdConnections)
      .set({ status: "active", lastError: null })
      .where(eq(metaAdConnections.shopId, shopId));
  },

  /** A reconnect that lost its account: nothing of the old account stays. */
  async clearAccount(tx: Db, shopId: string): Promise<void> {
    await tx
      .update(metaAdConnections)
      .set({
        adAccountId: null,
        adAccountName: null,
        currency: null,
        timezoneName: null,
        lastSyncedAt: null,
        spendSince: null,
      })
      .where(eq(metaAdConnections.shopId, shopId));
  },

  /** Picks the ad account: the connection turns active and starts fresh (no sync yet). */
  async setAccount(tx: Db, shopId: string, account: AccountInput): Promise<void> {
    await tx
      .update(metaAdConnections)
      .set({
        status: "active",
        adAccountId: account.id,
        adAccountName: account.name,
        currency: account.currency,
        timezoneName: account.timezoneName,
        lastSyncedAt: null,
        lastError: null,
        spendSince: null,
      })
      .where(eq(metaAdConnections.shopId, shopId));
  },

  /**
   * `spendSince` is kept once set: it is the first day we ever held spend for. `reset` overwrites
   * it, for a sync whose window no longer reaches back to the last one (a long gap).
   */
  async markSynced(
    tx: Db,
    shopId: string,
    at: Date,
    spendSince: string,
    reset = false
  ): Promise<void> {
    await tx
      .update(metaAdConnections)
      .set({
        lastSyncedAt: at,
        lastError: null,
        spendSince: reset
          ? sql`${spendSince}::date`
          : sql`coalesce(${metaAdConnections.spendSince}, ${spendSince}::date)`,
      })
      .where(eq(metaAdConnections.shopId, shopId));
  },

  /** `expectedToken`: only mark the connection still holding that sealed token (not a fresh reconnect). */
  async markError(
    tx: Db,
    shopId: string,
    message: string,
    reconnect: boolean,
    expectedToken?: string
  ): Promise<void> {
    await tx
      .update(metaAdConnections)
      .set({
        lastError: message.slice(0, 200),
        ...(reconnect ? { status: "reconnect" as const } : {}),
      })
      .where(
        and(
          eq(metaAdConnections.shopId, shopId),
          expectedToken ? eq(metaAdConnections.tokenSealed, expectedToken) : undefined
        )
      );
  },

  /** Disconnect: the connection and every spend row of the shop. */
  async remove(tx: Db, shopId: string): Promise<void> {
    await tx.delete(adSpendDaily).where(eq(adSpendDaily.shopId, shopId));
    await tx.delete(metaAdConnections).where(eq(metaAdConnections.shopId, shopId));
  },

  /** Swaps one account's rows in `[since, until]` (account-local dates, `YYYY-MM-DD`). */
  async replaceSpend(
    tx: Db,
    shopId: string,
    accountId: string,
    since: string,
    until: string,
    rows: SpendRow[]
  ): Promise<void> {
    await tx
      .delete(adSpendDaily)
      .where(
        and(
          eq(adSpendDaily.shopId, shopId),
          eq(adSpendDaily.adAccountId, accountId),
          between(adSpendDaily.date, since, until)
        )
      );
    const fetchedAt = new Date();
    for (let i = 0; i < rows.length; i += 500) {
      await tx
        .insert(adSpendDaily)
        .values(
          rows.slice(i, i + 500).map((r) => ({ ...r, shopId, adAccountId: accountId, fetchedAt }))
        );
    }
  },

  /** A reconnect that lost its account: no spend of the shop stays. */
  async deleteAllSpend(tx: Db, shopId: string): Promise<void> {
    await tx.delete(adSpendDaily).where(eq(adSpendDaily.shopId, shopId));
  },

  /** After the seller switches account: the old account's rows go. */
  async deleteSpendExcept(tx: Db, shopId: string, accountId: string): Promise<void> {
    await tx
      .delete(adSpendDaily)
      .where(and(eq(adSpendDaily.shopId, shopId), ne(adSpendDaily.adAccountId, accountId)));
  },

  /** Connections the sync should visit. Runs in `withSystem`: spans shops. */
  async dueConnections(tx: Db): Promise<MetaAdConnectionRow[]> {
    return tx
      .select()
      .from(metaAdConnections)
      .where(and(eq(metaAdConnections.status, "active"), eq(metaAdConnections.currency, "IDR")));
  },
};
