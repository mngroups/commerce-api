import { z } from "zod";

export {
  buyerProfileSchema,
  buyerSessionSchema,
  identityVerifyResultSchema,
  identityVerifySchema,
  otpRequestSchema,
  otpVerifySchema,
} from "@mono/commerce";

export const profilePatchSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    phone: z
      .string()
      .trim()
      .regex(/^\+?\d{8,15}$/, "Nomor telepon tidak valid"),
  })
  .partial();

export type ProfilePatch = z.infer<typeof profilePatchSchema>;
