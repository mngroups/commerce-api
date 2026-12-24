import { metaAdsAllowed } from "./allowlist.js";

export type MetaAdsBlock = "notConfigured" | "notAvailable" | "sandbox";

/**
 * Why a shop cannot use Meta ads spend right now, or `null` when it can: the Meta app is not
 * set up, the shop is outside the rollout list, or it is a sandbox/demo shop (never calls Meta).
 */
export function metaAdsBlock(p: {
  env: { META_ADS_SHOP_IDS: string[] };
  shop: { id: string; isSandbox: boolean; isDemo: boolean };
  configured: boolean;
}): MetaAdsBlock | null {
  if (!p.configured) return "notConfigured";
  if (!metaAdsAllowed(p.env, p.shop.id)) return "notAvailable";
  if (p.shop.isSandbox || p.shop.isDemo) return "sandbox";
  return null;
}
