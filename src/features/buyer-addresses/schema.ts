import { addressSchema } from "@mono/commerce";
import { z } from "zod";

export { buyerAddressInputSchema, buyerAddressSchema } from "@mono/commerce";

export const addressParamsSchema = z.object({ id: z.uuid() });

/**
 * A partial update with no defaults: a field that isn't sent stays as it is. (The shared
 * `buyerAddressPatchSchema` is `.partial()` of a schema with defaults, which Zod still
 * fills in, so a rename would wipe the note and the map pin.)
 */
export const addressPatchSchema = z
  .object({
    ...addressSchema.pick({
      recipient: true,
      phone: true,
      line1: true,
      district: true,
      city: true,
      province: true,
      postal_code: true,
    }).shape,
    label: z.string().trim().min(1).max(40),
    note: z.string().max(255),
    lat: z.number().min(-90).max(90).nullable(),
    lng: z.number().min(-180).max(180).nullable(),
    is_default: z.boolean(),
  })
  .partial();

export type AddressPatch = z.infer<typeof addressPatchSchema>;
