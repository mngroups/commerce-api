import { z } from "zod";
import { appMemberSchema, appRoleSchema } from "../../integrations/auth-service.js";

export const staffMemberSchema = appMemberSchema.extend({
  /** The caller: nobody changes their own access. */
  is_self: z.boolean(),
});
export const staffListSchema = z.object({ items: z.array(staffMemberSchema) });
export const staffRoleListSchema = z.object({ items: z.array(appRoleSchema) });

const roleIds = z.array(z.uuid()).min(1).max(100);
export const addStaffBodySchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  name: z.string().trim().min(1).max(100),
  role_ids: roleIds,
});
export const staffRolesBodySchema = z.object({ role_ids: roleIds });
export const staffParamsSchema = z.object({ userId: z.uuid() });

export const addedStaffSchema = z.object({
  member: staffMemberSchema,
  created: z.boolean(),
  temporary_password: z.string().optional(),
});
export const removedStaffSchema = z.object({ user_id: z.string() });
export const staffPasswordSchema = z.object({ temporary_password: z.string() });

export type StaffMember = z.infer<typeof staffMemberSchema>;
export type AddStaffBody = z.infer<typeof addStaffBodySchema>;
