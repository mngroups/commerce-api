import {
  type AdOrderRow,
  type AdSessionRow,
  type AdSpendRow,
  adsManagerUrl,
  groupAds,
} from "../ads.js";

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

const spendRow = (extra: Partial<AdSpendRow> = {}): AdSpendRow => ({
  date: "2026-12-20",
  adId: "120385",
  campaignId: "900001",
  adName: "Video 1",
  campaignName: "Promo Desember",
  spend: "50000.40",
  ...extra,
});

describe("groupAds cost", () => {
  const inCampaign = { campaign_id: "900001", ad_id: "120385" };

  it("leaves spend and roas null without spend rows", () => {
    const [c] = groupAds([], [order(inCampaign)]);
    expect(c).toMatchObject({ spend: null, roas: null });
    expect(c?.ads[0]).toMatchObject({ spend: null, roas: null });
  });

  it("joins spend on ad_id, sums days, rounds rupiah and computes roas to 2 decimals", () => {
    const spend = [spendRow(), spendRow({ date: "2026-12-21", spend: "25000.30" })];
    const [c] = groupAds([], [order(inCampaign, "2026-12-20", 300000)], spend, [
      order(inCampaign, "2026-12-20", 300000),
    ]);
    expect(c).toMatchObject({ spend: 75001, roas: 4 });
    expect(c?.ads[0]).toMatchObject({ spend: 75001, roas: 4 });
  });

  it("rounds roas to 2 decimals", () => {
    const [c] = groupAds(
      [],
      [order(inCampaign, "2026-12-20", 100)],
      [spendRow({ spend: "300" })],
      [order(inCampaign, "2026-12-20", 100)]
    );
    expect(c?.roas).toBe(0.33);
  });

  it("uses only the cost orders for revenue", () => {
    const [c] = groupAds(
      [],
      [order(inCampaign, "2026-12-01", 900)],
      [spendRow({ spend: "100" })],
      [order(inCampaign, "2026-12-20", 200)]
    );
    expect(c).toMatchObject({ revenue: 900, roas: 2 });
  });

  it("shows a spend-only ad with zero counts, names from spend, under its campaign", () => {
    const [c] = groupAds([], [], [spendRow()]);
    expect(c).toMatchObject({
      key: "900001",
      campaign_id: "900001",
      name: "Promo Desember",
      sessions: 0,
      revenue: 0,
      spend: 50000,
      roas: 0,
      ads_manager_url: expect.stringContaining("selected_campaign_ids=900001"),
    });
    expect(c?.ads[0]).toMatchObject({ ad_id: "120385", name: "Video 1", spend: 50000, roas: 0 });
  });

  it("merges spend into the Omza campaign and keeps Omza names; campaign spend sums its ads", () => {
    const [c] = groupAds(
      [session({ campaignId: "900001", adId: "120385", campaign: "Nama Omza", content: "Konten" })],
      [],
      [spendRow(), spendRow({ adId: "777", adName: "Lain", spend: "10" })],
      []
    );
    expect(c).toMatchObject({ name: "Nama Omza", spend: 50010, sessions: 3 });
    expect(c?.ads.map((a) => [a.ad_id, a.name, a.spend]).sort()).toEqual([
      ["120385", "Konten", 50000],
      ["777", "Lain", 10],
    ]);
  });

  it("gives roas null when spend is 0, and spend 0 to rows without spend", () => {
    const list = groupAds(
      [session({ campaign: "Tanpa", adId: null })],
      [],
      [spendRow({ spend: "0" })],
      [order(inCampaign)]
    );
    expect(list.find((c) => c.key === "900001")).toMatchObject({ spend: 0, roas: null });
    expect(list.find((c) => c.key === "Tanpa")).toMatchObject({ spend: 0, roas: null });
  });

  it("counts spend once when a session has ad_id but no campaign_id", () => {
    const list = groupAds(
      [session({ campaignId: null, campaign: "Promo Desember", adId: "120385", content: "V" })],
      [],
      [spendRow(), spendRow({ date: "2026-12-21", spend: "100" })],
      []
    );
    const total = list.reduce((t, c) => t + (c.spend ?? 0), 0);
    expect(total).toBe(50100);
    for (const c of list) {
      expect(c.spend).toBe(c.ads.reduce((t, a) => t + (a.spend ?? 0), 0));
    }
    expect(list.find((c) => c.key === "Promo Desember")?.spend).toBe(0);
    expect(list.find((c) => c.key === "900001")?.spend).toBe(50100);
  });

  it("adds act= to Ads Manager links for the account", () => {
    const [c] = groupAds([], [], [spendRow()], [], "5550001");
    expect(c?.ads_manager_url).toBe(
      "https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=5550001&selected_campaign_ids=900001"
    );
    expect(c?.ads[0]?.ads_manager_url).toContain("act=5550001&selected_ad_ids=120385");
    expect(adsManagerUrl("ad", "120385", "facebook")).not.toContain("act=");
  });
});
