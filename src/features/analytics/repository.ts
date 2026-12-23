import { and, count, desc, eq, gte, isNotNull, lt, lte, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  aiCrawlDaily as crawls,
  analyticsEvents as e,
  orders,
  products,
  salesChannels,
} from "../../db/schema/index.js";
import type { ShopTimezone } from "../../lib/local-time.js";

const n = (q: ReturnType<typeof sql>) => sql<number>`${q}`.mapWith(Number);
const visitors = () => n(sql`count(distinct ${e.visitorId})`);
const sessions = () => n(sql`count(distinct ${e.sessionId})`);
const eventsOf = (type: string) => n(sql`count(*) filter (where ${e.type} = ${type})`);
const sessionsWith = (type: string) =>
  n(sql`count(distinct ${e.sessionId}) filter (where ${e.type} = ${type})`);
/** `YYYY-MM-DD` of `at` in the shop's zone (a fixed list of zones, so safe to inline). */
const localDay = (at: typeof e.occurredAt | typeof orders.paidAt, tz: ShopTimezone) =>
  sql<string>`to_char(${at} at time zone ${sql.raw(`'${tz}'`)}, 'YYYY-MM-DD')`;

const inEvents = (from: Date, to: Date) => and(gte(e.occurredAt, from), lt(e.occurredAt, to));
/** Paid in `[from, to)` through the shop's own online store, the only channel the beacon sees. */
const paidIn = (from: Date, to: Date) =>
  and(gte(orders.paidAt, from), lt(orders.paidAt, to), eq(salesChannels.type, "own_store"));
const channelOf = eq(salesChannels.id, orders.channelId);

/** Queries only; callers pass a withShop transaction, so RLS scopes every row. */
export const analyticsRepository = {
  async productExists(tx: Db, id: string): Promise<boolean> {
    const [row] = await tx.select({ id: products.id }).from(products).where(eq(products.id, id));
    return Boolean(row);
  },

  async insert(tx: Db, row: typeof e.$inferInsert): Promise<void> {
    await tx.insert(e).values(row);
  },

  /** When the shop's first event arrived, or null before any. */
  async firstEventAt(tx: Db): Promise<Date | null> {
    const [row] = await tx.select({ at: sql<Date | null>`min(${e.occurredAt})` }).from(e);
    const at = row?.at ?? null;
    return at === null ? null : new Date(at);
  },

  async eventTotals(tx: Db, from: Date, to: Date) {
    const [row] = await tx
      .select({
        visitors: visitors(),
        sessions: sessions(),
        pageViews: eventsOf("page_view"),
        productViews: sessionsWith("view_item"),
        addToCart: sessionsWith("add_to_cart"),
        checkout: sessionsWith("begin_checkout"),
      })
      .from(e)
      .where(inEvents(from, to));
    return row!;
  },

  async paidTotals(tx: Db, from: Date, to: Date) {
    const [row] = await tx
      .select({ orders: count(), revenue: n(sql`coalesce(sum(${orders.total}), 0)`) })
      .from(orders)
      .innerJoin(salesChannels, channelOf)
      .where(paidIn(from, to));
    return row!;
  },

  eventsByDay(tx: Db, from: Date, to: Date, tz: ShopTimezone) {
    const date = localDay(e.occurredAt, tz);
    return tx
      .select({
        date,
        visitors: visitors(),
        sessions: sessions(),
        pageViews: eventsOf("page_view"),
        productViews: sessionsWith("view_item"),
        addToCart: sessionsWith("add_to_cart"),
        checkout: sessionsWith("begin_checkout"),
      })
      .from(e)
      .where(inEvents(from, to))
      .groupBy(date);
  },

  paidByDay(tx: Db, from: Date, to: Date, tz: ShopTimezone) {
    const date = localDay(orders.paidAt, tz);
    return tx
      .select({ date, orders: count(), revenue: n(sql`coalesce(sum(${orders.total}), 0)`) })
      .from(orders)
      .innerJoin(salesChannels, channelOf)
      .where(paidIn(from, to))
      .groupBy(date);
  },

  devices(tx: Db, from: Date, to: Date) {
    const v = visitors();
    return tx
      .select({ device: e.device, visitors: v })
      .from(e)
      .where(inEvents(from, to))
      .groupBy(e.device)
      .orderBy(desc(v), e.device);
  },

  sources(tx: Db, from: Date, to: Date) {
    const v = visitors();
    return tx
      .select({ source: e.source, visitors: v, sessions: sessions() })
      .from(e)
      .where(inEvents(from, to))
      .groupBy(e.source)
      .orderBy(desc(v), e.source);
  },

  /** The most viewed products still in the catalog. */
  topProducts(tx: Db, from: Date, to: Date, limit: number) {
    const views = eventsOf("view_item");
    return tx
      .select({
        productId: products.id,
        name: products.name,
        views,
        addToCart: eventsOf("add_to_cart"),
      })
      .from(e)
      .innerJoin(products, eq(products.id, e.productId))
      .where(and(inEvents(from, to), isNotNull(e.productId)))
      .groupBy(products.id, products.name)
      .orderBy(desc(views), products.name)
      .limit(limit);
  },

  /** Counts one more hit for the shop day, operator and page kind. */
  async upsertCrawl(tx: Db, row: Omit<typeof crawls.$inferInsert, "hits">): Promise<void> {
    await tx
      .insert(crawls)
      .values({ ...row, hits: 1 })
      .onConflictDoUpdate({
        target: [crawls.shopId, crawls.day, crawls.operator, crawls.pageKind],
        set: { hits: sql`${crawls.hits} + 1` },
      });
  },

  /** Hits per `by` over shop days `[fromDay, toDay]` (`YYYY-MM-DD`), most first. */
  crawlHits(
    tx: Db,
    by: "operator" | "pageKind" | "day",
    fromDay: string,
    toDay: string
  ): Promise<{ key: string; hits: number }[]> {
    const column =
      by === "operator" ? crawls.operator : by === "pageKind" ? crawls.pageKind : crawls.day;
    const hits = n(sql`coalesce(sum(${crawls.hits}), 0)`);
    return tx
      .select({ key: sql<string>`${column}::text`, hits })
      .from(crawls)
      .where(and(gte(crawls.day, fromDay), lte(crawls.day, toDay)))
      .groupBy(column)
      .orderBy(by === "day" ? column : desc(hits), column);
  },

  /** Crawl rows of days before `beforeDay`, every shop. Call inside withSystem. */
  async purgeCrawlsBefore(tx: Db, beforeDay: string): Promise<number> {
    const gone = await tx
      .delete(crawls)
      .where(lt(crawls.day, beforeDay))
      .returning({ shopId: crawls.shopId });
    return gone.length;
  },

  /** Rows older than `before`, every shop. Call inside withSystem. */
  async purgeBefore(tx: Db, before: Date): Promise<number> {
    const gone = await tx.delete(e).where(lt(e.occurredAt, before)).returning({ id: e.id });
    return gone.length;
  },
};
