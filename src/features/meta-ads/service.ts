import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import {
  type MetaAdAccount,
  MetaApiError,
  type MetaMarketing,
  MetaTokenError,
} from "../../adapters/ads/meta-marketing.js";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { type MetaAdConnectionRow, type ShopRow, shops } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { signMetaState, verifyMetaState } from "../../lib/meta-state.js";
import type { SecretBox } from "../../lib/secret-box.js";
import { MESSAGES_MARKETING_SERVICE } from "../marketing/service.js";
import { hasFeature, MESSAGES_PLANS } from "../plans/service.js";
import { type MetaAdsBlock, metaAdsBlock } from "./eligibility.js";
import { MESSAGES_META_ADS } from "./messages.js";
import { metaAdsRepository as repo } from "./repository.js";
import type { MetaStatus } from "./schema.js";

export type MetaAdsDeps = {
  /** `null` when `META_APP_ID` is unset. */
  client: MetaMarketing | null;
  box: SecretBox | null;
  env: {
    META_ADS_SHOP_IDS: string[];
    META_APP_SECRET?: string;
    PUBLIC_API_URL?: string;
    ADMIN_BASE_URL?: string;
  };
  singleShopId?: string;
  log?: { warn(obj: object, msg: string): void };
  now?: () => Date;
};

const BLOCK_STATUS: Record<MetaAdsBlock, number> = {
  notConfigured: 503,
  notAvailable: 403,
  sandbox: 403,
};

const toStatus = (row: MetaAdConnectionRow | null, available: boolean): MetaStatus => ({
  available,
  status: row?.status ?? "none",
  ad_account:
    row?.adAccountId && row.adAccountName && row.currency
      ? { id: row.adAccountId, name: row.adAccountName, currency: row.currency }
      : null,
  currency_supported: !row?.currency || row.currency === "IDR",
  token_expires_at: row?.tokenExpiresAt?.toISOString() ?? null,
  last_synced_at: row?.lastSyncedAt?.toISOString() ?? null,
  spend_since: row?.spendSince ?? null,
  last_error: row?.lastError ?? null,
});

export function createMetaAdsService(db: Db, deps: MetaAdsDeps) {
  const { client, box, env } = deps;
  const limitOpts = { singleShop: Boolean(deps.singleShopId) };
  const now = () => (deps.now ? deps.now() : new Date());
  const configured = Boolean(client && env.META_APP_SECRET && env.PUBLIC_API_URL);
  const redirectUri = `${env.PUBLIC_API_URL}/v1/ads/meta/callback`;

  const shopOf = async (tx: Db, shopId: string): Promise<ShopRow | null> => {
    const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId));
    return shop ?? null;
  };
  const blockOf = (shop: ShopRow) => metaAdsBlock({ env, shop, configured });
  const refuse = (block: MetaAdsBlock): never => {
    throw new AppError(BLOCK_STATUS[block], MESSAGES_META_ADS[block]);
  };
  const needPlan = async (tx: Db, shopId: string) => {
    if (!(await hasFeature(tx, shopId, "ads_report", limitOpts))) {
      throw new AppError(403, MESSAGES_PLANS.adsReport);
    }
  };
  const needBox = () => {
    if (!box) throw new AppError(503, MESSAGES_MARKETING_SERVICE.noBox);
    return box;
  };
  /** Plan gate, then the rollout and sandbox gates, for the routes that talk to Meta. */
  const gate = async (tx: Db, shopId: string) => {
    await needPlan(tx, shopId);
    const shop = await shopOf(tx, shopId);
    if (!shop) throw new AppError(404, MESSAGES_MARKETING_SERVICE.notFound);
    const block = blockOf(shop);
    if (block) refuse(block);
  };

  /** The connection and its opened token, read before any Meta call (never inside it). */
  async function connectionOf(caller: ShopCaller) {
    return withShop(db, caller.shopId, async (tx) => {
      await gate(tx, caller.shopId);
      const row = await repo.get(tx, caller.shopId);
      if (!row) throw new AppError(409, MESSAGES_META_ADS.notConnected);
      return row;
    });
  }

  async function reconnectOnTokenError(shopId: string, err: unknown): Promise<never> {
    if (err instanceof MetaTokenError) {
      await withShop(db, shopId, (tx) =>
        repo.markError(tx, shopId, MESSAGES_META_ADS.reconnect, true)
      );
      throw new AppError(409, MESSAGES_META_ADS.reconnect);
    }
    if (err instanceof MetaApiError) throw new AppError(502, MESSAGES_META_ADS.metaDown);
    throw err;
  }

  const accountsOf = async (caller: ShopCaller, row: MetaAdConnectionRow) => {
    const token = needBox().open(row.tokenSealed);
    try {
      return await (client as MetaMarketing).adAccounts(token);
    } catch (err) {
      return reconnectOnTokenError(caller.shopId, err);
    }
  };

  return {
    async status(caller: ShopCaller): Promise<MetaStatus> {
      return withShop(db, caller.shopId, async (tx) => {
        await needPlan(tx, caller.shopId);
        const shop = await shopOf(tx, caller.shopId);
        const row = await repo.get(tx, caller.shopId);
        return toStatus(row, shop !== null && blockOf(shop) === null);
      });
    },

    async connect(caller: ShopCaller): Promise<{ url: string }> {
      await withShop(db, caller.shopId, async (tx) => {
        await gate(tx, caller.shopId);
        needBox();
      });
      const state = signMetaState(
        env.META_APP_SECRET as string,
        { shopId: caller.shopId, userId: caller.userId },
        now()
      );
      return { url: (client as MetaMarketing).authorizeUrl(state, redirectUri) };
    },

    /**
     * Meta sends the browser back here with no login: this only hands `code` and `state` to the
     * admin, which finishes the link as the signed-in seller (`complete`). Stores nothing, calls
     * no one.
     */
    callbackRedirect(q: { code?: string; state?: string; error?: string }): string {
      const base = (env.ADMIN_BASE_URL ?? "").replace(/\/+$/, "");
      if (q.error) return `${base}/iklan?meta=cancelled`;
      if (!q.code || !q.state) return `${base}/iklan?meta=error`;
      const params = new URLSearchParams({ meta: "complete", code: q.code, state: q.state });
      return `${base}/iklan?${params}`;
    },

    /** Finishes the OAuth link, only for the staff member and shop that started it. */
    async complete(
      caller: ShopCaller,
      body: { code: string; state: string }
    ): Promise<{ result: "connected" | "pick"; status: MetaStatus }> {
      const who = configured
        ? verifyMetaState(env.META_APP_SECRET as string, body.state, now())
        : null;
      const before = await withShop(db, caller.shopId, async (tx) => {
        await gate(tx, caller.shopId);
        needBox();
        return repo.get(tx, caller.shopId);
      });
      if (!who || who.shopId !== caller.shopId || who.userId !== caller.userId) {
        throw new AppError(403, MESSAGES_META_ADS.wrongSession);
      }
      const meta = client as MetaMarketing;
      let token: string;
      let expiresAt: Date | null;
      let accounts: MetaAdAccount[];
      try {
        ({ token, expiresAt } = await meta.exchangeCode(body.code, redirectUri));
        accounts = await meta.adAccounts(token);
      } catch (err) {
        deps.log?.warn(
          { shopId: caller.shopId, err: err instanceof Error ? err.message : "unknown" },
          "meta connect failed"
        );
        throw new AppError(502, MESSAGES_META_ADS.metaDown);
      }
      const known = before?.adAccountId
        ? accounts.find((a) => a.id === before.adAccountId)
        : undefined;
      const tokenSealed = needBox().seal(token);
      return withShop(db, caller.shopId, async (tx) => {
        await repo.upsertConnection(tx, {
          shopId: caller.shopId,
          status: known ? "active" : "pending_account",
          tokenSealed,
          tokenExpiresAt: expiresAt,
          connectedBy: caller.userId,
        });
        if (!known) {
          await repo.clearAccount(tx, caller.shopId);
          await repo.deleteAllSpend(tx, caller.shopId);
        } else if (known.currency === "IDR") {
          await enqueue(tx, {
            shopId: caller.shopId,
            topic: "meta_ads.sync",
            payload: { shopId: caller.shopId },
          });
        }
        const status = toStatus(await repo.get(tx, caller.shopId), true);
        return { result: known ? ("connected" as const) : ("pick" as const), status };
      });
    },

    async accounts(caller: ShopCaller): Promise<MetaAdAccount[]> {
      return accountsOf(caller, await connectionOf(caller));
    },

    async pickAccount(caller: ShopCaller, adAccountId: string): Promise<MetaStatus> {
      const row = await connectionOf(caller);
      const account = (await accountsOf(caller, row)).find((a) => a.id === adAccountId);
      if (!account) throw new AppError(422, MESSAGES_META_ADS.unknownAccount);
      return withShop(db, caller.shopId, async (tx) => {
        const current = await repo.get(tx, caller.shopId);
        if (!current) throw new AppError(409, MESSAGES_META_ADS.notConnected);
        const changed = current.adAccountId !== account.id;
        if (changed) {
          await repo.setAccount(tx, caller.shopId, {
            id: account.id,
            name: account.name,
            currency: account.currency,
            timezoneName: account.timezone_name,
          });
        } else if (current.status !== "active") {
          await repo.activate(tx, caller.shopId);
        }
        if (changed) await repo.deleteSpendExcept(tx, caller.shopId, account.id);
        if (account.currency === "IDR") {
          await enqueue(tx, {
            shopId: caller.shopId,
            topic: "meta_ads.sync",
            payload: { shopId: caller.shopId },
          });
        }
        return toStatus(await repo.get(tx, caller.shopId), true);
      });
    },

    async disconnect(caller: ShopCaller): Promise<MetaStatus> {
      return withShop(db, caller.shopId, async (tx) => {
        // No plan or rollout gate: a downgraded or de-listed shop can still remove its token.
        await repo.remove(tx, caller.shopId);
        const shop = await shopOf(tx, caller.shopId);
        return toStatus(null, shop !== null && blockOf(shop) === null);
      });
    },
  };
}

export type MetaAdsService = ReturnType<typeof createMetaAdsService>;
