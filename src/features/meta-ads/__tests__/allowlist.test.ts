import { metaAdsAllowed } from "../allowlist.js";

describe("metaAdsAllowed", () => {
  it("* allows every shop", () => {
    expect(metaAdsAllowed({ META_ADS_SHOP_IDS: ["*"] }, "s1")).toBe(true);
  });
  it("allows a listed shop only", () => {
    expect(metaAdsAllowed({ META_ADS_SHOP_IDS: ["s1", "s2"] }, "s2")).toBe(true);
    expect(metaAdsAllowed({ META_ADS_SHOP_IDS: ["s1"] }, "s2")).toBe(false);
  });
  it("an empty list allows nobody", () => {
    expect(metaAdsAllowed({ META_ADS_SHOP_IDS: [] }, "s1")).toBe(false);
  });
});
