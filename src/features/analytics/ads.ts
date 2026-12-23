import type { OrderAdClick } from "../../db/schema/index.js";

/** Events of one `(campaign, ad, source)` combination, counted by `adSessions`. */
export type AdSessionRow = {
  campaignId: string | null;
  campaign: string | null;
  adId: string | null;
  content: string | null;
  /** The raw, lower-cased `utm_source` (not the traffic-source enum). */
  source: string | null;
  sessions: number;
  addToCart: number;
  lastSeen: Date;
};

/** One paid own-store order that came from an ad click. */
export type AdOrderRow = { adClick: OrderAdClick; paidAt: Date; total: number };

type Counts = { sessions: number; add_to_cart: number; paid_orders: number; revenue: number };

export type AdsAd = Counts & {
  key: string;
  ad_id: string | null;
  name: string | null;
  ads_manager_url: string | null;
};

export type AdsCampaign = Counts & {
  key: string;
  campaign_id: string | null;
  name: string | null;
  source: string | null;
  ads_manager_url: string | null;
  ads: AdsAd[];
};

const META_SOURCES = new Set(["facebook", "fb", "instagram", "ig", "meta"]);
const NUMERIC_ID = /^\d{5,25}$/;
const MANAGER = "https://adsmanager.facebook.com/adsmanager/manage";

/** A Meta Ads Manager deep link, or null for another network or an id that is not numeric. */
export function adsManagerUrl(
  kind: "campaign" | "ad",
  id: string | null,
  source: string | null
): string | null {
  if (!id || !NUMERIC_ID.test(id)) return null;
  if (!source || !META_SOURCES.has(source.toLowerCase())) return null;
  return kind === "ad"
    ? `${MANAGER}/ads?selected_ad_ids=${id}`
    : `${MANAGER}/campaigns?selected_campaign_ids=${id}`;
}

/** One session or order row, reduced to what grouping needs. */
type Entry = {
  campaignId: string | null;
  campaign: string | null;
  adId: string | null;
  content: string | null;
  source: string | null;
  at: number;
  add: Counts;
};

/** A value that remembers the newest non-null one offered. */
class Latest {
  value: string | null = null;
  private at = -Infinity;
  offer(value: string | null, at: number) {
    if (value !== null && at >= this.at) {
      this.value = value;
      this.at = at;
    }
  }
}

type Acc = Counts & {
  name: Latest;
  source: Latest;
  id: Latest;
};

const empty = (): Acc => ({
  sessions: 0,
  add_to_cart: 0,
  paid_orders: 0,
  revenue: 0,
  name: new Latest(),
  source: new Latest(),
  id: new Latest(),
});

function take(acc: Acc, e: Entry, name: string | null, id: string | null) {
  acc.sessions += e.add.sessions;
  acc.add_to_cart += e.add.add_to_cart;
  acc.paid_orders += e.add.paid_orders;
  acc.revenue += e.add.revenue;
  acc.name.offer(name, e.at);
  acc.id.offer(id, e.at);
  acc.source.offer(e.source, e.at);
}

const bySales = (a: Counts & { name: string | null }, b: Counts & { name: string | null }) =>
  b.revenue - a.revenue || b.sessions - a.sessions || (a.name ?? "").localeCompare(b.name ?? "");

/**
 * Invariant: a session's source tags (utm_campaign, utm_content, ad_id, campaign_id) are fixed at
 * landing by the storefront beacon, so per-group distinct session counts add up exactly. A second
 * ad click inside one session can count the visit under the first ad and the order under the
 * second (accepted, rare).
 *
 * Folds session rows and paid orders into campaigns, each with its ads. An ad is its `ad_id`
 * (or `utm_campaign|utm_content` without one), a campaign its `campaign_id` (or `utm_campaign`);
 * a renamed ad stays one row and shows its newest name. Sorted by revenue, sessions, name.
 */
export function groupAds(sessions: AdSessionRow[], orders: AdOrderRow[]): AdsCampaign[] {
  const entries: Entry[] = [
    ...sessions.map((s) => ({
      campaignId: s.campaignId,
      campaign: s.campaign,
      adId: s.adId,
      content: s.content,
      source: s.source?.toLowerCase() ?? null,
      at: s.lastSeen.getTime(),
      add: { sessions: s.sessions, add_to_cart: s.addToCart, paid_orders: 0, revenue: 0 },
    })),
    ...orders.map((o) => ({
      campaignId: o.adClick.campaign_id,
      campaign: o.adClick.utm_campaign,
      adId: o.adClick.ad_id,
      content: o.adClick.utm_content,
      source: o.adClick.utm_source?.toLowerCase() ?? null,
      at: o.paidAt.getTime(),
      add: { sessions: 0, add_to_cart: 0, paid_orders: 1, revenue: o.total },
    })),
  ];

  const campaigns = new Map<string, { acc: Acc; ads: Map<string, { acc: Acc }> }>();
  for (const e of entries) {
    const campaignKey = e.campaignId ?? e.campaign ?? "";
    const adKey = e.adId ?? `${e.campaign ?? ""}|${e.content ?? ""}`;
    const c = campaigns.get(campaignKey) ?? { acc: empty(), ads: new Map<string, { acc: Acc }>() };
    campaigns.set(campaignKey, c);
    take(c.acc, e, e.campaign, e.campaignId);
    const a = c.ads.get(adKey) ?? { acc: empty() };
    c.ads.set(adKey, a);
    take(a.acc, e, e.content, e.adId);
  }

  const counts = (a: Acc): Counts => ({
    sessions: a.sessions,
    add_to_cart: a.add_to_cart,
    paid_orders: a.paid_orders,
    revenue: a.revenue,
  });

  return [...campaigns]
    .map(([key, { acc, ads }]): AdsCampaign => {
      const source = acc.source.value;
      return {
        key,
        campaign_id: acc.id.value,
        name: acc.name.value,
        source,
        ...counts(acc),
        ads_manager_url: adsManagerUrl("campaign", acc.id.value, source),
        ads: [...ads]
          .map(
            ([adKey, { acc: ad }]): AdsAd => ({
              key: adKey,
              ad_id: ad.id.value,
              name: ad.name.value,
              ...counts(ad),
              ads_manager_url: adsManagerUrl("ad", ad.id.value, ad.source.value),
            })
          )
          .sort(bySales),
      };
    })
    .sort(bySales);
}
