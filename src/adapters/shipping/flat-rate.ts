import type { ShippingProvider } from "../../ports/shipping.js";

/** One option at the shop's flat cost, whatever the weight or destination. */
export function createFlatRateProvider(): ShippingProvider {
  return {
    async quote({ shop }) {
      return [
        {
          option_id: "flat",
          courier: "Kurir Toko",
          service: "Reguler",
          cost: shop.flatShippingCost,
          etd_days: "2-4",
          cod: false,
        },
      ];
    },
  };
}
