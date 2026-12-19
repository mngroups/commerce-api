import type { ShopRow } from "../../db/schema/index.js";

/**
 * The buyer's order page on the shop's storefront, where a hosted payment page sends them back.
 * The host the buyer shops on is used only when it is one of the shop's own hosts (so a forged
 * `x-shop-host` cannot turn this into an open redirect); otherwise the platform host, then the
 * custom domain. Undefined when the shop has no known host.
 */
export function orderPageUrl(
  shop: Pick<ShopRow, "slug" | "domain">,
  token: string,
  opts: { suffix?: string; host?: string }
): string | undefined {
  const platform = opts.suffix ? `${shop.slug}${opts.suffix}`.toLowerCase() : null;
  const domain = shop.domain?.toLowerCase() ?? null;
  const asked = opts.host?.toLowerCase().replace(/:\d+$/, "");
  const host = asked && (asked === platform || asked === domain) ? asked : (platform ?? domain);
  return host ? `https://${host}/pesanan/${encodeURIComponent(token)}` : undefined;
}
