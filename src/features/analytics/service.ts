import type { StoreEvent } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { ShopRow } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { localDate, localDayStart, type ShopTimezone } from "../../lib/local-time.js";
import { hasAdvancedAnalytics, MESSAGES_PLANS } from "../plans/service.js";
import { shopTimezone } from "../shops/timezone.js";
import { analyticsRepository as repo } from "./repository.js";
import type { Analytics, AnalyticsRange } from "./schema.js";
import { sourceOf } from "./source.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Events older than this are purged; the 90-day range is the longest a shop can see. */
export const ANALYTICS_RETENTION_DAYS = 90;
const TOP_PRODUCTS = 20;

/** `[from, to)` of the last `range` shop days, today included, and the period before it. */
function periods(now: Date, range: number, tz: ShopTimezone) {
  const to = new Date(localDayStart(now, tz).getTime() + DAY_MS);
  const from = new Date(to.getTime() - range * DAY_MS);
  return { from, to, prevFrom: new Date(from.getTime() - range * DAY_MS) };
}

const CSV_HEADER = [
  "date",
  "visitors",
  "sessions",
  "page_views",
  "product_views",
  "add_to_cart",
  "checkout",
  "orders",
  "revenue",
] as const;

export function createAnalyticsService(db: Db, opts: { singleShopId?: string } = {}) {
  const limitOpts = { singleShop: Boolean(opts.singleShopId) };

  /** The plan check and the shop's zone, both inside the caller's shop. */
  const context = async (tx: Db, shopId: string) => ({
    tz: await shopTimezone(tx, shopId),
    advanced: await hasAdvancedAnalytics(tx, shopId, limitOpts),
  });

  /** One row per shop day in `[from, to)`, zero-filled, oldest first. */
  async function days(tx: Db, from: Date, to: Date, range: number, tz: ShopTimezone) {
    const [events, paid] = await Promise.all([
      repo.eventsByDay(tx, from, to, tz),
      repo.paidByDay(tx, from, to, tz),
    ]);
    const eventsOn = new Map(events.map((d) => [d.date, d]));
    const paidOn = new Map(paid.map((d) => [d.date, d]));
    return Array.from({ length: range }, (_, i) => {
      const date = localDate(new Date(from.getTime() + i * DAY_MS), tz);
      const ev = eventsOn.get(date);
      const p = paidOn.get(date);
      return {
        date,
        visitors: ev?.visitors ?? 0,
        sessions: ev?.sessions ?? 0,
        page_views: ev?.pageViews ?? 0,
        product_views: ev?.productViews ?? 0,
        add_to_cart: ev?.addToCart ?? 0,
        checkout: ev?.checkout ?? 0,
        orders: p?.orders ?? 0,
        revenue: p?.revenue ?? 0,
      };
    });
  }

  return {
    /**
     * Stores one storefront event for `shop`; silently drops it for a sandbox shop or a
     * product the shop does not have. `ownHost` is the host the request came in on.
     */
    async track(shop: ShopRow, event: StoreEvent, ownHost?: string): Promise<void> {
      if (shop.isSandbox) return;
      const ownHosts = [ownHost, shop.domain].filter((h): h is string => Boolean(h));
      await withShop(db, shop.id, async (tx) => {
        if (event.product_id && !(await repo.productExists(tx, event.product_id))) return;
        await repo.insert(tx, {
          shopId: shop.id,
          type: event.type,
          visitorId: event.visitor_id,
          sessionId: event.session_id,
          path: event.path,
          productId: event.product_id,
          referrerHost: event.referrer_host,
          utmSource: event.utm_source,
          utmMedium: event.utm_medium,
          utmCampaign: event.utm_campaign,
          source: sourceOf(event, ownHosts),
          device: event.device,
        });
      });
    },

    summary(caller: ShopCaller, range: AnalyticsRange, now: Date = new Date()): Promise<Analytics> {
      return withShop(db, caller.shopId, async (tx) => {
        const { tz, advanced } = await context(tx, caller.shopId);
        if (range === 90 && !advanced) throw new AppError(403, MESSAGES_PLANS.analyticsRange);
        const { from, to, prevFrom } = periods(now, range, tz);
        const [cur, prev, paid, paidPrev, daily, devices] = await Promise.all([
          repo.eventTotals(tx, from, to),
          repo.eventTotals(tx, prevFrom, from),
          repo.paidTotals(tx, from, to),
          repo.paidTotals(tx, prevFrom, from),
          days(tx, from, to, range, tz),
          repo.devices(tx, from, to),
        ]);
        // Conversion counts only orders paid once the beacon was running.
        const first = await repo.firstEventAt(tx);
        const tracked = async (a: Date, b: Date) => {
          if (!first || first >= b) return 0;
          return (await repo.paidTotals(tx, first > a ? first : a, b)).orders;
        };
        const [paidTracked, paidTrackedPrev] = await Promise.all([
          tracked(from, to),
          tracked(prevFrom, from),
        ]);
        const [sources, products] = advanced
          ? await Promise.all([
              repo.sources(tx, from, to),
              repo.topProducts(tx, from, to, TOP_PRODUCTS),
            ])
          : [null, null];
        const rate = (orders: number, sessions: number) =>
          sessions ? Math.min(1, orders / sessions) : 0;
        return {
          range,
          timezone: tz,
          advanced,
          tracking_since: first ? localDate(first, tz) : null,
          totals: {
            visitors: { value: cur.visitors, previous: prev.visitors },
            sessions: { value: cur.sessions, previous: prev.sessions },
            page_views: { value: cur.pageViews, previous: prev.pageViews },
            orders: { value: paid.orders, previous: paidPrev.orders },
            revenue: { value: paid.revenue, previous: paidPrev.revenue },
            conversion_rate: {
              value: rate(paidTracked, cur.sessions),
              previous: rate(paidTrackedPrev, prev.sessions),
            },
          },
          funnel: {
            sessions: cur.sessions,
            product_views: cur.productViews,
            add_to_cart: cur.addToCart,
            checkout: cur.checkout,
            paid: paidTracked,
          },
          daily: daily.map((d) => ({
            date: d.date,
            visitors: d.visitors,
            page_views: d.page_views,
            orders: d.orders,
            revenue: d.revenue,
          })),
          devices: devices.map((d) => ({ device: d.device, visitors: d.visitors })),
          sources: sources?.map((s) => ({ ...s })) ?? null,
          products:
            products?.map((p) => ({
              product_id: p.productId,
              name: p.name,
              views: p.views,
              add_to_cart: p.addToCart,
            })) ?? null,
        };
      });
    },

    /** One CSV row per shop day; needs `analytics_advanced`. */
    exportCsv(caller: ShopCaller, range: AnalyticsRange, now: Date = new Date()): Promise<string> {
      return withShop(db, caller.shopId, async (tx) => {
        const { tz, advanced } = await context(tx, caller.shopId);
        if (!advanced) throw new AppError(403, MESSAGES_PLANS.analyticsExport);
        const { from, to } = periods(now, range, tz);
        const rows = await days(tx, from, to, range, tz);
        const lines = [
          CSV_HEADER.join(","),
          ...rows.map((r) => CSV_HEADER.map((k) => r[k]).join(",")),
        ];
        return `${lines.join("\r\n")}\r\n`;
      });
    },
  };
}

/** The sweep's retention: drops events older than 90 days, every shop. */
export function purgeOldEvents(db: Db, now: Date = new Date()): Promise<number> {
  const before = new Date(now.getTime() - ANALYTICS_RETENTION_DAYS * DAY_MS);
  // system: platform-wide housekeeping across shops; it returns no shop data.
  return withSystem(db, (tx) => repo.purgeBefore(tx, before));
}

export type AnalyticsService = ReturnType<typeof createAnalyticsService>;
