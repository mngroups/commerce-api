import { z } from "zod";

export {
  buyerAddressInputSchema,
  buyerAddressPatchSchema,
  buyerAddressSchema,
} from "@mono/commerce";

export const addressParamsSchema = z.object({ id: z.uuid() });
