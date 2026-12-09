import { type CreateShopBody, createShopBodySchema } from "../src/features/shops/schema.js";

/** Validates CLI flags with the same schema as `POST /v1/platform/shops`. */
export function createShopsBodyParser(values: Record<string, string | undefined>): CreateShopBody {
  return createShopBodySchema.parse(values);
}
