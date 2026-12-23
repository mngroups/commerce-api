import { type AdOrderRow, type AdSessionRow, adsManagerUrl, groupAds } from "../ads.js";

const order = (
  extra: Partial<OrderClick> = {},
  paidAt = "2026-12-20",
  total = 100
): AdOrderRow => ({
  adClick: {
    utm_source: "facebook",
    utm_medium: "paid",
    utm_campaign: "Promo",
    utm_content: null,
    ad_id: null,
    campaign_id: null,
    clicked_at: "2026-12-19T00:00:00.000Z",
    ...extra,
  } as AdOrderRow["adClick"],
  paidAt: new Date(paidAt),
  total,
});
type OrderClick = Partial<AdOrderRow["adClick"]>;

const session = (extra: Partial<AdSessionRow> = {}): AdSessionRow => ({
  campaignId: null,
  campaign: "Promo",
  adId: null,
  content: null,
  source: "facebook",
  sessions: 3,
  addToCart: 1,
  lastSeen: new Date("2026-12-20"),
  ...extra,
});

describe("groupAds", () => {
  it("merges a renamed ad into one row with the newest name", () => {
    const [c] = groupAds(
      [],
      [
        order({ ad_id: "111", utm_content: "Lama" }, "2026-12-18"),
        order({ ad_id: "111", utm_content: "Baru" }, "2026-12-20"),
      ]
    );
    expect(c?.ads).toHaveLength(1);
    expect(c?.ads[0]).toMatchObject({ ad_id: "111", name: "Baru", paid_orders: 2, revenue: 200 });
  });

  it("keeps an ad that has sessions but no orders", () => {
    const [c] = groupAds([session({ adId: "222", content: "Video" })], []);
    expect(c?.ads[0]).toMatchObject({
      ad_id: "222",
      name: "Video",
      sessions: 3,
      add_to_cart: 1,
      paid_orders: 0,
      revenue: 0,
    });
  });

  it("groups by campaign and content without an ad id", () => {
    const [c] = groupAds(
      [session({ content: "A" }), session({ content: "B" })],
      [order({ utm_content: "A" })]
    );
    expect(c?.key).toBe("Promo");
    expect(c?.ads.map((a) => a.key).sort()).toEqual(["Promo|A", "Promo|B"]);
    expect(c?.ads[0]).toMatchObject({ key: "Promo|A", paid_orders: 1, ad_id: null });
  });

  it("keys a campaign by its id and sorts by revenue, then sessions, then name", () => {
    const list = groupAds(
      [
        session({ campaignId: "900001", campaign: "Zed", sessions: 1 }),
        session({ campaign: "Beta", sessions: 5 }),
        session({ campaign: "Alfa", sessions: 5 }),
        session({ campaign: "Kaya", sessions: 0 }),
      ],
      [order({ utm_campaign: "Kaya" }, "2026-12-20", 500)]
    );
    expect(list.map((c) => c.key)).toEqual(["Kaya", "Alfa", "Beta", "900001"]);
    expect(list[3]).toMatchObject({ campaign_id: "900001", name: "Zed" });
  });

  it("takes the newest source and links Meta campaigns", () => {
    const [c] = groupAds(
      [
        session({ campaignId: "900001", source: "tiktok", lastSeen: new Date("2026-12-01") }),
        session({ campaignId: "900001", source: "FB", lastSeen: new Date("2026-12-10") }),
      ],
      []
    );
    expect(c?.source).toBe("fb");
    expect(c?.ads_manager_url).toContain("selected_campaign_ids=900001");
  });

  it("leaves a name null when no row had one", () => {
    const [c] = groupAds([session({ campaign: null, adId: "333", source: null })], []);
    expect(c).toMatchObject({ key: "", name: null, source: null, ads_manager_url: null });
  });
});

describe("adsManagerUrl", () => {
  it("links a numeric Meta id", () => {
    expect(adsManagerUrl("ad", "120385", "facebook")).toBe(
      "https://adsmanager.facebook.com/adsmanager/manage/ads?selected_ad_ids=120385"
    );
    expect(adsManagerUrl("campaign", "120385", "IG")).toBe(
      "https://adsmanager.facebook.com/adsmanager/manage/campaigns?selected_campaign_ids=120385"
    );
  });

  it("is null for another network, a bad id or nothing", () => {
    expect(adsManagerUrl("ad", "120385", "tiktok")).toBeNull();
    expect(adsManagerUrl("ad", "abc", "facebook")).toBeNull();
    expect(adsManagerUrl("ad", "1234", "facebook")).toBeNull();
    expect(adsManagerUrl("ad", null, "facebook")).toBeNull();
    expect(adsManagerUrl("ad", "120385", null)).toBeNull();
  });
});
