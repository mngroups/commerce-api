import { type CreateShopBody, createShopBodySchema } from "../src/features/shops/schema.js";

/** Why the CLI cannot add an owner: monexa-auth checks the person who makes each change. */
export const CLI_NO_OWNER =
  "--owner-email tidak tersedia di CLI: layanan akun mencatat pengguna yang menambahkan. Buat toko tanpa pemilik, lalu tambahkan pemiliknya dari admin atau POST /v1/platform/shops.";

/** Validates CLI flags with the same schema as `POST /v1/platform/shops`. */
export function createShopsBodyParser(values: Record<string, string | undefined>): CreateShopBody {
  if (values["owner-email"] || values["owner-name"]) throw new Error(CLI_NO_OWNER);
  return createShopBodySchema.parse({ ...values, org_id: values.org });
}
