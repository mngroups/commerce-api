import { eq } from "drizzle-orm";
import {
  type MetaMarketing,
  type MetaSpendRow,
  MetaTokenError,
} from "../adapters/ads/meta-marketing.js";
import type { Db } from "../db/client.js";
import { type MetaAdConnectionRow, shops } from "../db/schema/index.js";
import { withShop, withSystem } from "../db/with-shop.js";
import { metaAdsBlock } from "../features/meta-ads/eligibility.js";
import { MESSAGES_META_ADS } from "../features/meta-ads/messages.js";
import { metaAdsRepository as repo, type SpendRow } from "../features/meta-ads/repository.js";
import { hasFeature } from "../features/plans/service.js";
import type { SecretBox } from "../lib/secret-box.js";

const BATCH = 20;
/** Cron services give a call about 30 s; the rest of the batch waits for the next run. */
const BUDGET_MS = 20_000;
/** First sync reaches back 90 days (today included); later ones re-read the last 28 days. */
const FIRST_DAYS = 89;
const LATER_DAYS = 27;
const DAY_MS = 86_400_000;

export type MetaAdsSyncDeps = {
  db: Db;
  box: SecretBox | null;
  /** `null` when the Meta app is not set up. */
  meta: MetaMarketing | null;
  env: { META_ADS_SHOP_IDS: string[] };
  /** Same meaning as in the routes: a single-shop deployment has no plan limits. */
  singleShopId?: string;
  log?: { warn(obj: object, msg: string): void };
};

/** `YYYY-MM-DD` of `now` in an IANA zone (the ad account's), UTC when the zone is unknown. */
export function dateIn(now: Date, timeZone: string | null): string {
  const format = (tz: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  try {
    return format(timeZone || "UTC");
  } catch {
    return format("UTC");
  }
}

const minusDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);

/**
 * Where this sync starts reading. A first sync reads 90 days; a later one re-reads 28 days, or
 * reaches back to the day before the last sync when a reconnect left a longer gap. A gap beyond
 * 90 days cannot be covered: it counts as a first sync and `reset` moves `spend_since` up.
 */
function windowStart(today: string, c: MetaAdConnectionRow): { since: string; reset: boolean } {
  const floor = minusDays(today, FIRST_DAYS);
  if (!c.lastSyncedAt) return { since: floor, reset: false };
  const wanted = minusDays(dateIn(c.lastSyncedAt, c.timezoneName), 1);
  const since = [minusDays(today, LATER_DAYS), wanted].sort()[0] as string;
  return since < floor ? { since: floor, reset: true } : { since, reset: false };
}

const toRow = (r: MetaSpendRow): SpendRow => ({
  date: r.date,
  adId: r.ad_id,
  adName: r.ad_name,
  adsetId: r.adset_id,
  adsetName: r.adset_name,
  campaignId: r.campaign_id,
  campaignName: r.campaign_name,
  spend: r.spend,
  currency: r.currency,
});

/**
 * Pulls ad spend from Meta for every active IDR connection (or just `opts.shopId`) and replaces
 * the synced window. Meta is called outside any transaction. Answers how many shops synced.
 */
export async function syncMetaAds(
  deps: MetaAdsSyncDeps,
  now: Date,
  opts: { shopId?: string } = {}
): Promise<number> {
  const { db, box, meta, env, log } = deps;
  if (!meta || !box) return 0;
  // system: finds due connections across shops; each is then handled inside its own shop.
  const all = await withSystem(db, (tx) => repo.dueConnections(tx));
  const due = all
    .filter((c) => !opts.shopId || c.shopId === opts.shopId)
    .sort((a, b) => (a.lastSyncedAt?.getTime() ?? 0) - (b.lastSyncedAt?.getTime() ?? 0))
    .slice(0, BATCH);
  const startedAt = Date.now();
  let done = 0;
  for (const conn of due) {
    if (Date.now() - startedAt > BUDGET_MS) break;
    try {
      if (await syncOne(deps, conn, now)) done++;
    } catch (err) {
      log?.warn({ err, shopId: conn.shopId }, "meta ads spend not synced");
    }
  }
  return done;

  async function syncOne(d: MetaAdsSyncDeps, c: MetaAdConnectionRow, at: Date): Promise<boolean> {
    const shopId = c.shopId;
    const eligible = await withShop(db, shopId, async (tx) => {
      const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId));
      if (!shop) return false;
      if (metaAdsBlock({ env, shop, configured: true })) return false;
      return hasFeature(tx, shopId, "ads_report", { singleShop: Boolean(d.singleShopId) });
    });
    if (!eligible || !c.adAccountId) return false;
    if (c.tokenExpiresAt && c.tokenExpiresAt.getTime() <= at.getTime()) {
      await withShop(db, shopId, (tx) =>
        repo.markError(tx, shopId, MESSAGES_META_ADS.reconnect, true, c.tokenSealed)
      );
      return false;
    }
    const accountId = c.adAccountId;
    const today = dateIn(at, c.timezoneName);
    const { since, reset } = windowStart(today, c);
    let rows: SpendRow[];
    try {
      const token = (box as SecretBox).open(c.tokenSealed);
      rows = (await (meta as MetaMarketing).spend(token, accountId, since, today)).map(toRow);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Gagal mengambil biaya";
      await withShop(db, shopId, (tx) =>
        repo.markError(tx, shopId, message, err instanceof MetaTokenError, c.tokenSealed)
      );
      d.log?.warn({ shopId, err: message }, "meta ads spend not fetched");
      return false;
    }
    await withShop(db, shopId, async (tx) => {
      // The seller may have switched account or disconnected while Meta was answering.
      const current = await repo.get(tx, shopId);
      if (!current || current.adAccountId !== accountId) return;
      await repo.replaceSpend(tx, shopId, accountId, since, today, rows);
      await repo.markSynced(tx, shopId, at, since, reset);
    });
    return true;
  }
}
