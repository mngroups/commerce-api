/** Rollout gate: `META_ADS_SHOP_IDS` lists shop ids, or `*` for every shop. Unset = nobody. */
export function metaAdsAllowed(env: { META_ADS_SHOP_IDS: string[] }, shopId: string): boolean {
  return env.META_ADS_SHOP_IDS.includes("*") || env.META_ADS_SHOP_IDS.includes(shopId);
}
