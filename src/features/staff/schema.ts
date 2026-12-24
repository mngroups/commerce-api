import { z } from "zod";
import { appMemberSchema, appRoleSchema } from "../../integrations/auth-service.js";

export const staffMemberSchema = appMemberSchema.extend({
  /** The caller: nobody changes their own access. */
  is_self: z.boolean(),
  /** `org_wide`: every shop of the org; `shop`: only the shops in `shop_ids`. */
  access: z.enum(["org_wide", "shop"]),
  /** Shops of the org granted to the member (to a restricted caller: those they also hold). */
  shop_ids: z.array(z.string()),
});
export const staffListSchema = z.object({
  items: z.array(staffMemberSchema),
  /** Org members with no shop yet. Only for an org-wide caller; empty otherwise. */
  unassigned: z.array(staffMemberSchema),
});
export const staffRoleListSchema = z.object({ items: z.array(appRoleSchema) });

const roleIds = z.array(z.uuid()).min(1).max(100);
export const addStaffBodySchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  name: z.string().trim().min(1).max(100),
  role_ids: roleIds,
  /** Every shop of the org instead of this one. Only an org-wide caller may ask. */
  org_wide: z.boolean().optional(),
});
export const staffRolesBodySchema = z.object({ role_ids: roleIds });
export const staffParamsSchema = z.object({ userId: z.uuid() });

export const addedStaffSchema = z.object({
  member: staffMemberSchema,
  created: z.boolean(),
  temporary_password: z.string().optional(),
});
export const staffOrgWideBodySchema = z.object({ org_wide: z.boolean() });
export const removedStaffSchema = z.object({
  user_id: z.string(),
  /** Also out of the org: they had no shop left and were not org-wide. */
  removed_from_org: z.boolean(),
});
export const staffPasswordSchema = z.object({ temporary_password: z.string() });

export type StaffMember = z.infer<typeof staffMemberSchema>;
export type AddStaffBody = z.infer<typeof addStaffBodySchema>;
